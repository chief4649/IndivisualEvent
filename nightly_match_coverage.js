"use strict";

const fs = require("node:fs");
const path = require("node:path");
const readline = require("node:readline");
const { setTimeout: delay } = require("node:timers/promises");
const { buildMatchCoverageEntries, makeMatchCoverageEntry, findMatchCoverageGaps } = require("./match_coverage_audit");

const SAMPLE_LIMIT = 12;

function selectCoverageEvents(events, recentEventIds, attempted, limit) {
  const recent = new Set(recentEventIds);
  const ranked = [...events].sort((a, b) =>
    String(attempted[a.eventId] || "").localeCompare(String(attempted[b.eventId] || "")) ||
    b.endDate.localeCompare(a.endDate) || a.eventId.localeCompare(b.eventId));
  const first = ranked.filter(({ eventId }) => recent.has(eventId)).slice(0, Math.ceil(limit / 2));
  const selected = new Set(first.map(({ eventId }) => eventId));
  return [...first, ...ranked.filter(({ eventId }) => !selected.has(eventId))].slice(0, limit);
}

async function readHeadToHeadCoverageRows(directory, eventIds) {
  const rows = new Map([...eventIds].map((eventId) => [eventId, []]));
  const markers = [...eventIds].flatMap((eventId) => [
    `"event":${JSON.stringify(eventId)}`,
    ...(/^\d+$/.test(eventId) ? [`"event":${eventId},`, `"event":${eventId}}`] : []),
  ]);
  const files = await fs.promises.readdir(directory);
  for (const name of files.filter((name) => /^[a-f0-9]{2}\.jsonl?$/i.test(name))) {
    const input = fs.createReadStream(path.join(directory, name), { encoding: "utf8" });
    const lines = readline.createInterface({ input, crlfDelay: Infinity });
    try {
      for await (const line of lines) {
        if (!markers.some((marker) => line.includes(marker))) continue;
        let entry;
        try { entry = JSON.parse(line); } catch { continue; }
        const eventRows = rows.get(String(entry?.event?.event ?? ""));
        if (!eventRows || !entry?.match) continue;
        const row = makeMatchCoverageEntry(entry.match, entry.match.parent);
        if (row) eventRows.push(row);
      }
    } finally {
      lines.close();
      input.destroy();
    }
  }
  return rows;
}

function recordGaps(report, stage, expected, actual, headerOnlyCodes = []) {
  if (!Array.isArray(expected) || !Array.isArray(actual)) return;
  const gaps = findMatchCoverageGaps(expected, actual);
  if (headerOnlyCodes.length && gaps.length) {
    const headers = new Set(headerOnlyCodes);
    for (const gap of gaps) {
      if (gap.reason === "missing_match" && (headers.has(gap.documentCode) || headers.has(gap.parentDocumentCode))) {
        gap.reason = "missing_result_details";
      }
    }
  }
  if (gaps.length) report.gaps.push({ stage, count: gaps.length, matches: gaps.slice(0, SAMPLE_LIMIT) });
}

async function runNightlyMatchCoverage({ events, attempted = {}, delayMs = 0, fetchOfficial, readViews, saveProgress, log }) {
  const stats = {
    startedAt: new Date().toISOString(), finishedAt: null,
    attempted: 0, verified: 0, officialUnavailable: 0, localUnchecked: 0,
    originalCompared: 0, headToHeadCompared: 0, gapEvents: 0,
  };
  const pending = [];
  const publish = (report) => {
    if (!report.gaps.length) return;
    stats.gapEvents += 1;
    log(report);
  };
  for (const event of events) {
    if (stats.attempted > 0 && delayMs > 0) await delay(delayMs);
    stats.attempted += 1;
    attempted[event.eventId] = new Date().toISOString();
    saveProgress(stats, attempted);
    let matches;
    try { matches = await fetchOfficial(event.eventId); } catch { /* Not a confirmed omission. */ }
    const expected = buildMatchCoverageEntries(matches).filter((row) => row.hasResult);
    if (!expected.length) {
      stats.officialUnavailable += 1;
      continue;
    }
    stats.verified += 1;
    let views;
    try { views = await readViews(event.eventId, matches); } catch {
      stats.localUnchecked += 1;
      continue;
    }
    const report = { eventId: event.eventId, title: event.title, original: views.originalSource, gaps: [] };
    if (Array.isArray(views.original)) stats.originalCompared += 1;
    recordGaps(report, "original", expected, views.original, views.originalHeaderOnlyCodes);
    recordGaps(report, "record_output", expected, views.output);
    recordGaps(report, "player_records", views.playerRecordsExpected, views.playerRecords);
    if (views.h2hDirectory && views.h2hExpected.length) {
      pending.push({ report, directory: views.h2hDirectory, expected: views.h2hExpected });
    } else {
      if (Array.isArray(views.h2hFallback)) stats.headToHeadCompared += 1;
      recordGaps(report, "head_to_head", views.h2hExpected, views.h2hFallback);
      publish(report);
    }
  }

  // Batch archived events by shard directory so the base H2H files are streamed once.
  const directories = new Map();
  for (const entry of pending) {
    if (!directories.has(entry.directory)) directories.set(entry.directory, []);
    directories.get(entry.directory).push(entry);
  }
  for (const [directory, entries] of directories) {
    const eventIds = new Set(entries.map(({ report }) => report.eventId));
    let indexed = null;
    try { indexed = await readHeadToHeadCoverageRows(directory, eventIds); } catch {
      stats.localUnchecked += entries.length;
    }
    for (const { report, expected } of entries) {
      if (indexed) {
        stats.headToHeadCompared += 1;
        recordGaps(report, "head_to_head", expected, indexed.get(report.eventId));
      }
      publish(report);
    }
  }
  stats.finishedAt = new Date().toISOString();
  saveProgress(stats, attempted);
  return stats;
}

module.exports = { readHeadToHeadCoverageRows, runNightlyMatchCoverage, selectCoverageEvents };
