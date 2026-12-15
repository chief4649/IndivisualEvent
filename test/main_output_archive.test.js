const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { getProcessedMatches } = require("../extract_individual_matches");

async function makeDataDir(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "main-output-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

test("main output ignores slim and rejects wrong-date or truncated originals", async (t) => {
  const dir = await makeDataDir(t);
  const [runtime, bundled, slim] = ["runtime", "bundled", "slim"].map((name) => path.join(dir, name));
  await Promise.all([runtime, bundled, slim].map((folder) => fs.mkdir(folder)));
  const dates = path.join(dir, "dates.json");
  await fs.writeFile(dates, JSON.stringify({ 8898: { startDate: "2024-02-01", endDate: "2024-02-04" } }));
  const match = (id, date) => ({
    id, eventId: "8898", matchType: "individual", categoryName: "Men Singles", gender: "men", discipline: "singles",
    competitors: [], singles: [], teams: [], gameScores: [], startDateLocal: date,
  });
  const original = match("original", "2024-02-03");
  await fs.writeFile(path.join(bundled, "8898.json"), JSON.stringify([original]));
  await fs.writeFile(path.join(slim, "8898.json"), JSON.stringify([match("slim-a", "2024-02-03"), match("slim-b", "2024-02-03")]));
  const runtimePath = path.join(runtime, "8898.json");
  await fs.writeFile(runtimePath, JSON.stringify([match("wrong-date-a", "2024-03-03"), match("wrong-date-b", "2024-03-03")]));
  t.mock.method(globalThis, "fetch", async () => { throw new Error("no network requests expected"); });
  const options = {
    source: "wtt", event: "8898", cacheDir: dir, originalWttOutput: true,
    wttArchiveDir: runtime, bundledWttArchiveDir: bundled, wttSlimArchiveDir: slim,
    wttDateIndexPath: dates, wttArchiveIndexPath: path.join(dir, "archive-index.json"),
  };
  assert.deepEqual((await getProcessedMatches(options)).normalized.map((row) => row.id), ["original"]);

  const truncated = JSON.stringify([match("partial", "2024-02-03")]).slice(0, -1);
  await fs.writeFile(runtimePath, truncated);
  assert.deepEqual((await getProcessedMatches(options)).normalized.map((row) => row.id), ["original"]);
});

test("3216 categories, rounds and main output read the full original under the production heap cap", { timeout: 15000 }, async (t) => {
  const dataDir = await makeDataDir(t);
  const child = spawn(process.execPath, ["--max-old-space-size=160", "-r", "./runtime_legacy_ittf_patch.js", "-e", `
    const http = require("node:http");
    const listen = http.Server.prototype.listen;
    http.Server.prototype.listen = function (...args) {
      this.once("listening", () => process.send(this.address().port));
      return listen.apply(this, args);
    };
    global.fetch = async () => { throw new Error("no network requests expected for 3216"); };
    require("./server");
  `], {
    cwd: path.resolve(__dirname, ".."),
    env: {
      ...process.env, DATA_DIR: dataDir, HOST: "127.0.0.1", PORT: "0", ADMIN_TOKEN: "", VIEWER_PASSWORD: "",
      SKIP_RUNTIME_ARCHIVE_SYNC: "1", AUTO_DERIVED_INDEX_DISABLED: "1", WTT_NIGHTLY_CRAWL_ENABLED: "0",
      TEAM_TRANSLATIONS_BASE_URL: "", HEAD_TO_HEAD_QUERY_WORKER_WARMUP: "0",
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
  const load = async (route, query = {}) => {
    const params = new URLSearchParams({ source: "wtt", event: "3216", ...query });
    const response = await fetch(`http://127.0.0.1:${port}/api/${route}?${params}`, { signal: AbortSignal.timeout(5000) });
    const data = await response.json();
    assert.equal(response.status, 200, data.error);
    return data;
  };
  const { categories } = await load("categories");
  assert.deepEqual(categories.map((category) => category.value), ["Men Teams", "Women Teams"]);
  assert.ok((await load("rounds", { category: "Men Teams" })).rounds.length > 0);
  const men = await load("individual-matches", { category: "Men Teams", includeMatches: "true" });
  assert.equal(men.meta.returnedMatches, 131);
  assert.ok(men.matches.every((match) => match.categoryName === "Men Teams" && match.matchType === "team"));
  assert.equal(men.matches.reduce((count, match) => count + match.singles.length, 0), 441);
  assert.ok(men.matches.some((match) => match.singles.some((single) => single.gameScores?.length > 0)));

  const full = await load("individual-matches", { category: "__all__", refreshCache: "true" });
  assert.equal(full.meta.returnedMatches, 262);
  assert.match(full.output, /▼男子団体/);
  assert.match(full.output, /▼女子団体/);
  assert.equal((await fetch(`http://127.0.0.1:${port}/api/health/live`)).status, 200);
});
