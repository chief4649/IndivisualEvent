const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { parseSchedule, parseResult } = require("../dakar_results");
const fixture = name => fs.readFileSync(path.join(__dirname, "fixtures", name), "utf8");

test("Dakar official schedule has unique completed cards in three categories", () => {
  const entries = parseSchedule(fixture("dakar-schedule.html"));
  assert.equal(entries.length, 151);
  assert.equal(new Set(entries.map(e => e.code)).size, 151);
  assert.equal(entries.filter(e => e.code.startsWith("TTEM")).length, 64);
  assert.equal(entries.filter(e => e.code.startsWith("TTEW")).length, 64);
  assert.equal(entries.filter(e => e.code.startsWith("TTEX")).length, 23);
});

test("Dakar singles keeps real game scores without duplicate mobile rows", () => {
  const entry = parseSchedule(fixture("dakar-schedule.html"))[0];
  const html = fixture("dakar-singles.html");
  const match = parseResult(html, entry);
  assert.equal(match.competitors[0].name, "KAWAKAMI Ryuusei");
  assert.deepEqual(match.gameScores, ["11-5", "11-5", "11-7"]);
  assert.equal(match.overallScore, "3-0");
  assert.throws(() => parseResult(html.replace('>7</td>', '>11</td>'), entry));
  assert.throws(() => parseResult("", entry));
});

test("Dakar mixed doubles preserves both players and a lost game", () => {
  const entry = parseSchedule(fixture("dakar-schedule.html")).find(e => e.code === "TTEXDOUBLES-----------FNL-000100--");
  const match = parseResult(fixture("dakar-doubles.html"), entry);
  assert.equal(match.competitors[0].players.length, 2);
  assert.equal(match.competitors[0].players[1].name, "MATSUSHIMA Miku");
  assert.deepEqual(match.gameScores, ["11-9", "10-12", "11-6", "13-11"]);
  assert.equal(match.roundLabel, "Finals");
});

test("Dakar archive identity and provenance remain independent of numeric ITTF IDs", () => {
  const identity = require("../record_archive_identity");
  assert.equal(identity.normalizeRecordEventId("dakar2026"), "DAKAR2026");
  assert.equal(identity.isRecordArchiveFilename("DAKAR2026.json"), true);
  const { isWttPayloadSourceCompatible } = require("../extract_individual_matches");
  const entry = parseSchedule(fixture("dakar-schedule.html"))[0];
  const match = parseResult(fixture("dakar-singles.html"), entry);
  assert.equal(isWttPayloadSourceCompatible([match], "DAKAR2026"), true);
  assert.equal(isWttPayloadSourceCompatible([{ ...match, recordSource: "ittf" }], "DAKAR2026"), false);
});
