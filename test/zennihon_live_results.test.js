"use strict";

const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const { getProcessedMatches, writeZennihonArchive } = require("../extract_individual_matches");
const { buildZennihonLiveQueries, isZennihonLiveEvent, normalizeZennihonEventId } = require("../zennihon_live_results");

const index = '<title>AJ</title><a href="timetable1.shtml">Day 1</a>';
const timetable = '<a href="show.cgi?MS1101">1101</a><a href="show.cgi?MS1102">1102</a><a href="show.cgi?MD3101">3101</a>';
const resultPage = (...cards) => `<form action="show.cgi" method="post"></form>${cards.join("")}`;

function card(kind, number, { score = "3-0", winner = "Alpha", games = ["11-5", "11-7", "11-9"] } = {}) {
  return `<table class="game"><tr><td colspan="5">Singles 1回戦: <a href="show.cgi?${kind}+${kind}${number}">試合番号 ${number}</a></td></tr>
  <tr><td rowspan="2">11</td><td rowspan="2"><dl><dt><a href="show.cgi?${kind}+11">Alpha</a><dd>Club A</dl></td><th>${score}</th>
  <td rowspan="2"><dl><dt><a href="show.cgi?${kind}+22">Beta</a><dd>Club B</dl></td><td rowspan="2">22</td></tr>
  <tr><td align="center">${games.join("<br>")}</td></tr><tr><td colspan="5">勝者: ${winner}</td></tr></table>`;
}

