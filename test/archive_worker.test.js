const test = require("node:test");
const assert = require("node:assert/strict");
const worker = require("../archive_worker");

test("nightly scheduler uses 03:30 JST boundary", () => {
  assert.equal(worker.dueNightly(new Date("2026-12-16T18:29:00.000Z")), false);
  assert.equal(worker.dueNightly(new Date("2026-12-16T18:30:00.000Z")), true);
  assert.equal(worker.isoDayJst(new Date("2026-12-16T18:30:00.000Z")), "2026-12-17");
  assert.equal(worker.nightlyDate(new Date("2026-12-16T18:29:59.000Z")), "2026-12-16");
});

test("archive paths reject traversal and secret/config uploads", () => {
  assert.equal(worker.safeName("wtt-records/123.json"), "wtt-records/123.json");
  for (const name of ["../secret", "/absolute", "a/../b", "a\\b", ".env", "secrets.json"]) {
    assert.throws(() => worker.safeName(name));
  }
});

test("authorized job shapes map to the expected local commands", () => {
  assert.equal(worker.validateJob({ id: "e1", kind: "events", eventIds: ["321"] }), true);
  assert.equal(worker.validateJob({ id: "e2", kind: "events", eventIds: ["../../x"] }), false);
  assert.deepEqual(worker.commandFor({ kind: "events", eventIds: ["321", "322"] }), [
    "server.js", ["--archive-worker-events", "--event", "321,322"],
  ]);
  assert.deepEqual(worker.commandFor({ kind: "crawl", args: ["--newest-first", "--force", "--keep-raw"] }), [
    "crawl_wtt_archives.js", ["--newest-first", "--force", "--keep-raw"],
  ]);
  assert.deepEqual(worker.commandFor({ kind: "h2h" }), ["server.js", ["--build-head-to-head-index"]]);
  assert.deepEqual(worker.commandFor({ kind: "audit" }), ["server.js", ["--archive-worker-audit"]]);
  assert.deepEqual(worker.commandFor({ kind: "names" }), ["server.js", ["--archive-worker-names"]]);
  assert.equal(worker.validateJob({ id: "e3", kind: "events", eventIds: ["TTE3410"] }), true);
  assert.deepEqual(worker.commandFor({ kind: "crawl", args: ["--event", "TTE3410,321", "--take", "120", "--keep-raw"] }), [
    "crawl_wtt_archives.js", ["--event", "TTE3410,321", "--take", "120", "--keep-raw"],
  ]);
  assert.deepEqual(worker.commandFor({ kind: "crawl", args: ["--include-para-backlog"] }), [
    "crawl_wtt_archives.js", ["--include-para-backlog", "--keep-raw"],
  ]);
  assert.throws(() => worker.commandFor({ kind: "crawl", args: ["--event", "--force"] }), /Invalid crawl option/);
});

test("polling runs the due JST night crawl once, then also dispatches daytime work", async () => {
  const dispatched = [];
  const state = { tokens: {} };
  const api = {
    date: new Date("2026-12-17T06:00:00.000Z"),
    getState: async () => ({ jobs: [{ id: "job-1", kind: "events", eventIds: ["TTE3410"] }] }),
    executeJob: async (job) => { dispatched.push(job.id); return true; },
    persistState: () => {},
  };
  await worker.runOnce(state, api);
  await worker.runOnce(state, api);
  assert.deepEqual(dispatched, ["nightly-2026-12-17", "job-1"]);
});
