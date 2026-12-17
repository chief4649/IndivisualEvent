"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const crypto = require("node:crypto");

function loadHelpers(names, globals) {
  const source = fs.readFileSync(path.join(__dirname, "../server.js"), "utf8");
  const context = vm.createContext(globals);
  for (const name of names) {
    const signature = source.search(new RegExp(`^(?:async )?function\\*? ${name}\\(`, "m"));
    assert.ok(signature >= 0, name);
    const start = source.lastIndexOf("\n", signature) + 1;
    const end = source.indexOf("\n}", signature) + 2;
    vm.runInContext(source.slice(start, end), context);
  }
  return context;
}

test("career index reads run in bounded batches, keep event order and stop on disconnect", async () => {
  const started = [];
  let active = 0;
  let maxActive = 0;
  const context = loadHelpers(["readPlayerRecordEventIndexBatches"], {
    PLAYER_RECORD_EVENT_READ_BATCH_SIZE: 3,
    readPlayerRecordEventIndex: async (eventId) => {
      started.push(eventId);
      maxActive = Math.max(++active, maxActive);
      await new Promise((resolve) => setImmediate(resolve));
      active -= 1;
      return eventId;
    },
  });
  const files = Array.from({length: 8}, (_, eventId) => ({file: {eventId}}));
  const actual = [];
  for await (const {index} of context.readPlayerRecordEventIndexBatches(files)) actual.push(index);
  assert.deepEqual(actual, files.map(({file}) => file.eventId));
  assert.equal(maxActive, 3);

  started.length = 0;
  const controller = new AbortController();
  const iterator = context.readPlayerRecordEventIndexBatches(files, controller.signal);
  assert.equal((await iterator.next()).value.index, 0);
  controller.abort();
  await assert.rejects(iterator.next(), {name: "AbortError"});
  assert.deepEqual(started, [0, 1, 2]);
});

test("bounded candidate hash matches the persisted canonical hash", () => {
  const compareNumericText = new Intl.Collator("en", {numeric: true}).compare;
  const context = loadHelpers(["hashPlayerRecordCandidateIndex"], {crypto, compareNumericText});
  const index = {
    "A name": ["100", 12, "2", "12"],
    "ジ": ["TTE4", "TTE11", "2784", "TTE2784"],
    "2": [1],
    "01": ["3"],
    "15": ["9", "10"],
    "4294967295": [],
    '"quoted"': ["3"],
  };
  const normalized = Object.fromEntries(Object.keys(index).sort().map((key) =>
    [key, [...new Set(index[key].map(String))].sort(compareNumericText)]));
  assert.equal(context.hashPlayerRecordCandidateIndex(index),
    crypto.createHash("sha256").update(JSON.stringify(normalized)).digest("hex"));
});

test("valid complete career index avoids opening all candidate shards and retains stale events", async () => {
  const context = loadHelpers(["selectPlayerRecordIndexedCandidateSnapshot"], {
    readPlayerRecordCandidateIndexFromDisk: async () => ({
      generatedAt: "current", coverageFallbackEventIds: ["changed"],
    }),
    getPlayerRecordIndexedEventIds: () => new Set(["candidate"]),
    getPlayerRecordShardedEventIds: () => assert.fail("the verified complete index is sufficient"),
  });
  const files = ["candidate", "changed", "not this player"].map(eventId => ({eventId}));
  const result = await context.selectPlayerRecordIndexedCandidateSnapshot(files, [{phrase: "a player"}], "signature");
  assert.deepEqual(result.snapshot.map(file => file.eventId), ["candidate", "changed"]);
  assert.equal(result.source, "candidate-events+stale-source-fallback");
});

test("fast country lookup preserves the existing player and country-specific dictionary labels", () => {
  const context = loadHelpers([
    "normalizePlayerTranslationKey", "getPlayerOrgOverrideOrgCandidates",
    "getNameTranslationCandidates", "getPlayerTranslationLookup", "compactJapaneseName",
    "translatePlayer", "translatePlayerWithOrg",
  ], {
    playerTranslationLookupCache: new WeakMap(),
    playerOrgCodeLookupCache: new WeakMap(),
    playerOrgOverrideLookupCache: new WeakMap(),
  });
  const translations = {
    teams: {HKG: "香港", CHN: "中国"},
    players: {"XU Yi": "既定表記"},
    playerOrgOverrides: {"xu yi|hkg": "許一", "XU Yi|CHN": "徐奕"},
  };
  assert.equal(context.translatePlayerWithOrg("Yi Xu", "Hong Kong, China", translations), "許一");
  assert.equal(context.translatePlayerWithOrg("XU Yi", "中国", translations), "徐奕");
  assert.equal(context.translatePlayerWithOrg("XU Yi", "USA", translations), "既定表記");
  assert.equal(context.translatePlayerWithOrg("XU Yi", "CHN", {
    ...translations, playerOrgOverrides: {"XU Yi|CHN": "新しい表記"},
  }), "新しい表記");
});

