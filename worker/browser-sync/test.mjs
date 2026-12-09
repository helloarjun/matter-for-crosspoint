import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { strFromU8, unzipSync } from "fflate";
import { readerOrigin, syncShelf } from "./sync.mjs";

const reader = "http://crosspoint.local";
const token = "mat_private_fixture";
const sample = JSON.parse(await readFile(new URL("../../tests/fixtures/sample-article.json", import.meta.url)));
const title = "An...article / for: X3";
const article = { ...sample, title, markdown: "Use `a * b` next to *emphasis* & <text>." };
const second = { ...sample, id: "itm_next" };

function fixture(articles, { existingFiles = [], folder = true, failFirst = false, cut, apiStatus = 200 } = {}) {
  let hasFolder = folder;
  const saved = new Map();
  const urls = [];
  const messages = [];
  const get = async (url, options) => {
    const dest = new URL(url);
    urls.push(url);
    assert.equal(options.redirect, "error");
    assert.equal(options.credentials, "omit");
    assert.equal(options.cache, "no-store");
    if (dest.origin === "https://api.getmatter.com") {
      assert.equal(options.headers.Authorization, "Bearer " + token);
      assert.equal(options.method, undefined);  // GET
      if (apiStatus !== 200) return new Response(null, { status: apiStatus });
      if (dest.pathname === "/public/v1/items") {
        assert.equal(dest.searchParams.get("is_favorite"), "true");
        return Response.json({ results: articles.map(({ id, title }) => ({ id, title })) });
      }
      const detail = articles.find(value => dest.pathname === "/public/v1/items/" + value.id);
      assert.ok(detail);
      assert.equal(dest.searchParams.get("include"), "markdown");
      return Response.json(detail);
    }
    assert.equal(dest.origin, reader);
    assert.equal(options.headers, undefined);
    assert.ok(!url.includes(token));
    if (dest.pathname === "/api/status") return Response.json({ firmwareFamily: "crosspoint", version: "2.0.0" });
    if (dest.pathname === "/api/files") {
      if (dest.searchParams.get("path") === "/") return Response.json(hasFolder ? [{ name: "matter", isDirectory: true }] : []);
      assert.ok(hasFolder);
      return Response.json([...existingFiles.map(name => ({ name, isDirectory: false })),
        ...Array.from(saved, ([name, data]) => ({ name, size: data.length, isDirectory: false }))]);
    }
    if (dest.pathname === "/mkdir") {
      assert.equal(String(options.body), "path=%2F&name=Matter");
      hasFolder = true;
      return new Response("Folder created: Matter");
    }
    if (dest.pathname === "/download") {
      const name = dest.searchParams.get("path").split("/").pop();
      assert.match(name, /^matter-sync-[a-f0-9]{64}\.tmp$/);
      return saved.has(name) ? new Response(saved.get(name)) : new Response(null, { status: 404 });
    }
    if (dest.pathname === "/delete") {
      const scratch = options.body.get("path").split("/").pop();
      assert.match(scratch, /^matter-sync-[a-f0-9]{64}\.tmp$/);
      assert.ok(saved.delete(scratch));
      return new Response("Deleted");
    }
    if (dest.pathname === "/rename") {
      const scratch = options.body.get("path").split("/").pop();
      const name = options.body.get("name");
      assert.match(name, /\.epub$/);
      assert.doesNotMatch(name, /\.\.|[/:]/);
      assert.ok(saved.has(scratch));
      assert.ok(!saved.has(name));
      if (cut === "before-rename") { cut = null; throw new TypeError("Disconnected"); }
      saved.set(name, saved.get(scratch));
      saved.delete(scratch);
      if (cut === "after-rename") { cut = null; throw new TypeError("Disconnected"); }
      return new Response("Renamed successfully");
    }
    assert.equal(dest.pathname, "/upload");  // Stock 2.0.0 File Transfer, no relay or JSON scratch files.
    assert.deepEqual([...dest.searchParams.keys()], ["path"]);
    assert.equal(dest.searchParams.get("path").toLowerCase(), "/matter");
    assert.equal(options.method, "POST");
    const part = options.body.get("file");
    assert.match(part.name, /^matter-sync-[a-f0-9]{64}\.tmp$/);
    assert.doesNotMatch(part.name, /\.\.|[/:]/);
    if (failFirst) { failFirst = false; return new Response("SD card full", { status: 500 }); }
    const bytes = new Uint8Array(await part.arrayBuffer());
    assert.ok(!strFromU8(bytes).includes(token));
    assert.ok(!saved.has(part.name));
    if (cut === "upload") {
      cut = null;
      saved.set(part.name, bytes.slice(0, 123));
      throw new TypeError("Disconnected");
    }
    saved.set(part.name, bytes);
    return new Response("File uploaded successfully: " + part.name);
  };
  const progress = [];
  return { saved, urls, messages, progress, run: () => syncShelf({
    address: reader, shelf: "starred", count: 3, token, fetcher: get,
    onItem: (...args) => messages.push(args), onProgress: event => progress.push(event)
  }) };
}

test("only canonical local addresses can receive EPUBs", () => {
  for (const host of ["crosspoint.local", "192.168.0.112", "172.16.0.1", "10.1.2.3"]) {
    assert.equal(readerOrigin("http://" + host + "/"), "http://" + host);
  }
  for (const bad of ["8.8.8.8", "192.168.0.256", "0177.0.0.1", "crosspoint.local@public.test", "192.168.0.1:8484", "https://crosspoint.local", "crosspoint.local/path"]) {
    assert.throws(() => readerOrigin(bad));
  }
});

