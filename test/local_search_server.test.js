"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const {createLocalServer, readCurrentSnapshot} = require("../local_search_server");
const {parseOptions} = require("../scripts/search_local_records");

test("local server labels itself clearly and refuses unsynced searches", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "local-ui-"));
  const server = createLocalServer({rootDir: root});
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); fs.rmSync(root, {recursive: true, force: true}); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const page = await (await fetch(base)).text();
  assert.match(page, /<title>【ローカル】/);
  assert.match(page, /ローカル検索・本番ではありません/);
  assert.match(page, /本番データ最終同期/);
  assert.match(page, /最終同期から24時間以上/);
  const status = await (await fetch(`${base}/api/local/status`)).json();
  assert.equal(status.environment, "local");
  assert.equal(status.production, false);
  assert.equal(status.synced, false);
  assert.equal((await fetch(`${base}/api/local/query?player=TEST`)).status, 409);
  assert.equal((await fetch(`${base}/api/local/status`, {headers: {origin: "https://example.com"}})).status, 403);
  const hostileHostStatus = await new Promise((resolve, reject) => {
    http.get(`${base}/api/local/status`, {headers: {host: "evil.example:1234"}}, response => {
      response.resume(); resolve(response.statusCode);
    }).on("error", reject);
  });
  assert.equal(hostileHostStatus, 403);
  assert.equal((await fetch(`${base}/api/local/query`, {method: "POST"})).status, 405);
  assert.equal((await fetch(`${base}/api/admin/storage-status`)).status, 404);
});

test("local server switches snapshots without modifying or merging their databases", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "local-publish-"));
  const closed = [];
  for (const name of ["one", "two"]) fs.mkdirSync(path.join(root, "snapshots", name), {recursive: true});
  const publish = name => fs.writeFileSync(path.join(root, "current.json"), JSON.stringify({snapshotId: name, snapshotDir: `snapshots/${name}`, syncedAt: "2026-12-10T01:00:00Z", fileCount: 10}));
  publish("one");
  const server = createLocalServer({rootDir: root, createSearch: directory => ({
    status: () => ({matches: 5}),
    searchPlayers: () => [{name: "TEST"}], searchEvents: () => [],
    query: options => ({output: path.basename(directory), totalMatches: options.limit, warnings: []}),
    close: () => closed.push(path.basename(directory)),
  })});
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); fs.rmSync(root, {recursive: true, force: true}); });
  const base = `http://127.0.0.1:${server.address().port}`;
  assert.equal((await (await fetch(`${base}/api/local/query?limit=999999`)).json()).output, "one");
  publish("two");
  const result = await (await fetch(`${base}/api/local/query?limit=999999`)).json();
  assert.equal(result.output, "two"); assert.equal(result.totalMatches, 5000);
  assert.deepEqual(closed, ["one"]);
  assert.equal(result.environment, "local");
});

test("snapshot pointer refuses traversal and symlink escape", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "local-path-"));
  const other = fs.mkdtempSync(path.join(os.tmpdir(), "local-other-"));
  t.after(() => {fs.rmSync(root, {recursive: true, force: true}); fs.rmSync(other, {recursive: true, force: true});});
  fs.mkdirSync(path.join(root, "snapshots"));
  fs.writeFileSync(path.join(root, "current.json"), JSON.stringify({snapshotDir: "../elsewhere"}));
  assert.throws(() => readCurrentSnapshot(root), /不正/);
  fs.symlinkSync(other, path.join(root, "snapshots", "escape"));
  fs.writeFileSync(path.join(root, "current.json"), JSON.stringify({snapshotDir: "snapshots/escape"}));
  assert.throws(() => readCurrentSnapshot(root), /外/);
});

test("Codex CLI accepts explicit local search conditions and rejects unknown flags", () => {
  assert.deepEqual(parseOptions(["query", "--player", "松島輝空", "--from", "2026-01-01"]), {command: "query", options: {player: "松島輝空", from: "2026-01-01"}});
  assert.throws(() => parseOptions(["--token", "secret"]), /不正/);
  assert.throws(() => parseOptions(["--player"]), /不正/);
});
