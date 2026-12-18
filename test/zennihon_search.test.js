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

test("a career and H2H follow affiliation changes while displaying each edition's clubs", async (t) => {
  const { options, write, query } = await fixture(t);
  const schoolA = player("41", a.name, "甲中学");
  const schoolB = player("42", b.name, "乙中学");
  await write("2022", [match("2022", 401, [schoolA, schoolB])]);
  await write("2024", [match("2024", 401, [a, b])]);
  await write("2025", [
    match("2025", 401, [player(a.id, a.name, "甲大学"), player(b.id, b.name, "乙大学")]),
    match("2025", 501, [a, d], {
      documentCode: "JB+JB501", categoryName: "Junior Boys Singles",
    }),
  ]);
  await buildZennihonSearchIndex(options);
  const { results } = query("search", { q: "松島輝空" }).payload;
  assert.equal(results.length, 1);
  assert.equal(results[0].entryLabel, undefined);
  assert.deepEqual(results[0].affiliations, [
    { event: "2025", orgs: ["甲大学", "甲クラブ"] },
    { event: "2024", orgs: ["甲クラブ"] },
    { event: "2022", orgs: ["甲中学"] },
  ]);
  const aId = results[0].playerId;
  const bId = query("search", { q: b.name }).payload.results[0].playerId;
  const records = query("records", { playerId: aId }).payload;
  assert.deepEqual(records.events.map((event) => event.playerOrgs), results[0].affiliations.map(({ orgs }) => orgs));
  assert.equal(records.meta.returnedMatches, 4);
  const h2h = query("head-to-head", { playerAId: aId, playerBId: bId }).payload;
  assert.equal(h2h.summary.totalMatches, 3);
  assert.match(h2h.events[0].matchGroups[0].matches[0].line, /甲大学.*乙大学/);
  assert.match(h2h.events[2].matchGroups[0].matches[0].line, /甲中学.*乙中学/);
});

test("does not join isolated careers or reuse an ambiguous school's identity across generations", async (t) => {
  const { options, write, query } = await fixture(t);
  await write("2012", [match("2012", 101, [player(b.id, b.name, "乙高"), player(a.id, a.name, "甲高")])]);
  await write("2021", [match("2021", 101, [player(b.id, b.name, "乙高"), d])]);
  await write("2025", [match("2025", 101, [b, d]), match("2025", 201, [c, a])]);
  await buildZennihonSearchIndex(options);
  const sameSchool = query("search", { q: b.name }).payload.results.filter((p) => p.org === "乙高");
  assert.deepEqual(sameSchool.map((p) => p.years), [["2021"], ["2012"]]);
  const isolated = query("search", { q: a.name }).payload.results;
  assert.deepEqual(isolated.map((p) => p.years), [["2025"], ["2012"]]);
  assert.ok(isolated.every((p) => p.entryLabel === "同名要確認"));
});

