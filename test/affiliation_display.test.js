"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { halfwidthAffiliation } = require("../affiliation_display");
const { applyFilters, buildJaRoundContext, readRules, renderOutput } = require("../extract_individual_matches");

test("only fullwidth Latin letters change in displayed affiliations", () => {
  assert.equal(halfwidthAffiliation("ＡＮＡ／ｚ（Ｂ２）　ﾁｰﾑ+＆①"), "ANA／z（B２）　ﾁｰﾑ+＆①");
});

test("record output normalizes affiliations after dictionary lookup without changing names, filters or JSON", () => {
  const participant = (id, name, org) => ({ id, name, org, players: [{ id, name, org }] });
  const match = {
    source: "zennihon", matchType: "individual", discipline: "singles", gender: "women",
    categoryName: "Women Singles", roundKey: "final", roundLabel: "決勝", documentCode: "WS+WS2901",
    description: "Women Singles", teams: [], singles: [], overallScore: "3-0", gameScores: ["11-4", "11-8", "11-9"],
    competitors: [participant("19", "ＡＫＩ（Ｊｒ．）", "ＡＮＡ"), participant("29", "乙 選手", "Ｂｃクラブ２")],
  };
  const before = structuredClone(match);
  const translations = {
    players: {}, teams: { "ＡＮＡ": "ＡＮＡ東京２" }, rounds: {}, headers: {},
    playerOrgOverrides: { "ＡＫＩ（Ｊｒ．）|ＡＮＡ": "ＡＫＩ（代表）" },
  };
  const result = { filtered: [match], translations, rules: readRules(), jaRoundContext: buildJaRoundContext([match]) };
  assert.match(renderOutput({ ...result, args: { ja: true, omitSetCounts: true } }), /ＡＫＩ（代表）（ANA東京２）　4,8,9　乙選手（Bcクラブ２）/);
  for (const args of [{ en: true }, { list: true }, {}]) {
    const text = renderOutput({ ...result, args });
    assert.match(text, /ＡＫＩ（Ｊｒ．）.*ANA/);
    assert.match(text, /Bcクラブ２/);
  }
  assert.deepEqual(applyFilters([match], { contains: "ANA" }, translations), [match]);
  assert.deepEqual(applyFilters([match], { contains: "ＡＮＡ" }, translations), [match]);
  assert.deepEqual(JSON.parse(renderOutput({ ...result, args: { json: true } })), [before]);
  assert.deepEqual(match, before);
});

test("team affiliation formatting cannot swap the two competitors in a rubber", () => {
  const match = {
    source: "wtt", matchType: "team", discipline: "teams", gender: "men", categoryName: "Men Teams",
    roundKey: "final", roundLabel: "Final", overallScore: "0-1", competitors: [],
    teams: [{ name: "左チーム", org: "Ａ組" }, { name: "右チーム", org: "A組" }],
    singles: [{
      order: 1, discipline: "singles", overallScore: "0-3", gameScores: ["3-11", "4-11", "5-11"],
      competitors: [{ name: "左選手", org: "Ａ組" }, { name: "右選手", org: "A組" }],
    }],
  };
  const translations = { players: {}, teams: { "左チーム": "ＳＣ左", "右チーム": "ＳＣ右" }, rounds: {}, headers: {} };
  const result = { filtered: [match], translations, rules: readRules(), jaRoundContext: buildJaRoundContext([match]) };
  const before = structuredClone(match);
  const output = renderOutput({ ...result, args: { ja: true, omitSetCounts: true } });
  assert.match(output, /SC右　1-0　SC左/);
  assert.match(output, /○右選手　3,4,5　左選手/);
  assert.deepEqual(match, before);
});
