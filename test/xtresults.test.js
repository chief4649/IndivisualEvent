const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { fetchOfficialResultsCached, normalizeOfficialResultItem, getWttEventLifecycleMeta } = require("../extract_individual_matches");

test("3378 fetches current ITTF results while the event is in progress and retains team details", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "xtresults-"));
  const originalFetch = global.fetch;
  const payload = require("./fixtures/3378-team.json");
  const urls = [];
  global.fetch = async url => {
    urls.push(String(url));
    return new Response(JSON.stringify(payload));
  };
  try {
    const options = { skipWttArchiveWrite: true, wttArchiveDir: dir, wttArchiveIndexPath: path.join(dir, "index.json") };
    const meta = await getWttEventLifecycleMeta("3378", options);
    assert.equal(meta.endDate, "2026-12-06");
    const result = await fetchOfficialResultsCached("wtt", "3378", 1200, dir, true, options);
    assert.equal(result.length, 1);
    assert.equal(urls.length, 1);
    const url = new URL(urls[0]);
    assert.equal(url.hostname, "wtt-website-api-vm-frontdoor-hhaec5epbhdyfugz.a01.azurefd.net");
    assert.equal(url.searchParams.get("EventId"), "3378");
    assert.equal(url.searchParams.get("include_match_card"), "true");
    const match = normalizeOfficialResultItem(result[0]);
    assert.equal(match.matchType, "team");
    assert.equal(match.singles.length, 4);
    assert.ok(match.singles.every(single => single.gameScores.length > 0));
  } finally {
    global.fetch = originalFetch;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("3378 explicit refresh retains saved rubbers on an upstream error or a same-count header response", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-10T00:00:00Z") });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "xtresults-refresh-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const archive = path.join(dir, "3378.json");
  const index = path.join(dir, "index.json");
  const payload = require("./fixtures/3378-team.json");
  const stored = JSON.stringify(payload.map(normalizeOfficialResultItem));
  const headers = payload.map(({ eventId, documentCode, subEventType, fullResults, startDateLocal }) =>
    ({ eventId, documentCode, subEventType, fullResults, startDateLocal, match_card: null }));
  fs.writeFileSync(archive, stored);
  fs.writeFileSync(index, JSON.stringify({ 3378: { archived: true } }));
  let count = 0;
  t.mock.method(globalThis, "fetch", async () => ++count === 1
    ? new Response("", { status: 500 })
    : new Response(JSON.stringify(headers)));

  for (const responseCount of [1, 2]) {
    const result = await fetchOfficialResultsCached("wtt", "3378", 1200, dir, true, {
      originalWttOutput: true, wttArchiveDir: dir, wttArchiveIndexPath: index,
    });
    assert.equal(count, responseCount);
    assert.equal(result[0].singles.length, 4);
    assert.ok(result[0].singles.every((single) => single.gameScores.length > 0));
    assert.equal(fs.readFileSync(archive, "utf8"), stored);
  }
});