async function makeDataDir(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "zennihon-live-test-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

test("only AJ result IDs and same-site landing URLs resolve, with archives excluded from live mode", () => {
  assert.equal(normalizeZennihonEventId("https://www.japantabletennis.com/AJ/result2026J/"), "2026J");
  assert.equal(normalizeZennihonEventId("https://example.com/AJ/result2026/"), "");
  assert.equal(normalizeZennihonEventId("../2026"), "");
  assert.equal(isZennihonLiveEvent("2025"), false);
  assert.equal(isZennihonLiveEvent("2026"), true);
  assert.equal(isZennihonLiveEvent("2026J"), true);
});

test("AJ ranges combine the timetable's first and last match per discipline", () => {
  assert.deepEqual(buildZennihonLiveQueries(["MS1101", "MS1102", "MS1901", "MD3101-MD3110", "JB7101", "WS2101-MS1901"]), [
    { kind: "MS", query: "MS1101-MS1901" },
    { kind: "MD", query: "MD3101-MD3110" },
    { kind: "JB", query: "JB7101" },
  ]);
});

test("each live output refreshes the official results and retains matches through incomplete responses", async (t) => {
  const cacheDir = await makeDataDir(t);
  const calls = [];
  let phase = 0;
  t.mock.method(globalThis, "fetch", async (value, options) => {
    const url = new URL(value);
    calls.push(url.pathname + url.search);
    assert.equal(url.origin, "https://www.japantabletennis.com");
    assert.equal(options.headers["cache-control"], "no-cache");
    if (phase === 3) return new Response(null, { status: 502 });
    const headers = { "content-type": "text/html; charset=utf-8" };
    if (url.pathname.endsWith("/result2026/")) return new Response(index, { headers });
    if (url.pathname.endsWith("/timetable1.shtml")) return new Response(timetable, { headers });
    if (url.search === "?MS1101-MS1102") {
      const first = card("MS", 1101, phase > 0 ? { score: "2-3", winner: "Beta", games: ["11-3", "11-6", "3-11", "8-11", "7-11"] } : {});
      const second = card("MS", 1102, phase < 1 ? { score: "0-0", winner: "&nbsp;", games: [] } : {});
      return new Response(resultPage(first, second), { headers });
    }
    if (url.search === "?MD3101" && phase === 2) return new Response(null, { status: 503 });
    if (url.search === "?MD3101") return new Response(resultPage(card("MD", 3101)), { headers });
    return new Response(null, { status: 404 });
  });

  const args = { source: "zennihon", event: "2026", cacheDir, zennihonLiveMode: "refresh" };
  const preflight = await getProcessedMatches({ ...args, zennihonLiveMode: "snapshot" });
  assert.equal(preflight.normalized.length, 0);
  assert.equal(calls.length, 0, "prefilling controls never requests the official site");

  const [first, concurrent] = await Promise.all([getProcessedMatches(args), getProcessedMatches(args)]);
  assert.deepEqual(first.normalized.map((match) => match.documentCode).sort(), ["MD+MD3101", "MS+MS1101"]);
  assert.equal(concurrent.normalized.length, 2);
  assert.equal(calls.length, 4, "concurrent output requests share one refresh");
  assert.equal(first.zennihonLive.status, "updated");

  phase = 1;
  const next = await getProcessedMatches(args);
  assert.equal(calls.length, 8, "a later click checks the source again without waiting for a cache TTL");
  assert.equal(next.normalized.length, 3);
  assert.equal(next.normalized.find((match) => match.documentCode === "MS+MS1101").overallScore, "2-3");

  phase = 2;
  const partial = await getProcessedMatches(args);
  assert.equal(partial.zennihonLive.status, "partial");
  assert.equal(partial.zennihonLive.lastCompleteAt, next.zennihonLive.lastCompleteAt);
  assert.equal(partial.normalized.length, 3, "the previously saved doubles result survives an upstream error");

  phase = 3;
  const stale = await getProcessedMatches(args);
  assert.equal(stale.zennihonLive.status, "stale");
  assert.deepEqual(stale.normalized, partial.normalized, "a failed source fetch does not erase any results");
});

test("a not-yet-published live event does not modify the archived fiscal year", async (t) => {
  const dir = await makeDataDir(t);
  const archivePath = path.join(dir, "2025.json");
  const archive = '[{"eventId":"2025","documentCode":"MS+MS1101","overallScore":"3-1"}]';
  await fs.writeFile(archivePath, archive);
  let requests = 0;
  t.mock.method(globalThis, "fetch", async () => {
    requests += 1;
    return new Response(null, { status: 404 });
  });

  const past = await getProcessedMatches({
    source: "zennihon", event: "2025", cacheDir: dir, zennihonArchiveDir: dir, refreshCache: true,
  });
  assert.equal(past.normalized[0].overallScore, "3-1");
  assert.equal(requests, 0);

  const live = await getProcessedMatches({ source: "zennihon", event: "2026", cacheDir: dir, zennihonLiveMode: "refresh" });
  assert.equal(live.zennihonLive.status, "unpublished");
  assert.equal(live.normalized.length, 0);
  assert.equal(requests, 1);
  assert.equal(await fs.readFile(archivePath, "utf8"), archive);
});

test("archive exports create missing years without replacing saved historical results", async (t) => {
  const dir = await makeDataDir(t);
  const archivePath = path.join(dir, "2025.json");
  const original = '[{"overallScore":"3-1"}]\n';
  const replacement = [{ overallScore: "3-0" }];
  await fs.writeFile(archivePath, original);

  writeZennihonArchive(dir, "2025", replacement);
  assert.equal(await fs.readFile(archivePath, "utf8"), original);
  writeZennihonArchive(dir, "2024", replacement);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(dir, "2024.json"), "utf8")), replacement);
});

