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
