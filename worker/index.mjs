import { downloadStem, layoutSeparator, resolveBookID } from "./filenames.mjs";
import { makeDigestEPUB, makeEPUB, estimatedMinutes, readingShelf } from "./epub.mjs";

const itemID = /^itm_[A-Za-z0-9_-]{1,64}$/;
const tagID = /^tag_[A-Za-z0-9_-]{1,64}$/;
const digestID = /^dig_(queue|starred|newsletters)_(\d{8})$/;
const lengthShelves = new Set(["short", "medium", "long"]);
const fixedShelves = new Set([...lengthShelves, "queue", "inbox", "archive", "starred", "articles", "newsletters", "digests"]);
const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const digestMaxItems = 5;
const digestMaxMarkdown = 180 * 1024;
const privateHeaders = { "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" };
const bytes = new TextEncoder();
class Problem extends Error {
  constructor(status, message, headers = {}) { super(message); this.status = status; this.headers = headers; }
}
function json(value) { return Response.json(value, {headers: privateHeaders}); }
async function digest(data) {
  const raw = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(raw), b => b.toString(16).padStart(2, "0")).join("");
}

// Hash both keys before comparison so the comparison cost is independent of the shared prefix.
async function authorized(request, key) {
  const value = request.headers.get("Authorization") ?? "";
  if (!/^Bearer [A-Za-z0-9_-]{43}$/.test(value)) return false;
  const [a, b] = await Promise.all([value.slice(7), key].map(k => crypto.subtle.digest("SHA-256", bytes.encode(k))));
  const left = new Uint8Array(a), right = new Uint8Array(b);
  let diff = 0;
  for (let i = 0; i < left.length; i++) diff |= left[i] ^ right[i];
  return diff === 0;
}

async function matter(env, path, query = {}) {
  const url = new URL("https://api.getmatter.com/public/v1" + path);
  url.search = new URLSearchParams(query).toString();
  const response = await fetch(url, {
    headers: { Authorization: "Bearer " + env.MATTER_API_TOKEN, Accept: "application/json" },
    redirect: "manual", signal: AbortSignal.timeout(15000), cache: "no-store"
  });
  if (response.status === 429) {
    const wait = response.headers.get("Retry-After");
    throw new Problem(429, "Matter is busy. Try again later.", /^\d+$/.test(wait ?? "") ? {"Retry-After": wait} : {});
  }
  if (response.status === 404) throw new Problem(404, "This item is unavailable. Reopen the list.");
  if (response.status === 401 || response.status === 403) throw new Problem(path === "/me" ? 403 : 502, "Check the Worker’s Matter token and your Matter Pro access.");
  if (response.status !== 200 || !response.body) throw new Problem(502, "Could not reach Matter. Try again later.");
  const reader = response.body.getReader();
  const parts = [];
  let length = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    length += value.length;
    if (length > 4 * 1024 * 1024) {
      await reader.cancel();
      throw new Problem(413, "This response is too large for the Worker. Use the local companion.");
    }
    parts.push(value);
  }
  return new Response(new Blob(parts)).json();
}

const hosts = new WeakMap();
function state(env) {
  if (!hosts.has(env)) hosts.set(env, {shelves: new Map(), editions: new Map()});
  return hosts.get(env);
}
function remember(map, key, value, limit) {
  map.delete(key);
  map.set(key, value);
  if (map.size > limit) map.delete(map.keys().next().value);
}

async function tags(env) {
  const page = await matter(env, "/tags", {limit: 64});
  if (!Array.isArray(page.results)) throw new Problem(502, "Reopen Matter to reload your tags.");
  const lists = [];
  let size = '{"lists":[]}'.length;
  for (const tag of page.results.slice(0, 64)) {
    if (!tagID.test(tag.id) || !tag.name?.trim()) continue;
    const chars = Array.from("Tag · " + tag.name.trim());
    const title = chars.length > 60 ? chars.slice(0, 59).join("") + "…" : chars.join("");
    const entry = {id: tag.id, title};
    size += bytes.encode(JSON.stringify(entry)).length + Number(lists.length > 0);
    if (size > 16 * 1024) break;
    lists.push(entry);
  }
  return json({lists});
}

function formatDigestDate(now = new Date()) {
  const y = now.getUTCFullYear();
  const m = String(now.getUTCMonth() + 1).padStart(2, "0");
  const d = String(now.getUTCDate()).padStart(2, "0");
  return { code: `${y}${m}${d}`, label: `${months[now.getUTCMonth()]} ${now.getUTCDate()}` };
}

async function digestList(env, offset, kind) {
  if (offset > 0) return json({ items: [] });
  const { code, label } = formatDigestDate();
  const specs = [
    { kind: "queue", title: `Queue Digest · ${label}`, author: "Top 5 from Queue" },
    { kind: "starred", title: `Starred Digest · ${label}`, author: "Top 5 from Starred" },
    { kind: "newsletters", title: `Newsletters Digest · ${label}`, author: "Top 5 Newsletters" }
  ];
  const items = [];
  for (const spec of specs) {
    if (kind && kind !== spec.kind) continue;
    const id = `dig_${spec.kind}_${code}`;
    try {
      const { hash } = await digestEdition(env, id);
      items.push({ id: id + "_" + hash, title: spec.title, author: spec.author });
    } catch (err) {
      if (err instanceof Problem && (err.status === 404 || (!kind && err.status === 413))) continue;
      throw err;
    }
  }
  return json({ items });
}