test("mixed inline code and emphasis produce valid XML, dotted titles sync, only EPUBs reach the reader", async () => {
  const f = fixture([article, second], { folder: false });
  assert.deepEqual(await f.run(), { saved: 2, existing: 0, skipped: 0 });
  assert.deepEqual(f.progress, [article, second].flatMap((item, i) =>
    ["Preparing", "Sending", "Verifying"].map(phase => ({ phase, title: item.title, position: i + 1, total: 2 }))));
  const [name, bytes] = [...f.saved][0];
  assert.match(name, /^An article for X3~j2 - /);
  const files = unzipSync(bytes);
  const chapter = strFromU8(files["EPUB/part-1.xhtml"]);
  for (const [name, body] of Object.entries(files)) {
    if (!/\.(xhtml|xml|ncx|opf)$/.test(name)) continue;
    const xml = spawnSync("python3", ["-c", "import sys, xml.etree.ElementTree as ET; ET.fromstring(sys.stdin.buffer.read())"], { input: body });
    assert.equal(xml.status, 0, name + ": " + xml.stderr);
  }
  assert.match(chapter, /<code>a \* b<\/code> next to <em>emphasis<\/em>/);
  assert.match(chapter, /&amp; &lt;text&gt;/);
});

test("the streaming upload accepts an EPUB over 256 KiB and continues with the next article", async () => {
  const prose = "旅行 & café ☕ ".repeat(16000).trimEnd();
  const f = fixture([{ ...article, markdown: prose }, second]);
  assert.deepEqual(await f.run(), { saved: 2, existing: 0, skipped: 0 });
  const epub = [...f.saved.values()][0];
  assert.ok(epub.byteLength > 256 * 1024);
  let recovered = "";
  for (const [name, bytes] of Object.entries(unzipSync(epub))) {
    if (!name.startsWith("EPUB/part-")) continue;
    assert.ok(bytes.length < 33 * 1024);
    recovered += strFromU8(bytes).match(/<p>([^<]+)<\/p>\n<\/body>/)[1].replaceAll("&amp;", "&");
  }
  assert.equal(recovered, prose);
});

test("an article above the browser memory limit is skipped and the next item is saved", async () => {
  const f = fixture([{ ...article, markdown: "x".repeat(4 * 1024 * 1024) }, second]);
  assert.deepEqual(await f.run(), { saved: 1, existing: 0, skipped: 1 });
  assert.match(f.messages[0][0], /4 MiB/);
});

test("failed uploads skip only the affected article and existing copies keep their reading data", async () => {
  const f = fixture([article, second, { ...sample, id: "itm_old" }], { existingFiles: ["itm_old.epub"], failFirst: true });
  assert.deepEqual(await f.run(), { saved: 1, existing: 1, skipped: 1 });
  assert.ok(f.messages[0][0].includes("Upload failed"));
  assert.ok(!f.urls.some(url => url.includes("/items/itm_old")));
});

test("existing title filenames from either companion layout keep their bookmarks", async () => {
  for (const name of [sample.expected_stem, sample.expected_stem.replace(" - ", "~g2 - ")]) {
    const f = fixture([sample], { existingFiles: [name + ".epub"] });
    assert.deepEqual(await f.run(), { saved: 0, existing: 1, skipped: 0 });
    assert.ok(!f.urls.some(url => url.endsWith("/upload") || url.includes("/items/" + sample.id)));
  }
});

test("interrupted uploads are verified and only complete books become visible", async () => {
  for (const cut of ["upload", "before-rename", "after-rename"]) {
    const f = fixture([article], { cut });
    await assert.rejects(f.run(), /Disconnected/);
    assert.equal([...f.saved.keys()].filter(n => n.endsWith(".epub")).length, Number(cut === "after-rename"));
    const result = await f.run();
    assert.equal(result.saved, Number(cut !== "after-rename"));
    assert.equal(result.existing, Number(cut === "after-rename"));
    assert.equal(f.saved.size, 1);
    const [name, bytes] = [...f.saved][0];
    assert.match(name, /\.epub$/);
    assert.match(strFromU8(unzipSync(bytes)["EPUB/part-1.xhtml"]), /<em>emphasis<\/em>/);
  }
});

test("a mismatched scratch file survives retry and is never published", async () => {
  const f = fixture([article], { cut: "upload" });
  await assert.rejects(f.run());
  const [name] = f.saved.keys();
  f.saved.set(name, new Uint8Array([7, 8, 9]));
  assert.deepEqual(await f.run(), { saved: 0, existing: 0, skipped: 1 });
  assert.deepEqual(f.saved.get(name), new Uint8Array([7, 8, 9]));
  assert.ok(f.urls.every(url => !url.endsWith("/delete") && !url.endsWith("/rename")));
});

test("empty or unauthorized shelves leave no article data on the reader", async () => {
  const empty = fixture([]);
  assert.deepEqual(await empty.run(), { saved: 0, existing: 0, skipped: 0 });
  const denied = fixture([article], { apiStatus: 401 });
  await assert.rejects(denied.run(), /Matter rejected/);
  for (const f of [empty, denied]) assert.deepEqual(f.urls.filter(u => u.startsWith(reader)), [reader + "/api/status"]);
});

test("reader settings expose only the paired-host form; the extension has no content scripts or storage", async () => {
  const plugin = await readFile(new URL("../../matter.crosspoint-plugin/plugin.js", import.meta.url), "utf8");
  assert.doesNotMatch(plugin, /api\.getmatter\.com|fetchToSd|sync-tmp/i);
  const manifest = JSON.parse(await readFile(new URL("./public/manifest.json", import.meta.url)));
  assert.deepEqual(manifest.host_permissions, ["https://api.getmatter.com/*", "http://crosspoint.local/*"]);
  assert.equal(manifest.content_scripts, undefined);
  assert.equal(manifest.externally_connectable, undefined);
  assert.equal(manifest.permissions, undefined);
});
