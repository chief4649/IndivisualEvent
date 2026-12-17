"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { halfwidthAffiliation } = require("../affiliation_display");

function readInlineFunctions(...names) {
  const html = fs.readFileSync(path.join(__dirname, "../public/index.html"), "utf8");
  const scriptStart = html.indexOf("<script>");
  const scriptEnd = html.indexOf("</script>", scriptStart);
  const source = html.slice(scriptStart, scriptEnd);
  return names.map((name) => {
    const start = source.indexOf(`      ${name}(`);
    assert.ok(start >= 0, `${name} exists`);
    const nextFunction = source.slice(start + 1).search(/\n      (?:async )?function /);
    return source.slice(start, nextFunction < 0 ? undefined : start + 1 + nextFunction);
  }).join("\n");
}

function createElement() {
  const element = {
    children: [],
    textContent: "",
    className: "",
    setAttribute() {},
    appendChild(child) { this.children.push(child); },
  };
  Object.defineProperty(element, "innerHTML", {
    set(value) {
      this.children = [];
      this._innerHTML = value;
    },
    get() { return this._innerHTML || ""; },
  });
  return element;
}

test("successful career search clears shared error and hides empty opponent org parentheses", async () => {
  const server = fs.readFileSync(path.join(__dirname, "../server.js"), "utf8");
  const formatterStart = server.indexOf("function getCompetitorDisplayNameForRecord(");
  const formatterEnd = server.indexOf("\nfunction getWinnerIndexFromOverallScore(", formatterStart);
  assert.ok(formatterStart >= 0 && formatterEnd > formatterStart);
  const formatterContext = vm.createContext({
    halfwidthAffiliation,
    translatePlayerWithOrg: (name) => name,
    translateOrg: (org) => org,
    getCompetitorNameCandidates: () => [],
    translatePlayerNameForRecord: (name) => name,
  });
  vm.runInContext(server.slice(formatterStart, formatterEnd), formatterContext);
  const scoreStart = server.indexOf("function formatGameScoresForRecord(");
  const scoreEnd = server.indexOf("\nfunction buildPlayerRecordLine(", scoreStart);
  const materializeStart = server.indexOf("function buildPlayerRecordLineFromRecord(");
  const materializeEnd = server.indexOf("\nfunction resolvePlayerRecordIndexedMatch(", materializeStart);
  assert.ok(scoreStart >= 0 && scoreEnd > scoreStart && materializeStart >= 0 && materializeEnd > materializeStart);
  vm.runInContext(`${server.slice(scoreStart, scoreEnd)}\n${server.slice(materializeStart, materializeEnd)}`, formatterContext);
  const missingOpponent = { name: "()", org: "", orgCode: "", players: [{ name: "()", orgCode: "" }] };
  assert.equal(formatterContext.formatCompetitorForRecord(missingOpponent, {}), "");
  assert.equal(formatterContext.formatCompetitorForRecord({ ...missingOpponent, name: "（）", players: [{ name: "（）" }] }, {}), "");
  const materialized = formatterContext.materializePlayerRecordMatch({ event: "5067", record: {
    left: { name: "GIONIS", org: "GRE", orgCode: "GRE", players: [{ name: "GIONIS", org: "GRE", orgCode: "GRE" }] },
    right: missingOpponent, overallScore: "3-0", gameScores: ["11-5"], leftIndex: 0,
  } }, {});
  const careerLine = materialized.line;
  assert.equal(careerLine, "GIONIS（GRE）　5　");

  const playerRecords = createElement();
  const playerRecordSource = { value: "wtt" };
  const statusMessages = [];
  const requests = [];
  const context = vm.createContext({
    URLSearchParams, AbortController,
    playerRecords, playerRecordSource,
    document: { createElement },
    setStatus: (message) => statusMessages.push(message),
    fetchWithTimeout: async (url) => { requests.push(new URL(url, "http://local").searchParams); return { status: 200, ok: true }; },
    readJsonResponse: async () => playerRecordSource.value === "zennihon" ? {
      events: [{ eventName: "2025年度", playerOrgs: ["甲大学", "乙クラブ"], matches: [
        { roundLabel: "決勝", line: "松島輝空（甲大学）　5　相手（乙クラブ）" },
      ] }],
    } : { events: [{ eventName: "GIONIS2013", matches: [
      { roundLabel: "R32", line: careerLine },
      { roundLabel: "R16", line: "PLAYER (A)　1-3　OTHER" },
    ] }] },
  });
  vm.runInContext("let playerRecordsRequestId = 0, playerRecordsController = null;\n" + readInlineFunctions(
    "function makeLoadingStatus", "function setBusy",
    "function renderPlayerRecords", "async function loadPlayerRecords",
  ), context);

  await context.loadPlayerRecords({ name: "GIONIS" });

  assert.deepEqual(statusMessages, [""]);
  const event = playerRecords.children[0];
  const group = event.children[1];
  const match = group.children[1];
  assert.equal(match.children[1].textContent, "GIONIS（GRE）　5");
  assert.doesNotMatch(match.children[1].textContent, /\(\s*\)/);
  assert.doesNotMatch(match.children[1].textContent, /TBD/);
  assert.match(match.children[1].textContent, /GIONIS.*5/);
  assert.equal(group.children[2].children[1].textContent, "PLAYER (A)　1-3　OTHER");
  assert.equal(requests[0].has("source"), false);

  playerRecordSource.value = "zennihon";
  await context.loadPlayerRecords({ name: "松島輝空", playerId: "test-id" });
  assert.equal(requests[1].get("source"), "zennihon");
  assert.equal(requests[1].get("playerId"), "test-id");
  const domesticEvent = playerRecords.children[0];
  assert.equal(domesticEvent.children.length, 2);
  assert.equal(domesticEvent.children[1].children[1].children[1].textContent, "松島輝空（甲大学）　5　相手（乙クラブ）");
});

