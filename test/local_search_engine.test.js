"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { buildLocalIndex, createLocalSearch } = require("../local_search_engine");

function normalized(name, opponent, options = {}) {
  const [left, right] = options.order ? [opponent, name] : [name, opponent];
  return {
    matchType: "individual", id: options.id || null, eventId: options.eventId || "2784",
    documentCode: options.code || "MS-R16-1", subEventType: "Men Singles", categoryName: "Men Singles",
    discipline: "singles", gender: "men", roundLabel: options.round || "Round of 16",
    roundKey: options.roundKey || "round_of_16", matchNumber: options.matchNumber || 1,
    description: options.round || "Round of 16", startDateLocal: Object.hasOwn(options, "date") ? options.date : "2024-01-02 10:00",
    overallScore: "3-1", gameScores: ["11-7", "11-8", "8-11", "11-9"], teams: [], singles: [],
    competitors: [left, right].map((player, i) => ({ type: "player", id: String(i + 1), name: player, players: [{ id: String(i + 1), name: player }] })),
  };
}

function teamMatch(player) {
  return {
    matchType: "team", eventId: "2784", categoryName: "Men Teams", discipline: "teams", gender: "men",
    roundLabel: "Final", roundKey: "final", overallScore: "3-1", teams: [{ name: "A" }, { name: "B" }],
    competitors: [], singles: [
      { order: 1 },
      { order: 2, overallScore: "3-0", gameScores: ["11-2"], competitors: [
        { type: "player", name: player, players: [{ name: player }] },
        { type: "player", name: "Opponent Person", players: [{ name: "Opponent Person" }] },
      ] },
      { order: 3, discipline: "doubles", documentCode: "MD-DOUBLES", overallScore: "3-1", gameScores: [], competitors: [
        { type: "pair", name: `${player} / Partner One`, players: [{ name: player }, { name: "Partner One" }] },
        { type: "pair", name: "Opponent Person / Partner Two", players: [{ name: "Opponent Person" }, { name: "Partner Two" }] },
      ] },
    ],
  };
}

function makeSnapshot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "local-search-"));
  for (const dir of ["wtt-records", "wtt-records-slim", "ittf-records", "zennihon-records"]) fs.mkdirSync(path.join(root, dir));
  fs.writeFileSync(path.join(root, "translations.ja.json"), JSON.stringify({ players: { "Fan Zhendong": "樊振東" } }));
  fs.writeFileSync(path.join(root, "rules.json"), JSON.stringify({ labels: { knockoutPrefix: "決勝トーナメント" } }));
  fs.writeFileSync(path.join(root, "event-names.json"), JSON.stringify({ 2784: "Numeric Event" }));
  fs.writeFileSync(path.join(root, "wtt-records", "2784.json"), JSON.stringify([
    normalized("ZHENDONG Fan", "Opponent Person", { date: "2024-01-02", round: "Final", roundKey: "final", matchNumber: 9 }),
    normalized("Alpha Player", "Beta Player", { date: "2024-01-01", round: "Round of 16", roundKey: "round_of_16", matchNumber: 1 }),
    teamMatch("Alpha Player"),
  ]));
  fs.writeFileSync(path.join(root, "ittf-records", "TTE2784.json"), JSON.stringify([
    normalized("Different Player", "Other Player", { eventId: "TTE2784" }),
  ]));
  fs.writeFileSync(path.join(root, "wtt-records-slim", "99.json"), JSON.stringify([
    normalized("Slim Only Player", "Slim Opponent"),
  ]));
  fs.writeFileSync(path.join(root, "wtt-records", "100.json"), JSON.stringify([
    { match_card: { subEventName: "Men Singles", subEventDescription: "Men Singles - Final", documentCode: "MS-FINAL", overallScores: "3-0", resultsGameScores: ["11-2", "11-3", "11-4"], competitiors: [
      { competitiorName: "Official One", competitiorId: "1", players: [{ name: "Official One", id: "1" }] },
      { competitiorName: "Official Two", competitiorId: "2", players: [{ name: "Official Two", id: "2" }] },
    ] } },
  ]));
  return root;
}

