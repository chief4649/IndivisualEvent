#!/usr/bin/env node

const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");

const {
  DEFAULT_DATA_DIR,
  DEFAULT_TAKE,
  WTT_SUSPICIOUS_RESULT_COUNTS,
  getProcessedMatches,
  getWttEventLifecycleMeta,
  fetchBornanEventMeta,
  getWttPayloadFormat,
  isWttPayloadSourceCompatible,
  normalizeWttCoveragePayload,
  updateWttArchiveIndexEntry,
  writeWttArchiveIfNotSmaller,
} = require("./extract_individual_matches");
const { updatePlayerRecordCandidateIndexForEvents } = require("./build_player_records_index");
const { applyWttEventMetadataOverride } = require("./wtt_event_metadata_overrides");
const { refreshWttDateIndex } = require("./wtt_calendar");
const { refreshParaCalendar } = require("./ittf_para_calendar");
const { buildMatchCoverageEntries } = require("./match_coverage_audit");

const DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : DEFAULT_DATA_DIR;
const WTT_ARCHIVE_DIR = path.join(DATA_DIR, "wtt-records");
const WTT_SLIM_ARCHIVE_DIR = path.join(DATA_DIR, "wtt-records-slim");
const ITTF_ARCHIVE_DIR = path.join(DATA_DIR, "ittf-records");
const ITTF_SLIM_ARCHIVE_DIR = path.join(DATA_DIR, "ittf-records-slim");
const PLAYER_RECORD_EVENT_INDEX_DIR = path.join(DATA_DIR, "player-records-index", "event-records");
const HEAD_TO_HEAD_INDEX_MANIFEST_PATH = path.join(DATA_DIR, "player-records-index", "head-to-head-manifest.json");
const WTT_ARCHIVE_INDEX_PATH = path.join(DATA_DIR, "wtt-archive-index.json");
const WTT_DATE_INDEX_PATH = path.join(DATA_DIR, "wtt-date-index.json");
const WTT_SEARCH_INDEX_PATH = path.join(DATA_DIR, "wtt-search-index.json");
const TEAM_DETAIL_AUDIT_VERSION = 1;
const TEAM_DETAIL_AUDIT_TTL_MS = 7 * 24 * 60 * 60 * 1000;

function getTeamMatchDocumentCode(item) {
  return String(item?.documentCode ?? item?.match_card?.documentCode ?? "").trim();
}

function getMissingTeamMatchDetails(payload) {
  return (Array.isArray(payload) ? payload : [])
    .filter((item) => {
      const isNormalizedTeam = item?.matchType === "team";
      const card = item?.match_card;
      const rawCategory = item?.subEventType ?? card?.subEventName ?? "";
      const isRawTeam = Boolean(card?.teamParentData) || /\bteams?$/i.test(String(rawCategory).trim());
      if (!isNormalizedTeam && !isRawTeam) return false;

      // Pool standings contribute aggregate-only team rows; the official match-card API has no rubber detail for them.
      if (isNormalizedTeam && item?.source === "wtt") return false;

      const submatches = isNormalizedTeam
        ? item?.singles
        : card?.teamParentData?.extended_info?.matches;
      if (Array.isArray(submatches) && submatches.length > 0) return false;

      const score = String(item?.overallScore ?? card?.overallScores ?? item?.overallScores ?? "").trim();
      if (!/\d+\s*[-–:]\s*\d+/.test(score) || /\b(?:WO|W\/O|WALKOVER)\b/i.test(score)) return false;
      const status = String(item?.resultStatus ?? item?.fullResults ?? card?.resultStatus ?? "").toUpperCase();
      return !["SCHEDULED", "LIVE", "IN-PROGRESS", "IN_PROGRESS", "PENDING", "PROVISIONAL"].includes(status);
    })
    .map(getTeamMatchDocumentCode)
    .filter(Boolean)
    .sort();
}

function hasRecentTeamDetailAudit(entry, missingCodes, now = Date.now()) {
  if (entry?.teamDetailAuditVersion !== TEAM_DETAIL_AUDIT_VERSION) return false;
  if (!Array.isArray(entry?.teamDetailsMissingAfterRefresh)) return false;
  if (JSON.stringify([...entry.teamDetailsMissingAfterRefresh].sort()) !== JSON.stringify(missingCodes)) return false;
  const auditedAt = Date.parse(String(entry.teamDetailsAuditedAt || ""));
  return Number.isFinite(auditedAt) && now - auditedAt < TEAM_DETAIL_AUDIT_TTL_MS;
}

