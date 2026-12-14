"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  buildMatchCoverageEntries,
  makeMatchCoverageEntry,
  findMatchCoverageGaps,
} = require("../match_coverage_audit");

const played = (documentCode, extra = {}) => ({
  documentCode,
  matchType: "individual",
  categoryName: "Men Singles",
  roundLabel: "Final",
  overallScore: "3-1",
  gameScores: ["11-8", "8-11", "11-7", "11-9"],
  competitors: [{ id: "a", name: "A" }, { id: "b", name: "B" }],
  ...extra,
});

test("reports a missing document code even when match counts are equal", () => {
  const expected = [makeMatchCoverageEntry(played("MATCH-A"))];
  const actual = [makeMatchCoverageEntry(played("MATCH-B"))];
  assert.deepEqual(findMatchCoverageGaps(expected, actual).map((gap) => [gap.documentCode, gap.reason]), [["MATCH-A", "missing_match"]]);
});

test("normalizes case and trailing dashes and excludes unplayed placeholders", () => {
  const entries = buildMatchCoverageEntries([
    played("ABC---"),
    played("SCHEDULED", { overallScore: "0-0", gameScores: [], resultStatus: "SCHEDULED" }),
    played("WALKOVER", { overallScore: "W-L", gameScores: [], resultStatus: "WO" }),
    played("LIVE", { overallScore: "1-0", gameScores: [], resultStatus: "LIVE" }),
  ]);
  assert.deepEqual(entries.map((entry) => entry.documentCode), ["ABC"]);
  assert.deepEqual(findMatchCoverageGaps(entries, [makeMatchCoverageEntry(played("abc"))]), []);
});

test("flattens team rubbers and distinguishes rubbers sharing a parent code by roster", () => {
  const team = {
    matchType: "team", documentCode: "TIE-1", categoryName: "Men Teams", roundLabel: "Final",
    overallScore: "3-1", teams: [{ id: "team-a" }, { id: "team-b" }],
    singles: [
      played("RUBBER-1", { competitors: [{ id: "a", name: "A" }, { id: "b", name: "B" }] }),
      played("RUBBER-2", { competitors: [{ id: "c", name: "C" }, { id: "d", name: "D" }] }),
    ],
  };
  const entries = buildMatchCoverageEntries([team]);
  assert.deepEqual(entries.map(({ kind, documentCode, parentDocumentCode }) => [kind, documentCode, parentDocumentCode]), [
    ["team", "TIE-1", undefined], ["rubber", "RUBBER-1", "TIE-1"], ["rubber", "RUBBER-2", "TIE-1"],
  ]);
  const expected = [makeMatchCoverageEntry(played("TIE-1")), entries[1]];
  const actual = [makeMatchCoverageEntry(team), { ...entries[1], participantRoster: ["other", "roster"] }];
  assert.deepEqual(findMatchCoverageGaps(expected, actual).map((gap) => [gap.documentCode, gap.reason]), [["TIE-1", "missing_match"], ["RUBBER-1", "missing_match"]]);
});

test("reports missing game detail when the match exists", () => {
  const expected = makeMatchCoverageEntry(played("DETAIL-1"));
  const actual = makeMatchCoverageEntry(played("DETAIL-1", { gameScores: ["11-8", "8-11"] }));
  assert.deepEqual(findMatchCoverageGaps([expected], [actual]), [{
    documentCode: "DETAIL-1", categoryName: "Men Singles", roundLabel: "Final",
    reason: "missing_game_scores", expectedGameCount: 4, actualGameCount: 2,
  }]);
});
