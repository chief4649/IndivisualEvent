"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { getPlayerIdentityAliases, getPlayerIdentityKey } = require("../player_identity_aliases");

function serverHelpers() {
  const source = fs.readFileSync(path.join(__dirname, "../server.js"), "utf8");
  const context = vm.createContext({
    getPlayerIdentityAliases, getPlayerIdentityKey,
    headToHeadPlayerKeyMatchCaches: new WeakMap(),
    TRANSLATIONS_PATH: "unused",
    readTranslations: () => ({players: {"FALCK Mattias": "ファルク", "KARLSSON Mattias": "M.カールソン", "KARLSSON Kristian": "K.カールソン", "MOREGARD Truls": "モーレゴード"}}),
    syncTranslationsFromSharedSource: async () => {},
    collectPlayerSearchArchiveCandidates: async () => [],
    sendJson: (response, code, body) => Object.assign(response, {code, body}),
  });
  for (const name of ["normalizePlayerSearchText", "getCanonicalPlayerSearchNameKey", "getPlayerSearchIdentityKey", "buildPlayerNameSearchValues", "playerRecordNameMatchesNeedle", "getHeadToHeadIndexPlayerKeys", "getPlayerNameDisplayPriority", "comparePlayerSearchResult", "getPlayerSearchScore", "mergePlayerSearchResultCandidate", "addPlayerSearchResultCandidate", "handlePlayerSearchApi"]) {
    const signature = source.indexOf(`function ${name}(`);
    const start = source.lastIndexOf("\n", signature) + 1;
    const end = source.indexOf("\n}", signature) + 2;
    vm.runInContext(source.slice(start, end), context);
  }
  return context;
}

test("only confirmed spelling and surname aliases share identity, in either name order", () => {
  for (const [first, second] of [["MOREGARDH Truls", "Truls MOREGARD"], ["Mattias FALCK", "KARLSSON Mattias"]]) {
    assert.equal(getPlayerIdentityKey(first), getPlayerIdentityKey(second));
    assert.equal(getPlayerIdentityKey(first.toLowerCase()), getPlayerIdentityKey(second));
    assert.ok(getPlayerIdentityAliases(first).some(name => getPlayerIdentityKey(name) === getPlayerIdentityKey(second)));
  }
  for (const other of ["KARLSSON Kristian", "FALCK Kristian", "Mattias Other"]) {
    assert.notEqual(getPlayerIdentityKey("Mattias FALCK"), getPlayerIdentityKey(other));
  }
  assert.notEqual(getPlayerIdentityKey("FONSECA Daniela"), getPlayerIdentityKey("FONSECA CARRAZANA Daniela"));
});

test("production candidate API merges confirmed identities even with different historical Japanese labels", async () => {
  const helpers = serverHelpers();
  for (const query of ["Mattias", "FALCK", "Mattias KARLSSON", "MOREGARDH Truls"]) {
    const response = {};
    await helpers.handlePlayerSearchApi(new URL(`http://test/api/players/search?q=${encodeURIComponent(query)}`), response);
    assert.equal(response.code, 200);
    assert.equal(response.body.results.length, 1, query);
  }
  const response = {};
  await helpers.handlePlayerSearchApi(new URL("http://test/api/players/search?q=KARLSSON"), response);
  assert.equal(response.body.results.length, 2);
});

test("production search expands aliases without changing the raw record names", () => {
  const helpers = serverHelpers();
  const values = Array.from(helpers.buildPlayerNameSearchValues("Mattias KARLSSON"));
  assert.ok(values.includes("falck mattias"));
  assert.ok(values.includes("mattias falck"));
  assert.ok(values.includes("karlsson mattias"));
  assert.ok(Array.from(helpers.buildPlayerNameSearchValues("Truls MOREGARD")).includes("moregardh truls"));
  assert.equal(helpers.getPlayerSearchIdentityKey("FALCK Mattias", "ファルク"), helpers.getPlayerSearchIdentityKey("Mattias KARLSSON", "M.カールソン"));
  assert.notEqual(helpers.getPlayerSearchIdentityKey("KARLSSON Kristian", "カールソン"), helpers.getPlayerSearchIdentityKey("Mattias KARLSSON", "カールソン"));
  const record = { name: "Mattias KARLSSON" };
  helpers.buildPlayerNameSearchValues(record.name);
  assert.equal(record.name, "Mattias KARLSSON");
});

test("existing production H2H/career player keys cover both surnames without rebuilding", () => {
  const helpers = serverHelpers();
  const index = { players: { "falck mattias": ["new"], "mattias karlsson": ["old"], "karlsson kristian": ["other"] } };
  for (const query of ["Mattias FALCK", "KARLSSON Mattias"]) {
    assert.deepEqual(Array.from(helpers.getHeadToHeadIndexPlayerKeys(index, [query])).sort(), ["falck mattias", "mattias karlsson"]);
  }
});
