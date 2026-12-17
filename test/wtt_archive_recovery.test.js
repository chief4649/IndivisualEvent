"use strict";

const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const {
  getProcessedMatches,
  renderOutput,
  restoreWttArchiveFromVerifiedCopy,
  writeWttArchiveIfNotSmaller,
} = require("../extract_individual_matches");

const eventId = "3378";
const documentCode = "TTEXTEAM--------------FNL-00010000--------";
const seal = (bytes) => ({ bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") });

function finalMatch() {
  const teams = [{ name: "China", org: "CHN" }, { name: "Japan", org: "JPN" }];
  const rubber = (order, discipline, left, right, overallScore, gameScores) => ({
    order, discipline, overallScore, gameScores, resultStatus: "OFFICIAL",
    competitors: [{ name: left, org: "CHN" }, { name: right, org: "JPN" }],
  });
  return {
    id: "final", eventId, documentCode, matchType: "team", subEventType: "Mixed Teams", categoryName: "Mixed Teams",
    gender: "mixed", discipline: "teams", roundLabel: "FINAL", roundKey: "final", resultStatus: "OFFICIAL",
    startDateLocal: "2026-12-06T19:00:00", overallScore: "3-0", competitors: teams, teams, gameScores: [],
    singles: [
      rubber(1, "doubles", "LIN Shidong / KUAI Man", "MATSUSHIMA Sora / ODO Satsuki", "3-0", ["11-6", "11-7", "11-3"]),
      rubber(2, "singles", "WANG Chuqin", "HARIMOTO Tomokazu", "2-1", ["11-7", "11-8", "6-11"]),
      rubber(3, "singles", "SUN Yingsha", "HARIMOTO Miwa", "3-0", ["15-13", "11-6", "11-4"]),
    ],
  };
}

function makeArchives(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wtt-archive-recovery-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const archive = path.join(root, "original");
  const slim = path.join(root, "slim");
  fs.mkdirSync(archive);
  fs.mkdirSync(slim);
  const originalPath = path.join(archive, `${eventId}.json`);
  const slimPath = path.join(slim, `${eventId}.json`);
  const damaged = [{ eventId, documentCode, fullResults: "OFFICIAL", match_card: null }];
  const original = Buffer.from(JSON.stringify(damaged));
  const verified = Buffer.from(JSON.stringify([finalMatch()]));
  const proof = { original: seal(original), verified: seal(verified) };
  fs.writeFileSync(originalPath, original);
  fs.writeFileSync(slimPath, verified);
  return { root, archive, slim, originalPath, slimPath, original, verified, damaged, proof };
}

test("promotes only the verified bytes, keeps the defective source and renders the final offline", async (t) => {
  const { root, archive, slim, originalPath, original, verified, proof } = makeArchives(t);
  const noNetwork = t.mock.method(globalThis, "fetch", async () => { throw new Error("network disabled for archive test"); });
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-10T00:00:00Z") });
  assert.equal(restoreWttArchiveFromVerifiedCopy(archive, slim, eventId, proof), true);
  assert.equal(restoreWttArchiveFromVerifiedCopy(archive, slim, eventId, proof), false);
  assert.deepEqual(fs.readFileSync(originalPath), verified);
  assert.deepEqual(fs.readFileSync(path.join(archive, ".recovery-originals", `${eventId}-${proof.original.sha256}.json`)), original);

  const result = await getProcessedMatches({
    source: "wtt", event: eventId, ja: true, originalWttOutput: true,
    wttArchiveDir: archive, cacheDir: root, wttArchiveIndexPath: path.join(root, "archive-index.json"),
  });
  assert.equal(noNetwork.mock.callCount(), 0);
  assert.equal(result.normalized.length, 1);
  assert.deepEqual(result.normalized[0].singles.map((single) => single.gameScores), finalMatch().singles.map((single) => single.gameScores));
  for (const score of [/8-1/, /6,7,3/, /7,8,-6/, /13,6,4/]) assert.match(renderOutput(result), score);
});

test("does not alter an archive when the saved copy, match identities or original do not qualify", (t) => {
  const { archive, slim, slimPath, originalPath, original, verified, proof } = makeArchives(t);
  const tampered = Buffer.from(verified.toString().replace("15-13", "15-12"));
  assert.equal(tampered.length, verified.length);
  fs.writeFileSync(slimPath, tampered);
  assert.equal(restoreWttArchiveFromVerifiedCopy(archive, slim, eventId, proof), false);
  assert.deepEqual(fs.readFileSync(originalPath), original);

  const otherCode = Buffer.from(JSON.stringify([{ ...finalMatch(), documentCode: "different-final" }]));
  fs.writeFileSync(slimPath, otherCode);
  assert.equal(restoreWttArchiveFromVerifiedCopy(archive, slim, eventId, { ...proof, verified: seal(otherCode) }), false);
  assert.deepEqual(fs.readFileSync(originalPath), original);

  fs.writeFileSync(originalPath, verified);
  assert.equal(restoreWttArchiveFromVerifiedCopy(archive, slim, eventId, { original: seal(verified), verified: seal(otherCode) }), false);
  assert.deepEqual(fs.readFileSync(originalPath), verified);
  assert.equal(fs.existsSync(path.join(archive, ".recovery-originals")), false);
});

test("even a forced refresh cannot replace played team games with metadata or a smaller scorecard", (t) => {
  const { archive, originalPath, verified, damaged } = makeArchives(t);
  fs.writeFileSync(originalPath, verified);
  assert.equal(writeWttArchiveIfNotSmaller(archive, eventId, damaged, { force: true }).reason, "unusable_payload");
  const partial = finalMatch();
  partial.singles[0].gameScores.pop();
  assert.equal(writeWttArchiveIfNotSmaller(archive, eventId, [partial], { force: true }).reason, "missing_team_score_details");
  assert.deepEqual(fs.readFileSync(originalPath), verified);

  const correction = finalMatch();
  correction.singles[0].gameScores[0] = "11-5";
  assert.equal(writeWttArchiveIfNotSmaller(archive, eventId, [correction]).written, true);
  assert.deepEqual(JSON.parse(fs.readFileSync(originalPath)), [correction]);
});

test("mixed-team totals include games awarded in an official walkover", async (t) => {
  const { root, archive, originalPath } = makeArchives(t);
  const match = finalMatch();
  match.overallScore = "3-1";
  match.singles[0].overallScore = "0-3 WO";
  match.singles[0].competitors[0].irm = "WO";
  match.singles[0].gameScores = ["0-11", "0-11", "0-11"];
  match.singles.push({ ...match.singles[2], order: 4 });
  fs.writeFileSync(originalPath, JSON.stringify([match]));
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-10T00:00:00Z") });
  t.mock.method(globalThis, "fetch", async () => { throw new Error("network disabled for archive test"); });

  const result = await getProcessedMatches({
    source: "wtt", event: eventId, ja: true, originalWttOutput: true,
    wttArchiveDir: archive, cacheDir: root, wttArchiveIndexPath: path.join(root, "archive-index.json"),
  });
  assert.match(renderOutput(result), /【8-4】/);
  assert.equal(result.normalized[0].singles[0].overallScore, "0-3 WO");
});