function resolveDigestID(key) {
  if (digestID.test(key)) return key;
  const pos = key.lastIndexOf(" - ");
  if (pos < 1 || /[\/\\]/.test(key)) return "";
  const suffix = key.slice(pos + 3);
  return digestID.test(suffix) ? suffix : "";
}

async function digestEdition(env, id) {
  const match = digestID.exec(id);
  if (!match) throw new Problem(404, "Unknown digest.");
  const [, kind, code] = match;
  const monthIdx = Number(code.slice(4, 6)) - 1;
  const dayNum = Number(code.slice(6, 8));
  const label = months[monthIdx] ? `${months[monthIdx]} ${dayNum}` : code;
  const titles = { queue: "Queue Digest", starred: "Starred Digest", newsletters: "Newsletters Digest" };
  const query = { status: "queue", content_type: "article,newsletter", order: "library_position", limit: 15 };
  if (kind === "starred") Object.assign(query, { status: "all", is_favorite: true });
  if (kind === "newsletters") query.content_type = "newsletter";

  const page = await matter(env, "/items", query);
  if (!Array.isArray(page.results)) throw new Problem(502, "Matter returned an incomplete list. Reopen it to retry.");
  const candidates = page.results.filter(i => itemID.test(i.id) && i.processing_status !== "processing");
  const collected = [];
  let totalMarkdown = 0;
  let oversized = false;
  for (const row of candidates) {
    if (collected.length >= digestMaxItems || totalMarkdown === digestMaxMarkdown) break;
    let item;
    try {
      item = await matter(env, "/items/" + row.id, { include: "markdown" });
    } catch (err) {
      if (err instanceof Problem && (err.status === 404 || err.status === 409 || err.status === 422)) continue;
      throw err;
    }
    if (item.id !== row.id || !item.markdown?.trim()) continue;
    const size = bytes.encode(item.markdown).byteLength;
    if (totalMarkdown + size > digestMaxMarkdown) {
      if (collected.length) break;
      oversized = true;
      continue;
    }
    collected.push(item);
    totalMarkdown += size;
  }
  if (!collected.length) {
    if (oversized) throw new Problem(413, "These articles exceed the 180 KiB digest limit. Fetch them individually.");
    throw new Problem(404, "No readable articles found for this digest.");
  }
  const body = makeDigestEPUB(id, `${titles[kind]} · ${label}`, collected);
  const hash = await digest(body);
  const path = "/epub/" + id + "/" + hash + ".epub";
  remember(state(env).editions, path, body, 3);
  return { body, path, hash };
}

async function list(env, shelf, offset, titleFilenames) {
  const filters = {status: shelf, content_type: "article,newsletter", order: shelf === "inbox" ? "inbox_position" : "library_position", limit: 100};
  if (lengthShelves.has(shelf)) filters.status = "queue";
  if (shelf === "starred") Object.assign(filters, {status: "all", is_favorite: true});
  if (shelf === "articles") Object.assign(filters, {status: "queue", content_type: "article"});
  if (shelf === "newsletters") Object.assign(filters, {status: "queue", content_type: "newsletter"});
  if (tagID.test(shelf)) Object.assign(filters, {status: "all", tag: shelf});
  const shelves = state(env).shelves;
  // Fixed-size windows keep RAM bounded. On a cold start replay Matter cursors.
  // A first page always starts a fresh view, including after a favorite changes.
  let page = offset > 0 && shelves.get(shelf);
  if (!page || offset < page.start || Date.now() - page.time > 120000) {
    page = {start: 0, rows: [], cursor: "", more: true, time: Date.now()};
  }
  let calls = 0;
  while (page.more && page.start + page.rows.length < offset + 9) {
    if (++calls > 45) throw new Problem(409, "Reopen this list, or choose a tag to narrow it.");
    const query = {...filters};
    if (page.cursor) query.cursor = page.cursor;
    const data = await matter(env, "/items", query);
    if (!Array.isArray(data.results) || (data.has_more && (!data.next_cursor || data.next_cursor === page.cursor))) {
      throw new Problem(502, "Matter returned an incomplete list. Reopen it to retry.");
    }
    const rows = data.results.filter(i => itemID.test(i.id) &&
      (!lengthShelves.has(shelf) || readingShelf(i.word_count) === shelf)).map(i => {
      const baseTitle = i.title?.trim() || i.site_name || "Untitled article";
      const title = i.processing_status === "processing" ? "[Processing] " + baseTitle : baseTitle;
      const minutes = estimatedMinutes(i.word_count);
      const author = [i.author?.name || i.site_name, minutes && minutes + " min"].filter(Boolean).join(" · ");
      return { id: i.id, title, author };
    });
    const drop = Math.min(page.rows.length, Math.max(0, offset - page.start));
    page = {start: page.start + drop, rows: page.rows.slice(drop).concat(rows), cursor: data.next_cursor, more: data.has_more, time: Date.now()};
  }
  remember(shelves, shelf, page, 12);
  const items = page.rows.slice(offset - page.start, offset - page.start + 9);
  return json({items: titleFilenames ? items.map(row => ({...row, id: downloadStem(row.title, row.id)})) : items});
}

