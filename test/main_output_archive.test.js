const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const fsSync = require("node:fs");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { buildWttOutputArchiveProof, getProcessedMatches, getWttOriginalDataRevision, renderOutput } = require("../extract_individual_matches");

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
  const load = () => getProcessedMatches({ ...options, verifiedSlimOutput: "formatted" });
  assert.deepEqual((await load()).normalized.map((row) => row.id), ["original"]);

  const truncated = JSON.stringify([match("partial", "2024-02-03")]).slice(0, -1);
  await fs.writeFile(runtimePath, truncated);
  assert.deepEqual((await load()).normalized.map((row) => row.id), ["original"]);
});

test("only a verified slim snapshot can replace the original, including all team sub-matches", async (t) => {
  const dir = await makeDataDir(t);
  const event = "8897";
  const archive = path.join(dir, "archive");
  const slim = path.join(dir, "slim");
  await Promise.all([fs.mkdir(archive), fs.mkdir(slim)]);
  const originalPath = path.join(archive, `${event}.json`);
  const slimPath = path.join(slim, `${event}.json`);
  const dates = path.join(dir, "dates.json");
  await fs.writeFile(dates, JSON.stringify({ [event]: { startDate: "2024-02-01", endDate: "2024-02-04" } }));
  const single = (order, players, gameScores) => ({
    order, roundKey: "final", discipline: "singles", overallScore: "3-0", gameScores,
    competitors: [{ name: players[0], org: "JPN", irm: null }, { name: players[1], org: "FRA", irm: null }],
  });
  const match = {
    id: "original", eventId: event, matchType: "team", subEventType: "Men Teams", categoryName: "Men Teams",
    gender: "men", discipline: "teams", roundLabel: "Final", roundKey: "final", description: "Men's Teams - Final",
    venue: "Final Arena", table: "Court Two", startDateLocal: "2024-02-03",
    searchDateTokens: ["fixture-20240203"], overallScore: "3-0",
    teams: [{ name: "Japan", org: "JPN" }, { name: "France", org: "FRA" }], competitors: [], gameScores: [],
    singles: [
      single(1, ["TEST A", "TEST D"], ["11-5", "11-6", "11-7"]),
      single(2, ["TEST B", "TEST E"], ["11-8", "11-9", "11-4"]),
      single(3, ["TEST C", "TEST F"], ["11-4", "11-6", "11-7"]),
    ],
  };
  const { venue, table, searchDateTokens, ...compact } = structuredClone(match);
  compact.venue = "Wrong Venue";
  for (const single of compact.singles) {
    for (const competitor of single.competitors) delete competitor.irm;
  }
  const save = (file, row) => fs.writeFile(file, JSON.stringify([row]));
  await Promise.all([save(originalPath, match), save(slimPath, compact)]);
  t.mock.method(globalThis, "fetch", async () => { throw new Error("no network requests expected"); });
  let originalReads = 0;
  const createReadStream = fsSync.createReadStream;
  t.mock.method(fsSync, "createReadStream", (file, ...args) => {
    if (file === originalPath) originalReads += 1;
    return createReadStream(file, ...args);
  });

  const options = {
    source: "wtt", event, cacheDir: dir, originalWttOutput: true, ja: true,
    wttArchiveDir: archive, wttSlimArchiveDir: slim, wttDateIndexPath: dates,
    wttArchiveIndexPath: path.join(dir, "archive-index.json"),
  };
  const load = (verifiedSlimOutput = "formatted", extra = {}) => getProcessedMatches({ ...options, verifiedSlimOutput, ...extra });
  const revision = getWttOriginalDataRevision(event, options);
  const baseline = await load();
  assert.equal(baseline.archiveKind, "original");
  const proofPath = path.join(dir, "wtt-output-archive-proofs", `${event}.json`);
  await assert.rejects(fs.access(proofPath), { code: "ENOENT" });
  await assert.rejects(load("formatted", { wttOutputSlimOnly: true }), { code: "WTT_OUTPUT_REQUIRES_WORKER" });
  assert.equal(originalReads, 1);
  await buildWttOutputArchiveProof(event, options);
  assert.equal(getWttOriginalDataRevision(event, options), revision);
  assert.match(renderOutput(baseline), /8,9,4/);
  const compactResult = await load("formatted", { wttOutputSlimOnly: true });
  assert.equal(compactResult.archiveKind, "slim");
  assert.equal(renderOutput(compactResult), renderOutput(baseline));
  assert.equal(originalReads, 2);

  const located = await load("formatted", { contains: "Final Arena Court Two fixture-20240203" });
  assert.equal(located.archiveKind, "slim");
  assert.equal(renderOutput(located), renderOutput(baseline));
  const wrongVenue = await load("formatted", { contains: "Wrong Venue" });
  assert.equal(wrongVenue.archiveKind, "slim");
  assert.equal(wrongVenue.filtered.length, 0);
  assert.equal(originalReads, 2);

  // Structured output still needs the original fields, not only their search text.
  const venueResult = await load("full", { contains: "Final Arena", json: true });
  assert.equal(venueResult.archiveKind, "original");
  assert.equal(venueResult.filtered.length, 1);
  assert.equal(venueResult.normalized[0].venue, venue);

  const proof = JSON.parse(await fs.readFile(proofPath, "utf8"));
  proof.searchText.push("A proof with the wrong number of rows");
  await fs.writeFile(proofPath, JSON.stringify(proof));
  assert.equal((await load("formatted", { contains: "Final Arena" })).archiveKind, "original");
  await fs.unlink(proofPath);

  const missingScore = structuredClone(compact);
  missingScore.singles[1].gameScores.pop();
  await save(slimPath, missingScore);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const result = await load();
    assert.equal(result.archiveKind, "original");
    assert.deepEqual(result.normalized[0].singles, match.singles);
  }
  const withDifferentIrm = structuredClone(compact);
  withDifferentIrm.singles[0].competitors[0].irm = "W";
  await save(slimPath, withDifferentIrm);
  assert.equal((await load()).archiveKind, "original");

  // A replacement slim needs its own proof. A replacement original invalidates even an exact proof.
  await save(slimPath, match);
  assert.equal((await load("full")).archiveKind, "original");
  await assert.rejects(fs.access(proofPath), { code: "ENOENT" });
  await buildWttOutputArchiveProof(event, options);
  assert.equal((await load("full")).archiveKind, "slim");
  const updated = structuredClone(match);
  updated.singles[1].gameScores[2] = "11-2"; // same byte length
  await save(originalPath, updated);
  assert.notEqual(getWttOriginalDataRevision(event, options), revision);
  const readsBefore = originalReads;
  await assert.rejects(load("formatted", { wttOutputSlimOnly: true }), { code: "WTT_OUTPUT_REQUIRES_WORKER" });
  assert.equal(originalReads, readsBefore);
  const updatedResult = await load();
  assert.equal(updatedResult.archiveKind, "original");
  assert.match(renderOutput(updatedResult), /8,9,2/);

  await fs.writeFile(slimPath, "[");
  assert.equal(renderOutput(await load()), renderOutput(updatedResult));
  await fs.unlink(slimPath);
  assert.equal(renderOutput(await load()), renderOutput(updatedResult));
});

