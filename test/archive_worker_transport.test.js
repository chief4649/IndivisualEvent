"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const crypto = require("node:crypto");
const { promisify } = require("node:util");
const execFile = promisify(require("node:child_process").execFile);
const { initializeArchiveRoot, listArchiveFiles, createArchiveWorkerTransport } = require("../archive_worker_transport");
const { ZENNIHON_INDEX_FILE } = require("../zennihon_search");

async function fixture(t) {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "archive-worker-"));
  t.after(() => fs.rm(dataDir, { recursive: true, force: true }));
  await fs.writeFile(path.join(dataDir, "wtt-archive-index.json"), "old-index");
  await fs.mkdir(path.join(dataDir, "wtt-records"));
  await fs.writeFile(path.join(dataDir, "wtt-records", "3216.json"), "keep-original");
  const root = await initializeArchiveRoot(dataDir);
  const token = "t".repeat(48);
  const server = http.createServer(createArchiveWorkerTransport({ dataDir, root, token, commit: "deploy-1", getState: async () => ({ ready: true }), report: async (body) => body, isBusy: () => false }));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const request = (method, route, body, auth = true) => new Promise((resolve, reject) => {
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const req = http.request({ host: "127.0.0.1", port: server.address().port, method, path: route, headers: { ...(auth ? { authorization: `Bearer ${token}`, "x-archive-worker-commit": "deploy-1" } : {}), ...(payload ? { "content-length": payload.length } : {}) } }, (res) => {
      const chunks = []; res.on("data", (chunk) => chunks.push(chunk)); res.on("end", () => resolve({ status: res.statusCode, body: Buffer.concat(chunks) }));
    });
    req.on("error", reject); if (payload) req.write(payload); req.end();
  });
  request.upload = (route, bytes) => new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port: server.address().port, method: "PUT", path: route, headers: { authorization: `Bearer ${token}`, "x-archive-worker-commit": "deploy-1", "content-length": bytes.length } }, (res) => { res.resume(); res.on("end", () => resolve(res.statusCode)); });
    req.on("error", reject); req.end(bytes);
  });
  return { dataDir, root, request, port: server.address().port, token };
}

test("authenticates every route and rejects unsafe names", async (t) => {
  const { request } = await fixture(t);
  assert.equal((await request("GET", "/state", undefined, false)).status, 401);
  assert.equal((await request("GET", "/manifest")).status, 200);
  assert.equal((await request("GET", "/file?name=..%2Fsecret&stamp=x")).status, 400);
  assert.equal((await request("GET", "/file?name=rules.json&stamp=x")).status, 404);
});

test("incomplete/stale publication does not replace current; successful publish switches atomically", async (t) => {
  const { dataDir, root, request } = await fixture(t);
  const starting = await listArchiveFiles(root, dataDir);
  const content = Buffer.from("new-index");
  const entry = { name: "wtt-archive-index.json", size: content.length, mtimeMs: starting.files.find((f) => f.name === "wtt-archive-index.json").mtimeMs, sha256: crypto.createHash("sha256").update(content).digest("hex") };
  const staged = await request("POST", "/stage", { revision: starting.revision, files: [entry], remove: [] });
  const id = JSON.parse(staged.body).id;
  assert.equal((await request("POST", "/commit", { id })).status, 409);
  assert.equal(await fs.readFile(path.join(root, entry.name), "utf8"), "old-index");
  assert.equal(await request.upload(`/stage/file?id=${id}&name=${entry.name}`, content), 200);
  // Stale source generation is detected before any switch.
  await fs.writeFile(path.join(dataDir, "wtt-date-index.json"), "advance");
  assert.equal((await request("POST", "/commit", { id })).status, 409);
  assert.equal(await fs.readFile(path.join(root, entry.name), "utf8"), "old-index");
});