test("links Okamoto Tsubasa to Shimada Tsubasa only through the explicit All Japan identity anchor", async (t) => {
  const { options, write, query } = await fixture(t);
  const okamoto = player("501", "岡本 翼", "木下アカデミー");
  const shimada = player("702", "島田 翼", "野田学園高");
  const opponent = player("900", "対戦 選手", "乙クラブ");
  await write("2022", [match("2022", 401, [okamoto, opponent])]);
  await write("2024", [match("2024", 401, [okamoto, opponent])]);
  await write("2025", [match("2025", 401, [shimada, opponent])]);
  await buildZennihonSearchIndex(options);

  const byOkamoto = query("search", { q: "岡本 翼" }).payload.results;
  const byShimada = query("search", { q: "島田 翼" }).payload.results;
  const partial = query("search", { q: "翼" }).payload.results;
  assert.equal(byOkamoto.length, 1);
  assert.deepEqual(byShimada.map(({ playerId }) => playerId), [byOkamoto[0].playerId]);
  assert.deepEqual(partial.map(({ playerId }) => playerId), [byOkamoto[0].playerId]);
  assert.equal(byOkamoto[0].name, "島田 翼");
  assert.deepEqual(byOkamoto[0].years, ["2025", "2024", "2022"]);
  assert.deepEqual(byOkamoto[0].affiliations, [
    { event: "2025", orgs: ["野田学園高"] },
    { event: "2024", orgs: ["木下アカデミー"] },
    { event: "2022", orgs: ["木下アカデミー"] },
  ]);
  const opponentId = query("search", { q: opponent.name }).payload.results[0].playerId;
  const h2h = query("head-to-head", { playerAId: byOkamoto[0].playerId, playerBId: opponentId }).payload;
  assert.equal(h2h.summary.totalMatches, 3);
  assert.deepEqual(h2h.events.map(({ event }) => event), ["2025", "2024", "2022"]);
  const records = query("records", { playerId: byShimada[0].playerId }).payload;
  const lines = records.events.map((event) => event.matchGroups[0].matches[0].line);
  assert.match(lines[0], /^島田翼（野田学園高）/u);
  assert.ok(lines.slice(1).every((line) => line.startsWith("岡本翼（木下アカデミー）")));
  assert.deepEqual(h2h.events.map((event) => event.matchGroups[0].matches[0].line), lines);

  const unrelated = player(shimada.id, shimada.name, "別高校");
  await write("2025", [match("2025", 401, [unrelated, opponent])]);
  await buildZennihonSearchIndex(options);
  const oldId = query("search", { q: okamoto.name }).payload.results[0].playerId;
  const unrelatedId = query("search", { q: shimada.name }).payload.results[0].playerId;
  assert.equal(oldId, byOkamoto[0].playerId);
  assert.notEqual(unrelatedId, oldId);
});

test("links Tasaki's confirmed school and university entries for both career and H2H", async (t) => {
  const { options, write, query } = await fixture(t);
  const name = "田崎 彩織";
  const highSchool = player("11", name, "正智深谷高");
  const university = player("12", name, "筑波大");
  const opponent = player("13", "対戦 選手", "乙クラブ");
  const entry = (year, number, competitors) => match(year, number, competitors, {
    categoryName: "Women Singles", gender: "women", documentCode: `WS+WS${number}`,
  });
  await write("2011", [entry("2011", 401, [highSchool, opponent])]);
  await write("2012", [entry("2012", 401, [highSchool, opponent])]);
  await write("2015", [entry("2015", 401, [opponent, university])]);
  await buildZennihonSearchIndex(options);

  const candidates = query("search", { q: name }).payload.results;
  assert.equal(candidates.length, 1);
  const [tasaki] = candidates;
  const other = query("search", { q: opponent.name }).payload.results[0];
  const records = query("records", { playerId: tasaki.playerId }).payload;
  assert.deepEqual(records.events.map(({ event, playerOrgs }) => [event, playerOrgs]), [
    ["2015", ["筑波大"]], ["2012", ["正智深谷高"]], ["2011", ["正智深谷高"]],
  ]);
  const h2h = query("head-to-head", { playerAId: tasaki.playerId, playerBId: other.playerId }).payload;
  assert.deepEqual(h2h.summary, { playerAWins: 2, playerBWins: 1, totalMatches: 3 });
  assert.match(h2h.events[0].matchGroups[0].matches[0].line, /田崎彩織（筑波大）/);
  assert.match(h2h.events[2].matchGroups[0].matches[0].line, /田崎彩織（正智深谷高）/);

  await write("2015", [entry("2015", 401, [opponent, player("12", name, "別大学")])]);
  await buildZennihonSearchIndex(options);
  assert.equal(query("search", { q: name }).payload.results.length, 2);
});

