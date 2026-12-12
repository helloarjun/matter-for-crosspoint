const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const source = fs.readFileSync(path.join(__dirname, "../matter.crosspoint-plugin/plugin.js"), "utf8");

function fixture({ status = 200, writeFails = false, existingServer = null } = {}) {
  const elements = new Map();
  const byTag = new Map();
  const writes = [];
  const requests = [];
  const fetched = [];
  const document = {
    createElement(tag) {
      const el = {
        value: "", disabled: false, textContent: "", append() {}, appendChild() {}, setAttribute() {},
        addEventListener(name, handler) { this[name] = handler; }
      };
      elements.set(tag, el);
      if (!byTag.has(tag)) byTag.set(tag, []);
      byTag.get(tag).push(el);
      return el;
    }
  };
  const api = {
    dir: "/plugins/matter",
    async relay(...args) {
      requests.push(args);
      return { status, body: JSON.stringify({ service: "matter-crosspoint" }) };
    },
    async writeFile(file, encoded) {
      if (writeFails) throw new Error("SD card");
      writes.push([file, JSON.parse(atob(encoded))]);
    }
  };
  const fetchFn = async (url) => {
    fetched.push(url);
    return existingServer ? { ok: true, async json() { return { server: existingServer }; } } : { ok: false };
  };
  const CrossPoint = {registerPlugin(render) { render({append() {}}, api); }};
  vm.runInNewContext(source, { document, CrossPoint, confirm: () => true, btoa, fetch: fetchFn, encodeURIComponent });
  return {
    elements, byTag, writes, requests, fetched,
    submit(code) {
      elements.get("input").value = code;
      return elements.get("form").submit({preventDefault() {}});
    }
  };
}
const key = "k".repeat(43);
const address = "https://192.168.1.9:8484";
test("pairing checks the companion before saving the separate LAN key", async () => {
  const f = fixture();
  await f.submit(address + "#" + key);
  assert.equal(f.requests.length, 1);
  assert.equal(f.requests[0][1], address + "/pair");
  assert.equal(f.requests[0][2].Authorization, "Bearer " + key);
  assert.deepEqual(f.writes, [
    ["/plugins/matter/config.json", {server: address, reader_key: key}],
    ["/plugins/matter/server.json", {server: address}]
  ]);
  assert.equal(f.elements.get("input").value, "");
  assert.equal(f.byTag.get("p")[0].textContent, "Paired with " + address);
  assert.match(f.elements.get("p").textContent, /Paired/);
});
test("web card shows paired host from non-secret server.json without reading config.json", async () => {
  const server = "https://matter-x3-321.reader.workers.dev";
  const f = fixture({ existingServer: server });
  await new Promise(r => setImmediate(r));
  assert.deepEqual(f.fetched, ["/download?path=%2Fplugins%2Fmatter%2Fserver.json"]);
  assert.equal(f.byTag.get("p")[0].textContent, "Paired with " + server);
});
test("invalid or public addresses and Matter tokens never leave the web form", async () => {
  for (const value of ["mat_fixture", "http://192.168.1.9:8484#"+key, "https://example.com:8484#"+key,
    "https://203.0.113.1:8484#"+key, "https://010.0.0.1:8484#"+key,
    "https://192.168.123.400:8484#"+key, "https://192.168.1.1:8484#short"]) {
    const f = fixture(); await f.submit(value);
    assert.equal(f.requests.length, 0);
    assert.equal(f.writes.length, 0);
  }
});
test("pairing can be retried after a rejected key or SD write error", async () => {
  for (const options of [{status:401}, {writeFails:true}]) {
    const f = fixture(options); await f.submit(address + "#" + key);
    assert.equal(f.writes.length, 0);
    assert.equal(f.elements.get("button").disabled, false);
    assert.match(f.elements.get("p").textContent, /Could not/);
  }
});
test("a hosted pairing uses the public Worker origin and keeps the Matter token off the SD card", async () => {
  const server = "https://matter-x3-321.reader.workers.dev";
  const f = fixture(); await f.submit(server + "#" + key);
  assert.deepEqual(f.writes, [
    ["/plugins/matter/config.json", {server, reader_key:key}],
    ["/plugins/matter/server.json", {server}]
  ]);
  const custom = "https://matter.example.com";
  const cf = fixture(); await cf.submit(custom + "#" + key);
  assert.deepEqual(cf.writes, [
    ["/plugins/matter/config.json", {server: custom, reader_key:key}],
    ["/plugins/matter/server.json", {server: custom}]
  ]);
  for (const url of [server + ".example.org", server + ":8484", server + "/subpath", "https://example.org@" + server.slice(8)]) {
    const invalid = fixture(); await invalid.submit(url + "#" + key); assert.equal(invalid.requests.length, 0);
  }
});

test("disconnect clears the key and the paired address without reading credentials", async () => {
  const f = fixture({existingServer: address});
  await new Promise(resolve => setImmediate(resolve));
  const disconnect = f.byTag.get("button")[0];
  assert.equal(disconnect.hidden, false);
  await disconnect.click();
  assert.deepEqual(f.writes, [["/plugins/matter/config.json", {}], ["/plugins/matter/server.json", {}]]);
  assert.equal(disconnect.hidden, true);
  assert.equal(f.requests.length, 0);
  assert.equal(f.fetched.length, 1);
});

test("distinguish an invalid host token from a disconnected host", async () => {
  for (const [status, expected] of [[403, /token/], [502, /internet/], [429, /minute/]]) {
    const f = fixture({status});
    await f.submit(address + "#" + key);
    assert.match(f.elements.get("p").textContent, expected);
    assert.equal(f.writes.length, 0);
  }
});