test("builds an offline index from normalized and official raw archives", async t => {
  const root = makeSnapshot();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const originalFetch = global.fetch;
  global.fetch = () => { throw new Error("network must not be used"); };
  t.after(() => { global.fetch = originalFetch; });
  const progress = [];
  const summary = await buildLocalIndex(root, undefined, { onProgress: value => progress.push(value) });
  assert.ok(fs.existsSync(summary.path));
  assert.equal(summary.matches, 5);
  assert.equal(progress.length, summary.events);
  const search = createLocalSearch(root);
  t.after(search.close);
  assert.equal(search.status().rawEvents, 3);
  assert.equal(search.query({ player: "Fan Zhendong" }).totalMatches, 1);
  assert.equal(search.query({ player: "樊振東" }).totalMatches, 1);
  assert.equal(search.query({ player: "Official One" }).totalMatches, 1);
});

test("keeps numeric and TTE event identifiers in separate namespaces", async t => {
  const root = makeSnapshot();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  await buildLocalIndex(root);
  const search = createLocalSearch(root);
  t.after(search.close);
  assert.deepEqual(search.query({ event: "2784" }).events.map(event => event.event), ["2784"]);
  assert.deepEqual(search.query({ event: "TTE2784" }).events.map(event => event.event), ["TTE2784"]);
});

test("matches reordered name tokens but does not merge surname or married-name variants", async t => {
  const root = makeSnapshot();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, "wtt-records", "101.json"), JSON.stringify([
    normalized("Ito Mima", "Opponent Person"),
    normalized("Mima Itoh", "Opponent Person"),
  ]));
  await buildLocalIndex(root);
  const search = createLocalSearch(root);
  t.after(search.close);
  assert.equal(search.query({ player: "Mima Ito" }).totalMatches, 1);
  assert.equal(search.query({ player: "Itoh Mima" }).totalMatches, 1);
  assert.equal(search.searchPlayers("Ito").length >= 2, true);
});

test("explicit player aliases search both historical spellings without changing stored output", async t => {
  const root = makeSnapshot();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, "wtt-records", "301.json"), JSON.stringify([
    normalized("MOREGARDH Truls", "Alias Opponent One"),
    normalized("Truls MOREGARD", "Alias Opponent Two"),
    normalized("Mattias FALCK", "Alias Opponent Three"),
    normalized("KARLSSON Mattias", "Alias Opponent Four"),
    normalized("KARLSSON Kristian", "Unrelated Opponent"),
    normalized("MOREGARDH Other", "Another Opponent"),
    teamMatch("MOREGARDH Truls"),
  ]));
  fs.writeFileSync(path.join(root, "wtt-records", "302.json"), JSON.stringify([
    normalized("MOREGARDH Truls", "Gap Opponent"),
  ]));
  fs.writeFileSync(path.join(root, "wtt-records-slim", "302.json"), JSON.stringify([
    normalized("MOREGARDH Truls", "Gap Opponent"),
    normalized("Missing Detail Player", "Gap Opponent"),
  ]));
  await buildLocalIndex(root);
  const search = createLocalSearch(root);
  t.after(search.close);

  for (const alias of ["MOREGARDH Truls", "Truls MOREGARD"]) {
    const result = search.query({ player: alias, event: "301", discipline: "singles" });
    assert.equal(result.totalMatches, 3);
    assert.deepEqual(search.searchPlayers(alias).find(item => item.names.some(name => name === "MOREGARDH Truls" || name === "Truls MOREGARD"))?.names.sort(), ["MOREGARDH Truls", "Truls MOREGARD"]);
  }
  for (const alias of ["Mattias FALCK", "KARLSSON Mattias"]) {
    assert.equal(search.query({ player: alias, event: "301", discipline: "singles" }).totalMatches, 2);
  }

  const h2h = search.query({ player: "MOREGARD Truls", opponent: "Alias Opponent One", event: "301" });
  assert.equal(h2h.totalMatches, 1);
  assert.equal(h2h.events[0].matches[0].competitors[0].name, "MOREGARDH Truls");
  const teamSingles = search.query({ player: "Truls MOREGARD", opponent: "Opponent Person", event: "301" });
  assert.equal(teamSingles.totalMatches, 1);
  assert.equal(teamSingles.events[0].matches[0].competitors[0].name, "MOREGARDH Truls");

  assert.equal(search.query({ player: "Mattias FALCK", opponent: "KARLSSON Kristian", event: "301" }).totalMatches, 0);
  assert.equal(search.query({ player: "Mattias FALCK", opponent: "MOREGARDH Other", event: "301" }).totalMatches, 0);
  assert.deepEqual(search.query({ player: "MOREGARD Truls" }).meta.incompleteEvents.map(item => item.event), ["302"]);
});