test("links confirmed Omoda entries across the gap to her later All Japan results", async (t) => {
  const { options, write, query } = await fixture(t);
  const name = "面田 采巳";
  const opponent = player("80", "対戦 選手", "乙クラブ");
  const timeline = [
    ["2016", "卓栄Kid's"],
    ["2019", "ミキハウスJSC"],
    ["2020", "四天王寺高"],
    ["2022", "四天王寺高"],
    ["2023", "愛知工業大"],
  ];
  for (const [year, org] of timeline) {
    await write(year, [match(year, 401, [player("7", name, org), opponent], {
      documentCode: "WS+WS401", gender: "women", categoryName: "Women Singles",
    })]);
  }
  await buildZennihonSearchIndex(options);

  const { results } = query("search", { q: name }).payload;
  assert.equal(results.length, 1);
  const [{ playerId, affiliations }] = results;
  const expected = timeline.toReversed();
  assert.deepEqual(affiliations, expected.map(([event, org]) => ({ event, orgs: [org] })));
  const playerBId = query("search", { q: opponent.name }).payload.results[0].playerId;
  const records = query("records", { playerId }).payload;
  const h2h = query("head-to-head", { playerAId: playerId, playerBId }).payload;
  assert.equal(records.meta.returnedMatches, timeline.length);
  assert.equal(h2h.summary.totalMatches, timeline.length);
  assert.deepEqual(h2h.events.map(({ event }) => event), expected.map(([year]) => year));
  for (const [i, [, org]] of expected.entries()) {
    assert.ok(records.events[i].matchGroups[0].matches[0].line.startsWith(`面田采巳（${org}）`));
  }
});

test("reviewed character variants use the latest edition spelling in both search views", async (t) => {
  const { options, write, query } = await fixture(t);
  const opponent = player("90", "対戦 選手", "乙クラブ");
  const records = [
    ["2012", player("1", "斎藤 駿介", "新潟産業大附属高")],
    ["2013", player("2", "齋藤 駿介", "新潟産業大附属高")],
    ["2018", player("3", "齊藤 駿介", "新潟産業大")],
  ];
  for (const [year, entrant] of records) {
    await write(year, [match(year, 401, year === "2013" ? [opponent, entrant] : [entrant, opponent])]);
  }
  const source = path.join(options.archiveDir, "2012.json");
  const original = await fs.readFile(source);
  await buildZennihonSearchIndex(options);

  const candidate = query("search", { q: "齊藤駿介" }).payload.results[0];
  assert.equal(candidate.name, "齊藤 駿介");
  for (const [, { name }] of records) {
    assert.deepEqual(query("search", { q: name }).payload.results, [candidate]);
  }
  const career = query("records", { playerId: candidate.playerId }).payload;
  const opponentId = query("search", { q: opponent.name }).payload.results[0].playerId;
  const h2h = query("head-to-head", { playerAId: candidate.playerId, playerBId: opponentId }).payload;
  const lines = (result) => result.events.map(({ matchGroups }) => matchGroups[0].matches[0].line);
  assert.deepEqual(lines(career), [
    "齊藤駿介（新潟産業大）　4,-8,9,6　対戦選手（乙クラブ）",
    "対戦選手（乙クラブ）　4,-8,9,6　齊藤駿介（新潟産業大附属高）",
    "齊藤駿介（新潟産業大附属高）　4,-8,9,6　対戦選手（乙クラブ）",
  ]);
  assert.deepEqual(lines(h2h), lines(career));
  assert.deepEqual(h2h.summary, { playerAWins: 2, playerBWins: 1, totalMatches: 3 });
  assert.deepEqual(await fs.readFile(source), original);
});

test("later records of distinct entrants in the same draw keep a reviewed link from joining them", async (t) => {
  const { options, write, query } = await fixture(t);
  const club = "心成卓球クラブ";
  const older = player("1", "大城 晏菜", club);
  const recent = player("2", "仲里 晏菜", club);
  const entry = (year, number, competitors) => match(year, number, competitors, {
    documentCode: `WS+WS${number}`, gender: "women", categoryName: "Women Singles",
  });
  await write("2023", [entry("2023", 101, [older, a])]);
  await write("2025", [entry("2025", 101, [recent, a])]);
  await buildZennihonSearchIndex(options);
  const id = (q) => query("search", { q }).payload.results[0].playerId;
  assert.equal(id(older.name), id(recent.name));

  await write("2025", [entry("2025", 101, [recent, a]), entry("2025", 201, [older, d])]);
  await buildZennihonSearchIndex(options);
  assert.notEqual(id(older.name), id(recent.name));
});