function syncArchiveTitlesFromDateIndex() {
  const archiveIndex = readJson(WTT_ARCHIVE_INDEX_PATH);
  const dateIndex = readJson(WTT_DATE_INDEX_PATH);
  let updated = 0;

  for (const [eventId, archiveEntry] of Object.entries(archiveIndex)) {
    const eventName = String(dateIndex[eventId]?.eventName || "").trim();
    if (!eventName || !archiveEntry || archiveEntry.title === eventName) continue;
    archiveEntry.title = eventName;
    updated += 1;
  }

  if (updated > 0) {
    const tempPath = `${WTT_ARCHIVE_INDEX_PATH}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tempPath, `${JSON.stringify(archiveIndex, null, 2)}\n`, "utf8");
    fs.renameSync(tempPath, WTT_ARCHIVE_INDEX_PATH);
  }
  return updated;
}

const ARCHIVE_COMPLETENESS_VERSION = 3;

function parseArgs(argv) {
  const args = {
    from: "",
    to: "",
    limit: 20,
    delayMs: 2000,
    take: DEFAULT_TAKE,
    force: false,
    includeActive: false,
    dryRun: false,
    skipDerivedIndexes: false,
    skipH2hIndex: false,
    keepRaw: false,
    auditCoverage: false,
    auditSuspicious: false,
    newestFirst: false,
    includeParaBacklog: false,
    paraOnly: false,
    events: [],
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const next = argv[index + 1];
    switch (arg) {
      case "--from":
        args.from = String(next || "").trim();
        index += 1;
        break;
      case "--to":
        args.to = String(next || "").trim();
        index += 1;
        break;
      case "--limit":
        args.limit = Number(next);
        index += 1;
        break;
      case "--delay-ms":
        args.delayMs = Number(next);
        index += 1;
        break;
      case "--take":
        args.take = Number(next);
        index += 1;
        break;
      case "--event":
      case "-e":
        args.events.push(...String(next || "").split(",").map((value) => value.trim()).filter(Boolean));
        index += 1;
        break;
      case "--force":
        args.force = true;
        break;
      case "--include-active":
        args.includeActive = true;
        break;
      case "--dry-run":
        args.dryRun = true;
        break;
      case "--skip-derived-indexes":
        args.skipDerivedIndexes = true;
        break;
      case "--skip-h2h-index":
        args.skipH2hIndex = true;
        break;
      case "--keep-raw":
        args.keepRaw = true;
        break;
      case "--audit-coverage":
        args.auditCoverage = true;
        break;
      case "--audit-suspicious":
        args.auditSuspicious = true;
        break;
      case "--newest-first":
        args.newestFirst = true;
        break;
      case "--include-para-backlog":
        args.includeParaBacklog = true;
        break;
      case "--para-only":
        args.paraOnly = true;
        args.includeParaBacklog = true;
        break;
      case "--help":
      case "-h":
        printHelp(0);
        break;
      default:
        if (arg.startsWith("-")) {
          throw new Error(`Unknown option: ${arg}`);
        }
        args.events.push(...arg.split(",").map((value) => value.trim()).filter(Boolean));
    }
  }

  if (!Number.isFinite(args.limit) || args.limit < 1) {
    args.limit = 20;
  }
  if (!Number.isFinite(args.delayMs) || args.delayMs < 0) {
    args.delayMs = 2000;
  }
  if (!Number.isFinite(args.take) || args.take < 1) {
    args.take = DEFAULT_TAKE;
  }

  return args;
}

function printHelp(exitCode = 0) {
  console.log([
    "Usage:",
    "  node crawl_wtt_archives.js --from 2026-01 --to 2026-12 --limit 20",
    "  node crawl_wtt_archives.js --event 3360,3361 --include-active",
    "",
    "Options:",
    "  --from YYYY-MM[-DD]  Include events ending on or after this date/month",
    "  --to YYYY-MM[-DD]    Include events starting on or before this date/month",
    "  --limit N           Maximum events to fetch in this run, default 20",
    "  --delay-ms N        Delay between API fetches, default 2000",
    `  --take N            WTT API page size, default ${DEFAULT_TAKE}`,
    "  --event ID[,ID]     Fetch specific event IDs",
    "  --force             Re-fetch even when wtt-records/{event}.json exists",
    "  --include-active    Also fetch events that are not finished yet",
    "  --dry-run           Print planned work without fetching",
    "  --skip-derived-indexes  Do not build slim records or player-record event indexes",
    "  --skip-h2h-index    Do not rebuild the head-to-head index after archiving",
    "  --keep-raw          Keep wtt-records/{event}.json after derived files are built",
    "  --audit-coverage    Compare crawled event match coverage with stored snapshots",
    "  --audit-suspicious  Re-fetch finished archives with low or capped match counts",
  ].join("\n"));
  process.exit(exitCode);
}

function readJson(filePath) {
  if (!fs.existsSync(filePath)) {
    return {};
  }
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

function normalizeDateBoundary(value, endOfRange = false) {
  const text = String(value || "").trim();
  if (!text) {
    return "";
  }
  const monthMatch = text.match(/^(\d{4})-(\d{1,2})$/);
  if (monthMatch) {
    const year = monthMatch[1];
    const month = String(Number(monthMatch[2])).padStart(2, "0");
    if (!endOfRange) {
      return `${year}-${month}-01`;
    }
    const lastDay = new Date(Number(year), Number(month), 0).getDate();
    return `${year}-${month}-${String(lastDay).padStart(2, "0")}`;
  }
  const dateMatch = text.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (dateMatch) {
    return `${dateMatch[1]}-${String(Number(dateMatch[2])).padStart(2, "0")}-${String(Number(dateMatch[3])).padStart(2, "0")}`;
  }
  throw new Error(`Invalid date: ${value}`);
}

function isIsoDate(value) {
  return /^\d{4}-\d{2}-\d{2}$/.test(String(value || ""));
}

function getTodayIso() {
  return new Date().toISOString().slice(0, 10);
}

function isFinished(entry) {
  return isIsoDate(entry?.endDate) && entry.endDate < getTodayIso();
}

function archivePath(eventId) {
  const normalizedId = String(eventId).trim();
  if (/^TTE\d+$/i.test(normalizedId)) {
    const canonicalPath = path.join(ITTF_ARCHIVE_DIR, `${normalizedId}.json`);
    const legacyPath = path.join(WTT_ARCHIVE_DIR, `${normalizedId}.json`);
    return fs.existsSync(canonicalPath) ? canonicalPath : legacyPath;
  }
  return path.join(WTT_ARCHIVE_DIR, `${normalizedId}.json`);
}

function slimArchivePath(eventId) {
  const normalizedId = String(eventId).trim();
  const archiveDir = /^TTE\d+$/i.test(normalizedId) ? ITTF_SLIM_ARCHIVE_DIR : WTT_SLIM_ARCHIVE_DIR;
  return path.join(archiveDir, `${normalizedId}.json`);
}

function archiveOutputDir(eventId) {
  return /^TTE\d+$/i.test(String(eventId || "").trim()) ? ITTF_ARCHIVE_DIR : WTT_ARCHIVE_DIR;
}

function playerRecordEventIndexPath(eventId) {
  return path.join(PLAYER_RECORD_EVENT_INDEX_DIR, `${String(eventId).trim()}.json`);
}

function getArchiveStats(eventId) {
  const eventIndexPath = playerRecordEventIndexPath(eventId);
  const stats = {
    rawExists: false,
    rawCount: 0,
    slimExists: false,
    slimCount: 0,
    rawFormat: "missing",
    slimFormat: "missing",
    rawSourceCompatible: true,
    slimSourceCompatible: true,
    eventIndexExists: fs.existsSync(eventIndexPath) && fs.statSync(eventIndexPath).size > 0,
    teamDetailsMissingDocumentCodes: [],
  };

  let preferredTeamPayload = null;
  for (const [kind, filePath] of [["raw", archivePath(eventId)], ["slim", slimArchivePath(eventId)]]) {
    if (!fs.existsSync(filePath)) {
      continue;
    }
    const payload = JSON.parse(fs.readFileSync(filePath, "utf8"));
    stats[`${kind}Exists`] = true;
    stats[`${kind}Count`] = Array.isArray(payload) ? payload.length : 0;
    stats[`${kind}Format`] = getWttPayloadFormat(payload);
    stats[`${kind}SourceCompatible`] = isWttPayloadSourceCompatible(payload, eventId, {
      wttArchiveIndexPath: WTT_ARCHIVE_INDEX_PATH,
      wttDateIndexPath: WTT_DATE_INDEX_PATH,
    });
    if (kind === "slim" && stats.slimCount > 0) preferredTeamPayload = payload;
    else if (!preferredTeamPayload && stats.rawCount > 0) preferredTeamPayload = payload;
  }
  stats.teamDetailsMissingDocumentCodes = getMissingTeamMatchDetails(preferredTeamPayload);
  stats.teamDetailsIncomplete = stats.teamDetailsMissingDocumentCodes.length > 0;

  // Player records and H2H read the slim archive when it exists. A large RAW
  // file must not hide a truncated slim archive from crawl completeness checks.
  return {
    ...stats,
    count: stats.slimExists && stats.slimCount > 0 ? stats.slimCount : stats.rawCount,
    mismatched: stats.rawExists && stats.slimExists && stats.rawCount !== stats.slimCount,
    sourceMismatched: stats.rawExists && stats.slimExists && stats.rawFormat !== stats.slimFormat,
    sourceIncompatible: !stats.rawSourceCompatible || !stats.slimSourceCompatible,
    slimMissing: stats.rawExists && !stats.slimExists,
    eventIndexMissing: (stats.rawCount > 0 || stats.slimCount > 0) && !stats.eventIndexExists,
  };
}

function getArchiveMatchCount(eventId) {
  return getArchiveStats(eventId).count;
}

function isSuspiciousArchiveCount(count, entry) {
  return WTT_SUSPICIOUS_RESULT_COUNTS.has(count) && entry?.archiveCompletenessVersion !== ARCHIVE_COMPLETENESS_VERSION;
}

function isAuditSuspiciousCount(count) {
  return count <= 30 || WTT_SUSPICIOUS_RESULT_COUNTS.has(count) || count === DEFAULT_TAKE;
}

function getResultDateRange(items) {
  const dates = [];
  for (const item of Array.isArray(items) ? items : []) {
    const value = item?.startDateLocal
      || item?.match_card?.matchDateTime?.startDateLocal
      || item?.match_card?.matchDateTime?.startDateUTC;
    const match = String(value || "").match(/(\d{4})[-/](\d{1,2})[-/](\d{1,2})/);
    if (match) {
      dates.push(`${match[1]}-${String(match[2]).padStart(2, "0")}-${String(match[3]).padStart(2, "0")}`);
    }
  }
  dates.sort();
  return { min: dates[0] || "", max: dates.at(-1) || "" };
}

function isResultDateCompatible(items, startDate, endDate) {
  const range = getResultDateRange(items);
  if (!range.min || !range.max || !isIsoDate(startDate) || !isIsoDate(endDate)) {
    return true;
  }
  const lower = new Date(`${startDate}T00:00:00Z`);
  lower.setUTCDate(lower.getUTCDate() - 45);
  const upper = new Date(`${endDate}T00:00:00Z`);
  upper.setUTCDate(upper.getUTCDate() + 45);
  return new Date(`${range.min}T00:00:00Z`) >= lower
    && new Date(`${range.max}T00:00:00Z`) <= upper;
}

function isTransientCrawlSkip(entry) {
  const reason = String(entry?.crawlSkipReason || "");
  return reason === "zero_matches"
    || reason.startsWith("error:")
    || reason.includes("Timed out fetching")
    || reason.includes("fetch failed");
}

function isPotentiallyPartialArchive(entry, archiveCount) {
  if (!archiveCount) {
    return false;
  }

  if (!entry?.archived) {
    return true;
  }

  if (entry?.forced && isFinished(entry)) {
    return true;
  }

  const endDate = String(entry?.endDate || "").slice(0, 10);
  const fetchedAt = String(entry?.archiveVerifiedAt || entry?.archivedAt || entry?.lastFetchedAt || "").slice(0, 10);
  if (/^\d{4}-\d{2}-\d{2}$/.test(endDate) && /^\d{4}-\d{2}-\d{2}$/.test(fetchedAt) && fetchedAt < endDate) {
    return true;
  }

  return false;
}

function selectCrawlCandidates(candidates, args) {
  const backlog = candidates.filter((entry) => entry.paraBacklog);
  const regular = candidates.filter((entry) => !entry.paraBacklog);
  const quota = Math.min(backlog.length, args.paraOnly || regular.length === 0 ? args.limit
    : Math.min(5, Math.max(args.limit > 1 ? 1 : 0, Math.floor(args.limit / 4))));
  return [...backlog.slice(0, quota), ...regular.slice(0, args.limit - quota), ...backlog.slice(quota)].slice(0, args.limit);
}

function buildCandidates(args) {
  const dateIndex = readJson(WTT_DATE_INDEX_PATH);
  const searchIndex = readJson(WTT_SEARCH_INDEX_PATH);
  const archiveIndex = readJson(WTT_ARCHIVE_INDEX_PATH);
  const from = normalizeDateBoundary(args.from, false);
  const to = normalizeDateBoundary(args.to, true);
  const requestedEvents = new Set(args.events.map((eventId) => String(eventId).trim()).filter(Boolean));
  const hasExplicitEvents = requestedEvents.size > 0;
  const eventIds = requestedEvents.size
    ? requestedEvents
    : new Set([
      ...Object.keys(dateIndex),
      ...Object.keys(searchIndex),
      ...Object.keys(archiveIndex),
    ]);

  const candidates = [...eventIds]
    .filter((id) => !args.paraOnly || dateIndex[id]?.calendarSource || searchIndex[id]?.calendarSource)
    .map((eventId) => {
      const entry = applyWttEventMetadataOverride(eventId, {
        ...(archiveIndex[eventId] || {}),
        ...(searchIndex[eventId] || {}),
        ...(dateIndex[eventId] || {}),
      });
      const startDate = entry.startDate || "";
      const endDate = entry.endDate || "";
      const archiveStats = getArchiveStats(eventId);
      const teamDetailsNeedRefresh = archiveStats.teamDetailsIncomplete
        && !hasRecentTeamDetailAudit(entry, archiveStats.teamDetailsMissingDocumentCodes);
      const archiveCount = archiveStats.count;
      const hasArchiveFile = [archivePath(eventId), slimArchivePath(eventId)].some((filePath) => fs.existsSync(filePath));
      const partialArchive = isPotentiallyPartialArchive(entry, archiveCount);
      return {
        eventId,
        title: entry.eventName || entry.title || "",
        source: entry.source || "wtt",
        startDate,
        endDate,
        activeOfficialResults: entry.resultSource === "ettu" &&
          startDate <= new Date().toISOString().slice(0, 10) && !isFinished(entry),
        archived: archiveCount > 0,
        archiveCount,
        archiveStats,
        suspiciousArchive: isSuspiciousArchiveCount(archiveCount, entry)
          || archiveStats.slimMissing
          || archiveStats.eventIndexMissing
          || archiveStats.sourceMismatched
          || archiveStats.sourceIncompatible
          || teamDetailsNeedRefresh
          || (archiveStats.mismatched && archiveStats.slimCount <= 30),
        teamDetailsNeedRefresh,
        teamDetailsMissingCount: archiveStats.teamDetailsMissingDocumentCodes.length,
        auditSuspicious: Boolean(args.auditSuspicious && hasArchiveFile && isAuditSuspiciousCount(archiveCount)),
        partialArchive,
        crawlSkipped: Boolean(entry.crawlSkipped) && !isTransientCrawlSkip(entry),
        crawlSkipReason: entry.crawlSkipReason || "",
        finished: isFinished(entry),
        calendarSource: entry.calendarSource || null,
        resultStartDate: entry.resultStartDate || null,
        resultEndDate: entry.resultEndDate || null,
        paraBacklog: Boolean(args.includeParaBacklog && entry.calendarSource && !archiveCount),
      };
    })
    .filter((candidate) => {
      if (dateIndex[candidate.eventId]?.cancelled || searchIndex[candidate.eventId]?.cancelled) return false;
      if (!candidate.paraBacklog && from && candidate.endDate && candidate.endDate < from) {
        return false;
      }
      if (!candidate.paraBacklog && to && candidate.startDate && candidate.startDate > to) {
        return false;
      }
      if (args.auditSuspicious) {
        return candidate.finished && candidate.auditSuspicious;
      }
      if (!hasExplicitEvents && !args.includeActive && !candidate.finished && !candidate.activeOfficialResults) {
        return false;
      }
      if (!args.force && candidate.archived && !candidate.suspiciousArchive && !candidate.partialArchive && !candidate.activeOfficialResults) {
        return false;
      }
      if (!hasExplicitEvents && !args.force && candidate.crawlSkipped) {
        return false;
      }
      return true;
    })
    .sort((left, right) => {
      const leftDate = left.startDate || left.endDate || "";
      const rightDate = right.startDate || right.endDate || "";
      if (leftDate !== rightDate) {
        return args.newestFirst
          ? rightDate.localeCompare(leftDate)
          : leftDate.localeCompare(rightDate);
      }
      return args.newestFirst
        ? Number(right.eventId) - Number(left.eventId)
        : Number(left.eventId) - Number(right.eventId);
    });
  return selectCrawlCandidates(candidates, args);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function markCrawlSkipped(candidate, reason) {
  const reasonText = String(reason || "");
  if (
    reasonText === "not_finished" ||
    reasonText === "zero_matches" ||
    reasonText === "unusable_payload" ||
    reasonText === "missing_team_score_details" ||
    reasonText.startsWith("smaller_payload:") ||
    reasonText.startsWith("error:") ||
    reasonText.startsWith("result_date_outside_event_window:") ||
    reasonText.includes("Timed out fetching") ||
    reasonText.includes("fetch failed")
  ) {
    return;
  }

  updateWttArchiveIndexEntry(WTT_ARCHIVE_INDEX_PATH, candidate.eventId, {
    source: candidate.source || "wtt",
    title: candidate.title || "",
    startDate: candidate.startDate || null,
    endDate: candidate.endDate || null,
    crawlSkipped: true,
    crawlSkipReason: reason,
    crawlSkippedAt: new Date().toISOString(),
  });
}

function runNodeScript(args, options = {}) {
  return execFileSync(process.execPath, args, {
    cwd: __dirname,
    env: {
      ...process.env,
      DATA_DIR,
    },
    encoding: "utf8",
    stdio: [options.input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
    input: options.input,
    timeout: options.timeout,
  });
}

function captureCoverageOriginal(eventId, rawPath, originals) {
  if (fs.statSync(rawPath).size > 12 * 1024 * 1024) return;
  const payload = JSON.parse(fs.readFileSync(rawPath, "utf8"));
  const normalized = normalizeWttCoveragePayload(payload);
  originals[eventId] = buildMatchCoverageEntries(normalized);
}

function printCoverageFindings(output) {
  for (const line of String(output || "").split(/\r?\n/)) {
    if (line.startsWith("[match-coverage] ")) console.log(line);
  }
}

function buildDerivedArchiveFiles(eventId, args) {
  if (args.skipDerivedIndexes) {
    return {
      skipped: true,
      rawDeleted: false,
    };
  }

  const rawPath = archivePath(eventId);
  const slimPath = slimArchivePath(eventId);
  const eventIndexPath = playerRecordEventIndexPath(eventId);
  const rawExists = fs.existsSync(rawPath);
  if (!rawExists && !fs.existsSync(slimPath)) {
    throw new Error(`stored archive missing: ${rawPath} / ${slimPath}`);
  }

  const slimOutput = rawExists
    ? runNodeScript(["build_wtt_slim_records.js", rawPath]).trim()
    : "using existing slim archive";
  if (!fs.existsSync(slimPath) || fs.statSync(slimPath).size <= 0) {
    throw new Error(`slim archive was not created: ${slimPath}`);
  }

  const eventIndexOutput = runNodeScript([
    "-r",
    "./runtime_legacy_ittf_patch.js",
    "server.js",
    "--build-player-record-event-index",
    "--event",
    String(eventId),
    "--force",
  ]).trim();
  if (!fs.existsSync(eventIndexPath) || fs.statSync(eventIndexPath).size <= 0) {
    throw new Error(`player record event index was not created: ${eventIndexPath}`);
  }

  const derivedStats = getArchiveStats(eventId);
  if (
    !derivedStats.slimExists ||
    derivedStats.slimCount === 0 ||
    (derivedStats.rawExists && derivedStats.rawCount !== derivedStats.slimCount)
  ) {
    throw new Error(
      `derived archive validation failed for ${eventId}: raw=${derivedStats.rawCount} slim=${derivedStats.slimCount}`,
    );
  }

  const candidateIndexResult = updatePlayerRecordCandidateIndexForEvents([eventId]);

  let rawDeleted = false;
  const isParaCalendarEvent = Boolean(readJson(WTT_DATE_INDEX_PATH)[eventId]?.calendarSource);
  const isEttuEvent = applyWttEventMetadataOverride(eventId).resultSource === "ettu";
  if (!args.keepRaw && !isParaCalendarEvent && !isEttuEvent && rawExists) {
    if (args.auditCoverage) {
      try {
        captureCoverageOriginal(String(eventId), rawPath, args.coverageOriginals);
      } catch (error) {
        console.error(`match-coverage capture failed: ${eventId} ${error?.message || error}`);
      }
    }
    fs.rmSync(rawPath, { force: true });
    rawDeleted = !fs.existsSync(rawPath);
  }
  if (rawExists && !rawDeleted) {
    try {
      runNodeScript([
        "--max-old-space-size=112", "--max-semi-space-size=4",
        "-r", "./runtime_legacy_ittf_patch.js", "server.js", "--build-wtt-output-index", "--event", String(eventId),
      ], { timeout: 75_000 });
    } catch (error) {
      console.warn(`[wtt-output-index] ${eventId}: ${error?.message || error}`);
    }
  }

  return {
    skipped: false,
    rawDeleted,
    slimBytes: fs.statSync(slimPath).size,
    eventIndexBytes: fs.statSync(eventIndexPath).size,
    candidateIndexResult,
    slimOutput,
    eventIndexOutput,
  };
}

function buildHeadToHeadIndex(eventIds = []) {
  const normalizedEventIds = [...new Set((eventIds || []).map((eventId) => String(eventId || "").trim()).filter(Boolean))];
  const incremental = normalizedEventIds.length > 0 && fs.existsSync(HEAD_TO_HEAD_INDEX_MANIFEST_PATH);
  const args = [
    "-r",
    "./runtime_legacy_ittf_patch.js",
    "server.js",
  ];
  if (incremental) {
    args.push("--update-head-to-head-index", "--event", normalizedEventIds.join(","));
  } else {
    args.push("--build-head-to-head-index");
  }
  const output = runNodeScript(args).trim();
  if (incremental) {
    if (!output.includes('"ok": true')) {
      throw new Error(`head-to-head incremental index update failed: ${output}`);
    }
    return { mode: "incremental", eventCount: normalizedEventIds.length };
  }
  const parsed = (() => {
    try {
      return JSON.parse(output);
    } catch {
      return null;
    }
  })();
  if (!parsed?.ok) {
    throw new Error(`head-to-head index build failed: ${output}`);
  }
  return parsed;
}

function assertParaEventIdentity(candidate, meta) {
  if (!candidate.calendarSource) return;
  const startDate = candidate.resultStartDate || candidate.startDate;
  const endDate = candidate.resultEndDate || candidate.endDate;
  if (meta.startDate !== startDate || meta.endDate !== endDate) {
    throw new Error(`para_source_date_mismatch:${candidate.eventId}:${meta.startDate}:${meta.endDate}:expected:${startDate}:${endDate}`);
  }
}

async function archiveEvent(candidate, args) {
  const shouldRefresh = Boolean(args.force || candidate.suspiciousArchive || candidate.auditSuspicious || candidate.activeOfficialResults || candidate.partialArchive);
  const meta = applyWttEventMetadataOverride(candidate.eventId, await getWttEventLifecycleMeta(candidate.eventId, {
    wttArchiveDir: WTT_ARCHIVE_DIR,
    wttArchiveIndexPath: WTT_ARCHIVE_INDEX_PATH,
  }));

  if (!args.includeActive && !candidate.activeOfficialResults && !isFinished(meta)) {
    return { eventId: candidate.eventId, status: "skipped", reason: "not_finished" };
  }
  if (candidate.calendarSource) {
    const officialMeta = await fetchBornanEventMeta(candidate.eventId);
    assertParaEventIdentity(candidate, officialMeta || {});
  }

  const result = await getProcessedMatches({
    source: "wtt",
    event: candidate.eventId,
    take: args.take,
    wttArchiveDir: WTT_ARCHIVE_DIR,
    wttSlimArchiveDir: WTT_SLIM_ARCHIVE_DIR,
    ittfArchiveDir: ITTF_ARCHIVE_DIR,
    ittfSlimArchiveDir: ITTF_SLIM_ARCHIVE_DIR,
    wttArchiveIndexPath: WTT_ARCHIVE_INDEX_PATH,
    refreshCache: shouldRefresh,
    requireWttSubEventSupplementForSuspicious: true,
    skipWttArchiveWrite: args.auditSuspicious,
  });

  if (!Array.isArray(result.normalized) || result.normalized.length === 0) {
    return { eventId: candidate.eventId, status: "skipped", reason: "zero_matches" };
  }

  const expectedStartDate = meta.startDate || candidate.startDate;
  const expectedEndDate = meta.endDate || candidate.endDate;
  if (!isResultDateCompatible(result.normalized, expectedStartDate, expectedEndDate)) {
    throw new Error(
      `result_date_outside_event_window:${expectedStartDate}:${expectedEndDate}`,
    );
  }

  const existingArchiveCount = getArchiveMatchCount(candidate.eventId);
  if (args.auditSuspicious && existingArchiveCount > 0 && result.normalized.length <= existingArchiveCount) {
    return {
      eventId: candidate.eventId,
      status: "skipped",
      reason: `not_larger_payload:${result.normalized.length}<=${existingArchiveCount}`,
    };
  }
  if (!args.force && existingArchiveCount > 0 && result.normalized.length < existingArchiveCount) {
    return {
      eventId: candidate.eventId,
      status: "skipped",
      reason: `smaller_payload:${result.normalized.length}<${existingArchiveCount}`,
    };
  }

  const archiveWrite = writeWttArchiveIfNotSmaller(archiveOutputDir(candidate.eventId), candidate.eventId, result.normalized, {
    force: args.force,
  });
  if (!archiveWrite.written) {
    return {
      eventId: candidate.eventId,
      status: "skipped",
      reason: archiveWrite.reason === "smaller_payload"
        ? `${archiveWrite.reason}:${archiveWrite.nextCount}<${archiveWrite.existingCount}`
        : archiveWrite.reason,
    };
  }

  updateWttArchiveIndexEntry(WTT_ARCHIVE_INDEX_PATH, candidate.eventId, {
    archived: true,
    source: meta.source || candidate.source || "wtt",
    title: candidate.title || meta.title || "",
    startDate: meta.startDate || candidate.startDate || null,
    endDate: meta.endDate || candidate.endDate || null,
    canAutoArchive: Boolean(meta.canAutoArchive),
    archiveMatchCount: result.normalized.length,
    archiveFetchTake: args.take,
    archiveRefreshed: shouldRefresh,
    archiveCompletenessVersion: ARCHIVE_COMPLETENESS_VERSION,
    archiveVerifiedAt: new Date().toISOString(),
    teamDetailAuditVersion: TEAM_DETAIL_AUDIT_VERSION,
    teamDetailsAuditedAt: new Date().toISOString(),
    teamDetailsMissingAfterRefresh: getMissingTeamMatchDetails(result.normalized),
    crawlSkipped: false,
    crawlSkipReason: null,
    crawlSkippedAt: null,
    archivedAt: new Date().toISOString(),
    forced: Boolean((args.includeActive || candidate.activeOfficialResults) && !meta.isFinished),
  });

  return { eventId: candidate.eventId, status: "archived", matches: result.normalized.length };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  args.coverageOriginals = {};
  try {
    const calendar = await refreshWttDateIndex(path.join(DATA_DIR, "wtt-date-index.json"));
    console.log(`calendar: fetched ${calendar.rowCount} rows, refreshed ${calendar.updated} dates`);
  } catch (error) {
    console.warn(`calendar refresh failed; using stored dates: ${error?.message || error}`);
  }
  try {
    const para = await refreshParaCalendar(DATA_DIR);
    console.log(`para calendar: ${Object.keys(para.events).length} linked events; unresolved=${para.unresolved.length}; verifiedAt=${para.verifiedAt}`);
    if (para.refreshError) console.warn(`para calendar refresh failed; using verified snapshot: ${para.refreshError}`);
  } catch (error) {
    console.error(`para calendar unavailable: ${error.message}`);
  }
  try {
    const updatedTitles = syncArchiveTitlesFromDateIndex();
    if (updatedTitles > 0) {
      console.log(`archive titles synchronized: ${updatedTitles}`);
    }
  } catch (error) {
    console.warn(`archive title synchronization failed: ${error?.message || error}`);
  }
  const candidates = buildCandidates(args);

  console.log(`candidates: ${candidates.length}`);
  candidates.forEach((candidate, index) => {
    const dateLabel = [candidate.startDate, candidate.endDate].filter(Boolean).join(" - ");
    console.log(`${index + 1}. ${candidate.eventId} ${dateLabel} ${candidate.title}${candidate.teamDetailsNeedRefresh ? ` [team details missing: ${candidate.teamDetailsMissingCount}]` : ""}`.trim());
  });

  if (args.dryRun) {
    return;
  }

  const summary = { archived: 0, repaired: 0, skipped: 0, failed: 0, derivedFailed: 0 };
  const headToHeadEventIds = new Set();
  const newlyArchivedEventIds = [];
  for (let index = 0; index < candidates.length; index += 1) {
    const candidate = candidates[index];
    try {
      if (
        !args.force
        && !args.auditSuspicious
        && candidate.archived
        && candidate.archiveStats?.slimExists
        && candidate.archiveStats?.slimCount > 0
        && candidate.archiveStats?.eventIndexMissing
        && !candidate.archiveStats?.sourceIncompatible
      ) {
        console.log(`repairing derived indexes: ${candidate.eventId}`);
        const derivedResult = buildDerivedArchiveFiles(candidate.eventId, args);
        summary.repaired += 1;
        headToHeadEventIds.add(String(candidate.eventId));
        console.log(`derived-indexes repaired: ${candidate.eventId} slim=${derivedResult.slimBytes} eventIndex=${derivedResult.eventIndexBytes} rawDeleted=${derivedResult.rawDeleted}`);
        continue;
      }
      console.log(`fetching: ${candidate.eventId}${candidate.suspiciousArchive ? ` (refresh suspicious ${candidate.archiveCount})` : ""}`);
      const result = await archiveEvent(candidate, args);
      if (result.status === "archived") {
        summary.archived += 1;
        newlyArchivedEventIds.push(String(result.eventId));
        console.log(`archived: ${result.eventId} (${result.matches} matches)`);
        let candidateIndexResult = null;
        try {
          const derivedResult = buildDerivedArchiveFiles(result.eventId, args);
          candidateIndexResult = derivedResult.candidateIndexResult || null;
          if (derivedResult.skipped) {
            console.log(`derived-indexes: ${result.eventId} skipped`);
          } else {
            console.log(`derived-indexes: ${result.eventId} slim=${derivedResult.slimBytes} eventIndex=${derivedResult.eventIndexBytes} rawDeleted=${derivedResult.rawDeleted}`);
            headToHeadEventIds.add(String(result.eventId));
          }
        } catch (error) {
          summary.derivedFailed += 1;
          console.error(`derived-indexes failed: ${result.eventId} ${error?.message || error}`);
        }
        if (!candidateIndexResult) {
          candidateIndexResult = updatePlayerRecordCandidateIndexForEvents([result.eventId]);
        }
        console.log(`player-records-index: ${result.eventId} (${candidateIndexResult.indexedMatches} matches, ${candidateIndexResult.keyCount} player keys)`);
      } else {
        summary.skipped += 1;
        markCrawlSkipped(candidate, result.reason);
        console.log(`skipped: ${result.eventId} (${result.reason})`);
      }
    } catch (error) {
      summary.failed += 1;
      markCrawlSkipped(candidate, `error:${error?.message || error}`);
      console.error(`failed: ${candidate.eventId} ${error?.message || error}`);
    }

    if (index < candidates.length - 1 && args.delayMs > 0) {
      await sleep(args.delayMs);
    }
  }

  if (headToHeadEventIds.size > 0 && !args.skipDerivedIndexes && !args.skipH2hIndex) {
    try {
      const eventIds = [...headToHeadEventIds];
      console.log(`head-to-head-index: updating ${eventIds.length} event(s)`);
      const h2hResult = buildHeadToHeadIndex(eventIds);
      if (h2hResult.mode === "incremental") {
        console.log(`head-to-head-index: incremental events=${h2hResult.eventCount}`);
      } else {
        console.log(`head-to-head-index: events=${h2hResult.eventCount} players=${h2hResult.playerKeyCount} pairs=${h2hResult.pairKeyCount}`);
      }
    } catch (error) {
      summary.derivedFailed += 1;
      console.error(`head-to-head-index failed: ${error?.message || error}`);
    }
  }

  if (args.auditCoverage) {
    try {
      const auditInput = JSON.stringify({
        recentEventIds: [...new Set([...newlyArchivedEventIds, ...Object.keys(args.coverageOriginals)])],
        originals: args.coverageOriginals,
        take: args.take,
        delayMs: args.delayMs,
      });
      const output = runNodeScript([
        "--max-old-space-size=96",
        "--max-semi-space-size=4",
        "-r",
        "./runtime_legacy_ittf_patch.js",
        "server.js",
        "--audit-match-coverage",
      ], { input: auditInput, timeout: 4 * 60 * 1000 });
      printCoverageFindings(output);
    } catch (error) {
      printCoverageFindings(error?.stdout);
      const tail = String(error?.stderr || "").trim().split(/\r?\n/).slice(-8).join("\n");
      summary.derivedFailed += 1;
      console.error(`match-coverage audit failed: ${error?.message || error}${tail ? `\n${tail}` : ""}`);
    }
  }

  console.log(`done: archived=${summary.archived} repaired=${summary.repaired} skipped=${summary.skipped} failed=${summary.failed} derivedFailed=${summary.derivedFailed}`);
  if (summary.failed > 0 || summary.derivedFailed > 0) {
    process.exitCode = 1;
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error.message);
    process.exit(1);
  });
}

module.exports = { syncArchiveTitlesFromDateIndex, buildCandidates, parseArgs, selectCrawlCandidates, assertParaEventIdentity };