test("H2H admission reuses an in-flight search and rejects a second distinct workload", async () => {
  const worker = {pending: new Map()};
  let finish;
  let launched = 0;
  const context = loadHelpers(["checkHeadToHeadQueryCapacity", "startHeadToHeadQueryJob"], {
    crypto, headToHeadQueryWorker: worker, headToHeadQueryJobs: new Map(),
    isolatedMatchOutputLease: null,
    pruneHeadToHeadQueryJobs() {}, persistHeadToHeadQueryJob() {},
    limitHeadToHeadSearchResult: (result) => result,
    HEAD_TO_HEAD_ASYNC_QUERY_TIMEOUT_MS: 10000,
    runHeadToHeadWorkerQuery() {
      launched += 1;
      worker.pending.set(launched, true);
      return new Promise((resolve) => {
        finish = (result) => { worker.pending.clear(); resolve(result); };
      });
    },
  });
  const query = {playerA: "A", playerB: "B"};
  const job = context.startHeadToHeadQueryJob(query);
  assert.equal(context.startHeadToHeadQueryJob({...query}).id, job.id);
  assert.throws(() => context.startHeadToHeadQueryJob({playerA: "A", playerB: "C"}), {statusCode: 503});
  assert.equal(launched, 1);
  finish({events: []});
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(job.status, "complete");
  context.isolatedMatchOutputLease = Promise.resolve();
  assert.throws(() => context.startHeadToHeadQueryJob({playerA: "A", playerB: "C"}), {statusCode: 503});
  assert.equal(launched, 1);
  context.isolatedMatchOutputLease = null;
  assert.equal(context.checkHeadToHeadQueryCapacity(), undefined);
});

test("H2H retries a heap-limited worker once without loading the full index", async () => {
  const attempts = [];
  const context = loadHelpers(["runHeadToHeadWorkerQuery"], {
    console: {warn() {}},
    spawnHeadToHeadQueryProcess: async (query, timeout, options) => {
      attempts.push({timeout, options, query});
      if (attempts.length === 1) throw Object.assign(new Error("heap limit"), {code: "H2H_HEAP_LIMIT"});
      return {events: ["expected direct match"]};
    },
  });
  const query = {playerA: "A", playerB: "B"};
  const result = await context.runHeadToHeadWorkerQuery(query, 1000);
  assert.deepEqual(result.events, ["expected direct match"]);
  assert.equal(attempts.length, 2);
  assert.equal(attempts[1].query, query);
  assert.equal(attempts[1].options.skipPersistentIndex, true);
  assert.ok(attempts[1].timeout <= 1000);
});

test("publishing a delta reloads the H2H index even when archived files did not change", async () => {
  const state = {currentSignature: null, index: null, diskRevision: null};
  let reads = 0;
  const context = loadHelpers(["getHeadToHeadPersistentIndex"], {
    headToHeadPersistentIndexState: state,
    readHeadToHeadPersistentIndexFromDisk: (signature) => {
      assert.equal(state.index, null);
      return {currentSignature: signature, index: {read: ++reads}};
    },
    setHeadToHeadPersistentIndexState: (next) => Object.assign(state, next),
  });
  assert.equal((await context.getHeadToHeadPersistentIndex("same", "v1")).index.read, 1);
  assert.equal((await context.getHeadToHeadPersistentIndex("same", "v1")).index.read, 1);
  assert.equal((await context.getHeadToHeadPersistentIndex("same", "v2")).index.read, 2);
});

test("H2H reads a bounded batch of deltas and does not retain the career alias map", async () => {
  const ids = ["1", "2", "3", "4", "5", "TTE5", "7"];
  const manifest = {
    version: 1, eventIds: ids, pairRecordIndex: true, pairRecordIndexVersion: 1,
    eventSignatures: Object.fromEntries(ids.map(id => [id, "current"])),
  };
  let active = 0;
  let maxActive = 0;
  const context = loadHelpers(["mergeHeadToHeadIdMap", "applyHeadToHeadDeltaOverlay"], {
    path,
    HEAD_TO_HEAD_QUERY_ONLY: true,
    HEAD_TO_HEAD_DELTA_INDEX_MANIFEST_PATH: "/fixture/manifest.json",
    HEAD_TO_HEAD_DELTA_INDEX_DIR: "/fixture/delta",
    HEAD_TO_HEAD_DELTA_PAIR_SHARDS_DIR: "/fixture/delta/pairs",
    HEAD_TO_HEAD_DELTA_INDEX_VERSION: 1,
    HEAD_TO_HEAD_PAIR_INDEX_VERSION: 1,
    compareNumericText: new Intl.Collator("en", {numeric: true}).compare,
    fs: {promises: {readFile: async file => {
      if (path.basename(file) === "manifest.json") return JSON.stringify(manifest);
      const eventId = path.basename(file, ".json");
      maxActive = Math.max(++active, maxActive);
      await new Promise(resolve => setImmediate(resolve));
      active -= 1;
      return Buffer.from(JSON.stringify({
        version: 1, eventId, signature: eventId === "7" ? "old" : "current",
        players: {player: [eventId]}, pairs: {"player|opponent": [eventId]},
        recordAliases: {player: "unused"}, playerRecordMatchShardDir: "/unused",
        pairRecordIndex: true, pairRecordIndexVersion: 1,
      }));
    }}},
  });
  const state = {index: {players: {}, pairs: {}, recordAliases: {}}};
  await context.applyHeadToHeadDeltaOverlay(state);
  assert.equal(maxActive, 3);
  assert.deepEqual(Array.from(state.index.pairDeltaEventIds), ids.slice(0, -1));
  assert.deepEqual(state.index.recordAliases, {});
  assert.equal(state.index.playerRecordMatchShardEventDirs, undefined);
  assert.equal(state.eventSignatures["7"], undefined);
});