test("uploaded file becomes visible only after commit", async (t) => {
  const { dataDir, root, request } = await fixture(t);
  const before = await listArchiveFiles(root, dataDir);
  const content = Buffer.from("published-index");
  const entry = { name: "wtt-archive-index.json", size: content.length, mtimeMs: Math.trunc(before.files[0].mtimeMs) + 5000, sha256: crypto.createHash("sha256").update(content).digest("hex") };
  const stageRes = await request("POST", "/stage", { revision: before.revision, files: [entry], remove: [] });
  const id = JSON.parse(stageRes.body).id;
  assert.equal(await fs.readFile(path.join(root, entry.name), "utf8"), "old-index");
  const result = await request.upload(`/stage/file?id=${id}&name=${encodeURIComponent(entry.name)}`, content);
  assert.equal(result, 200);
  assert.equal((await request("POST", "/commit", { id })).status, 200);
  assert.equal(await fs.readFile(path.join(root, entry.name), "utf8"), "published-index");
  assert.equal(await fs.readFile(path.join(root, "wtt-records", "3216.json"), "utf8"), "keep-original");
  assert.equal(Math.trunc((await fs.stat(path.join(root, entry.name))).mtimeMs), entry.mtimeMs);
  assert.equal(await fs.readFile(path.join(dataDir, entry.name), "utf8"), "old-index");
});

test("All Japan archives and live snapshots are read-only worker inputs and survive publication", async (t) => {
  const { dataDir, root, request } = await fixture(t);
  const archive = "zennihon-records/2025.json";
  const live = ".cache/zennihon-live-2026.json";
  for (const [name, content] of [[archive, "archive"], [live, "live"]]) {
    await fs.mkdir(path.dirname(path.join(dataDir, name)), { recursive: true });
    await fs.writeFile(path.join(dataDir, name), content);
  }
  const before = await listArchiveFiles(root, dataDir);
  function entry(name, contents) {
    const bytes = Buffer.from(contents);
    return { name, size: bytes.length, mtimeMs: Date.now(), sha256: crypto.createHash("sha256").update(bytes).digest("hex") };
  }
  for (const [name, content] of [[archive, "archive"], [live, "live"]]) {
    const file = before.files.find((f) => f.name === name);
    const download = await request("GET", `/file?name=${encodeURIComponent(name)}&stamp=${encodeURIComponent(file.stamp)}`);
    assert.equal(download.status, 200);
    assert.equal(download.body.toString(), content);
    assert.equal((await request("POST", "/stage", { revision: before.revision, files: [entry(name, "replace")], remove: [] })).status, 400);
    assert.equal((await request("POST", "/stage", { revision: before.revision, files: [], remove: [name] })).status, 400);
  }
  const index = entry(ZENNIHON_INDEX_FILE, "new-index");
  const stage = await request("POST", "/stage", { revision: before.revision, files: [index], remove: [] });
  assert.equal(stage.status, 200);
  const { id } = JSON.parse(stage.body);
  assert.equal(await request.upload(`/stage/file?id=${id}&name=${encodeURIComponent(index.name)}`, Buffer.from("new-index")), 200);
  assert.equal((await request("POST", "/commit", { id })).status, 200);
  assert.equal(await fs.readFile(path.join(root, index.name), "utf8"), "new-index");
  assert.equal(await fs.readFile(path.join(root, live), "utf8"), "live");
  assert.equal(await fs.readFile(path.join(dataDir, archive), "utf8"), "archive");
  assert.ok((await listArchiveFiles(root, dataDir)).files.some((f) => f.name === archive));
});

