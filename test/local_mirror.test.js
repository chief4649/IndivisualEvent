"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const crypto = require("node:crypto");
const { createMirrorSource } = require("../local_mirror");
const { syncLocalSnapshot, validateBaseUrl, validateManifest } = require("../scripts/sync_local_records");

function tempDir() { return fs.mkdtempSync(path.join(os.tmpdir(), "local-mirror-test-")); }
function entry(filePath, value) {
  const bytes = Buffer.from(value);
  return { path: filePath, size: bytes.length, sha256: crypto.createHash("sha256").update(bytes).digest("hex"), bytes };
}
function dataSet(recordPath = "wtt-records/1.json", record = '{"id":1}') {
  return new Map([
    ["translations.ja.json", entry("translations.ja.json", '{"ja":true}')],
    ["rules.json", entry("rules.json", '{"rules":[]}')],
    [recordPath, entry(recordPath, record)],
  ]);
}
function manifestFor(files, snapshotId = "snapshot") {
  return { version: 1, snapshotId, generatedAt: new Date(0).toISOString(), entries: [...files.values()].map(({ path: name, size, sha256 }) => ({ path: name, size, sha256 })) };
}

async function withServer(run, initialFiles) {
  const state = { files: initialFiles, conflictOnce: false, changeOnSecondManifest: false, badHash: false, badPath: false, redirect: null, manifests: 0, downloads: [] };
  const server = http.createServer((req, res) => {
    if (req.headers.authorization !== "Bearer test-secret") { res.writeHead(401).end(); return; }
    const url = new URL(req.url, "http://localhost");
    if (url.pathname === "/api/admin/local-sync-manifest") {
      state.manifests += 1;
      if (state.redirect) { res.writeHead(302, { location: state.redirect }).end(); return; }
      const snapshotId = state.changeOnSecondManifest && state.manifests >= 2 ? "snap-b" : "snap-a";
      const data = manifestFor(state.files, snapshotId);
      if (state.badPath) data.entries.push({ path: "../private.json", size: 1, sha256: "a".repeat(64) });
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(data));
      return;
    }
    if (url.pathname === "/api/admin/local-sync-file") {
      const name = url.searchParams.get("path");
      state.downloads.push(name);
      if (state.conflictOnce) { state.conflictOnce = false; res.writeHead(409).end(); return; }
      const file = state.files.get(name);
      if (!file) { res.writeHead(404).end(); return; }
      res.writeHead(200).end(state.badHash ? Buffer.from('{"tampered":true}') : file.bytes);
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  try { await run({ state, baseUrl }); } finally { await new Promise((resolve) => server.close(resolve)); }
}

test("mirror source enforces allowlist, overrides bundled files, and skips symlinks", async (t) => {
  const root = tempDir();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const runtime = path.join(root, "runtime");
  const bundled = path.join(root, "bundled");
  fs.mkdirSync(path.join(runtime, "wtt-records"), { recursive: true });
  fs.mkdirSync(path.join(runtime, "ittf-records"), { recursive: true });
  fs.mkdirSync(path.join(bundled, "wtt-records"), { recursive: true });
  fs.writeFileSync(path.join(runtime, "rules.json"), '{"runtime":true}');
  fs.writeFileSync(path.join(bundled, "rules.json"), '{"bundled":true}');
  fs.writeFileSync(path.join(runtime, "wtt-records", "1.json"), '{"id":1}');
  fs.writeFileSync(path.join(runtime, "ittf-records", "secret.json"), '{"no":1}');
  fs.symlinkSync(path.join(runtime, "wtt-records", "1.json"), path.join(runtime, "wtt-records", "2.json"));
  fs.writeFileSync(path.join(runtime, "unrelated-secret.json"), '{"secret":true}');
  const source = createMirrorSource({ dataDir: runtime, bundledDir: bundled });
  const manifest = await source.manifest();
  assert.deepEqual(manifest.entries.map((item) => item.path), ["rules.json", "wtt-records/1.json"]);
  assert.equal(manifest.entries[0].sha256, entry("rules.json", '{"runtime":true}').sha256);
  await assert.rejects(source.openFile("../unrelated-secret.json", "a".repeat(64)), { statusCode: 400 });
  await assert.rejects(source.openFile("rules.json", "a".repeat(64)), { statusCode: 409 });
  const opened = await source.openFile("rules.json", manifest.entries[0].sha256);
  fs.renameSync(path.join(runtime, "rules.json"), path.join(runtime, "rules.previous.json"));
  fs.writeFileSync(path.join(runtime, "rules.json"), '{"replacement":true}');
  let body = "";
  for await (const chunk of opened.stream) body += chunk;
  assert.equal(body, '{"runtime":true}');

  const failingSource = createMirrorSource({
    dataDir: runtime,
    bundledDir: bundled,
    readdirImpl: async (directory, options) => {
      if (directory === path.join(runtime, "wtt-records")) throw Object.assign(new Error("injected read failure"), { code: "EIO" });
      return fs.promises.readdir(directory, options);
    },
  });
  await assert.rejects(failingSource.manifest(), { code: "EIO" });
});

test("initial sync copies verified seed, delta reuses unchanged files and omits deletions", async (t) => {
  const root = tempDir();
  const seed = path.join(root, "seed");
  const storage = path.join(root, "mirror");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const first = dataSet("wtt-records/10.json");
  for (const file of [...first.values()].filter((item) => item.path !== "wtt-records/10.json")) {
    const dest = path.join(seed, ...file.path.split("/"));
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, file.bytes);
  }
  await withServer(async ({ state, baseUrl }) => {
    let built = 0;
    const initial = await syncLocalSnapshot({ baseUrl, rootDir: storage, seedDir: seed, token: "test-secret", buildIndex: async (dir) => { built += 1; await fs.promises.writeFile(path.join(dir, "index.db"), "built"); } });
    assert.equal(initial.downloadedFiles, 1);
    assert.equal(initial.reusedFiles, 2);
    assert.equal(initial.seedMissingFiles, 1);
    assert.equal(initial.seedMissingBytes, first.get("wtt-records/10.json").size);
    assert.deepEqual(state.downloads, ["wtt-records/10.json"]);
    const snapPath = path.join(storage, initial.snapshotDir, "rules.json");
    assert.notEqual(fs.statSync(path.join(seed, "rules.json")).ino, fs.statSync(snapPath).ino);
    fs.writeFileSync(path.join(seed, "rules.json"), '{"dirty":true}');
    assert.equal(fs.readFileSync(snapPath, "utf8"), '{"rules":[]}');

    state.files = dataSet("wtt-records/2.json", '{"id":2}');
    const next = await syncLocalSnapshot({ baseUrl, rootDir: storage, token: "test-secret", buildIndex: async () => { built += 1; } });
    assert.equal(next.downloadedFiles, 1);
    assert.equal(next.reusedFiles, 2);
    assert.equal(fs.existsSync(path.join(storage, next.snapshotDir, "wtt-records", "10.json")), false);
    assert.equal(fs.readFileSync(path.join(storage, next.snapshotDir, "rules.json"), "utf8"), '{"rules":[]}');
    assert.equal(built, 2);
  }, first);
});

test("bad bytes, unsafe manifests, missing required files, and index failure never publish", async (t) => {
  const root = tempDir();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  await withServer(async ({ state, baseUrl }) => {
    const options = { baseUrl, rootDir: root, token: "test-secret", buildIndex: async () => {} };
    state.badHash = true;
    await assert.rejects(syncLocalSnapshot(options), /integrity check/);
    assert.equal(fs.existsSync(path.join(root, "current.json")), false);
    state.badHash = false;
    state.badPath = true;
    await assert.rejects(syncLocalSnapshot(options), /Invalid sync manifest/);
    state.badPath = false;
    await assert.rejects(syncLocalSnapshot({ ...options, buildIndex: async () => { throw new Error("index error"); } }), /index error/);
    assert.equal(fs.existsSync(path.join(root, "current.json")), false);
  }, dataSet());
  assert.throws(() => validateManifest({ version: 1, snapshotId: "x", entries: [] }), /Required sync file/);
});

test("remote 409 restarts the sync and concurrent sync is rejected", async (t) => {
  const root = tempDir();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  await withServer(async ({ state, baseUrl }) => {
    const options = { baseUrl, rootDir: root, token: "test-secret", buildIndex: async () => {} };
    state.conflictOnce = true;
    const result = await syncLocalSnapshot(options);
    assert.ok(result.snapshotId);
    assert.ok(state.manifests >= 3);

    let unblock;
    const gate = new Promise((resolve) => { unblock = resolve; });
    let entered;
    const started = new Promise((resolve) => { entered = resolve; });
    const running = syncLocalSnapshot({ ...options, buildIndex: async () => { entered(); await gate; } });
    await started;
    await assert.rejects(syncLocalSnapshot(options), /already running/);
    unblock();
    await running;
  }, dataSet());
});

test("a manifest change during download retries before publishing", async (t) => {
  const root = tempDir();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  await withServer(async ({ state, baseUrl }) => {
    state.changeOnSecondManifest = true;
    const result = await syncLocalSnapshot({ baseUrl, rootDir: root, token: "test-secret", buildIndex: async () => {} });
    assert.equal(result.snapshotId, "snap-b");
    assert.equal(state.manifests, 4);
  }, dataSet());
});

test("verified downloads survive an index-build failure and need no second transfer", async t => {
  const root = tempDir(); t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  await withServer(async ({state, baseUrl}) => {
    state.files = dataSet("wtt-records/99.json");
    let downloads = 0;
    const fetchImpl = (url, options) => {if (String(url).includes("/local-sync-file?")) downloads += 1; return fetch(url, options);};
    await assert.rejects(syncLocalSnapshot({baseUrl, rootDir: root, token: "test-secret", fetchImpl, buildIndex: async () => {throw new Error("index failed");}}), /index failed/);
    assert.ok(downloads > 0); downloads = 0;
    const pointer = await syncLocalSnapshot({baseUrl, rootDir: root, token: "test-secret", fetchImpl, buildIndex: async () => {}});
    assert.equal(downloads, 0); assert.equal(pointer.downloadedFiles, 0);
  });
});

test("unexpected directory errors abort the manifest instead of omitting records", async t => {
  const root = tempDir(); t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  fs.mkdirSync(path.join(root, "wtt-records"));
  const source = createMirrorSource({dataDir: root, readdirImpl: async () => {throw Object.assign(new Error("permission failure"), {code: "EACCES"});}});
  await assert.rejects(source.manifest(), {code: "EACCES"});
});

test("file streaming keeps the verified descriptor after a pathname replacement", async t => {
  const root = tempDir(); t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const file = path.join(root, "rules.json");
  const outside = path.join(root, "not-allowed.txt");
  fs.writeFileSync(file, '{"verified":true}'); fs.writeFileSync(outside, "must not be streamed");
  const source = createMirrorSource({dataDir: root});
  const manifest = await source.manifest();
  const opened = await source.openFile("rules.json", manifest.entries[0].sha256);
  fs.renameSync(file, `${file}.backup`); fs.symlinkSync(outside, file);
  let body = "";
  for await (const chunk of opened.stream) body += chunk;
  assert.equal(body, '{"verified":true}');
});

test("URL checks permit HTTPS and loopback HTTP only", () => {
  assert.equal(validateBaseUrl("https://example.test/path/").pathname, "/path");
  assert.equal(validateBaseUrl("http://127.0.0.1:3000").hostname, "127.0.0.1");
  for (const value of ["http://example.test", "https://user:pass@example.test", "https://example.test/?secret=x", "https://example.test/#x"]) {
    assert.throws(() => validateBaseUrl(value));
  }
});
