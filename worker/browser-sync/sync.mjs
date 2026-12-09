import { makeEPUB } from "../epub.mjs";
import { downloadStem, resolveBookID } from "../filenames.mjs";

const itemID = /^itm_[A-Za-z0-9_-]{1,64}$/;
const shelves = {
  queue: { status: "queue" }, starred: { status: "all", is_favorite: "true" },
  articles: { status: "queue", content_type: "article" },
  newsletters: { status: "queue", content_type: "newsletter" }, inbox: { status: "inbox" }
};

export function readerOrigin(address) {
  const match = /^(?:http:\/\/)?(crosspoint\.local|[0-9.]+)\/?$/i.exec(address.trim());
  if (match) {
    const host = match[1].toLowerCase();
    const n = host.split(".").map(Number);
    if (host === "crosspoint.local" || (n.length === 4 && n.join(".") === host && n.every(x => x <= 255) &&
        (n[0] === 10 || (n[0] === 192 && n[1] === 168) || (n[0] === 172 && n[1] >= 16 && n[1] <= 31)))) {
      return "http://" + host;
    }
  }
  throw new Error("Enter crosspoint.local or the private Wi-Fi address shown in File Transfer.");
}

const requestOptions = { credentials: "omit", redirect: "error", cache: "no-store", referrerPolicy: "no-referrer" };

class Skip extends Error {}

async function matterJSON(path, query, token, fetcher) {
  const url = new URL("https://api.getmatter.com/public/v1/" + path);
  url.search = new URLSearchParams(query);
  const response = await fetcher(url.href, { ...requestOptions, signal: AbortSignal.timeout(30000),
    headers: { Authorization: "Bearer " + token, Accept: "application/json" } });
  if (response.status === 401 || response.status === 403) throw new Error("Matter rejected the token. Check it in Matter settings.");
  if (response.status === 429) throw new Error("Matter reached its rate limit. Try again later.");
  if (response.status === 404 && path.startsWith("items/")) throw new Skip("Item no longer available.");
  if (!response.ok) throw new Error("Matter could not complete the request. Try again later.");
  // Bound memory before parsing or rendering a full article, including chunked responses.
  const stream = response.body.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { value, done } = await stream.read();
    if (done) break;
    size += value.byteLength;
    if (size > 4 * 1024 * 1024) {
      await stream.cancel();
      if (path.startsWith("items/")) throw new Skip("Article exceeds the 4 MiB browser limit.");
      throw new Error("The shelf response is too large. Choose fewer articles.");
    }
    chunks.push(value);
  }
  try {
    return await new Response(new Blob(chunks)).json();
  } catch {
    if (path.startsWith("items/")) throw new Skip("Matter returned incomplete article data.");
    throw new Error("Matter returned an incomplete shelf. Try again.");
  }
}

// A new /upload writes directly to its destination on X3 2.0.0. Publish only a
// verified scratch file, so a power cut cannot create an apparently finished book.
async function uploadBook(reader, directory, entries, filename, epub, progress) {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", epub));
  const stage = "matter-sync-" + Array.from(digest, b => b.toString(16).padStart(2, "0")).join("") + ".tmp";
  const path = directory + "/" + stage;
  const before = entries.get(stage);
  async function verify() {
    progress("Verifying");
    const result = await reader("/download?path=" + encodeURIComponent(path));
    if (!result.ok) throw new Skip("Could not verify the transfer. Sync again.");
    const stream = result.body.getReader();
    let offset = 0;
    for (;;) {
      const { done, value } = await stream.read();
      if (done) return offset;
      if (offset + value.length > epub.length || !value.every((byte, i) => byte === epub[offset + i])) {
        await stream.cancel();
        throw new Skip("The temporary file contains different data. Check the Matter folder.");
      }
      offset += value.length;
    }
  }
  let complete = false;
  if (before) {
    if (before.isDirectory || before.size > epub.length) throw new Skip("A file or folder is using the temporary name.");
    const length = await verify();
    if (length !== before.size) throw new Skip("The temporary file changed. Sync again.");
    complete = length === epub.length;
    if (!complete) {
      // Discard only a verified prefix of this exact edition. Leave other files intact.
      const removed = await reader("/delete", { method: "POST", body: new URLSearchParams({ path }) });
      if (!removed.ok) throw new Skip("Could not restart the partial transfer. Sync again.");
    }
  }
  if (!complete) {
    const form = new FormData();
    form.append("file", new Blob([epub], { type: "application/epub+zip" }), stage);
    const url = "/upload?path=" + encodeURIComponent(directory);
    progress("Sending");
    const reply = await reader(url, { method: "POST", body: form });
    if (!reply.ok) throw new Skip("Upload failed. Check free space on the reader and retry.");
    if (await verify() !== epub.length) throw new Skip("The transfer was incomplete. Sync again.");
  }
  // CrossPoint refuses to rename over an existing destination.
  const moved = await reader("/rename", { method: "POST", body: new URLSearchParams({ path, name: filename }) });
  if (!moved.ok) throw new Skip("Could not finish the transfer. Check the Matter folder and sync again.");
}