test("3216 main output uses matching slim or the full original under the production heap cap", { timeout: 20000 }, async (t) => {
  const dataDir = await makeDataDir(t);
  const cwd = path.resolve(__dirname, "..");
  const noNetwork = path.join(dataDir, "no-network.js");
  await fs.writeFile(noNetwork, 'global.fetch = async () => { throw new Error("no network requests expected for 3216"); };\n');
  const env = {
    ...process.env, DATA_DIR: dataDir, HOST: "127.0.0.1", PORT: "0", ADMIN_TOKEN: "", VIEWER_PASSWORD: "",
    NODE_OPTIONS: `--require="${noNetwork}"`,
    SKIP_RUNTIME_ARCHIVE_SYNC: "1", AUTO_DERIVED_INDEX_DISABLED: "1", WTT_NIGHTLY_CRAWL_ENABLED: "0",
    TEAM_TRANSLATIONS_BASE_URL: "", HEAD_TO_HEAD_QUERY_WORKER_WARMUP: "0", PROCESSED_MATCHES_CACHE_TTL_MS: "0",
    WTT_OUTPUT_IMMUTABLE_BUNDLE: "0", WTT_SLIM_RECORDS_DISABLED: "0",
  };
  const child = spawn(process.execPath, ["--max-old-space-size=160", "-r", "./runtime_legacy_ittf_patch.js", "-e", `
    const http = require("node:http");
    const listen = http.Server.prototype.listen;
    http.Server.prototype.listen = function (...args) {
      this.once("listening", () => process.send(this.address().port));
      return listen.apply(this, args);
    };
    require("./server");
  `], {
    cwd, env,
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
    return {
      ...data, archiveKind: response.headers.get("x-wtt-output-archive"),
      execution: response.headers.get("x-wtt-output-execution"),
    };
  };
  const { categories } = await load("categories");
  assert.deepEqual(categories.map((category) => category.value), ["Men Teams", "Women Teams"]);
  assert.ok((await load("rounds", { category: "Men Teams" })).rounds.length > 0);
  const men = await load("individual-matches", { category: "Men Teams", includeMatches: "true" });
  assert.equal(men.archiveKind, "original");
  assert.equal(men.execution, "isolated");
  assert.equal(men.meta.returnedMatches, 131);
  assert.ok(men.matches.every((match) => match.categoryName === "Men Teams" && match.matchType === "team"));
  assert.equal(men.matches.reduce((count, match) => count + match.singles.length, 0), 441);
  assert.ok(men.matches.some((match) => match.singles.some((single) => single.gameScores?.length > 0)));

  const full = await load("individual-matches", { category: "__all__", refreshCache: "true" });
  assert.equal(full.archiveKind, "original");
  assert.equal(full.meta.returnedMatches, 262);
  assert.match(full.output, /▼男子団体/);
  assert.match(full.output, /▼女子団体/);
  const proofPath = path.join(dataDir, ".cache", "wtt-output-archive-proofs", "3216.json");
  await assert.rejects(fs.access(proofPath), { code: "ENOENT" });
  const build = spawn(process.execPath, ["--max-old-space-size=112", "-r", "./runtime_legacy_ittf_patch.js",
    "server.js", "--build-wtt-output-index", "--event", "3216"], { cwd, env, stdio: "inherit" });
  const [buildCode] = await once(build, "exit");
  assert.equal(buildCode, 0);
  await fs.access(proofPath);
  const slim = await load("individual-matches", { category: "__all__" });
  assert.equal(slim.archiveKind, "slim");
  assert.equal(slim.execution, "web");
  assert.deepEqual(slim.meta, full.meta);
  assert.equal(slim.output, full.output);

  const prkFilter = { category: "Men Teams", contains: "PRK" };
  const prkSlim = await load("individual-matches", prkFilter);
  const [prkOriginal, live] = await Promise.all([
    load("individual-matches", { ...prkFilter, refreshCache: "true" }),
    fetch(`http://127.0.0.1:${port}/api/health/live`, { signal: AbortSignal.timeout(2000) }),
  ]);
  assert.equal(live.status, 200);
  assert.equal(prkSlim.archiveKind, "slim");
  assert.equal(prkOriginal.archiveKind, "original");
  assert.equal(prkOriginal.execution, "isolated");
  assert.equal(prkSlim.meta.returnedMatches, 4);
  assert.deepEqual(prkSlim.meta, prkOriginal.meta);
  assert.equal(prkSlim.output, prkOriginal.output);
  const prkTeams = prkSlim.output.split(/(?=^▼男子団体)/m).filter(Boolean);
  assert.equal(prkTeams.length, 4);
  assert.ok(prkTeams.every((block) => /\(-?\d+(?:,-?\d+)+\)/.test(block)));
  assert.equal((await fetch(`http://127.0.0.1:${port}/api/health/live`)).status, 200);
});
