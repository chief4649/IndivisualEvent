"use strict";

const { strict: assert } = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { createArchiveWorkerQueue } = require("../archive_worker_queue");

test("worker acknowledgement cannot clear a more recent archive revision", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "worker-queue-"));
  t.after(() => fs.rmSync(dir, { force: true, recursive: true }));
  const queue = createArchiveWorkerQueue(dir);
  assert.equal(queue.addEvents(["3216", "3216", "../fake"]), 1);
  assert.equal(queue.addEvents(["3216"]), 0);
  const firstId = queue.state().jobs[0].id;
  assert.equal(queue.addEvents(["3216"], { changed: true }), 1);
  const secondId = queue.state().jobs[0].id;
  assert.notEqual(firstId, secondId);
  queue.report({ kind: "events", status: "complete", jobIds: [firstId] });
  assert.equal(createArchiveWorkerQueue(dir).state().jobs[0].id, secondId);
  queue.report({ kind: "events", status: "failed", jobIds: [secondId] });
  assert.equal(queue.state().jobs.length, 1);
  queue.report({ kind: "events", status: "complete", jobIds: [secondId] });
  assert.equal(createArchiveWorkerQueue(dir).state().jobs.length, 0);
});