export async function syncShelf({ address, token, shelf, count, onItem = () => {}, onProgress = () => {}, fetcher = fetch }) {
  const origin = readerOrigin(address);
  if (!/^mat_\S+$/.test(token)) throw new Error("Enter the API token from your Matter settings.");
  if (!Object.hasOwn(shelves, shelf) || ![1, 3, 5, 10].includes(count)) throw new Error("Choose a shelf and article count.");

  // Reader requests have no credential parameter. Never proxy a Matter request through the X3.
  const reader = (path, options = {}) => fetcher(origin + path, {
    ...requestOptions, signal: AbortSignal.timeout(90000), ...options
  });
  async function files(path) {
    const reply = await reader("/api/files?path=" + encodeURIComponent(path));
    if (!reply.ok) throw new Error("Could not list files. Reopen File Transfer and try again.");
    const rows = await reply.json();
    if (!Array.isArray(rows)) throw new Error("The reader returned an incomplete file list.");
    return rows;
  }

  const status = await reader("/api/status");
  if (!status.ok || (await status.json()).firmwareFamily !== "crosspoint") {
    throw new Error("Open File Transfer on your CrossPoint and check its address.");
  }
  const list = await matterJSON("items", { content_type: "article,newsletter",
    order: shelf === "inbox" ? "inbox_position" : "library_position", ...shelves[shelf], limit: count }, token, fetcher);
  if (!Array.isArray(list.results)) throw new Error("Matter returned an incomplete shelf. Try again.");
  const total = { saved: 0, existing: 0, skipped: 0 };
  if (!list.results.length) return total;

  const root = await files("/");
  const folder = root.find(f => f.name.toLowerCase() === "matter");
  if (folder && !folder.isDirectory) throw new Error("A file named Matter is in the way. Rename it in Browse Files.");
  if (!folder) {
    const created = await reader("/mkdir", { method: "POST", body: new URLSearchParams({ path: "/", name: "Matter" }) });
    if (!created.ok && !(await files("/")).some(f => f.isDirectory && f.name.toLowerCase() === "matter")) {
      throw new Error("Could not create the Matter folder. Check the SD card.");
    }
  }
  const directory = "/" + (folder?.name || "Matter");
  const contents = await files(directory);
  const entries = new Map(contents.map(row => [row.name.toLowerCase(), row]));
  const existing = new Set(contents
    .filter(f => !f.isDirectory && /\.epub$/i.test(f.name)).map(f => resolveBookID(f.name.slice(0, -5))));
  const rows = list.results.slice(0, count);
  for (const [index, row] of rows.entries()) {
    const title = row?.title || "Untitled article";
    const progress = phase => onProgress({ phase, title, position: index + 1, total: rows.length });
    try {
      if (typeof row?.id !== "string" || !itemID.test(row.id) || row.processing_status === "processing") throw new Skip("Item is unavailable or still processing.");
      if (existing.has(row.id)) {
        total.existing++;
        onItem("Already on reader", title);
        continue;
      }
      progress("Preparing");
      const article = await matterJSON("items/" + row.id, { include: "markdown" }, token, fetcher);
      if (article?.id !== row.id || typeof article.markdown !== "string" || !article.markdown.trim()) {
        throw new Skip("No readable text.");
      }
      const epub = makeEPUB(article);
      const filename = downloadStem(article.title?.trim() || article.site_name || "Untitled article", row.id) + ".epub";
      await uploadBook(reader, directory, entries, filename, epub, progress);
      existing.add(row.id);
      total.saved++;
      onItem("Saved", title);
    } catch (error) {
      if (!(error instanceof Skip)) throw error;
      total.skipped++;
      onItem(error.message, title);
    }
  }
  return total;
}
