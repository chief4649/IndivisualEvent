"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { buildMatchCoverageEntries } = require("../match_coverage_audit");
const { runNightlyMatchCoverage, selectCoverageEvents } = require("../nightly_match_coverage");

const match = (number) => ({
  matchType: "individual", source: "wtt", categoryName: "Men Singles", discipline: "singles",
  documentCode: `TTEMSINGLES-----------R32-00${number}100----------`,
  roundKey: "round_of_32", roundLabel: "Round of 32", overallScore: "3-0", resultStatus: "OFFICIAL",
  competitors: [{ name: "ALPHA Player" }, { name: "BETA Player" }], gameScores: ["11-6", "11-7", "11-8"],
});

test("nightly coverage checks recent competitions and rotates old or previously unchecked ones", () => {
  const events = ["3001", "3002", "3003", "3004", "3005"].map((eventId, index) => ({
    eventId, endDate: `2026-10-${10 + index}`,
  }));
  const attempted = { "3005": "2026-12-02", "3004": "2026-12-03" };
  const selected = selectCoverageEvents(events, ["3005", "3004"], attempted, 2).map(({ eventId }) => eventId);
  assert.deepEqual(selected, ["3005", "3003"]);
  const next = selectCoverageEvents(events, [], { ...attempted, "3003": "2026-12-04" }, 2);
  assert.deepEqual(next.map(({ eventId }) => eventId), ["3002", "3001"]);
});

test("the audit logs only confirmed omissions and verifies actual H2H shard rows", async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "nightly-match-coverage-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const official = [match(1), match(2)];
  const complete = buildMatchCoverageEntries(official);
  const partial = buildMatchCoverageEntries([match(1)]);
  fs.writeFileSync(path.join(directory, "00.json"), [
    { event: { event: "3086" }, match: match(1) },
    ...official.map((row) => ({ event: { event: "3087", title: "Second" }, match: row })),
  ].map((row) => JSON.stringify(row)).join("\n"));

  const logs = [];
  const attempted = {};
  const stats = await runNightlyMatchCoverage({
    events: ["3086", "3087", "3088"].map((eventId) => ({ eventId, title: eventId })),
    attempted,
    fetchOfficial: async (id) => {
      if (id === "3088") throw new Error("upstream unavailable");
      return official;
    },
    readViews: async (id) => {
      assert.notEqual(id, "3088", "no stored data is used as a substitute for an unavailable official source");
      return {
        original: id === "3086" ? complete : null,
        originalSource: id === "3086" ? "raw_before_cleanup" : "not_retained",
        output: complete,
        playerRecordsExpected: complete,
        playerRecords: id === "3086" ? partial : complete,
        h2hExpected: complete,
        h2hDirectory: directory,
      };
    },
    saveProgress() {},
    log: (report) => logs.push(report),
  });
  assert.deepEqual(logs.map((report) => report.eventId), ["3086"]);
  assert.deepEqual(logs[0].gaps.map(({ stage, count }) => [stage, count]), [["player_records", 1], ["head_to_head", 1]]);
  assert.equal(logs[0].gaps[1].matches[0].reason, "missing_match");
  assert.equal(stats.officialUnavailable, 1);
  assert.equal(stats.originalCompared, 1);
  assert.equal(stats.headToHeadCompared, 2);
  assert.equal(Object.keys(attempted).length, 3);
});

test("production audit CLI distinguishes independent official, stored original and search views", (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "match-coverage-cli-"));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const eventId = "5999";
  fs.mkdirSync(path.join(dataDir, "wtt-records"));
  const rawPath = path.join(dataDir, "wtt-records", `${eventId}.json`);
  const original = JSON.stringify([match(1)]);
  fs.writeFileSync(rawPath, original);
  fs.writeFileSync(path.join(dataDir, "wtt-date-index.json"), JSON.stringify({
    [eventId]: { eventName: "WTT Audit Fixture", startDate: "2025-03-11", endDate: "2025-03-16" },
  }));
  const run = () => execFileSync(process.execPath, ["-e", `
    global.fetch = async (url) => {
      if (new URL(url).pathname.endsWith(${JSON.stringify(`/${eventId}/officialresult/officialresult.json`)})) {
        return new Response(${JSON.stringify(JSON.stringify([match(1), match(2)]))});
      }
      throw new Error("unexpected network request");
    };
    process.argv.push("--audit-match-coverage", "--event", ${JSON.stringify(eventId)});
    require("./server");
  `], { cwd: path.resolve(__dirname, ".."), env: { ...process.env, DATA_DIR: dataDir }, encoding: "utf8", timeout: 10000 });
  const lines = run().trim().split("\n");
  assert.equal(lines.length, 1);
  assert.ok(lines[0].startsWith("[match-coverage] "));
  const report = JSON.parse(lines[0].slice("[match-coverage] ".length));
  assert.equal(report.eventId, eventId);
  assert.equal(report.original, "raw");
  assert.deepEqual(report.gaps.map(({ stage }) => stage), ["original", "record_output", "player_records", "head_to_head"]);
  assert.ok(report.gaps.every(({ count }) => count === 1));
  assert.equal(fs.readFileSync(rawPath, "utf8"), original, "the audit never repairs or replaces records");

  const headerOnly = JSON.stringify([match(1), match(2)].map(({ documentCode }) => ({
    documentCode, fullResults: "OFFICIAL", match_card: null, extended_info: null, messagePayload: null,
  })));
  fs.writeFileSync(rawPath, headerOnly);
  fs.mkdirSync(path.join(dataDir, "wtt-records-slim"));
  fs.writeFileSync(path.join(dataDir, "wtt-records-slim", `${eventId}.json`), JSON.stringify([match(1), match(2)]));
  const headerReport = JSON.parse(run().trim().slice("[match-coverage] ".length));
  assert.deepEqual(headerReport.gaps.map(({ stage, count }) => [stage, count]), [["original", 2]]);
  assert.ok(headerReport.gaps[0].matches.every(({ reason }) => reason === "missing_result_details"));
  assert.equal(fs.readFileSync(rawPath, "utf8"), headerOnly);
});