test("the two excluded review groups remain distinct even with the same affiliation", async (t) => {
  const { options, write, query } = await fixture(t);
  const entry = (year, name, org, category) => match(year, 401, [player("1", name, org), d], {
    documentCode: `${category}+${category}401`, gender: "women", categoryName: category,
  });
  for (const [year, name, org, category] of [
    ["2011", "金子 瑞希", "和洋国府台女子高", "JG"],
    ["2012", "日吉 瑞希", "和洋国府台女子高", "JG"],
    ["2019", "枝松 亜実", "専修大", "WS"],
    ["2020", "加藤 亜実", "専修大", "WS"],
  ]) await write(year, [entry(year, name, org, category)]);
  await buildZennihonSearchIndex(options);
  const id = (q) => query("search", { q }).payload.results[0].playerId;
  assert.notEqual(id("金子瑞希"), id("日吉瑞希"));
  assert.notEqual(id("枝松亜実"), id("加藤亜実"));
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
  await write("2026", [match("2026", 401, [player(a.id, a.name, "新所属"), b], { overallScore: "L-W", gameScores: [] })], true);
  assert.notEqual(await getZennihonInputRevision(options.archiveDir, options.cacheDir), revision);
  await buildZennihonSearchIndex(options);
  const { payload } = query("head-to-head", { playerAId: aId, playerBId: bId });
  assert.deepEqual(payload.summary, { playerAWins: 1, playerBWins: 1, totalMatches: 2 });
  assert.equal(payload.events[0].matchGroups[0].matches[0].line, "張本智和（乙クラブ）　不戦勝　松島輝空（新所属）");
  assert.equal(payload.events[1].matchGroups[0].matches[0].documentCode, "MS+MS401");
  await write("2026", null, true);
  await assert.rejects(buildZennihonSearchIndex(options), /Invalid All Japan archive/);
  assert.equal(query("head-to-head", { playerAId: aId, playerBId: bId }).payload.summary.totalMatches, 2);
});

test("All Japan affiliation displays use halfwidth letters without changing raw affiliations or match links", async (t) => {
  const { options, write, query } = await fixture(t);
  const affiliation = "ＡＮＡ２（Ｊｒ．）";
  const original = match("2025", 401, [player(a.id, a.name, affiliation), b]);
  await write("2025", [original]);
  const archive = path.join(options.archiveDir, "2025.json");
  const originalBytes = await fs.readFile(archive);
  await buildZennihonSearchIndex(options);
  const aEntry = query("search", { q: a.name }).payload.results[0];
  const bEntry = query("search", { q: b.name }).payload.results[0];
  assert.deepEqual(aEntry.affiliations, [{ event: "2025", orgs: ["ANA２（Jr．）"] }]);
  assert.equal(aEntry.org, "ANA２（Jr．）");
  const records = query("records", { playerId: aEntry.playerId }).payload;
  assert.equal(records.meta.returnedMatches, 1);
  assert.deepEqual(records.events[0].playerOrgs, ["ANA２（Jr．）"]);
  const h2h = query("head-to-head", { playerAId: aEntry.playerId, playerBId: bEntry.playerId }).payload;
  assert.deepEqual(h2h.summary, { playerAWins: 1, playerBWins: 0, totalMatches: 1 });
  for (const event of [records.events[0], h2h.events[0]]) {
    const row = event.matchGroups[0].matches[0];
    assert.equal(row.documentCode, original.documentCode);
    assert.match(row.line, /松島輝空（ANA２（Jr．））　4,-8,9,6　張本智和（乙クラブ）/);
  }
  assert.deepEqual(await fs.readFile(archive), originalBytes);
});
