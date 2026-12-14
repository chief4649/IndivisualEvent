"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const test = require("node:test");

function pairIndexHelpers() {
  const source = fs.readFileSync(path.join(__dirname, "../server.js"), "utf8");
  let parseCount = 0;
  let readCount = 0;
  const trackedFs = {
    ...fs,
    createReadStream(...args) {
      readCount += 1;
      return fs.createReadStream(...args);
    },
  };
  const trackedJson = {
    stringify: JSON.stringify,
    parse(value) {
      parseCount += 1;
      return JSON.parse(value);
    },
  };
  const context = vm.createContext({
    fs: trackedFs,
    path,
    readline: require("node:readline"),
    JSON: trackedJson,
    HEAD_TO_HEAD_PAIR_SHARD_CACHE_MAX: 8,
    HEAD_TO_HEAD_PAIR_INDEX_VERSION: 1,
    getHeadToHeadPairShardName: () => "00.jsonl",
  });
  for (const name of ["readHeadToHeadPairShardMatches", "getHeadToHeadIndexedPairs"]) {
    const signature = source.indexOf(`function ${name}(`);
    const start = source.lastIndexOf("\n", signature) + 1;
    const end = source.indexOf("\n}", signature) + 2;
    vm.runInContext(source.slice(start, end), context);
  }
  return {
    context,
    get parseCount() { return parseCount; },
    get readCount() { return readCount; },
  };
}

function record(pairKey, eventId, result) {
  return JSON.stringify({
    pairKey,
    event: { event: eventId },
    match: { overallScore: result, resultOutcomeMissing: true },
  });
}

test("pair shard reads parse only requested aliases, cache misses, and replace delta events", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "h2h-pair-read-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const baseDir = path.join(root, "base");
  const deltaRoot = path.join(root, "delta");
  const deltaDir = path.join(deltaRoot, "e1");
  const numericDeltaDir = path.join(deltaRoot, "3410");
  fs.mkdirSync(baseDir, { recursive: true });
  fs.mkdirSync(deltaDir, { recursive: true });
  fs.mkdirSync(numericDeltaDir, { recursive: true });
  fs.writeFileSync(path.join(baseDir, "00.jsonl"), [
    record("unrelated", "x", "unrelated"),
    record("A|B", "e1", "old outcome"),
    record("A|B", "e2", "base outcome"),
    record("A|B", "3410", "numeric event"),
    record("A|B", "TTE3410", "TTE event"),
    record("A|B-extra", "false-hit", "wrong pair"),
    record("alias-A|B", "e3", "alias outcome"),
  ].join("\n") + "\n");
  fs.writeFileSync(path.join(deltaDir, "00.jsonl"), record("A|B", "e1", "replacement outcome") + "\n");
  fs.writeFileSync(path.join(numericDeltaDir, "00.jsonl"), record("A|B", "3410", "numeric replacement") + "\n");

  const helpers = pairIndexHelpers();
  const index = {
    pairShardsDir: baseDir,
    pairDeltaShardsDir: path.join(root, "delta"),
    pairDeltaEventIds: ["e1", "3410", "unrelated-event"],
    pairShardIndexVersion: 1,
    pairs: {"A|B": ["e1", "e2", "3410", "TTE3410"], "alias-A|B": ["e3"]},
    pairShardCache: new Map(),
  };
  const keys = new Set(["A|B", "alias-A|B", "absent"]);
  const pairs = await helpers.context.getHeadToHeadIndexedPairs(index, keys);
  assert.deepEqual(Array.from(pairs.get("A|B"), (entry) => entry.match.overallScore), [
    "base outcome", "TTE event", "replacement outcome", "numeric replacement",
  ]);
  assert.equal(pairs.get("A|B")[3].match.resultOutcomeMissing, true);
  assert.deepEqual(Array.from(pairs.get("alias-A|B"), (entry) => entry.match.overallScore), ["alias outcome"]);
  assert.deepEqual(Array.from(pairs.get("absent")), []);
  assert.equal(helpers.parseCount, 7, "unrelated lines are not JSON parsed");
  assert.equal(helpers.readCount, 3, "each needed base/delta shard is read once");
  assert.ok(index.pairShardCache.size <= 8, "only matching entries are retained in the bounded cache");

  await helpers.context.getHeadToHeadIndexedPairs(index, new Set(["A|B", "absent"]));
  assert.equal(helpers.readCount, 3, "a cached pair hit performs no additional shard reads");
  assert.equal(helpers.parseCount, 7, "a cached pair hit performs no additional parsing");
});

test("missing pair and missing shard return empty results without prefix false hits", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "h2h-pair-miss-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const baseDir = path.join(root, "base");
  fs.mkdirSync(baseDir, { recursive: true });
  fs.writeFileSync(path.join(baseDir, "00.jsonl"), record("pair-longer", "wrong", "wrong") + "\n");
  const helpers = pairIndexHelpers();
  const index = { pairShardsDir: baseDir, pairShardCache: new Map() };
  assert.deepEqual(Array.from((await helpers.context.getHeadToHeadIndexedPairs(index, new Set(["pair"]))).get("pair")), []);

  const missingIndex = { pairShardsDir: path.join(root, "missing"), pairShardCache: new Map() };
  assert.deepEqual(Array.from((await helpers.context.getHeadToHeadIndexedPairs(missingIndex, new Set(["absent"]))).get("absent")), []);
});