test("H2H returns singles only and full team matches retain their details", async t => {
  const root = makeSnapshot();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  await buildLocalIndex(root);
  const search = createLocalSearch(root);
  t.after(search.close);
  const h2h = search.query({ player: "Alpha Player", opponent: "Opponent Person" });
  assert.equal(h2h.events.flatMap(event => event.matches).every(match => match.matchType === "individual"), true);
  assert.equal(h2h.totalMatches, 1);
  assert.equal(search.query({ player: "Alpha Player", opponent: "Opponent Person", discipline: "singles" }).totalMatches, 1);
  assert.equal(h2h.events[0].matches[0].competitors.some(competitor => competitor.players?.length > 1), false);
  const career = search.query({ player: "Alpha Player" });
  assert.ok(career.events.flatMap(event => event.matches).every(match => match.matchType === "individual"));
  const team = search.query({event: "2784", discipline: "teams"}).events.flatMap(event => event.matches).find(match => match.matchType === "team");
  assert.ok(team);
  assert.equal(team.singles.length, 3);
  assert.deepEqual(team.singles[0], { order: 1 });
});

test("career and H2H round labels use the complete event bracket", async t => {
  const root = makeSnapshot();
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  fs.writeFileSync(path.join(root, "wtt-records", "200.json"), JSON.stringify([
    normalized("Other A", "Other B", {round: "Round of 64", roundKey: "round_of_64"}),
    normalized("Other C", "Other D", {round: "Round of 32", roundKey: "round_of_32"}),
    normalized("Round Player", "Round Opponent", {round: "Round of 16", roundKey: "round_of_16"}),
  ]));
  await buildLocalIndex(root);
  const search = createLocalSearch(root); t.after(search.close);
  assert.match(search.query({player: "Round Player"}).output, /3回戦/);
  assert.match(search.query({player: "Round Player", opponent: "Round Opponent"}).output, /3回戦/);
});

test("Japanese national names cannot hide the dictionary player in WTT search", async t => {
  const root = makeSnapshot();
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  fs.writeFileSync(path.join(root, "zennihon-records", "2024.json"), JSON.stringify([normalized("樊 振東", "国内の相手")]));
  fs.writeFileSync(path.join(root, "wtt-date-index.json"), JSON.stringify({"2024": {event: "2024", eventName: "Wrong WTT event", startDate: "2011-01-01"}}));
  fs.writeFileSync(path.join(root, "event-names.json"), JSON.stringify({zennihon: {"2024": "2025年全日本"}}));
  await buildLocalIndex(root);
  const search = createLocalSearch(root); t.after(search.close);
  assert.equal(search.query({player: "樊振東", source: "wtt"}).totalMatches, 1);
  assert.equal(search.query({player: "樊振東", source: "zennihon"}).totalMatches, 1);
  assert.equal(search.query({event: "2024", source: "zennihon"}).events[0].eventName, "2025年全日本");
});

test("WTT source includes ITTF namespace but excludes Zennihon and filters same-side doubles", async t => {
  const root = makeSnapshot();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, "zennihon-records", "2024.json"), JSON.stringify([
    { ...normalized("Alpha Player", "Opponent Person"), eventId: "2024", source: "zennihon" },
  ]));
  const doubles = normalized("Alpha Player", "Opponent Person", { code: "MD-1" });
  doubles.discipline = "doubles";
  fs.writeFileSync(path.join(root, "wtt-records", "103.json"), JSON.stringify([doubles]));
  await buildLocalIndex(root);
  const search = createLocalSearch(root);
  t.after(search.close);
  assert.deepEqual(search.query({ player: "Different Player", source: "wtt" }).events.map(event => event.event), ["TTE2784"]);
  assert.equal(search.query({ player: "Alpha Player", opponent: "Opponent Person" }).events.some(event => event.source === "zennihon"), false);
  assert.equal(search.query({ player: "Alpha Player", opponent: "Opponent Person", event: "103" }).totalMatches, 0);
});

