#!/usr/bin/env node
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const http = require("node:http");

const DEFAULT_LOCAL_ROOT = path.join(__dirname, "data", "local-search");

function readCurrentSnapshot(rootDir = DEFAULT_LOCAL_ROOT) {
  const pointerPath = path.join(rootDir, "current.json");
  if (!fs.existsSync(pointerPath)) return null;
  const pointer = JSON.parse(fs.readFileSync(pointerPath, "utf8"));
  const relative = pointer.snapshotDir;
  if (typeof relative !== "string" || !/^snapshots\/[A-Za-z0-9_-]+$/.test(relative)) {
    throw new Error("ローカル同期情報が不正です。再同期してください。");
  }
  const snapshotsRoot = fs.realpathSync(path.join(rootDir, "snapshots"));
  const snapshotPath = fs.realpathSync(path.join(rootDir, relative));
  if (!snapshotPath.startsWith(`${snapshotsRoot}${path.sep}`)) {
    throw new Error("ローカル同期先が専用フォルダーの外を指しています。");
  }
  return { ...pointer, snapshotPath };
}

function createLocalServer({ rootDir = process.env.LOCAL_SEARCH_DIR || DEFAULT_LOCAL_ROOT, createSearch } = {}) {
  let search = null;
  let activeSnapshot = "";
  const openSearch = createSearch || (directory => require("./local_search_engine").createLocalSearch(directory));
  const json = (response, code, value) => {
    response.writeHead(code, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
    response.end(JSON.stringify(value));
  };
  const server = http.createServer((request, response) => {
    const host = request.headers.host || "";
    if (!/^(?:127\.0\.0\.1|localhost):\d+$/.test(host)) {
      json(response, 403, { error: "ローカル接続専用です。" });
      return;
    }
    if (request.headers.origin && ![`http://${host}`].includes(request.headers.origin)) {
      json(response, 403, { error: "別サイトからのアクセスは許可されていません。" });
      return;
    }
    if (request.method !== "GET") { json(response, 405, { error: "読み取り専用です。" }); return; }
    if ((request.url || "").length > 5000) { json(response, 414, {error: "検索条件が長すぎます。"}); return; }
    const url = new URL(request.url, `http://${host}`);
    if (url.pathname === "/" || url.pathname === "/local.html") {
      response.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      fs.createReadStream(path.join(__dirname, "public", "local.html")).pipe(response);
      return;
    }
    try {
      const snapshot = readCurrentSnapshot(rootDir);
      if (snapshot && snapshot.snapshotPath !== activeSnapshot) {
        const next = openSearch(snapshot.snapshotPath);
        search?.close();
        search = next;
        activeSnapshot = snapshot.snapshotPath;
      } else if (!snapshot && search) {
        search.close(); search = null; activeSnapshot = "";
      }
      if (url.pathname === "/api/local/status") {
        json(response, 200, {
          environment: "local", production: false, synced: Boolean(snapshot),
          syncedAt: snapshot?.syncedAt || null, sourceUrl: snapshot?.sourceUrl || null,
          snapshotId: snapshot?.snapshotId || null, fileCount: snapshot?.fileCount || 0,
          index: search?.status() || null,
        });
        return;
      }
      if (!url.pathname.startsWith("/api/local/")) { json(response, 404, {error: "Not found"}); return; }
      if (!search) { json(response, 409, {error: "本番データはまだ同期されていません。同期後に検索できます。"}); return; }
      const query = url.searchParams.get("q") || "";
      if (url.pathname === "/api/local/players") {
        json(response, 200, { results: search.searchPlayers(query, 20, url.searchParams.get("source") || "wtt") });
      } else if (url.pathname === "/api/local/events") {
        json(response, 200, { events: search.searchEvents(query, 30) });
      } else if (url.pathname === "/api/local/query") {
        const options = Object.fromEntries(url.searchParams);
        options.limit = Math.min(5000, Math.max(1, Number(options.limit) || 2000));
        const started = performance.now();
        const result = search.query(options);
        json(response, 200, { ...result, environment: "local", syncedAt: snapshot.syncedAt, elapsedMs: Math.round(performance.now() - started) });
      } else {
        json(response, 404, {error: "Not found"});
      }
    } catch (error) {
      json(response, error.statusCode || 400, { error: error.message || "ローカル検索に失敗しました。", candidates: error.candidates });
    }
  });
  server.on("close", () => search?.close());
  return server;
}

if (require.main === module) {
  const port = Number(process.env.LOCAL_SEARCH_PORT || 3210);
  createLocalServer().listen(port, "127.0.0.1", () => {
    console.log(`ローカル検索・本番ではありません: http://127.0.0.1:${port}`);
  });
}

module.exports = { DEFAULT_LOCAL_ROOT, readCurrentSnapshot, createLocalServer };