test("the career organization filter uses raw labels even when two displayed affiliations look the same", () => {
  const source = fs.readFileSync(path.join(__dirname, "../server.js"), "utf8");
  function sourceRange(startName, endName) {
    const start = source.indexOf(`function ${startName}(`);
    return source.slice(start, source.indexOf(`\nfunction ${endName}(`, start));
  }
  const context = vm.createContext({
    halfwidthAffiliation,
    translatePlayerWithOrg: (name) => name,
    translateOrg: (org) => org,
    getCompetitorNameCandidates: (p) => [p.name],
    translatePlayerNameForRecord: (name) => name,
    getNameTranslationCandidates: (name) => [name],
    normalizePlayerTranslationKey: (name) => name,
    buildPlayerRecordMatchGroups: (matches) => [{ matches }],
  });
  vm.runInContext([
    sourceRange("getCompetitorDisplayNameForRecord", "getWinnerIndexFromOverallScore"),
    sourceRange("formatGameScoresForRecord", "buildPlayerRecordLine"),
    sourceRange("buildPlayerRecordLineFromRecord", "resolvePlayerRecordIndexedMatch"),
    sourceRange("filterIndexedPlayerRecordEventsByOrgFilter", "getLegacyPlayerRecordShardName"),
  ].join("\n"), context);
  const match = context.materializePlayerRecordMatch({ documentCode: "WS2604", record: {
    left: { name: "旧表示", org: "ＡＮＡ" }, right: { name: "旧表示", org: "ANA" }, leftIndex: 0, gameScores: ["11-9"],
  } }, {});
  assert.equal(match.line, "旧表示（ＡＮＡ）　9　旧表示（ANA）");
  const orgFilter = { translatedName: "選択した選手", orgLabels: new Set(["ＡＮＡ"]), names: new Set(["PLAYER"]) };
  const overrides = { playerOrgOverrides: { "PLAYER|ANA": "旧表示" } };
  const result = context.filterIndexedPlayerRecordEventsByOrgFilter({ events: [{ matches: [match] }] }, orgFilter, overrides);
  assert.equal(result.events.length, 1);
  const filteredMatch = result.events[0].matches[0];
  assert.equal(filteredMatch.line, "選択した選手（ＡＮＡ）　9　旧表示（ANA）");
  const displayed = context.displayAffiliationsInRecordMatch(filteredMatch);
  assert.equal(displayed.line, "選択した選手（ANA）　9　旧表示（ANA）");
  assert.equal(displayed.documentCode, "WS2604");
  assert.equal(displayed._displayLine, undefined);
});

test("career jump controls follow the result height and navigate to the career boundaries", () => {
  const controls = { hidden: true };
  const clicks = {};
  const jumps = [];
  const playerRecords = { offsetHeight: 0, scrollIntoView: ({ block }) => jumps.push(["records", block]) };
  const window = { innerHeight: 640, addEventListener: (type, handler) => { window[type] = handler; } };
  const elements = {
    "player-record-jumps": controls,
    "player-record-panel": { scrollIntoView: ({ block }) => jumps.push(["panel", block]) },
    "player-records-start": { addEventListener: (type, handler) => { clicks.start = handler; } },
    "player-records-end": { addEventListener: (type, handler) => { clicks.end = handler; } },
  };
  let onResultResize;
  const context = vm.createContext({
    playerRecords, window,
    document: { getElementById: (id) => elements[id] },
    ResizeObserver: class {
      constructor(handler) { onResultResize = handler; }
      observe(target) { assert.equal(target, playerRecords); }
    },
  });
  vm.runInContext(readInlineFunctions("function setupPlayerRecordJumps"), context);
  context.setupPlayerRecordJumps();
  assert.equal(controls.hidden, true);

  playerRecords.offsetHeight = 1200;
  onResultResize();
  assert.equal(controls.hidden, false);
  clicks.end();
  clicks.start();
  assert.deepEqual(jumps, [["records", "end"], ["panel", "start"]]);

  window.innerHeight = 1200;
  window.resize();
  assert.equal(controls.hidden, true);
  window.innerHeight = 640;
  window.resize();
  assert.equal(controls.hidden, false);
  playerRecords.offsetHeight = 0;
  onResultResize();
  assert.equal(controls.hidden, true);
});