test("reports raw-versus-slim count gaps without adding slim matches", async t => {
  const root = makeSnapshot();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, "wtt-records", "99.json"), JSON.stringify([normalized("Slim Only Player", "Slim Opponent")]));
  fs.writeFileSync(path.join(root, "wtt-records-slim", "99.json"), JSON.stringify([
    normalized("Slim Only Player", "Slim Opponent"),
    normalized("Missing Result Player", "Missing Opponent"),
  ]));
  await buildLocalIndex(root);
  const search = createLocalSearch(root);
  t.after(search.close);
  const result = search.query({ event: "99" });
  assert.equal(result.totalMatches, 1);
  assert.deepEqual(result.meta.incompleteEvents, [{ event: "99", source: "wtt", rawMatches: 1, slimMatches: 2, missingMatches: 1 }]);
  assert.match(result.warnings.join(" "), /不足分のスコアは補完していません/);
});

test("official null match cards are reported as missing data, never invented or hidden", async t => {
  const root = makeSnapshot(); t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  fs.writeFileSync(path.join(root, "wtt-records", "2345.json"), JSON.stringify([{eventId: "2345", documentCode: null, match_card: null}]));
  await buildLocalIndex(root);
  const search = createLocalSearch(root); t.after(search.close);
  const result = search.query({event: "2345"});
  assert.equal(result.totalMatches, 0); assert.match(result.warnings.join(" "), /2345 \(1件\)/);
  assert.equal(search.status().missingDetailEvents, 1);
});

test("rejects invalid archives and unbounded empty queries", async t => {
  const root = makeSnapshot();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  await buildLocalIndex(root);
  const search = createLocalSearch(root);
  t.after(search.close);
  assert.throws(() => search.query({}), /Specify at least one/);
  assert.throws(() => search.query({ from: "2024-02-31" }), /valid ISO date/);
  fs.writeFileSync(path.join(root, "wtt-records", "bad.json"), "{");
  await assert.rejects(buildLocalIndex(root), /Invalid JSON/);
  assert.ok(fs.existsSync(path.join(root, "search.sqlite")), "failed rebuild preserves prior index");
  fs.rmSync(path.join(root, "wtt-records", "bad.json"));
  fs.writeFileSync(path.join(root, "wtt-records", "unknown.json"), JSON.stringify([{ unexpected: true }]));
  await assert.rejects(buildLocalIndex(root), /Unrecognized match row/);
  assert.ok(fs.existsSync(path.join(root, "search.sqlite")), "unrecognized raw rows preserve prior index");
});

test("event output uses formatter round ordering; date bounds are inclusive and exclude undated matches", async t => {
  const root = makeSnapshot();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const rows = [
    normalized("Player Chronology", "Opponent A", { round: "Final", roundKey: "final", date: "2024-01-03", matchNumber: 3 }),
    normalized("Player Chronology", "Opponent B", { round: "Round of 16", roundKey: "round_of_16", date: "2024-01-01", matchNumber: 1 }),
    normalized("Player Chronology", "Opponent C", { round: "Quarterfinal", roundKey: "quarterfinal", date: "2024-01-02", matchNumber: 2 }),
    normalized("Player Chronology", "Opponent D", { date: "", matchNumber: 4 }),
  ];
  fs.writeFileSync(path.join(root, "wtt-records", "102.json"), JSON.stringify(rows));
  await buildLocalIndex(root);
  const search = createLocalSearch(root);
  t.after(search.close);
  const eventResult = search.query({ event: "102" });
  const text = eventResult.events[0].output;
  assert.ok(text.indexOf("Round of 16") < text.indexOf("Quarterfinal"));
  assert.ok(text.indexOf("Quarterfinal") < text.indexOf("Final"));
  const bounded = search.query({ player: "Player Chronology", from: "2024-01-02", to: "2024-01-03" });
  assert.equal(bounded.totalMatches, 2);
});

test("slim-only events support discovery but report missing originals without returning matches", async t => {
  const root = makeSnapshot();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  await buildLocalIndex(root);
  const search = createLocalSearch(root);
  t.after(search.close);
  const result = search.query({ player: "Slim Only Player" });
  assert.equal(result.totalMatches, 0);
  assert.deepEqual(result.events, []);
  assert.match(result.warnings.join(" "), /99/);
  assert.equal(search.searchEvents("99")[0].rawAvailable, 0);
});
