import { makeEPUB, readingShelf, estimatedMinutes } from "../epub.mjs";
import { downloadStem, resolveBookID } from "../filenames.mjs";

import { unzipSync, strFromU8 } from "fflate";
import { loadPictures } from "./images.mjs";

const itemID = /^itm_[A-Za-z0-9_-]{1,64}$/;
const shelves = {
  short: { status: "queue" }, medium: { status: "queue" }, long: { status: "queue" },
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
  let response;
  try {
    response = await fetcher(url.href, { ...requestOptions, signal: AbortSignal.timeout(30000),
      headers: { Authorization: "Bearer " + token, Accept: "application/json" } });
  } catch (error) {
    if (!(error instanceof TypeError || error instanceof DOMException)) throw error;
    throw new Error("Could not reach Matter. Check your computer’s internet connection.");
  }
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

// Follow opaque cursors until the requested number of eligible stories is found.
// Keep the preview bounded even for a very large or constantly changing queue.
async function candidates(first, nextPage, shelf, existing, count, unread, preview) {
  const rows = [];
  const ids = new Set();
  const cursors = new Set();
  const limit = preview ? 30 : count;
  let page = first;
  for (;;) {
    if (!Array.isArray(page.results)) throw new Error("Matter returned an incomplete shelf. Try again.");
    for (const row of page.results) {
      if (!row || !itemID.test(row.id) || ids.has(row.id)) continue;
      ids.add(row.id);
      if (["short", "medium", "long"].includes(shelf) && readingShelf(row.word_count) !== shelf) continue;
      if ((unread || preview) && (existing.has(row.id) || ["failed", "processing"].includes(row.processing_status))) continue;
      if (unread && (row.reading_progress !== 0 || row.status === "archive")) continue;
      rows.push({...row, minutes: estimatedMinutes(row.word_count)});
      if (rows.length >= limit) return rows;
    }
    if (!page.has_more) return rows;
    if (!page.next_cursor || cursors.has(page.next_cursor)) throw new Error("Matter repeated a page. Reload the shelf.");
    if (cursors.size >= 44) throw new Error("This shelf is too large to scan. Choose a smaller shelf.");
    cursors.add(page.next_cursor);
    page = await nextPage(page.next_cursor);
  }
}

// Match the embedded EPUB identifier as well as the filename. A coincidentally
// similar filename, a digest or a missing Matter item must never trigger a move.
function matchesBook(bytes, id) {
  try {
    const files = unzipSync(new Uint8Array(bytes), {
      // The original companion used DEFLATE (8). New books use stored entries (0).
      filter: entry => entry.name === "EPUB/package.opf" &&
        (entry.compression === 0 || entry.compression === 8) && entry.originalSize <= 128 * 1024
    });
    const opf = files["EPUB/package.opf"];
    return opf && strFromU8(opf).includes('<dc:identifier id="uid">urn:matter:' + id + '</dc:identifier>');
  } catch {
    return false;
  }
}

async function archivedBooks(reader, directory, contents, lookup, onItem) {
  const destination = directory + "/Archived";
  let folder = contents.find(f => f.name.toLowerCase() === "archived");
  if (folder && !folder.isDirectory) throw new Error("Rename the file called Archived on the reader before cleanup.");
  for (const entry of contents) {
    if (entry.isDirectory || !/\.epub$/i.test(entry.name) || /[\\/]/.test(entry.name) ||
        !Number.isSafeInteger(entry.size) || entry.size <= 0 || entry.size > 8 * 1024 * 1024) continue;
    const id = resolveBookID(entry.name.slice(0, -5));
    if (!id) continue;
    let item;
    try {
      item = await lookup(id);
    } catch (error) {
      if (error instanceof Skip) continue;
      throw error;
    }
    if (item.id !== id || item.status !== "archive") continue;
    const path = directory + "/" + entry.name;
    const response = await reader("/download?path=" + encodeURIComponent(path));
    if (!response.ok || Number(response.headers.get("content-length")) !== entry.size) continue;
    const bytes = await response.arrayBuffer();
    if (bytes.byteLength !== entry.size || !matchesBook(bytes, id)) continue;
    if (!folder) {
      const created = await reader("/mkdir", {method: "POST", body: new URLSearchParams({path: directory, name: "Archived"})});
      if (!created.ok) throw new Error("Could not create the Archived folder. Check the SD card.");
      folder = {isDirectory: true};
    }
    const moved = await reader("/move", {method: "POST", body: new URLSearchParams({path, dest: destination})});
    onItem(moved.ok ? "Moved to Archived" : "Could not move to Archived", entry.name);
  }
}

export async function syncShelf({
  address, token, shelf, count, unread = false, choose, cleanup = false, images = false,
  onItem = () => {}, onProgress = () => {}, fetcher = fetch
}) {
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

  const status = await reader("/api/status").catch(() => {
    throw new Error("Reader unreachable. Open File Transfer and connect both devices to the same Wi-Fi.");
  });
  if (!status.ok || (await status.json()).firmwareFamily !== "crosspoint") {
    throw new Error("Open File Transfer on your CrossPoint and check its address.");
  }
  const getPage = cursor => matterJSON("items", {
    content_type: "article,newsletter", order: shelf === "inbox" ? "inbox_position" : "library_position",
    ...shelves[shelf], limit: 100, ...(cursor ? {cursor} : {})
  }, token, fetcher);
  const list = await getPage();
  if (!Array.isArray(list.results)) throw new Error("Matter returned an incomplete shelf. Try again.");
  const total = { saved: 0, existing: 0, skipped: 0 };
  if (!list.results.length && !list.has_more && !cleanup) return total;

  const root = await files("/");
  const folder = root.find(f => f.name.toLowerCase() === "matter");
  if (folder && !folder.isDirectory) throw new Error("A file named Matter is in the way. Rename it in Browse Files.");
  const directory = "/" + (folder?.name || "Matter");
  const contents = folder ? await files(directory) : [];
  const entries = new Map(contents.map(row => [row.name.toLowerCase(), row]));
  const existing = new Set(contents
    .filter(f => !f.isDirectory && /\.epub$/i.test(f.name)).map(f => resolveBookID(f.name.slice(0, -5))));
  const archived = contents.find(f => f.isDirectory && f.name.toLowerCase() === "archived");
  if (archived) {
    for (const entry of await files(directory + "/Archived")) {
      if (!entry.isDirectory && /\.epub$/i.test(entry.name)) existing.add(resolveBookID(entry.name.slice(0, -5)));
    }
  }
  let rows = await candidates(list, getPage, shelf, existing, count, unread, Boolean(choose));
  if (choose) {
    const selected = await choose(rows, count);
    if (!selected) return total;
    rows = rows.filter(row => selected.has(row.id));
  }
  if (cleanup && folder) {
    await archivedBooks(reader, directory, contents, id => matterJSON("items/" + id, {}, token, fetcher), onItem);
  }
  if (!rows.length) return total;
  if (!folder) {
    const created = await reader("/mkdir", { method: "POST", body: new URLSearchParams({ path: "/", name: "Matter" }) });
    if (!created.ok && !(await files("/")).some(f => f.isDirectory && f.name.toLowerCase() === "matter")) {
      throw new Error("Could not create the Matter folder. Check the SD card.");
    }
  }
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
      const pictures = images ? await loadPictures(article.markdown, fetcher) : undefined;
      const epub = makeEPUB(article, pictures);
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