async function edition(env, id) {
  const item = await matter(env, "/items/" + id, {include: "markdown"});
  if (item.id !== id) throw new Problem(502, "Matter returned a different item. Reopen the list.");
  if (!item.markdown?.trim()) throw new Problem(item.processing_status === "processing" ? 409 : 422, "This article has no readable text yet. Check it in Matter.");
  const body = makeEPUB(item);
  const path = "/epub/" + id + "/" + await digest(body) + ".epub";
  remember(state(env).editions, path, body, 3);
  return {body, path};
}

function download(request, body) {
  const headers = new Headers({...privateHeaders, "Content-Type": "application/epub+zip", "Accept-Ranges": "bytes"});
  const range = request.headers.get("Range");
  let start = 0, end = body.length - 1;
  if (range) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(range);
    if (m) {
      if (m[1]) {start = Number(m[1]); if (m[2]) end = Math.min(end, Number(m[2]));}
      else start = Math.max(0, body.length - Number(m[2]));
    }
    if (!m || start > end || start >= body.length) throw new Problem(416, "Invalid download range.", {"Content-Range": "bytes */" + body.length});
    headers.set("Content-Range", "bytes " + start + "-" + end + "/" + body.length);
  }
  headers.set("Content-Length", String(end - start + 1));
  return new Response(request.method === "HEAD" ? null : body.subarray(start, end + 1), {status: range ? 206 : 200, headers});
}

export default {
  async fetch(request, env) {
    try {
      if (!/^[A-Za-z0-9_-]{43}$/.test(env.READER_KEY ?? "") || !env.MATTER_API_TOKEN)
        throw new Problem(503, "Finish adding both secrets in Worker settings.");
      if (!await authorized(request, env.READER_KEY)) throw new Problem(401, "Pair your reader with this Worker.");
      const {pathname, searchParams} = new URL(request.url);
      if (request.method !== "GET" && !(request.method === "HEAD" && pathname.startsWith("/epub/")))
        throw new Problem(405, "Use GET for this request.");
      if (pathname === "/pair") {
        const account = await matter(env, "/me");
        if (!account?.id) throw new Problem(502, "Matter did not return an account. Check the Worker token.");
        return json({service: "matter-crosspoint", version: 1});
      }
      if (pathname === "/tags") return await tags(env);
      const native = request.headers.get("User-Agent") === "CrossPoint" ||
        request.headers.get("X-Matter-Filenames") === "title";
      const shelf = pathname.slice("/library/".length);
      if (pathname.startsWith("/library/") && (fixedShelves.has(shelf) || tagID.test(shelf))) {
        const raw = searchParams.get("offset");
        const offset = Number(raw);
        if (!/^\d{1,9}$/.test(raw ?? "") || offset % 8 || searchParams.get("limit") !== "9") throw new Problem(400, "Unsupported catalog page.");
        if (shelf === "digests") return await digestList(env, offset, searchParams.get("kind"));
        return await list(env, shelf, offset, native);
      }
      if (pathname.startsWith("/books/")) {
        let key;
        try { key = decodeURIComponent(pathname.slice("/books/".length)); }
        catch { throw new Problem(400, "Invalid article name."); }
        const editionKey = /^(dig_(?:queue|starred|newsletters)_\d{8})_([a-f0-9]{64})$/.exec(key);
        if (editionKey) {
          // The download route validates the hash even after an isolate restart.
          return json({path: "/epub/" + editionKey[1] + "/" + editionKey[2] + ".epub"});
        }
        if (native && !key.includes(layoutSeparator)) throw new Problem(409, "Reopen the shelf to fetch this edition.");
        const dig = resolveDigestID(key);
        if (dig) {
          if (native) throw new Problem(409, "Reopen the shelf to fetch this edition.");
          return json({path: (await digestEdition(env, dig)).path});
        }
        const id = resolveBookID(key);
        if (id) return json({path: (await edition(env, id)).path});
      }
      const match = /^\/epub\/((?:itm_[A-Za-z0-9_-]{1,64}|dig_(?:queue|starred|newsletters)_\d{8}))\/[a-f0-9]{64}\.epub$/.exec(pathname);
      if (match) {
        let body = state(env).editions.get(pathname);
        if (!body) {
          const fresh = digestID.test(match[1]) ? await digestEdition(env, match[1]) : await edition(env, match[1]);
          if (fresh.path !== pathname) throw new Problem(410, "This article changed. Choose Fetch again.");
          body = fresh.body;
        }
        return download(request, body);
      }
      throw new Problem(404, "Unknown catalog path.");
    } catch (error) {
      const p = error instanceof Problem ? error : new Problem(502, "Could not prepare this response. Try again or use the local companion.");
      return new Response(p.message, {status: p.status, headers: {...privateHeaders, ...p.headers}});
    }
  }
};
