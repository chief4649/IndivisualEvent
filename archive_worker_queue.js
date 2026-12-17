"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { isRecordEventId } = require("./record_archive_identity");

const MAX_JOBS = 2048;
const KINDS = new Set(["events", "crawl", "h2h", "audit", "names", "zennihon", "nightly"]);
const STATUSES = new Set(["running", "complete", "failed", "idle"]);
const PHASES = new Set(["syncing", "processing", "publishing"]);

function createArchiveWorkerQueue(dataDir) {
  const directory = path.join(dataDir, ".record-worker");
  const filename = path.join(directory, "queue.json");
  let data;
  try {
    data = JSON.parse(fs.readFileSync(filename, "utf8"));
    if (!Array.isArray(data.jobs)) throw new Error("Malformed archive worker queue");
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    data = { jobs: [], worker: null, lastNightly: null, lastCrawl: null };
  }

  function save(next) {
    fs.mkdirSync(directory, { recursive: true });
    const temp = `${filename}.${process.pid}.tmp`;
    try {
      fs.writeFileSync(temp, JSON.stringify(next), { mode: 0o600 });
      fs.renameSync(temp, filename);
      data = next;
    } finally {
      fs.rmSync(temp, { force: true });
    }
  }

  function addEvents(eventIds, { changed = false } = {}) {
    const jobs = [...data.jobs];
    let count = 0;
    for (const eventId of [...new Set(eventIds)].filter(isRecordEventId)) {
      const existing = jobs.findIndex((job) => job.kind === "events" && job.eventIds[0] === eventId);
      if (existing >= 0 && !changed) continue;
      if (existing >= 0) jobs.splice(existing, 1);
      if (jobs.length >= MAX_JOBS) throw new Error("Archive worker queue is full");
      jobs.push({ id: randomUUID(), kind: "events", eventIds: [eventId] });
      count += 1;
    }
    if (count) save({ ...data, jobs });
    return count;
  }

  function enqueue(kind, args = []) {
    if (!["crawl", "h2h", "audit", "names", "zennihon"].includes(kind)) throw new Error("Invalid archive worker job");
    const existing = data.jobs.find((job) => job.kind === kind);
    if (existing) return existing;
    if (data.jobs.length >= MAX_JOBS) throw new Error("Archive worker queue is full");
    const job = { id: randomUUID(), kind, args };
    save({ ...data, jobs: [...data.jobs, job] });
    return job;
  }

  function report(body) {
    const { kind, status } = body || {};
    if (!KINDS.has(kind) || !STATUSES.has(status)) throw new Error("Invalid archive worker status");
    const now = new Date().toISOString();
    const terminal = status === "complete" || status === "failed";
    const worker = {
      kind, status, checkedAt: now,
      ...(status === "running" && PHASES.has(body.phase) ? { phase: body.phase } : {}),
      ...(typeof body.message === "string" ? { message: body.message.slice(0, 240) } : {}),
    };
    const done = new Set(status === "complete" && Array.isArray(body.jobIds) ? body.jobIds : []);
    const next = { ...data, worker };
    if (done.size) next.jobs = data.jobs.filter((job) => !done.has(job.id));
    if (kind === "crawl" || kind === "nightly") {
      const startedAt = status === "running"
        ? (data.lastCrawl?.status === "running" ? data.lastCrawl.startedAt : now)
        : data.lastCrawl?.startedAt || now;
      next.lastCrawl = { ...worker, startedAt, ...(terminal ? { finishedAt: now, ok: status === "complete" } : {}) };
      if (kind === "nightly" && terminal) next.lastNightly = next.lastCrawl;
    }
    save(next);
    return { ok: true };
  }

  return { addEvents, enqueue, report, state: () => data };
}

module.exports = { createArchiveWorkerQueue };
