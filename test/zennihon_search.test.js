"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { buildZennihonSearchIndex, createZennihonSearch, getZennihonInputRevision } = require("../zennihon_search");

const player = (id, name, org) => ({ id, name, org, type: "player", players: [{ name, org }] });
const a = player("11", "松島 輝空", "甲クラブ");
const b = player("12", "張本 智和", "乙クラブ");
const c = player("13", "張本 智和", "丙クラブ");
const d = player("14", "別 選手", "丁クラブ");

function match(eventId, number, competitors, options = {}) {
  return {
    source: "zennihon", eventId, matchType: "individual", discipline: "singles", gender: "men",
    documentCode: `MS+MS${number}`, categoryName: "Men Singles", matchNumber: number,
    roundKey: "final", roundLabel: "決勝", overallScore: "3-1", competitors,
    gameScores: ["11-4", "8-11", "11-9", "11-6"], ...options,
  };
}

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "zennihon-search-"));
  const options = {
    archiveDir: path.join(root, "zennihon-records"), cacheDir: path.join(root, ".cache"),
    output: path.join(root, "index.sqlite"), translationsPath: path.join(__dirname, "..", "translations.ja.json"),
    rulesPath: path.join(__dirname, "..", "rules.json"),
  };
  await fs.mkdir(options.archiveDir);
  await fs.mkdir(options.cacheDir);
  const search = createZennihonSearch(options.output);
  t.after(async () => { search.close(); await fs.rm(root, { recursive: true, force: true }); });
  return {
    options, search,
    write: (event, matches, live = false) => fs.writeFile(live ? path.join(options.cacheDir, `zennihon-live-${event}.json`)
      : path.join(options.archiveDir, `${event}.json`), JSON.stringify(live ? { matches } : matches)),
    query: (kind, params) => search.query(kind, new URLSearchParams(params)),
  };
}

test("indexes singles only, keeps affiliations separate and reuses official round/score formatting", async (t) => {
  const { options, write, query } = await fixture(t);
  await write("2024", [match("2024", 101, [a, b], { overallScore: "1-3", gameScores: ["11-8", "4-11", "9-11", "2-11"] })]);
  await write("2025", [
    match("2025", 101, [a, c], { roundKey: "knockout_round_1", roundLabel: "１回戦" }),
    match("2025", 301, [a, b], { roundKey: "semifinal", roundLabel: "準決勝" }),
    match("2025", 401, [a, d]),
    match("2025", 402, [b, c], { discipline: "doubles", documentCode: "MD+MD402" }),
  ]);
  assert.equal((await buildZennihonSearchIndex(options)).matchCount, 4);
  const { results: sameName, coverage } = query("search", { q: "張本智和" }).payload;
  assert.deepEqual(coverage.years, ["2025", "2024"]);
  assert.deepEqual(sameName.map((item) => item.org).sort(), ["丙クラブ", "乙クラブ"]);
  const bId = sameName.find((item) => item.org === b.org).playerId;
  const cId = sameName.find((item) => item.org === c.org).playerId;
  const aId = query("search", { q: "松島　輝空" }).payload.results[0].playerId;
  const records = query("records", { playerId: aId }).payload;
  assert.deepEqual(records.events.map((event) => event.event), ["2025", "2024"]);
  assert.deepEqual(records.events[0].matchGroups[0].matches.map((m) => m.documentCode), ["MS+MS401", "MS+MS301", "MS+MS101"]);
  assert.equal(query("records", { playerId: aId, eventLimit: 1 }).payload.meta.truncated, true);
  const h2h = query("head-to-head", { playerAId: bId, playerBId: aId }).payload;
  assert.deepEqual(h2h.summary, { playerAWins: 1, playerBWins: 1, totalMatches: 2 });
  assert.equal(h2h.events[0].matchGroups[0].matches[0].roundLabel, "準決勝");
  assert.equal(h2h.events[1].matchGroups[0].matches[0].line, "張本智和（乙クラブ）　-8,4,9,2　松島輝空（甲クラブ）");
  assert.equal(query("head-to-head", { playerAId: cId, playerBId: aId }).payload.summary.totalMatches, 1);
  assert.equal(query("head-to-head", { playerAId: cId, playerBId: bId }).payload.summary.totalMatches, 0);
  assert.equal(query("head-to-head", { playerAId: aId, playerBId: aId }).status, 400);
  assert.equal(query("records", { name: b.name }).status, 400);
});

test("same-name entrants in the same draw do not silently share an identity", async (t) => {
  const { options, write, query } = await fixture(t);
  await write("2025", [match("2025", 101, [a, b]), match("2025", 201, [d, { ...b, id: "15" }])]);
  await buildZennihonSearchIndex(options);
  const { results } = query("search", { q: b.name }).payload;
  assert.equal(results.length, 2);
  assert.notEqual(results[0].entryLabel, results[1].entryLabel);
  const [first, second] = results.map(({ playerId }) => query("records", { playerId }).payload);
  assert.notEqual(first.events[0].matchGroups[0].matches[0].documentCode, second.events[0].matchGroups[0].matches[0].documentCode);
});

test("publishes additional live results atomically without replacing historical archives", async (t) => {
  const { options, search, write, query } = await fixture(t);
  assert.equal(query("search", { q: a.name }).status, 503);
  await write("2025", [match("2025", 401, [a, b])]);
  await buildZennihonSearchIndex(options);
  const revision = search.getRevision();
  const aId = query("search", { q: a.name }).payload.results[0].playerId;
  const bId = query("search", { q: b.name }).payload.results[0].playerId;
  await write("2025", [match("2025", 302, [a, c])], true);
  assert.equal(await getZennihonInputRevision(options.archiveDir, options.cacheDir), revision);
  await write("2026", [match("2026", 401, [a, b], { overallScore: "L-W", gameScores: [] })], true);
  assert.notEqual(await getZennihonInputRevision(options.archiveDir, options.cacheDir), revision);
  await buildZennihonSearchIndex(options);
  const { payload } = query("head-to-head", { playerAId: aId, playerBId: bId });
  assert.deepEqual(payload.summary, { playerAWins: 1, playerBWins: 1, totalMatches: 2 });
  assert.equal(payload.events[0].matchGroups[0].matches[0].line, "張本智和（乙クラブ）　不戦勝　松島輝空（甲クラブ）");
  assert.equal(payload.events[1].matchGroups[0].matches[0].documentCode, "MS+MS401");
  await write("2026", null, true);
  await assert.rejects(buildZennihonSearchIndex(options), /Invalid All Japan archive/);
  assert.equal(query("head-to-head", { playerAId: aId, playerBId: bId }).payload.summary.totalMatches, 2);
});
