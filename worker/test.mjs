import { after, test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { downloadStem, resolveBookID } from "./filenames.mjs";
import { strFromU8, unzipSync } from "fflate";

const key = "r".repeat(43);
const auth = { Authorization: "Bearer " + key };
const requests = [];
let revision = 0;
let throttle = false;
function upstream(request) {
  assert.equal(request.method, "GET");
  assert.equal(request.headers.get("Authorization"), "Bearer mat_fixture");
  const url = new URL(request.url);
  assert.equal(url.origin, "https://api.getmatter.com");
  requests.push(url);
  if (throttle) return new Response(null, {status:429, headers:{"Retry-After":"12"}});
  if (url.pathname.endsWith("/me")) return Response.json({id:"usr_example"});
  if (url.pathname.endsWith("/tags")) return Response.json({results:[{id:"tag_ok",name:"旅行"},{id:"broken",name:"skip"}]});
  if (url.pathname.endsWith("/items/itm_0")) return Response.json({
    id:"itm_0",title:"A & B " + revision,author:{name:"Lee & Jo"}, site_name:"Example Press", url:"https://example.org/a",
    updated_at:"2026-05-01T10:00:00Z",
    markdown:"# One\n\nA **bold** word. ![A map](https://example.com/image)\n\n| A | B |\n|---|---|\n| X | Y |\n\n" +
      "An ordinary paragraph including café & 東京.\n\n".repeat(1000)
  });
  if (url.pathname.endsWith("/items/itm_1")) return Response.json({
    id:"itm_1",title:"Second Story",author:{name:"Sam"}, site_name:"Daily", url:"https://example.org/b",
    updated_at:"2026-05-02T10:00:00Z",
    markdown:"A short second article for the digest."
  });
  const other = /\/items\/(itm_\d+)$/.exec(url.pathname);
  if (other) return Response.json({
    id:other[1],title:"Story " + other[1],author:{name:"Pat"}, site_name:"Daily",
    updated_at:"2026-05-03T10:00:00Z",
    markdown:"Short body for " + other[1] + "."
  });
  assert.match(url.pathname, /\/items$/);
  const more = !url.searchParams.has("cursor");
  if (!more) assert.equal(url.searchParams.get("cursor"), "next+/=");
  const results = Array.from({length:more ? 100 : 5}, (_,i) => ({
    id:"itm_" + (i + (more ? 0 : 100)),
    title:"Article",
    processing_status: i === 2 ? "processing" : "complete"
  }));
  return Response.json({results,has_more:more,next_cursor:more ? "next+/=" : null});
}
const runtimes = [];
function runtime(bindings = {MATTER_API_TOKEN:"mat_fixture",READER_KEY:key}) {
  const worker = new Miniflare(convertV4MiniflareOptions({modules:true,scriptPath:".cloudflare/output/v1/workers/default/bundle/index.js",
    compatibilityDate:"2026-12-01",bindings,outboundService:upstream}));
  runtimes.push(worker);
  return (path, options={}) => worker.dispatchFetch("https://reader.example" + path, {headers:auth,...options});
}
after(async () => { await Promise.all(runtimes.map(w => w.dispose())); });

test("title filenames fit the X3 without splitting Unicode or losing the case-sensitive article key", () => {
  for (const [title, id, expected] of [
    ["Quit Your Job", "itm_2rznA", "Quit Your Job - wxi7y8"],
    ["A / B: Who?", "itm_a", "A B Who - 2i"],
    ["../../{token}#?", "itm_A", "token - 1s"],
    ["会う & Café", "itm_x", "会う & Café - 35"],
    ["...", "itm_A", "Article - 1s"]
  ]) {
    assert.equal(downloadStem(title, id), expected.replace(" - ", "~j2 - "));
    assert.equal(resolveBookID(downloadStem(title, id)), id);
    assert.equal(resolveBookID(expected), id);
  }
  for (const id of ["itm_" + "_".repeat(64), "itm_" + "A".repeat(64)]) {
    const stem = downloadStem("界".repeat(120), id);
    assert.ok(Buffer.byteLength(stem + ".epub") <= 100);
    assert.ok(stem.isWellFormed());
    assert.equal(resolveBookID(stem), id);
  }
  for (const bad of ["x - 0","x - 2","x - 01s","x - +1s","x - " + "z".repeat(88),"bad/name - 1s"]) {
    assert.equal(resolveBookID(bad), "");
  }
});

test("built Worker serves only authenticated read operations, browses native shelves and resumes across cold starts", async () => {
  const call = runtime();
  assert.equal((await runtime({})("/pair")).status, 503);
  assert.equal((await call("/pair",{headers:{}})).status, 401);
  assert.equal((await call("/tags",{method:"POST"})).status, 405);
  assert.equal(requests.length, 0);
  assert.equal((await (await call("/pair")).json()).service, "matter-crosspoint");
  assert.deepEqual(await (await call("/tags")).json(), {lists:[{id:"tag_ok",title:"Tag · 旅行"}]});
  for (const shelf of ["starred","tag_ok","inbox","queue","archive","articles","newsletters"]) {
    const page = await (await call("/library/" + shelf + "?offset=0&limit=9")).json();
    assert.equal(page.items.length, 9);
    assert.equal(page.items[2].title, "[Processing] Article");
    const q = requests.at(-1).searchParams;
    if (shelf === "articles") {
      assert.equal(q.get("status"), "queue");
      assert.equal(q.get("content_type"), "article");
    } else if (shelf === "newsletters") {
      assert.equal(q.get("status"), "queue");
      assert.equal(q.get("content_type"), "newsletter");
    } else {
      assert.equal(q.get("content_type"),"article,newsletter");
    }
    if (shelf === "starred") assert.equal(q.get("is_favorite"), "true");
    if (shelf === "tag_ok") assert.equal(q.get("tag"), "tag_ok");
    if (shelf === "inbox") assert.equal(q.get("order"), "inbox_position");
    const count = requests.length;
    assert.equal((await (await call("/library/" + shelf + "?offset=8&limit=9")).json()).items[0].id, "itm_8");
    assert.equal(requests.length, count);
  }
  const digests = await (await call("/library/digests?offset=0&limit=9", {headers:{...auth, "X-Matter-Filenames":"title"}})).json();
  assert.equal(digests.items.length, 3);
  assert.match(digests.items[0].id, /^dig_queue_\d{8}_[a-f0-9]{64}$/);
  assert.ok(digests.items.every(row => row.id.length + 5 <= 100));
  assert.deepEqual((await (await call("/library/digests?offset=8&limit=9")).json()).items, []);
  const requestsAfterListing = requests.length;
  const digestBook = await (await call("/books/" + encodeURIComponent(digests.items[0].id))).json();
  assert.match(digestBook.path, /^\/epub\/dig_queue_\d{8}\/[a-f0-9]{64}\.epub$/);
  const digestRes = await call(digestBook.path);
  const digestFiles = unzipSync(new Uint8Array(await digestRes.arrayBuffer()));
  assert.match(strFromU8(digestFiles["EPUB/nav.xhtml"]), /A &amp; B/);
  assert.match(strFromU8(digestFiles["EPUB/nav.xhtml"]), /Second Story/);
  assert.equal(requests.length, requestsAfterListing);
  assert.equal((await call("/books/Queue%20Digest~j2%20-%20dig_queue_20261208", {headers:{...auth, "User-Agent":"CrossPoint"}})).status, 409);
  const cold = runtime();
  const end = await (await cold("/library/starred?offset=96&limit=9")).json();
  assert.deepEqual(end.items.map(i=>i.id), Array.from({length:9},(_,i)=>"itm_" + (96+i)));
  assert.equal((await cold("/library/starred?offset=99&limit=9")).status,400);
  for (const headers of [{"User-Agent":"CrossPoint"}, {"X-Matter-Filenames":"title"}]) {
    const native = await (await call("/library/starred?offset=0&limit=9", {headers:{...auth,...headers}})).json();
    const first = native.items[0];
    assert.equal(first.id, downloadStem("Article","itm_0"));
    assert.notEqual(first.id.toLowerCase(), native.items[1].id.toLowerCase());
    const nativeHeaders = {headers:{...auth,...headers}};
    for (const stale of [first.id.replace("~j2", ""), first.id.replace("~j2", "~g2"), "itm_0"]) {
      assert.equal((await call("/books/" + encodeURIComponent(stale), nativeHeaders)).status, 409);
    }
    const resolved = await (await call("/books/" + encodeURIComponent(first.id), nativeHeaders)).json();
    assert.match(resolved.path, /^\/epub\/itm_0\//);
  }
  const {path} = await (await call("/books/itm_0")).json();
  assert.match(path,/^\/epub\/itm_0\/[a-f0-9]{64}\.epub$/);
  const response = await call(path);
  const book = new Uint8Array(await response.arrayBuffer());
  assert.equal(response.headers.get("content-length"), String(book.length));
  assert.match(response.headers.get("cache-control"),/no-store/);
  const files = unzipSync(book);
  assert.equal(Object.keys(files)[0], "mimetype");
  assert.equal(strFromU8(files.mimetype), "application/epub+zip");
  const chapter = strFromU8(files["EPUB/part-1.xhtml"]);
  assert.match(chapter,/<strong>bold<\/strong>/);
  assert.match(chapter,/<table>/);
  assert.match(chapter,/A map/);
  assert.match(chapter,/1 image omitted for offline reading/);
  assert.match(chapter,/min read/);
  assert.match(chapter,/href="reader\.css"/);
  assert.ok(files["EPUB/reader.css"]);
  assert.match(strFromU8(files["EPUB/package.opf"]), /href="reader\.css" media-type="text\/css"/);
  assert.match(strFromU8(files["EPUB/package.opf"]), /<dc:source>https:\/\/example\.org\/a<\/dc:source>/);
  assert.doesNotMatch(chapter,/<img|example\.com/);
  assert.ok(files["EPUB/part-2.xhtml"]);
  if (process.env.MATTER_TEST_EPUB) writeFileSync(process.env.MATTER_TEST_EPUB, book, {mode:0o600});
  const partial = await cold(path,{headers:{...auth, Range:"bytes=2-29"}});
  assert.equal(partial.status,206);
  assert.equal(partial.headers.get("Content-Range"),"bytes 2-29/" + book.length);
  assert.deepEqual(new Uint8Array(await partial.arrayBuffer()), book.slice(2,30));
  assert.equal((await cold(path,{headers:{...auth, Range:"bytes=999999-"}})).status,416);
  assert.equal((await cold(path,{headers:{}})).status,401);
  revision++;
  assert.equal((await runtime()(path)).status,410);
  const changed = await (await call("/library/digests?kind=queue&offset=0&limit=9")).json();
  assert.equal(changed.items.length, 1);
  assert.notEqual(changed.items[0].id, digests.items[0].id);
  const unchanged = await (await call("/library/digests?kind=queue&offset=0&limit=9")).json();
  assert.equal(unchanged.items[0].id, changed.items[0].id);
  assert.equal((await runtime()(digestBook.path)).status, 410);
  throttle = true;
  const busy = await call("/pair");
  assert.equal(busy.status,429);
  assert.equal(busy.headers.get("retry-after"),"12");
});

test("shared fixture and device.json shelf contract match Go companion", async () => {
  const { readFileSync } = await import("node:fs");
  const { makeEPUB } = await import("./epub.mjs");
  const { default: worker } = await import("./index.mjs");
  const fx = JSON.parse(readFileSync(new URL("../tests/fixtures/sample-article.json", import.meta.url), "utf8"));
  assert.equal(downloadStem(fx.title, fx.id), fx.expected_stem.replace(" - ", "~j2 - "));
  assert.equal(resolveBookID(fx.expected_stem), fx.id);
  const book = makeEPUB(fx);
  const files = unzipSync(book);
  assert.match(strFromU8(files["EPUB/package.opf"]), new RegExp(`<dc:source>${fx.url.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}</dc:source>`));
  const part = strFromU8(files["EPUB/part-1.xhtml"]);
  for (const want of ["2 images omitted for offline reading", "min read", 'href="reader.css"', "Ada Lovelace", "Paper Weekly"]) {
    assert.ok(part.includes(want), "missing " + want);
  }
  const dev = JSON.parse(readFileSync(new URL("../matter.crosspoint-plugin/device.json", import.meta.url), "utf8"));
  const orig = globalThis.fetch;
  globalThis.fetch = async () => Response.json({ results: [], has_more: false });
  try {
    const auth = { Authorization: "Bearer " + key };
    const env = { MATTER_API_TOKEN: "mat_fixture", READER_KEY: key };
    for (const l of dev.browse.lists) {
      const p = l.url.replace("{cfg.server}", "").replace("{offset}", "0").replace("{limit}", "9");
      const res = await worker.fetch(new Request("https://matter-x3.example.workers.dev" + p, { headers: auth }), env);
      assert.equal(res.status, 200, "device.json shelf failed: " + p);
    }
  } finally {
    globalThis.fetch = orig;
  }
});

test("UTF-8 digests skip an oversized first article and stop at the exact byte limit", async t => {
  const { default: worker } = await import("./index.mjs");
  const paragraphs = ("界".repeat(30) + "\n\n").repeat(2000);
  const atLimit = paragraphs + " ".repeat(180 * 1024 - Buffer.byteLength(paragraphs));
  const env = { MATTER_API_TOKEN: "mat_fixture", READER_KEY: key };
  const call = path => worker.fetch(new Request("https://reader.example" + path, { headers: auth }), env);
  const calls = [];
  t.mock.method(globalThis, "fetch", async url => {
    const id = url.pathname.split("/").pop();
    calls.push(id);
    if (id === "items") return Response.json({ results: ["itm_big", "itm_fit", "itm_unused"].map(id => ({ id })) });
    return Response.json({ id, title: id, markdown: id === "itm_big" ? atLimit + "!" : atLimit });
  });
  const res = await call("/books/dig_queue_20261208");
  assert.equal(res.status, 200);
  const { path } = await res.json();
  const book = unzipSync(new Uint8Array(await (await call(path)).arrayBuffer()));
  assert.deepEqual(calls, ["items", "itm_big", "itm_fit"]);
  assert.doesNotMatch(strFromU8(book["EPUB/nav.xhtml"]), /itm_big/);
  for (const [name, part] of Object.entries(book)) {
    if (name.startsWith("EPUB/part-")) {
      // Allow room for the XHTML wrapper and article metadata.
      assert.ok(part.length < 33 * 1024, name + " exceeds the chapter target");
    }
  }
});