test("startup fills missing All Japan archives but does not replace an older saved file", async (t) => {
  const root = await makeDataDir(t);
  const dataDir = path.join(root, "data");
  const archiveDir = path.join(dataDir, "zennihon-records");
  const bundledDir = path.join(root, "zennihon-records");
  await fs.mkdir(archiveDir, { recursive: true });
  await fs.mkdir(bundledDir);
  const archivePath = path.join(archiveDir, "2025.json");
  await fs.writeFile(archivePath, '[{"overallScore":"3-1"}]\n');
  await fs.utimes(archivePath, new Date(0), new Date(0));
  await fs.writeFile(path.join(bundledDir, "2025.json"), "[]\n");
  await fs.writeFile(path.join(bundledDir, "2024.json"), '[{"overallScore":"3-2"}]\n');

  const server = await fs.readFile(path.join(__dirname, "../server.js"), "utf8");
  const startup = server.slice(server.indexOf("function ensureDir("), server.indexOf("\nfunction validateTranslationsPayload("));
  const otherDir = path.join(root, "unused");
  vm.runInNewContext(`${startup}\nensureRuntimeFiles();`, {
    fs: require("node:fs"), path, __dirname: root, SKIP_RUNTIME_ARCHIVE_SYNC: false,
    DATA_DIR: dataDir, CACHE_DIR: otherDir, PLAYER_RECORDS_INDEX_DIR: otherDir,
    ZENNIHON_ARCHIVE_DIR: archiveDir, WTT_ARCHIVE_DIR: otherDir, ITTF_ARCHIVE_DIR: otherDir,
    TRANSLATIONS_PATH: otherDir, DEFAULT_TRANSLATIONS_PATH: null, RULES_PATH: otherDir, DEFAULT_RULES_PATH: null,
    WTT_DATE_INDEX_PATH: otherDir, WTT_SEARCH_INDEX_PATH: otherDir, EVENT_NAMES_PATH: otherDir,
    WTT_ARCHIVE_INDEX_PATH: otherDir, ITTF_EVENT_INDEX_PATH: otherDir,
  });
  assert.equal(await fs.readFile(archivePath, "utf8"), '[{"overallScore":"3-1"}]\n');
  assert.equal(await fs.readFile(path.join(archiveDir, "2024.json"), "utf8"), '[{"overallScore":"3-2"}]\n');
});

test("individual-matches API checks live results on output, not on category or round reads", async (t) => {
  const dataDir = await makeDataDir(t);
  const child = spawn(process.execPath, ["-e", `
    const http = require("node:http");
    const listen = http.Server.prototype.listen;
    http.Server.prototype.listen = function (...args) {
      this.once("listening", () => process.send(this.address().port));
      return listen.apply(this, args);
    };
    let reads = 0;
    global.fetch = async (value) => {
      const { pathname, search } = new URL(value);
      const headers = { "content-type": "text/html; charset=utf-8" };
      if (pathname.endsWith("/result2026/")) return new Response(${JSON.stringify(index)}, { headers });
      if (pathname.endsWith("/timetable1.shtml")) return new Response(${JSON.stringify(timetable)}, { headers });
      if (search === "?MS1101-MS1102") {
        reads += 1;
        return new Response(reads === 1 ? ${JSON.stringify(resultPage(card("MS", 1101)))}
          : ${JSON.stringify(resultPage(card("MS", 1101), card("MS", 1102)))}, { headers });
      }
      if (search === "?MD3101") return new Response(${JSON.stringify(resultPage(card("MD", 3101)))}, { headers });
      throw new Error("unexpected official URL");
    };
    require("./server");
  `], {
    cwd: path.resolve(__dirname, ".."),
    env: {
      ...process.env, DATA_DIR: dataDir, HOST: "127.0.0.1", PORT: "0", ADMIN_TOKEN: "", VIEWER_PASSWORD: "",
      SKIP_RUNTIME_ARCHIVE_SYNC: "1", AUTO_DERIVED_INDEX_DISABLED: "1", WTT_NIGHTLY_CRAWL_ENABLED: "0",
      TEAM_TRANSLATIONS_BASE_URL: "",
    },
    stdio: ["ignore", "ignore", "inherit", "ipc"],
  });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const stopped = once(child, "exit");
      child.kill();
      await stopped;
    }
  });
  const [port] = await once(child, "message", { signal: AbortSignal.timeout(5000) });
  const load = async (route) => {
    const result = await fetch(`http://127.0.0.1:${port}/api/${route}?source=zennihon&event=2026`);
    assert.equal(result.status, 200);
    return result.json();
  };
  assert.deepEqual((await load("categories")).categories, []);
  assert.deepEqual((await load("rounds")).rounds, []);
  const first = await load("individual-matches");
  assert.equal(first.meta.returnedMatches, 2, "preflight reads did not advance the official results");
  assert.equal(first.meta.zennihonLive.status, "updated");
  assert.ok((await load("categories")).categories.length > 0);
  assert.equal((await load("individual-matches")).meta.returnedMatches, 3, "ordinary result caching does not mask new live matches");
});