test("a separate worker mirrors config, preserves originals and publishes changed and retired indexes", async (t) => {
  const { dataDir, root, port, token } = await fixture(t);
  const workerDir = await fs.mkdtemp(path.join(os.tmpdir(), "archive-worker-disk-"));
  t.after(() => fs.rm(workerDir, { recursive: true, force: true }));
  await fs.writeFile(path.join(dataDir, "rules.json"), "original-rules");
  await fs.mkdir(path.join(dataDir, "player-records-index"));
  await fs.writeFile(path.join(dataDir, "player-records-index", "obsolete.json"), "obsolete");
  const delta = "player-records-index/head-to-head-delta";
  for (const [name, contents] of [["pairs/3216", "old-pair"], ["pairs/2222", "unchanged"], ["player-record-shards/TTE3210", "player"]]) {
    const dir = path.join(dataDir, delta, name);
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, "first.jsonl"), contents);
  }
  await execFile(process.execPath, ["-e", `
    const fs = require("node:fs/promises");
    const path = require("node:path");
    const assert = require("node:assert/strict");
    const { restoreSnapshot, publishChanges } = require("./archive_worker");
    (async () => {
      const root = path.join(process.env.DATA_DIR, ".record-worker", "current");
      await fs.mkdir(root, { recursive: true });
      const state = { tokens: {} };
      assert.equal((await restoreSnapshot(state)).downloaded, 4);
      const baseline = await restoreSnapshot(state);
      assert.equal(baseline.downloaded, 0);
      assert.equal(baseline.shards.dirs.size, 3);
      assert.equal(await fs.readFile(path.join(root, "rules.json"), "utf8"), "original-rules");
      const delta = path.join(root, "player-records-index/head-to-head-delta");
      const replace = path.join(delta, "pairs/3216");
      const unchanged = path.join(delta, "pairs/2222");
      const unchangedInode = (await fs.stat(unchanged)).ino;
      assert.equal(await fs.readFile(path.join(replace, "first.jsonl"), "utf8"), "old-pair");
      await fs.mkdir(replace + ".next");
      await fs.writeFile(path.join(replace + ".next", "second.jsonl"), "new-pair");
      await fs.rm(replace, { recursive: true });
      await fs.rename(replace + ".next", replace);
      const index = path.join(root, "wtt-archive-index.json");
      const mtime = (await fs.stat(index)).mtimeMs / 1000;
      await fs.writeFile(index + ".next", "new-index");
      await fs.utimes(index + ".next", mtime, mtime);
      await fs.rename(index + ".next", index);
      await fs.unlink(path.join(root, "player-records-index", "obsolete.json"));
      await fs.unlink(path.join(root, "wtt-records", "3216.json"));
      assert.equal(await publishChanges(baseline, state), 3);
      await restoreSnapshot(state);
      assert.equal((await fs.stat(unchanged)).ino, unchangedInode);
    })().catch((error) => { console.error(error); process.exitCode = 1; });
  `], { cwd: path.join(__dirname, ".."), env: {
    ...process.env, DATA_DIR: workerDir, RENDER_GIT_COMMIT: "deploy-1",
    ARCHIVE_WORKER_HOST: "127.0.0.1", ARCHIVE_WORKER_PORT: String(port), ARCHIVE_WORKER_TOKEN: token,
  }, timeout: 15_000 });
  assert.equal(await fs.readFile(path.join(root, "wtt-archive-index.json"), "utf8"), "new-index");
  await assert.rejects(fs.stat(path.join(root, "player-records-index", "obsolete.json")), { code: "ENOENT" });
  assert.equal(await fs.readFile(path.join(root, "wtt-records", "3216.json"), "utf8"), "keep-original");
  assert.equal(await fs.readFile(path.join(dataDir, "rules.json"), "utf8"), "original-rules");
  assert.equal(await fs.readFile(path.join(root, delta, "pairs/3216/second.jsonl"), "utf8"), "new-pair");
  await assert.rejects(fs.stat(path.join(root, delta, "pairs/3216/first.jsonl")), { code: "ENOENT" });
  assert.equal(await fs.readFile(path.join(root, delta, "pairs/2222/first.jsonl"), "utf8"), "unchanged");
  assert.equal(await fs.readFile(path.join(root, delta, "player-record-shards/TTE3210/first.jsonl"), "utf8"), "player");
});
