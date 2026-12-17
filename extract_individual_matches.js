#!/usr/bin/env node

const { createHash, randomBytes } = require("node:crypto");
const { applyWttEventMetadataOverride } = require("./wtt_event_metadata_overrides");
const { fetchEttuOfficialResults } = require("./ettu_results");
const { getEttuHistoryEvent } = require("./ettu_history_registry");
const { isRecordEventId, normalizeRecordEventId } = require("./record_archive_identity");
const { resolveKnockoutOutcomes } = require("./record_knockout_outcome");
const { supplementVerifiedWttResults } = require("./wtt_verified_result_supplements");
const { readWttOutputArchiveProof, writeWttOutputArchiveProof } = require("./wtt_output_archive_proof");
const { getZennihonLiveResults, normalizeZennihonEventId } = require("./zennihon_live_results");
const { halfwidthAffiliation } = require("./affiliation_display");

const WTT_OFFICIAL_RESULT_URLS = [
  "https://liveeventsapi.worldtabletennis.com/api/cms/GetOfficialResult",
  "https://wtt-website-api-prod-3-frontdoor-bddnb2haduafdze9.a01.azurefd.net/api/cms/GetOfficialResult",
];
const ATTU_OFFICIAL_RESULT_URL =
  "https://wttapigateway-new.azure-api.net/prod-subsite/api/cms/GetOfficialResult";
const WTT_OFFICIAL_RESULT_MINIMAL_URLS = [
  "https://liveeventsapi.worldtabletennis.com/api/cms/GetOfficialResult_Minimal",
  "https://wtt-website-api-prod-3-frontdoor-bddnb2haduafdze9.a01.azurefd.net/api/cms/GetOfficialResult_Minimal",
];
const WTT_OFFICIAL_RESULT_STATIC_BASE_URLS = [
  "https://wtt-web-frontdoor-withoutcache-cqakg0andqf5hchn.a01.azurefd.net/websitecacheddata",
  "https://wtt-web-frontdoor-cthahjeqhbh6aqe3.a01.azurefd.net/websitecacheddata",
];
const WTT_OFFICIAL_RESULT_ARCHIVE_BASE_URLS = [
  "https://wtt-web-frontdoor-withoutcache-cqakg0andqf5hchn.a01.azurefd.net/websitearchivedresults",
  "https://wtt-web-frontdoor-cthahjeqhbh6aqe3.a01.azurefd.net/websitearchivedresults",
];
const WTT_API_HEADERS = {
  origin: "https://www.worldtabletennis.com",
  referer: "https://www.worldtabletennis.com/",
  "user-agent": "Mozilla/5.0 (compatible; TeamMatchExtractor/1.0)",
  secapimkey: "S_WTT_882jjh7basdj91834783mds8j2jsd81",
};
const ATTU_API_HEADERS = {
  origin: "https://asia.ittf.com",
  referer: "https://asia.ittf.com/",
  "user-agent": "Mozilla/5.0 (compatible; TeamMatchExtractor/1.0)",
};
const WTT_POOL_STANDINGS_URLS = [
  "https://liveeventsapi.worldtabletennis.com/api/cms/GetPoolStandings",
  "https://wtt-website-api-prod-3-frontdoor-bddnb2haduafdze9.a01.azurefd.net/api/cms/GetPoolStandings",
];
const WTT_SUBEVENTS_DETAILS_URLS = [
  "https://liveeventsapi.worldtabletennis.com/api/cms/GetAllLiveOrActiveSubEventsDetails",
  "https://wtt-website-api-prod-3-frontdoor-bddnb2haduafdze9.a01.azurefd.net/api/cms/GetAllLiveOrActiveSubEventsDetails",
];
const ITTF_RESULTS_BASE_URL = "https://results.ittf.com/ittf-web-results/html";
const ZENNIHON_BASE_URL = "https://www.japantabletennis.com/AJ";
const DEFAULT_TAKE = 1200;
const WTT_RESULT_FALLBACK_PAGE_SIZE = 400;
const WTT_SUSPICIOUS_RESULT_COUNTS = new Set([30, 200, 300, WTT_RESULT_FALLBACK_PAGE_SIZE, 800]);
const fs = require("fs");
const path = require("path");
const { pipeline } = require("node:stream/promises");
const { isDeepStrictEqual } = require("node:util");
const zlib = require("zlib");

const DEFAULT_DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : __dirname;
const BUNDLED_TRANSLATIONS_PATH = path.join(__dirname, "translations.ja.json");
const DEFAULT_TRANSLATIONS_PATH = path.join(DEFAULT_DATA_DIR, "translations.ja.json");
const DEFAULT_RULES_PATH = path.join(DEFAULT_DATA_DIR, "rules.json");
const DEFAULT_CACHE_DIR = path.join(DEFAULT_DATA_DIR, ".cache");
const DEFAULT_ZENNIHON_ARCHIVE_DIR = path.join(DEFAULT_DATA_DIR, "zennihon-records");
const DEFAULT_WTT_ARCHIVE_DIR = path.join(DEFAULT_DATA_DIR, "wtt-records");
const DEFAULT_WTT_SLIM_ARCHIVE_DIR = path.join(DEFAULT_DATA_DIR, "wtt-records-slim");
const DEFAULT_BUNDLED_WTT_ARCHIVE_DIR = path.join(__dirname, "wtt-records");
const DEFAULT_BUNDLED_WTT_SLIM_ARCHIVE_DIR = path.join(__dirname, "wtt-records-slim");
const DEFAULT_WTT_ARCHIVE_INDEX_PATH = path.join(DEFAULT_DATA_DIR, "wtt-archive-index.json");
const DEFAULT_WTT_DATE_INDEX_PATH = path.join(DEFAULT_DATA_DIR, "wtt-date-index.json");
const DEFAULT_WTT_RECORD_RESOLUTION_CACHE_PATH = path.join(DEFAULT_CACHE_DIR, "wtt-record-source-resolutions.json");
const LARGE_WTT_OUTPUT_ARCHIVE_BYTES = 12 * 1024 * 1024;
const MAX_VERIFIED_SLIM_BYTES = 4 * 1024 * 1024;
const OUTPUT_ARCHIVE_PROOF_DIR = "wtt-output-archive-proofs";
const BUNDLED_OUTPUT_ARCHIVE_PROOF_DIR = path.join(__dirname, OUTPUT_ARCHIVE_PROOF_DIR);
const BUNDLED_OUTPUT_ARCHIVE_DIRS = new Set([
  DEFAULT_BUNDLED_WTT_ARCHIVE_DIR, DEFAULT_BUNDLED_WTT_SLIM_ARCHIVE_DIR,
  path.join(__dirname, "ittf-records"), path.join(__dirname, "ittf-records-slim"),
]);
const WTT_OUTPUT_ARCHIVE_INFO = Symbol("wtt output archive info");
const WTT_OUTPUT_SEARCH_TEXT = Symbol("verified WTT archive search metadata");
const LIVE_WTT_PAYLOAD_CACHE_TTL_MS = Number(process.env.LIVE_WTT_PAYLOAD_CACHE_TTL_MS || 0);
const LIVE_WTT_PAYLOAD_CACHE_MAX_ENTRIES = Number(process.env.LIVE_WTT_PAYLOAD_CACHE_MAX_ENTRIES || 3);
const WTT_EVENT_ID_ALIASES = {
  "3487": "34031",
  "5524": "3500",
  "5513": "2755",
  "3440": "TTE3440",
};
const WTT_RECORD_SOURCE_OVERRIDES = {
  "5309": {
    recordSource: "ittf",
    recordEventId: "5309",
    recordUrl: `${ITTF_RESULTS_BASE_URL}/TTE5309/results.html#/results`,
    title: "WTT Youth Star Contender",
    confidence: "high",
    resolvedBy: "known_event_namespace_mapping",
  },
  "5525": {
    recordSource: "ittf",
    recordEventId: "3454",
    recordUrl: `${ITTF_RESULTS_BASE_URL}/TTE3454/results.html#/results`,
    title: "ITTF-Oceania Championships 2026",
    confidence: "high",
    resolvedBy: "known_event_namespace_mapping",
  },
  "3150": {
    recordSource: "ittf",
    recordEventId: "5676",
    recordUrl: `${ITTF_RESULTS_BASE_URL}/TTE5676/results.html#/results`,
    title: "ITTF Oceania Para Championships 2025",
    confidence: "manual",
    resolvedBy: "manual_event_mapping",
  },
  "5068": {
    recordSource: "ittf",
    recordEventId: "5068",
    recordUrl: `${ITTF_RESULTS_BASE_URL}/TTE5068/results.html#/results`,
    title: "2019 ITTF-ATTU Asian Table Tennis Championships",
    confidence: "manual",
    resolvedBy: "manual_event_mapping",
  },
};
const WTT_WEBGEN_EVENTS = {
  wmc2026: {
    baseUrl: "https://wmc2026.ittf.com/",
    title: "ITTF World Masters Championships Gangneung 2026",
    startDate: "2026-06-07",
    endDate: "2026-06-12",
  },
};
const ZENNIHON_ARCHIVE_YEARS = new Set(
  Array.from({ length: 15 }, (_, index) => String(2011 + index)),
);
const liveWttPayloadCache = new Map();

function isWebgenWttEvent(eventId) {
  return Boolean(WTT_WEBGEN_EVENTS[String(eventId || "").trim().toLowerCase()]);
}

function parseArgs(argv) {
  const args = {
    source: "wtt",
    event: null,
    category: null,
    gender: null,
    discipline: null,
    round: null,
    contains: null,
    docCode: null,
    limit: null,
    take: DEFAULT_TAKE,
    json: false,
    list: false,
    pretty: true,
    ja: false,
    en: false,
    translations: DEFAULT_TRANSLATIONS_PATH,
    cacheDir: DEFAULT_CACHE_DIR,
    zennihonArchiveDir: DEFAULT_ZENNIHON_ARCHIVE_DIR,
    wttArchiveDir: DEFAULT_WTT_ARCHIVE_DIR,
    wttSlimArchiveDir: DEFAULT_WTT_SLIM_ARCHIVE_DIR,
    bundledWttArchiveDir: DEFAULT_BUNDLED_WTT_ARCHIVE_DIR,
    bundledWttSlimArchiveDir: DEFAULT_BUNDLED_WTT_SLIM_ARCHIVE_DIR,
    wttArchiveIndexPath: DEFAULT_WTT_ARCHIVE_INDEX_PATH,
    wttDateIndexPath: DEFAULT_WTT_DATE_INDEX_PATH,
    wttRecordResolutionCachePath: DEFAULT_WTT_RECORD_RESOLUTION_CACHE_PATH,
    refreshCache: false,
    omitSetCounts: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = argv[i + 1];

    switch (arg) {
      case "--source":
      case "-s":
        args.source = next;
        i += 1;
        break;
      case "--event":
      case "-e":
        args.event = next;
        i += 1;
        break;
      case "--gender":
      case "-g":
        args.gender = next;
        i += 1;
        break;
      case "--category":
      case "--sub-event":
      case "--subevent":
      case "-c":
        args.category = next;
        i += 1;
        break;
      case "--discipline":
      case "--event-type":
        args.discipline = next;
        i += 1;
        break;
      case "--round":
      case "--stage":
      case "-r":
        args.round = next;
        i += 1;
        break;
      case "--contains":
      case "-q":
        args.contains = next;
        i += 1;
        break;
      case "--doc-code":
      case "-d":
        args.docCode = next;
        i += 1;
        break;
      case "--limit":
      case "-n":
        args.limit = Number(next);
        i += 1;
        break;
      case "--take":
        args.take = Number(next);
        i += 1;
        break;
      case "--json":
        args.json = true;
        break;
      case "--list":
        args.list = true;
        break;
      case "--compact":
        args.pretty = false;
        break;
      case "--ja":
        args.ja = true;
        break;
      case "--en":
        args.en = true;
        break;
      case "--translations":
        args.translations = next;
        i += 1;
        break;
      case "--rules":
        args.rules = next;
        i += 1;
        break;
      case "--wtt-date-index":
        args.wttDateIndexPath = next;
        i += 1;
        break;
      case "--wtt-record-resolution-cache":
        args.wttRecordResolutionCachePath = next;
        i += 1;
        break;
      case "--cache-dir":
        args.cacheDir = next;
        i += 1;
        break;
      case "--zennihon-archive-dir":
        args.zennihonArchiveDir = next;
        i += 1;
        break;
      case "--wtt-archive-dir":
        args.wttArchiveDir = next;
        i += 1;
        break;
      case "--wtt-archive-index":
        args.wttArchiveIndexPath = next;
        i += 1;
        break;
      case "--refresh-cache":
        args.refreshCache = true;
        break;
      case "--omit-set-counts":
        args.omitSetCounts = true;
        break;
      case "--help":
      case "-h":
        printHelp(0);
        break;
      default:
        if (arg.startsWith("-")) {
          throw new Error(`Unknown option: ${arg}`);
        }
    }
  }

  args.source = normalizeSource(args.source);
  if (!args.event) {
    throw new Error("--event is required");
  }
  args.event = resolveEventId(args.source, args.event);

  return args;
}

function printHelp(exitCode = 0) {
  const lines = [
    "Usage:",
    "  node extract_individual_matches.js --event 2751 [options]",
    "",
    "Options:",
    "  --source, -s     wtt | zennihon",
    "  --category, -c   Exact category label, e.g. \"U19 Boys' Singles\"",
    "  --gender, -g     men | women",
    "  --discipline     singles | doubles | mixed",
    "  --round, -r      quarterfinal | semifinal | final | 'round of 16'",
    "  --contains, -q   Free-text filter across description and team names",
    "  --doc-code, -d   Exact match document code",
    "  --limit, -n      Limit output matches",
    `  --take           API page size to request, default ${DEFAULT_TAKE}`,
    "  --json           Print normalized JSON",
    "  --list           Print one-line summaries only",
    "  --compact        Compact JSON output",
    "  --ja             Print Japanese-style formatted output",
    "  --en             Print English-style formatted output",
    "  --translations   Path to Japanese name mapping JSON",
    "  --rules          Path to formatter rules JSON",
    "  --cache-dir      Directory for API response cache",
    "  --zennihon-archive-dir Directory for persisted zennihon JSON snapshots",
    "  --wtt-archive-dir Directory for persisted WTT JSON snapshots",
    "  --wtt-archive-index Path to WTT archive index JSON",
    "  --refresh-cache  Ignore cache and refetch from API",
    "  --omit-set-counts Print JA singles without 3(...)2 set counts",
    "",
    "Examples:",
    "  node extract_individual_matches.js --event 2751 --gender men --round quarterfinal",
    "  node extract_individual_matches.js --event 2751 --contains Lin --json",
  ];

  console.log(lines.join("\n"));
  process.exit(exitCode);
}

function normalizeText(value) {
  return String(value || "")
    .toLowerCase()
    .replace(/['’]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function normalizeSource(value) {
  const text = normalizeText(value || "wtt");
  if (!text) {
    return "wtt";
  }
  if (["wtt", "world table tennis"].includes(text)) {
    return "wtt";
  }
  if (["zennihon", "all japan", "alljapan", "all japan championships", "jtta", "全日本"].includes(text)) {
    return "zennihon";
  }
  return text;
}

function resolveEventId(source, eventId) {
  const normalizedSource = normalizeSource(source);
  const rawId = String(eventId || "").trim();
  if (normalizedSource === "zennihon") return normalizeZennihonEventId(rawId);
  let normalizedId = rawId;
  if (normalizedSource === "wtt" && rawId) {
    try {
      const parsedUrl = new URL(rawId, "https://www.worldtabletennis.com");
      const fromQuery = parsedUrl.searchParams.get("eventId");
      if (fromQuery) {
        normalizedId = fromQuery.trim();
      }
    } catch {
      const embeddedId = rawId.match(/(?:^|[?&])eventId=(\d+)/i)?.[1];
      if (embeddedId) {
        normalizedId = embeddedId;
      }
    }
    normalizedId = normalizedId.match(/^(?:TTE)?\d+$/i)?.[0] || normalizedId;
  }
  if (!normalizedId) {
    return "";
  }
  if (normalizedSource === "wtt" && WTT_EVENT_ID_ALIASES[normalizedId]) {
    return WTT_EVENT_ID_ALIASES[normalizedId];
  }
  return normalizeRecordEventId(normalizedId);
}

function decodeHtmlEntities(value) {
  return String(value || "")
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, digits) => String.fromCodePoint(Number(digits)))
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, "\"");
}

function stripHtml(value) {
  return decodeHtmlEntities(String(value || "").replace(/<br\s*\/?>/gi, "\n").replace(/<[^>]+>/g, " "))
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n[ \t]+/g, "\n")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

function normalizeZennihonName(rawName) {
  return String(rawName || "")
    .replace(/\s+/g, " ")
    .replace(/・/g, "・")
    .trim();
}

function normalizeZennihonCompetitorNames(rawHtml) {
  return decodeHtmlEntities(String(rawHtml || ""))
    .split(/<br\s*\/?>/i)
    .map((name) => normalizeZennihonName(stripHtml(name)))
    .filter(Boolean);
}

function normalizeSearchText(value) {
  return String(value || "")
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase()
    .replace(/['’]/g, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

function inferGender(value) {
  const text = normalizeText(value);
  if (text === "women" || text === "womens" || text === "female") {
    return "women";
  }
  if (text === "men" || text === "mens" || text === "male") {
    return "men";
  }
  if (text === "girls" || text === "girl") {
    return "women";
  }
  if (text === "boys" || text === "boy") {
    return "men";
  }
  if (text === "mixed" || text === "mix") {
    return "mixed";
  }
  if (
    text.includes("womens team") ||
    text.includes("womens teams") ||
    text.includes("women team") ||
    text.includes("womens single") ||
    text.includes("women single") ||
    text.includes("womens doubles") ||
    text.includes("women doubles") ||
    text.includes("womens mixed")
  ) {
    return "women";
  }
  if (
    text.includes("girls team") ||
    text.includes("girls teams") ||
    text.includes("girls single") ||
    text.includes("girls doubles")
  ) {
    return "women";
  }
  if (
    text.includes("mens team") ||
    text.includes("mens teams") ||
    text.includes("men team") ||
    text.includes("mens single") ||
    text.includes("men single") ||
    text.includes("mens doubles") ||
    text.includes("men doubles") ||
    text.includes("mens mixed")
  ) {
    return "men";
  }
  if (
    text.includes("boys team") ||
    text.includes("boys teams") ||
    text.includes("boys single") ||
    text.includes("boys doubles")
  ) {
    return "men";
  }
  if (
    text.includes("mixed doubles") ||
    text.includes("mixed double") ||
    text.includes("mixed")
  ) {
    return "mixed";
  }
  return null;
}

function normalizeRound(value) {
  const raw = String(value || "").trim();
  const text = normalizeText(value);
  const compactRaw = raw.replace(/\s+/g, "").toLowerCase();

  if (!raw && !text) {
    return null;
  }

  const stageMatch = text.match(/\bstage\s*1\s*([ab])\b/);
  const hasGroup = /\bgroup\b|\bpool\b/.test(text);
  if (stageMatch) {
    const stageKey = `stage_1${stageMatch[1]}`;
    return hasGroup ? `${stageKey}_group` : stageKey;
  }

  if (text.includes("preliminary round")) {
    return "preliminary_round";
  }

  if (text.includes("qualification elimination round")) {
    return "qualification_elimination_round";
  }

  if (text.includes("bronze medal match")) {
    return "bronze_medal_match";
  }

  const knockoutInternalMatch = text.match(/\bknockout\s+round\s+(\d+)\b/);
  if (knockoutInternalMatch) {
    return `knockout_round_${knockoutInternalMatch[1]}`;
  }

  if (text.includes("gold medal match") || text.includes("gold medal team match")) {
    return "final";
  }

  const qualifyingRoundMatch = text.match(/\bqualifying\s*round\s*(\d+)\b/);
  if (qualifyingRoundMatch) {
    return `qualifying_round_${qualifyingRoundMatch[1]}`;
  }

  const numberedRoundMatch = text.match(/^round\s*(\d+)$/);
  if (numberedRoundMatch) {
    return `round_${Number(numberedRoundMatch[1])}`;
  }

  const japaneseRoundNumberMatch = compactRaw.match(/^第?([0-9０-９]+)回戦$/);
  if (japaneseRoundNumberMatch) {
    const roundNumber = Number(japaneseRoundNumberMatch[1].replace(/[０-９]/g, (digit) =>
      String("０１２３４５６７８９".indexOf(digit))));
    return Number.isFinite(roundNumber) ? `knockout_round_${roundNumber}` : null;
  }

  const japaneseAliases = [
    ["quarterfinal", ["準々決勝", "準準決勝"]],
    ["semifinal", ["準決勝"]],
    ["final", ["決勝"]],
    ["qualifying_round_1", ["予選1回戦", "予選１回戦", "予選第1回戦", "予選第１回戦"]],
    ["qualifying_round_2", ["予選2回戦", "予選２回戦", "予選第2回戦", "予選第２回戦"]],
    ["qualifying_round_3", ["予選3回戦", "予選３回戦", "予選第3回戦", "予選第３回戦"]],
    ["qualification_elimination_round", ["予選決定戦", "予選トーナメント決定戦"]],
    ["round_of_256", ["ベスト256", "256強"]],
    ["round_of_128", ["ベスト128", "128強"]],
    ["round_of_64", ["ベスト64", "64強"]],
    ["round_of_32", ["ベスト32", "32強"]],
    ["round_of_16", ["ベスト16", "16強"]],
    ["qualifying", ["予選"]],
    ["group", ["グループ", "予選リーグ"]],
    ["preliminary_round", ["予備ラウンド"]],
  ];

  for (const [canonical, values] of japaneseAliases) {
    if (values.some((alias) => compactRaw === alias.toLowerCase() || compactRaw.includes(alias.toLowerCase()))) {
      return canonical;
    }
  }

  const aliases = [
    ["quarterfinal", ["quarterfinal", "quarterfinals", "quarter final", "quarter finals", "quarter-final", "quarter-finals", "qf"]],
    ["semifinal", ["semifinal", "semifinals", "semi final", "semi finals", "semi-final", "semi-finals", "sf"]],
    ["qualifying_round_1", ["qualifying round 1", "qr1"]],
    ["qualifying_round_2", ["qualifying round 2", "qr2"]],
    ["qualifying_round_3", ["qualifying round 3", "qr3"]],
    ["qualification_elimination_round", ["qualification elimination round"]],
    ["round_of_256", ["round of 256", "r256", "best 256"]],
    ["round_of_128", ["round of 128", "r128", "best 128"]],
    ["round_of_64", ["round of 64", "r64", "best 64"]],
    ["round_of_16", ["round of 16", "r16", "best 16"]],
    ["round_of_32", ["round of 32", "r32", "best 32"]],
    ["quarterfinal", ["round of 8", "r8", "best 8"]],
    ["final", ["final", "finals", "f"]],
    ["group", ["group", "pool"]],
  ];

  for (const [canonical, values] of aliases) {
    if (values.some((alias) => text === alias)) {
      return canonical;
    }
  }

  return text || null;
}

function normalizeDiscipline(value) {
  const text = normalizeText(value);
  if (!text) {
    return null;
  }

  if (text === "team" || text === "teams" || text.includes("team")) {
    return "teams";
  }
  if (text === "mixed" || text === "mixed doubles" || text === "mixed double") {
    return "mixed";
  }
  if (text === "single" || text === "singles" || text.includes("single")) {
    return "singles";
  }
  if (text === "double" || text === "doubles" || text.includes("double")) {
    return "doubles";
  }

  return text;
}

function normalizeCategory(value) {
  const text = normalizeText(value);
  if (!text) {
    return { gender: null, discipline: null, categoryName: null, isExactCategory: false };
  }

  const genericCategories = new Set([
    "men teams",
    "mens teams",
    "women teams",
    "womens teams",
    "mixed teams",
    "mixed team",
    "men singles",
    "women singles",
    "men doubles",
    "women doubles",
    "mixed doubles",
    "mixed mixed",
  ]);

  if (!genericCategories.has(text)) {
    return {
      gender: null,
      discipline: null,
      categoryName: value,
      isExactCategory: true,
    };
  }

  if (text.includes("mixed")) {
    return { gender: "mixed", discipline: normalizeDiscipline(text), categoryName: null, isExactCategory: false };
  }

  return {
    gender: inferGender(value),
    discipline: normalizeDiscipline(value),
    categoryName: null,
    isExactCategory: false,
  };
}

function normalizeCategoryLabel(value) {
  return normalizeText(value)
    .replace(/['’]/g, "")
    .replace(/\bmens\b/g, "men")
    .replace(/\bwomens\b/g, "women")
    .replace(/\bmixed mixed\b/g, "mixed doubles")
    .replace(/\s+/g, " ")
    .trim();
}

function toCanonicalCategoryName(value, gender = null, discipline = null) {
  const raw = String(value || "").trim();
  const normalized = normalizeCategoryLabel(raw);
  const canonicalMap = {
    "junior boys singles": "Junior Boys Singles",
    "junior girls singles": "Junior Girls Singles",
    "men teams": "Men Teams",
    "women teams": "Women Teams",
    "mixed teams": "Mixed Teams",
    "mixed team": "Mixed Teams",
    "men singles": "Men Singles",
    "women singles": "Women Singles",
    "men doubles": "Men Doubles",
    "women doubles": "Women Doubles",
    "mixed doubles": "Mixed Doubles",
    "mixed mixed": "Mixed Doubles",
  };

  if (canonicalMap[normalized]) {
    return canonicalMap[normalized];
  }

  if (/\bclass(?:es)?\b/i.test(raw)) {
    return raw
      .replace(/\bMen['’]s\b/i, "Men")
      .replace(/\bWomen['’]s\b/i, "Women")
      .replace(/\bMixed['’]s\b/i, "Mixed")
      .replace(/\s*[-–]\s*/g, "-")
      .replace(/\s+/g, " ")
      .trim();
  }

  const cadetMatch = raw.match(/^Cadet\s+(Boys|Girls|Mixed)(?:['’]s?)?\s+(Singles|Doubles|Teams)$/i);
  if (cadetMatch) {
    const [, division, eventType] = cadetMatch;
    const divisionCanonical = /^boys$/i.test(division)
      ? "Boys"
      : /^girls$/i.test(division)
        ? "Girls"
        : "Mixed";
    const eventTypeCanonical = /^singles$/i.test(eventType)
      ? "Singles"
      : /^doubles$/i.test(eventType)
        ? "Doubles"
        : "Teams";
    return `U15 ${divisionCanonical} ${eventTypeCanonical}`;
  }

  const underAgeMatch = raw.match(/^Under\s*(\d+)\s+(Men|Women|Boys|Girls|Mixed)(?:['’]s)?\s+(Singles|Doubles|Teams)$/i);
  if (underAgeMatch) {
    const [, age, division, eventType] = underAgeMatch;
    const divisionCanonical = /^men$/i.test(division)
      ? "Men"
      : /^women$/i.test(division)
        ? "Women"
        : /^boys$/i.test(division)
          ? "Boys"
          : /^girls$/i.test(division)
            ? "Girls"
            : "Mixed";
    const eventTypeCanonical = /^singles$/i.test(eventType)
      ? "Singles"
      : /^doubles$/i.test(eventType)
        ? "Doubles"
        : "Teams";
    return `U${age} ${divisionCanonical} ${eventTypeCanonical}`;
  }

  const youthMatch = raw.match(/^U\s*(\d+)\s+(Men|Women|Boys|Girls|Mixed)\s*'?s?\s+(Singles|Doubles|Teams)$/i);
  if (youthMatch) {
    const [, age, division, eventType] = youthMatch;
    const divisionCanonical = /^men$/i.test(division)
      ? "Men"
      : /^women$/i.test(division)
        ? "Women"
        : /^boys$/i.test(division)
          ? "Boys"
          : /^girls$/i.test(division)
            ? "Girls"
            : "Mixed";
    const eventTypeCanonical = /^singles$/i.test(eventType)
      ? "Singles"
      : /^doubles$/i.test(eventType)
        ? "Doubles"
        : "Teams";
    return `U${age} ${divisionCanonical} ${eventTypeCanonical}`;
  }

  if (gender === "men") {
    if (discipline === "teams") {
      return "Men Teams";
    }
    if (discipline === "doubles") {
      return "Men Doubles";
    }
    return "Men Singles";
  }
  if (gender === "women") {
    if (discipline === "teams") {
      return "Women Teams";
    }
    if (discipline === "doubles") {
      return "Women Doubles";
    }
    return "Women Singles";
  }
  if (gender === "mixed") {
    if (discipline === "teams") {
      return "Mixed Teams";
    }
    return "Mixed Doubles";
  }

  return raw;
}

function extractCategoryNameFromDescription(description) {
  const text = String(description || "").trim();
  if (!text) {
    return null;
  }

  const underAgeMatch = text.match(/^(Under\s*\d+\s+(?:Men|Women|Boys|Girls|Mixed)(?:['’]s)?\s+(?:Singles|Doubles|Teams))/i);
  if (underAgeMatch) {
    return underAgeMatch[1].replace(/\s+/g, " ").trim();
  }

  const cadetMatch = text.match(/^(Cadet\s+(?:Boys|Girls|Mixed)(?:['’]s?)?\s+(?:Singles|Doubles|Teams))/i);
  if (cadetMatch) {
    return cadetMatch[1].replace(/\s+/g, " ").trim();
  }

  const youthMatch = text.match(/^(U\s*\d+\s+(?:Men|Women|Boys|Girls|Mixed)(?:\s*'?s?)?\s+(?:Singles|Doubles|Teams))/i);
  if (youthMatch) {
    return youthMatch[1].replace(/\s+/g, " ").trim();
  }

  return null;
}

function resolveCanonicalCategoryName(rawCategoryName, description, gender = null, discipline = null) {
  const describedCategory = extractCategoryNameFromDescription(description);
  if (describedCategory) {
    return toCanonicalCategoryName(describedCategory, gender, discipline);
  }
  return toCanonicalCategoryName(rawCategoryName, gender, discipline);
}

function normalizeParaCategoryNameText(value) {
  const source = String(value || "").split(/\s+-\s+/)[0].trim();
  const match = source.match(/\b(Men|Women|Mixed)(?:['’]s)?\s+(Singles|Doubles|Teams)\s+Class(?:es)?\s+((?:[MWX][SDT])?[0-9]+(?:\s*[-–]\s*[0-9]+)?)/i);
  if (!match) {
    return null;
  }
  const gender = match[1].replace(/^men$/i, "Men").replace(/^women$/i, "Women").replace(/^mixed$/i, "Mixed");
  const discipline = match[2].replace(/^singles$/i, "Singles").replace(/^doubles$/i, "Doubles").replace(/^teams$/i, "Teams");
  const classValue = match[3].toUpperCase().replace(/\s*[-–]\s*/g, "-");
  return `${gender} ${discipline} ${classValue.includes("-") ? "Classes" : "Class"} ${classValue}`;
}

function resolveParaCategoryNameFromDocumentCode(documentCode) {
  const code = String(documentCode || "").toUpperCase();
  const match = code.match(/----([MWX][SDT][0-9]+(?:-[0-9]+)?)-*/);
  if (!match) {
    return null;
  }
  const token = match[1];
  const gender = token[0] === "M" ? "Men" : token[0] === "W" ? "Women" : "Mixed";
  const discipline = token[1] === "S" ? "Singles" : token[1] === "D" ? "Doubles" : "Teams";
  const classValue = discipline === "Singles" ? token.slice(2) : token;
  return `${gender} ${discipline} ${classValue.includes("-") ? "Classes" : "Class"} ${classValue}`;
}

function resolveParaCategoryName(rawCategoryName, description, documentCode = null) {
  for (const value of [rawCategoryName, description]) {
    const categoryName = normalizeParaCategoryNameText(value);
    if (categoryName) {
      return categoryName;
    }
  }
  return resolveParaCategoryNameFromDocumentCode(documentCode);
}

function extractRound(description) {
  const raw = String(description || "");
  const segments = raw
    .split(/\s+-\s+/)
    .map((segment) => segment.trim())
    .filter(Boolean);
  const roundParts = segments.slice(1).filter((segment) => !/^Match\b/i.test(segment));
  let roundLabel = roundParts.length ? roundParts.join(" - ") : null;

  if (!roundLabel) {
    const qualifyingMatch = raw.match(/\bQualifying\s+R\s*(\d+)\b/i);
    if (qualifyingMatch) {
      roundLabel = `Qualifying Round ${qualifyingMatch[1]}`;
    }
  }

  if (!roundLabel) {
    const directMatch = raw.match(
      /\b(Preliminary Round|Round of 16|Round of 32|Round of 64|Round of 128|Round of 256|R\s*16|R\s*32|R\s*64|R\s*128|R\s*256|Quarterfinals?|Semifinals?|Finals?|Gold Medal(?: Team)? Match|Bronze Medal(?: Team)? Match)\b/i,
    );
    if (directMatch) {
      const compactRound = directMatch[1].replace(/\s+/g, "").toUpperCase();
      const roundNumberMatch = compactRound.match(/^R(16|32|64|128|256)$/);
      roundLabel = roundNumberMatch ? `Round of ${roundNumberMatch[1]}` : directMatch[1];
    }
  }

  return {
    roundLabel,
    roundKey: normalizeRound(roundLabel),
  };
}

function matchesRoundFilter(matchRoundKey, wantedRound, context = null) {
  if (!matchRoundKey || !wantedRound) {
    return false;
  }

  if (matchRoundKey === wantedRound) {
    return true;
  }

  if (wantedRound === "group") {
    return (
      matchRoundKey === "group" ||
      matchRoundKey.startsWith("group ") ||
      matchRoundKey.endsWith("_group")
    );
  }

  if (wantedRound === "qualifying") {
    return (
      matchRoundKey === "preliminary_round" ||
      matchRoundKey.startsWith("qualifying_round_") ||
      matchRoundKey === "group" ||
      matchRoundKey.startsWith("group ") ||
      matchRoundKey.endsWith("_group")
    );
  }

  if (wantedRound === "stage_1a" || wantedRound === "stage_1b") {
    return matchRoundKey === wantedRound || matchRoundKey === `${wantedRound}_group`;
  }

  const knockoutRoundMatch = String(wantedRound).match(/^knockout_round_(\d+)$/);
  if (knockoutRoundMatch) {
    if (!["round_of_128", "round_of_64", "round_of_32", "round_of_16"].includes(matchRoundKey)) {
      return false;
    }
    return context?.knockoutRoundNumbers?.[matchRoundKey] === `${knockoutRoundMatch[1]}回戦`;
  }

  return false;
}

function extractMatchNumber(description) {
  const match = String(description || "").match(/\bMatch\s+(\d+)\b/i);
  return match ? Number(match[1]) : null;
}

function splitGameScores(value) {
  return String(value || "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean)
    .filter((entry) => entry !== "0-0");
}

function chooseGameScores(...values) {
  let best = [];
  for (const value of values) {
    const scores = splitGameScores(value);
    if (scores.length > best.length) {
      best = scores;
    }
  }
  return best;
}

function normalizePlayer(player) {
  if (!player) {
    return null;
  }

  return {
    id: player.playerId ?? null,
    name: player.playerName ?? null,
    org: player.playerOrgCode ?? null,
    orgCode: player.playerOrgCode ?? null,
    position: player.playerPosition ?? null,
    ...(player.participantDetailMissing === true ? { participantDetailMissing: true } : {}),
  };
}

function normalizeCompetitor(competitor) {
  if (!competitor) {
    return null;
  }

  return {
    type: competitor.competitorType ?? competitor.competitor_type ?? null,
    id: competitor.competitiorId ?? competitor.competitior_id ?? null,
    name: competitor.competitiorName ?? competitor.competitior_name ?? null,
    org: competitor.competitiorOrg ?? competitor.competitior_org ?? null,
    orgCode: competitor.competitiorOrg ?? competitor.competitior_org ?? null,
    irm: competitor.irm ?? null,
    ...(competitor.participantDetailMissing === true ? { participantDetailMissing: true } : {}),
    players: Array.isArray(competitor.players) ? competitor.players.map(normalizePlayer) : [],
  };
}

function readTranslations(filePath) {
  const parsed = readJsonFile(filePath, { teams: {}, players: {}, playerOrgOverrides: {}, rounds: {}, headers: {} }, "translations");
  let bundledPlayerOrgOverrides = {};
  if (path.resolve(filePath) !== path.resolve(BUNDLED_TRANSLATIONS_PATH) && fs.existsSync(BUNDLED_TRANSLATIONS_PATH)) {
    try {
      const bundled = JSON.parse(fs.readFileSync(BUNDLED_TRANSLATIONS_PATH, "utf8"));
      bundledPlayerOrgOverrides = bundled?.playerOrgOverrides && typeof bundled.playerOrgOverrides === "object" && !Array.isArray(bundled.playerOrgOverrides)
        ? bundled.playerOrgOverrides
        : {};
    } catch {
      bundledPlayerOrgOverrides = {};
    }
  }
  return {
    teams: parsed.teams || {},
    players: parsed.players || {},
    playerOrgOverrides: {
      ...bundledPlayerOrgOverrides,
      ...(parsed.playerOrgOverrides || {}),
    },
    rounds: parsed.rounds || {},
    headers: parsed.headers || {},
  };
}

function readRules(filePath) {
  const parsed = readJsonFile(
    filePath,
    {
      labels: {
        knockoutPrefix: "決勝トーナメント",
        groupPrefix: "グループ",
        stageDisplay: {
          stage_1a: "Stage1A",
          stage_1a_group: "Stage1Aグループ",
          stage_1b: "Stage1B",
          stage_1b_group: "Stage1Bグループ",
        },
        preliminaryRound: "予備ラウンド",
      },
      roundFallbacks: {
        quarterfinal: "決勝トーナメント準々決勝",
        semifinal: "決勝トーナメント準決勝",
        final: "決勝トーナメント決勝",
        round_of_128: "決勝トーナメント1回戦",
        round_of_64: "決勝トーナメント2回戦",
        round_of_16: "決勝トーナメント1回戦",
        round_of_32: "決勝トーナメント2回戦",
      },
    },
    "rules",
  );

  return {
    labels: {
      knockoutPrefix: parsed.labels?.knockoutPrefix || "決勝トーナメント",
      groupPrefix: parsed.labels?.groupPrefix || "グループ",
      stageDisplay: parsed.labels?.stageDisplay || {},
      preliminaryRound: parsed.labels?.preliminaryRound || "予備ラウンド",
    },
    roundFallbacks: parsed.roundFallbacks || {},
  };
}

function readJsonFile(filePath, fallback, label) {
  try {
    if (!fs.existsSync(filePath)) {
      return fallback;
    }
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch (error) {
    throw new Error(`Failed to read ${label}: ${error.message}`);
  }
}

function translate(value, dictionary) {
  return dictionary?.[value] || value;
}

function compactJapaneseName(value) {
  const raw = String(value || "").trim();
  if (!raw) {
    return "";
  }

  if (/^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}ー々ヶ]+ [\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}ー々ヶ]+$/u.test(raw)) {
    return raw.replace(/ /g, "");
  }

  return raw;
}

function getNameTranslationCandidates(value) {
  const raw = String(value || "").trim();
  if (!raw) {
    return [];
  }

  const collapsed = raw.replace(/\s+/g, " ");
  const candidates = [raw];

  if (collapsed !== raw) {
    candidates.push(collapsed);
  }

  const parts = collapsed.split(" ").filter(Boolean);
  if (parts.length === 2) {
    candidates.push(`${parts[1]} ${parts[0]}`);
    candidates.push(`${parts[1].toUpperCase()} ${parts[0]}`);
    candidates.push(`${parts[0]} ${parts[1].toUpperCase()}`);
  }

  if (parts.length >= 2) {
    const givenNames = parts.slice(0, -1).join(" ");
    const familyName = parts[parts.length - 1];
    candidates.push(`${familyName} ${givenNames}`);
    candidates.push(`${familyName.toUpperCase()} ${givenNames}`);
    candidates.push(`${givenNames} ${familyName.toUpperCase()}`);
  }

  return [...new Set(candidates)];
}

const playerTranslationLookupCache = new WeakMap();

function normalizePlayerTranslationKey(value) {
  return String(value || "").trim().replace(/\s+/g, " ").toLocaleLowerCase("en-US");
}

function getPlayerOrgOverrideOrgCandidates(orgCode, translations) {
  const raw = String(orgCode || "").trim();
  if (!raw) {
    return [];
  }

  const values = new Set([raw, raw.toUpperCase()]);
  const normalizedRaw = normalizePlayerTranslationKey(raw.replace(/,/g, " "));

  Object.entries(translations?.teams || {}).forEach(([code, translated]) => {
    if (!code) {
      return;
    }
    const normalizedCode = normalizePlayerTranslationKey(code);
    const normalizedTranslated = normalizePlayerTranslationKey(translated);
    if (normalizedCode === normalizedRaw || normalizedTranslated === normalizedRaw) {
      values.add(code);
      values.add(String(code).toUpperCase());
    }
  });

  const aliases = {
    "china": "CHN",
    "people s republic of china": "CHN",
    "hong kong": "HKG",
    "hong kong china": "HKG",
    "hong kong, china": "HKG",
    "hong kong macau": "HKG",
    "korea republic": "KOR",
    "republic of korea": "KOR",
  };
  const alias = aliases[normalizedRaw] || aliases[normalizePlayerTranslationKey(raw)];
  if (alias) {
    values.add(alias);
  }

  return [...values].filter(Boolean);
}

function getPlayerTranslationLookup(translations) {
  const players = translations?.players;
  if (!players || typeof players !== "object") {
    return null;
  }
  const cached = playerTranslationLookupCache.get(players);
  if (cached) {
    return cached;
  }
  const lookup = new Map();
  for (const [key, value] of Object.entries(players)) {
    const normalizedKey = normalizePlayerTranslationKey(key);
    if (normalizedKey && !lookup.has(normalizedKey)) {
      lookup.set(normalizedKey, value);
    }
  }
  playerTranslationLookupCache.set(players, lookup);
  return lookup;
}

function translatePlayer(value, translations) {
  const candidates = getNameTranslationCandidates(value);
  const lookup = getPlayerTranslationLookup(translations);

  for (const candidate of candidates) {
    if (translations.players?.[candidate]) {
      return translations.players[candidate];
    }
    const normalizedCandidate = normalizePlayerTranslationKey(candidate);
    if (lookup?.has(normalizedCandidate)) {
      return lookup.get(normalizedCandidate);
    }
  }

  return compactJapaneseName(value);
}

function translatePlayerWithOrg(value, orgCode, translations) {
  const overrides = translations?.playerOrgOverrides;
  const rawOrg = String(orgCode || "").trim();
  if (!overrides || typeof overrides !== "object" || !rawOrg) {
    return translatePlayer(value, translations);
  }

  const orgCandidates = getPlayerOrgOverrideOrgCandidates(rawOrg, translations);
  for (const candidate of getNameTranslationCandidates(value)) {
    for (const org of orgCandidates) {
      const exactKey = `${candidate}|${org}`;
      if (overrides[exactKey]) {
        return overrides[exactKey];
      }
      const normalizedKey = `${normalizePlayerTranslationKey(candidate)}|${String(org).toUpperCase()}`;
      const matched = Object.entries(overrides).find(([key]) => {
        const [namePart, orgPart] = String(key).split("|");
        return normalizePlayerTranslationKey(namePart) === normalizePlayerTranslationKey(candidate) &&
          String(orgPart || "").toUpperCase() === String(org).toUpperCase();
      });
      if (matched && matched[1]) {
        return matched[1];
      }
      if (overrides[normalizedKey]) {
        return overrides[normalizedKey];
      }
    }
  }

  return translatePlayer(value, translations);
}

function translateTeam(team, translations) {
  const rawName = team?.name || "";
  const normalizedName = rawName.replace(/\s+\d+$/, "");
  const candidates = [rawName, normalizedName, team?.orgCode, team?.org].filter(Boolean);

  for (const candidate of candidates) {
    if (translations.teams?.[candidate]) {
      return translations.teams[candidate];
    }
  }

  return rawName;
}

function translateOrg(value, translations, options = {}) {
  const raw = String(value || "").trim();
  const rawCode = String(options.orgCode || "").trim();
  if (rawCode && translations.teams?.[rawCode]) {
    return translations.teams[rawCode];
  }
  if (!raw) {
    return "";
  }

  if (translations.teams?.[raw]) {
    return translations.teams[raw];
  }

  if (raw.includes("/")) {
    return raw
      .split("/")
      .map((part) => translations.teams?.[part] || part)
      .join("/");
  }

  return raw;
}

function getSearchTermsForTeam(team, translations) {
  return [
    team?.name,
    team?.org,
    team?.orgCode,
    translateTeam(team, translations),
    translations.teams?.[team?.org || ""],
    translations.teams?.[team?.orgCode || ""],
  ].filter(Boolean);
}

function getSearchTermsForSingle(single, translations) {
  return (single?.competitors || []).flatMap((competitor) => {
    const names = [
      competitor?.name,
      competitor?.org,
      competitor?.orgCode,
      ...getNameTranslationCandidates(competitor?.name),
      translatePlayerWithOrg(competitor?.name || "", competitor?.orgCode || competitor?.org, translations),
      ...((competitor?.players || []).flatMap((player) => [
        player?.name,
        player?.orgCode,
        ...getNameTranslationCandidates(player?.name),
        translatePlayerWithOrg(player?.name || "", player?.orgCode || player?.org || competitor?.orgCode || competitor?.org, translations),
      ])),
      translations.teams?.[competitor?.org || ""],
      translations.teams?.[competitor?.orgCode || ""],
    ];

    return names.filter(Boolean);
  });
}

function getSearchTermsForCompetitor(competitor, translations) {
  const names = [
    competitor?.name,
    competitor?.org,
    competitor?.orgCode,
    ...getNameTranslationCandidates(competitor?.name),
    translatePlayerWithOrg(competitor?.name || "", competitor?.orgCode || competitor?.org, translations),
    ...((competitor?.players || []).flatMap((player) => [
      player?.name,
      player?.orgCode,
      ...getNameTranslationCandidates(player?.name),
      translatePlayerWithOrg(player?.name || "", player?.orgCode || player?.org || competitor?.orgCode || competitor?.org, translations),
    ])),
    translations.teams?.[competitor?.org || ""],
    translations.teams?.[competitor?.orgCode || ""],
  ];

  return names.filter(Boolean);
}

function getMatchSearchMetadata(match) {
  return [match.venue, match.table, match.startDateLocal, match.startDateUtc, ...(match.searchDateTokens || [])].join(" ");
}

function buildMatchSearchText(match, translations) {
  return normalizeSearchText(
    [
      match.description,
      match.subEventType,
      match.roundLabel,
      match.roundKey,
      match[WTT_OUTPUT_SEARCH_TEXT] ?? getMatchSearchMetadata(match),
      ...match.teams.flatMap((team) => getSearchTermsForTeam(team, translations)),
      ...match.singles.flatMap((single) => getSearchTermsForSingle(single, translations)),
      ...(match.competitors || []).flatMap((competitor) => getSearchTermsForCompetitor(competitor, translations)),
    ].join(" "),
  );
}

function matchesContainsQuery(match, translations, query) {
  const haystack = buildMatchSearchText(match, translations);
  const tokens = normalizeSearchText(query).split(/\s+/).filter(Boolean);
  if (tokens.length === 0) {
    return true;
  }
  return tokens.every((token) => haystack.includes(token));
}

function ensureDir(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true });
}

function getCachePath(cacheDir, source, eventId, take) {
  return path.join(cacheDir, `${source}_event_${eventId}_take_${take}.json`);
}

function getLegacyWttCachePath(cacheDir, eventId, take) {
  return path.join(cacheDir, `event_${eventId}_take_${take}.json`);
}

function readCache(cachePath) {
  if (!fs.existsSync(cachePath)) {
    return null;
  }
  return JSON.parse(fs.readFileSync(cachePath, "utf8"));
}

function writeCache(cachePath, payload) {
  ensureDir(path.dirname(cachePath));
  fs.writeFileSync(cachePath, JSON.stringify(payload), "utf8");
}

function getZennihonArchivePath(archiveDir, eventId) {
  return path.join(archiveDir, `${String(eventId || "").trim()}.json`);
}

function readZennihonArchive(archiveDir, eventId) {
  const archivePath = getZennihonArchivePath(archiveDir, eventId);
  if (!fs.existsSync(archivePath)) {
    return null;
  }
  return JSON.parse(fs.readFileSync(archivePath, "utf8"));
}

function writeZennihonArchive(archiveDir, eventId, payload) {
  const archivePath = getZennihonArchivePath(archiveDir, eventId);
  ensureDir(path.dirname(archivePath));
  const content = JSON.stringify(payload, null, 2) + "\n";
  if (shouldUseZennihonArchive(eventId)) {
    try {
      fs.writeFileSync(archivePath, content, { encoding: "utf8", flag: "wx" });
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }
    return;
  }
  fs.writeFileSync(archivePath, content, "utf8");
}

function shouldUseZennihonArchive(eventId) {
  return ZENNIHON_ARCHIVE_YEARS.has(String(eventId || "").trim());
}

function getWttArchivePath(archiveDir, eventId) {
  return path.join(archiveDir, `${String(eventId || "").trim()}.json`);
}

function readWttArchive(archiveDir, eventId) {
  const archivePath = getWttArchivePath(archiveDir, eventId);
  if (!fs.existsSync(archivePath)) {
    return null;
  }
  try {
    return JSON.parse(fs.readFileSync(archivePath, "utf8"));
  } catch {
    return null;
  }
}

function getWttArchiveReadDirs(archiveDir, eventId, fallbackArchiveDir, options) {
  return [
    /^TTE\d+$/i.test(String(eventId || "").trim()) ? options.ittfSlimArchiveDir : null,
    /^TTE\d+$/i.test(String(eventId || "").trim()) ? options.bundledIttfSlimArchiveDir : null,
    options.wttSlimArchiveDir,
    options.bundledWttSlimArchiveDir,
    /^TTE\d+$/i.test(String(eventId || "").trim()) ? options.ittfArchiveDir : null,
    /^TTE\d+$/i.test(String(eventId || "").trim()) ? options.bundledIttfArchiveDir : null,
    archiveDir,
    fallbackArchiveDir,
  ].filter(Boolean);
}

function readWttArchiveWithFallback(archiveDir, eventId, fallbackArchiveDir = null, options = {}) {
  const archiveDirs = getWttArchiveReadDirs(archiveDir, eventId, fallbackArchiveDir, options);
  const seen = new Set();
  let bestArchive = null;
  let bestCount = -1;

  for (const candidateDir of archiveDirs) {
    const resolvedDir = path.resolve(candidateDir);
    if (seen.has(resolvedDir)) {
      continue;
    }
    seen.add(resolvedDir);
    const archived = readWttArchive(candidateDir, eventId);
    if (
      archived &&
      isWttPayloadDateCompatible(archived, eventId, options) &&
      isWttPayloadSourceCompatible(archived, eventId, options)
    ) {
      const count = Array.isArray(archived) ? archived.length : 0;
      if (count > bestCount) {
        bestArchive = archived;
        bestCount = count;
      }
    }
  }

  return bestArchive;
}

function getWttOutputArchiveDirs(eventId, options) {
  const wttDir = options.wttArchiveDir || DEFAULT_WTT_ARCHIVE_DIR;
  return /^TTE\d+$/i.test(eventId)
    ? { archiveDir: options.ittfArchiveDir || wttDir, fallbackArchiveDir: options.bundledIttfArchiveDir || options.bundledWttArchiveDir || null }
    : { archiveDir: wttDir, fallbackArchiveDir: options.bundledWttArchiveDir || null };
}

function getOriginalWttOutputArchivePaths(eventId, options) {
  if (!isRecordEventId(eventId)) return [];
  const { archiveDir, fallbackArchiveDir } = getWttOutputArchiveDirs(eventId, options);
  const legacyDirs = /^TTE\d+$/i.test(eventId) ? [options.wttArchiveDir, options.bundledWttArchiveDir] : [];
  const dirs = [archiveDir, fallbackArchiveDir, ...legacyDirs].filter(Boolean).map((dir) => path.resolve(dir));
  return [...new Set(dirs)].map((dir) => getWttArchivePath(dir, eventId));
}

async function readOriginalWttOutputArchive(eventId, options) {
  const { streamArray } = require("stream-json/streamers/stream-array.js");
  let best = null;
  for (const archivePath of getOriginalWttOutputArchivePaths(eventId, options)) {
    const stat = fs.statSync(archivePath, { throwIfNoEntry: false });
    if (!stat?.isFile()) continue;
    const matches = [];
    const identities = [];
    try {
      const rows = streamArray.withParserAsStream({ streamKeys: false, streamStrings: false, streamNumbers: false });
      await pipeline(fs.createReadStream(archivePath), rows, async (source) => {
        for await (const { value } of source) {
          // Keep what the archive identity checks need without retaining the raw match cards.
          identities.push({
            documentCode: value?.documentCode,
            match_card: { documentCode: value?.match_card?.documentCode },
            eventId: value?.eventId,
            recordSource: value?.recordSource,
            recordEventId: value?.recordEventId,
            recordStartDate: value?.recordStartDate,
            recordEndDate: value?.recordEndDate,
            startDateLocal: value?.startDateLocal,
            startDateUtc: getMatchDateStamp(value),
          });
          const match = normalizeWttMatch(value);
          if (match) matches.push(match);
        }
      });
    } catch {
      continue;
    }
    if (!matches.length || (best && best.length >= matches.length) ||
        !isWttPayloadDateCompatible(identities, eventId, options) ||
        !isWttPayloadSourceCompatible(identities, eventId, options)) continue;
    Object.defineProperty(matches, WTT_OUTPUT_ARCHIVE_INFO, {
      value: { size: stat.size, count: identities.length, kind: "original" },
    });
    best = matches;
  }
  return best;
}

function getWttOutputFileVersion(filePath) {
  const stat = fs.statSync(filePath, { throwIfNoEntry: false });
  if (!stat?.isFile()) return null;
  // Published archives are replaced atomically; staging hardlinks can change ctime without touching the file.
  const generation = /\/\.record-worker\/(?:current|releases\/(?:stage|release)-[a-f0-9]+)\//.test(filePath);
  const exact = [filePath, stat.size, stat.mtimeMs, generation ? null : stat.ctimeMs, stat.ino];
  // Image layers can assign new inodes/ctimes. Portable proofs only come from the immutable image.
  const portable = BUNDLED_OUTPUT_ARCHIVE_DIRS.has(path.dirname(filePath))
    ? [filePath, stat.size, Math.floor(stat.mtimeMs / 1000), null]
    : exact;
  return { exact, portable };
}

function getWttOriginalArchiveSignatures(eventId, options) {
  const files = getOriginalWttOutputArchivePaths(eventId, options).map(getWttOutputFileVersion).filter(Boolean);
  if (!files.length) return null;
  const { canServeArchiveImmediately, mergedEntry } = getWttLocalArchiveMeta(eventId, options);
  if (!canServeArchiveImmediately) return null;
  const identity = [
    mergedEntry.startDate || null,
    mergedEntry.endDate || null,
    /^WTT\b/i.test(String(mergedEntry.eventName || mergedEntry.title || "").trim()),
    String(mergedEntry.resultSource || "").trim().toLowerCase(),
  ];
  return {
    exact: JSON.stringify([files.map((file) => file.exact), ...identity]),
    portable: JSON.stringify([files.map((file) => file.portable), ...identity]),
  };
}

function getWttCategoryArchiveSignature(eventId, options = {}) {
  return getWttOriginalArchiveSignatures(eventId, options)?.portable ?? null;
}

function getWttOutputArchiveSignature(eventId, options = {}) {
  return getWttOriginalArchiveSignatures(eventId, options)?.exact ?? null;
}

function getWttSlimOutputFiles(eventId, options) {
  const ittf = /^TTE\d+$/i.test(eventId);
  const dirs = [ittf && options.ittfSlimArchiveDir, ittf && options.bundledIttfSlimArchiveDir,
    options.wttSlimArchiveDir, options.bundledWttSlimArchiveDir].filter(Boolean).map((dir) => path.resolve(dir));
  return [...new Set(dirs)].flatMap((dir) => {
    const filePath = getWttArchivePath(dir, eventId);
    const version = getWttOutputFileVersion(filePath);
    if (!version || version.exact[1] > MAX_VERIFIED_SLIM_BYTES) return [];
    return [{ filePath, exact: JSON.stringify(version.exact), portable: JSON.stringify(version.portable) }];
  });
}

async function readSlimOutputCandidate(file, eventId, options) {
  try {
    const payload = JSON.parse(await fs.promises.readFile(file.filePath, "utf8"));
    const version = getWttOutputFileVersion(file.filePath);
    if (!version || JSON.stringify(version.exact) !== file.exact ||
        !Array.isArray(payload) || !payload.length || !payload.every(isPreNormalizedMatch) ||
        !isWttPayloadDateCompatible(payload, eventId, options) ||
        !isWttPayloadSourceCompatible(payload, eventId, options)) return null;
    return payload.map(normalizePreNormalizedMatch);
  } catch {
    return null;
  }
}

function resolveWttOutputMatches(eventId, matches) {
  return resolveKnockoutOutcomes(supplementVerifiedWttResults(eventId, matches));
}

function withoutEmptyIrm(competitor) {
  if (!competitor || competitor.irm !== null) return competitor;
  const { irm, ...rest } = competitor;
  return rest;
}

function formattedWttCompetitors(row) {
  if (!Array.isArray(row?.competitors)) return row;
  return { ...row, competitors: row.competitors.map(withoutEmptyIrm) };
}

function formattedWttMatch({ id, venue, table, startDateLocal, startDateUtc, searchDateTokens, ...match }) {
  // Omit only non-rendered schedule fields and the empty IRM marker stripped by the slim builder.
  // All nested rubbers, participants, real result markers and game scores must still match.
  if (Array.isArray(match.singles)) match.singles = match.singles.map(formattedWttCompetitors);
  return formattedWttCompetitors(match);
}

function compareWttOutputArchives(original, slim) {
  if (isDeepStrictEqual(original, slim)) return "full";
  if (original.length === slim.length && original.every((match, i) =>
    isDeepStrictEqual(formattedWttMatch(match), formattedWttMatch(slim[i])))) return "formatted";
  return null;
}

async function readWttOutputArchive(eventId, options, cacheDir = DEFAULT_CACHE_DIR, { proofMode, slimOnly = false } = {}) {
  const readOriginal = () => slimOnly ? null : readOriginalWttOutputArchive(eventId, options);
  if (process.env.WTT_SLIM_RECORDS_DISABLED === "1") return readOriginal();
  const versions = getWttOriginalArchiveSignatures(eventId, options);
  if (!versions) return readOriginal();
  const slimFiles = getWttSlimOutputFiles(eventId, options);
  if (!slimFiles.length) return readOriginal();

  const proofDir = path.join(cacheDir, OUTPUT_ARCHIVE_PROOF_DIR);
  const runtime = !proofMode ? readWttOutputArchiveProof(proofDir, eventId, versions.exact) : null;
  const bundled = !proofMode && process.env.WTT_OUTPUT_IMMUTABLE_BUNDLE === "1"
    ? readWttOutputArchiveProof(BUNDLED_OUTPUT_ARCHIVE_PROOF_DIR, eventId, versions.portable)
    : null;
  const runtimeSlim = new Map(runtime?.slim.map((entry) => [entry.signature, entry]));
  const bundledSlim = new Map(bundled?.slim.map((entry) => [entry.signature, entry]));
  const checked = (file) => runtimeSlim.get(file.exact) ?? bundledSlim.get(file.portable);

  if (!proofMode) {
    for (const file of slimFiles) {
      const entry = checked(file);
      if (!entry?.parity || (entry.parity === "formatted" && options.verifiedSlimOutput !== "formatted")) continue;
      const matches = await readSlimOutputCandidate(file, eventId, options);
      if (matches && getWttOutputArchiveSignature(eventId, options) === versions.exact) {
        const { originalInfo, searchText } = runtimeSlim.has(file.exact) ? runtime : bundled;
        const resolved = resolveWttOutputMatches(eventId, matches);
        if (entry.parity === "formatted") {
          // The proof compares resolved rows in order. Restore only the original search inputs they omit.
          if (searchText?.length !== resolved.length) continue;
          resolved.forEach((match, index) => {
            Object.defineProperty(match, WTT_OUTPUT_SEARCH_TEXT, { value: searchText[index] });
          });
        }
        Object.defineProperty(resolved, WTT_OUTPUT_ARCHIVE_INFO, { value: { ...originalInfo, kind: "slim", resolved: true } });
        return resolved;
      }
    }

  }

  const original = await readOriginal();
  if (!proofMode || !original || getWttOutputArchiveSignature(eventId, options) !== versions.exact) {
    return original;
  }
  const portable = proofMode === "bundled";
  const resolvedOriginal = resolveWttOutputMatches(eventId, original);
  const slim = [];
  for (const file of slimFiles) {
    const matches = await readSlimOutputCandidate(file, eventId, options);
    const parity = matches ? compareWttOutputArchives(resolvedOriginal, resolveWttOutputMatches(eventId, matches)) : null;
    slim.push({ signature: portable ? file.portable : file.exact, parity });
  }
  if (getWttOutputArchiveSignature(eventId, options) === versions.exact) {
    try {
      writeWttOutputArchiveProof(portable ? BUNDLED_OUTPUT_ARCHIVE_PROOF_DIR : proofDir, eventId, {
        originalSignature: portable ? versions.portable : versions.exact,
        originalInfo: original[WTT_OUTPUT_ARCHIVE_INFO],
        slim,
        searchText: slim.some((entry) => entry.parity === "formatted") ? resolvedOriginal.map(getMatchSearchMetadata) : null,
      });
    } catch (error) {
      console.warn(`[wtt-output-proof] ${eventId}: ${error.message}`);
    }
  }
  return original;
}

async function buildWttOutputArchiveProof(eventId, options = {}) {
  return readWttOutputArchive(eventId, options, options.cacheDir || DEFAULT_CACHE_DIR, { proofMode: "runtime" });
}

function getWttOriginalDataRevision(eventId, options = {}) {
  return JSON.stringify(getOriginalWttOutputArchivePaths(eventId, options)
    .map((filePath) => getWttOutputFileVersion(filePath)?.exact ?? [filePath, null]));
}

async function readWttOriginalCategories(eventId, options) {
  const matches = options.buildBundledOutputProof
    ? await readWttOutputArchive(eventId, options, DEFAULT_CACHE_DIR, { proofMode: "bundled" })
    : options.buildRuntimeOutputProof
      ? await buildWttOutputArchiveProof(eventId, options)
      : await readOriginalWttOutputArchive(eventId, options);
  if (!matches) return null;
  const seen = new Map();
  for (const match of supplementVerifiedWttResults(eventId, matches)) {
    const categoryName = String(match.categoryName || "");
    const gender = String(match.gender || "");
    const discipline = String(match.discipline || "");
    seen.set(JSON.stringify([categoryName, gender, discipline]), { categoryName, gender, discipline });
  }
  return [...seen.values()];
}

function writeWttFileAtomically(filePath, bytes) {
  ensureDir(path.dirname(filePath));
  // An isolated output may be killed while writing. Keep the last published file intact.
  const tempPath = `${filePath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(tempPath, bytes, { flag: "wx" });
    fs.renameSync(tempPath, filePath);
  } finally {
    fs.rmSync(tempPath, { force: true });
  }
}

function writeWttJsonAtomically(filePath, payload) {
  writeWttFileAtomically(filePath, JSON.stringify(payload, null, 2) + "\n");
}

function writeWttArchive(archiveDir, eventId, payload) {
  writeWttJsonAtomically(getWttArchivePath(archiveDir, eventId), payload);
}

function readPinnedArchive(filePath, expected) {
  if (!Number.isSafeInteger(expected?.bytes) || expected.bytes < 1 || !/^[a-f0-9]{64}$/.test(expected.sha256)) return null;
  const stat = fs.statSync(filePath, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.size !== expected.bytes) return null;
  const bytes = fs.readFileSync(filePath);
  return bytes.length === expected.bytes && createHash("sha256").update(bytes).digest("hex") === expected.sha256 ? bytes : null;
}

function hasVerifiedWttArchiveDamage(archiveDir, eventId, proof) {
  return isRecordEventId(eventId) && Boolean(readPinnedArchive(getWttArchivePath(archiveDir, eventId), proof?.original));
}

function restoreWttArchiveFromVerifiedCopy(archiveDir, slimDir, eventId, proof) {
  if (!isRecordEventId(eventId)) return false;
  const originalPath = getWttArchivePath(archiveDir, eventId);
  const original = readPinnedArchive(originalPath, proof?.original);
  if (!original) return false;
  const verified = readPinnedArchive(getWttArchivePath(slimDir, eventId), proof?.verified);
  if (!verified) return false;

  let before;
  let after;
  try {
    before = JSON.parse(original);
    after = JSON.parse(verified);
  } catch {
    return false;
  }
  if (!Array.isArray(before) || !Array.isArray(after) || !after.length || before.length !== after.length ||
      before.some(normalizeWttMatch) ||
      !after.every((row) => isPreNormalizedMatch(row) && String(row.eventId) === String(eventId))) return false;
  const codes = new Set(before.map((row) => String(getRawWttDocumentCode(row) || "").trim()));
  if (codes.has("") || codes.size !== after.length ||
      !after.every((row) => codes.delete(String(row.documentCode || "").trim()))) return false;

  // The approved score archive and damaged source are both pinned; preserve the latter for provenance.
  const backup = path.join(archiveDir, ".recovery-originals", `${eventId}-${proof.original.sha256}.json`);
  ensureDir(path.dirname(backup));
  try {
    fs.writeFileSync(backup, original, { flag: "wx" });
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
  }
  writeWttFileAtomically(originalPath, verified);
  return true;
}

function getWttTeamGameScoreCoverage(payload) {
  const coverage = new Map();
  for (const row of payload || []) {
    const match = row?.matchType === "team" ? row : getRawWttNestedMatchCount(row) ? normalizeTeamMatch(row) : null;
    const code = normalizeWttDocumentCode(match?.documentCode);
    if (!code || !Array.isArray(match.singles)) continue;
    match.singles.forEach((single, index) => {
      if (!Array.isArray(single?.gameScores)) return;
      const games = single.gameScores.filter((score) => /^\d+-\d+$/.test(score) && score !== "0-0").length;
      if (games === 0) return;
      const key = `${code}:${single.order ?? index + 1}`;
      coverage.set(key, Math.max(games, coverage.get(key) || 0));
    });
  }
  return coverage;
}

function losesWttTeamGameScores(existing, next) {
  const previous = getWttTeamGameScoreCoverage(Array.isArray(existing) ? existing : []);
  if (previous.size === 0) return false;
  const incoming = getWttTeamGameScoreCoverage(next);
  for (const [key, games] of previous) {
    if ((incoming.get(key) || 0) < games) return true;
  }
  return false;
}

function writeWttArchiveIfNotSmaller(archiveDir, eventId, payload, options = {}) {
  const nextPayload = Array.isArray(payload) ? payload : [];
  const archivePath = getWttArchivePath(archiveDir, eventId);
  const existingPayload = fs.existsSync(archivePath) ? readWttArchive(archiveDir, eventId) : null;
  const existingCount = Array.isArray(existingPayload) ? existingPayload.length : 0;
  const nextCount = nextPayload.length;

  if (!nextPayload.some(normalizeWttMatch)) {
    return { written: false, reason: "unusable_payload", existingCount, nextCount };
  }
  if (!options.force && existingCount > 0 && nextCount < existingCount) {
    return {
      written: false,
      reason: "smaller_payload",
      existingCount,
      nextCount,
    };
  }

  if (losesWttTeamGameScores(existingPayload, nextPayload)) {
    return { written: false, reason: "missing_team_score_details", existingCount, nextCount };
  }
  writeWttArchive(archiveDir, eventId, nextPayload);
  return {
    written: true,
    existingCount,
    nextCount,
  };
}

function getWttArchiveLastUpdatedAt(archiveDir, eventId, archiveIndexPath = DEFAULT_WTT_ARCHIVE_INDEX_PATH) {
  const indexedEntry = readWttArchiveIndex(archiveIndexPath)?.[String(eventId || "").trim()] || null;
  const indexedTimestamp = Date.parse(String(indexedEntry?.lastFetchedAt || indexedEntry?.archivedAt || ""));
  if (Number.isFinite(indexedTimestamp)) {
    return indexedTimestamp;
  }

  const archivePath = getWttArchivePath(archiveDir, eventId);
  if (!fs.existsSync(archivePath)) {
    return null;
  }

  try {
    return fs.statSync(archivePath).mtimeMs;
  } catch {
    return null;
  }
}

function readWttArchiveIndex(indexPath) {
  if (!fs.existsSync(indexPath)) {
    return {};
  }
  return JSON.parse(fs.readFileSync(indexPath, "utf8"));
}

function readWttDateIndex(indexPath) {
  if (!fs.existsSync(indexPath)) {
    return {};
  }
  return JSON.parse(fs.readFileSync(indexPath, "utf8"));
}

function writeWttDateIndex(indexPath, payload) {
  ensureDir(path.dirname(indexPath));
  fs.writeFileSync(indexPath, JSON.stringify(payload, null, 2) + "\n", "utf8");
}

function writeWttArchiveIndex(indexPath, payload) {
  writeWttJsonAtomically(indexPath, payload);
}

function updateWttArchiveIndexEntry(indexPath, eventId, entry) {
  const index = readWttArchiveIndex(indexPath);
  index[String(eventId)] = {
    ...(index[String(eventId)] || {}),
    ...entry,
  };
  writeWttArchiveIndex(indexPath, index);
}

function getLocalDateStamp(date = new Date()) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function isIsoDateBeforeToday(dateText) {
  const raw = String(dateText || "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    return false;
  }
  return raw < getLocalDateStamp();
}

function getWttLocalArchiveMeta(eventId, options = {}) {
  const eventIdText = String(eventId || "").trim();
  const archiveIndexPath = options.wttArchiveIndexPath || DEFAULT_WTT_ARCHIVE_INDEX_PATH;
  const dateIndexPath = options.wttDateIndexPath || DEFAULT_WTT_DATE_INDEX_PATH;
  const archiveIndex = readWttArchiveIndex(archiveIndexPath);
  const dateIndex = readWttDateIndex(dateIndexPath);
  const indexedEntry = archiveIndex[eventIdText] || null;
  const datedEntry = dateIndex[eventIdText] || null;
  const mergedEntry = applyWttEventMetadataOverride(eventIdText, {
    ...(indexedEntry || {}),
    ...(datedEntry || {}),
  });
  const isDefinitelyFinished = isIsoDateBeforeToday(mergedEntry?.endDate);

  return {
    indexedEntry,
    datedEntry,
    mergedEntry,
    canServeArchiveImmediately:
      (Boolean(getEttuHistoryEvent(eventIdText)) && Boolean(indexedEntry?.archived))
      || (mergedEntry.resultSource === "ettu" && Boolean(indexedEntry?.archived))
      || (Boolean(indexedEntry?.archived && !indexedEntry?.forced) && isDefinitelyFinished)
      || isDefinitelyFinished,
  };
}

function shouldReuseCachedPayload(source, payload) {
  if (!payload) {
    return false;
  }

  if (Array.isArray(payload) && payload.length === 0) {
    return source !== "wtt" && source !== "zennihon";
  }

  return true;
}

function getLiveWttPayloadCacheKey(eventId, take) {
  return `${String(eventId || "").trim()}:${String(take || DEFAULT_TAKE)}`;
}

function readLiveWttPayloadCache(cacheKey) {
  const cached = liveWttPayloadCache.get(cacheKey);
  if (!cached) {
    return null;
  }
  if (cached.expiresAt <= Date.now()) {
    liveWttPayloadCache.delete(cacheKey);
    return null;
  }
  return cached.payload;
}

function writeLiveWttPayloadCache(cacheKey, payload) {
  if (!LIVE_WTT_PAYLOAD_CACHE_TTL_MS || LIVE_WTT_PAYLOAD_CACHE_TTL_MS <= 0) {
    return;
  }

  if (liveWttPayloadCache.has(cacheKey)) {
    liveWttPayloadCache.delete(cacheKey);
  }

  liveWttPayloadCache.set(cacheKey, {
    expiresAt: Date.now() + LIVE_WTT_PAYLOAD_CACHE_TTL_MS,
    payload,
  });

  const now = Date.now();
  for (const [key, cached] of liveWttPayloadCache.entries()) {
    if (cached.expiresAt <= now) {
      liveWttPayloadCache.delete(key);
    }
  }

  const maxEntries = Number.isFinite(LIVE_WTT_PAYLOAD_CACHE_MAX_ENTRIES) && LIVE_WTT_PAYLOAD_CACHE_MAX_ENTRIES > 0
    ? Math.floor(LIVE_WTT_PAYLOAD_CACHE_MAX_ENTRIES)
    : 0;
  while (maxEntries > 0 && liveWttPayloadCache.size > maxEntries) {
    const oldestKey = liveWttPayloadCache.keys().next().value;
    if (oldestKey === undefined) {
      return;
    }
    liveWttPayloadCache.delete(oldestKey);
  }
}

function isLikelyTransientExternalFetchError(error) {
  const message = String(error?.message || error || "");
  return (
    message.includes("non-JSON response") ||
    message.includes("HTML response") ||
    message.includes("invalid JSON") ||
    message.includes("empty response") ||
    message.includes("Timed out fetching") ||
    message.includes("fetch failed") ||
    message.includes("ECONNRESET") ||
    message.includes("ETIMEDOUT") ||
    message.includes("EAI_AGAIN")
  );
}

function normalizeIndividualMatch(entry, index) {
  const result = entry?.match_result ?? entry?.matchResult ?? null;
  const competitors = Array.isArray(result?.competitiors)
    ? result.competitiors.map(normalizeCompetitor)
    : Array.isArray(result?.Competitiors)
      ? result.Competitiors.map(normalizeCompetitor)
      : [];

  return {
    order: index + 1,
    documentCode: result?.documentCode ?? entry?.value ?? null,
    description: result?.subEventDescription ?? null,
    overallScore: result?.overallScores ?? null,
    resultStatus: result?.resultStatus ?? null,
    ...((result?.resultOutcomeMissing === true || entry?.resultOutcomeMissing === true) ? { resultOutcomeMissing: true } : {}),
    ...((result?.participantDetailMissing === true || entry?.participantDetailMissing === true) ? { participantDetailMissing: true } : {}),
    ...((result?.scoreDetailMissing === true || entry?.scoreDetailMissing === true) ? { scoreDetailMissing: true } : {}),
    gameScores: chooseGameScores(result?.resultsGameScores, result?.gameScores),
    competitors,
    winnerOrg: inferWinnerOrg(result),
  };
}

function getFirstTeamSubMatchPlayer(single, competitorIndex) {
  const competitor = single?.competitors?.[competitorIndex];
  if (!competitor) {
    return null;
  }
  const players = Array.isArray(competitor.players) ? competitor.players.filter((player) => player?.name) : [];
  if (players.length > 0) {
    return players[0];
  }
  const name = String(competitor.name || "").trim();
  if (!name) {
    return null;
  }
  return {
    id: competitor.id || "",
    name,
    org: competitor.org || "",
    orgCode: competitor.orgCode || "",
    position: 1,
  };
}

function buildTeamSubMatchDoublesCompetitor(existing, players) {
  const cleanedPlayers = players
    .filter((player) => player?.name)
    .map((player, index) => ({
      id: player.id || "",
      name: player.name || "",
      org: player.org || existing?.org || "",
      orgCode: player.orgCode || existing?.orgCode || "",
      position: index + 1,
    }));

  if (cleanedPlayers.length < 2) {
    return existing;
  }

  return {
    ...(existing || {}),
    type: existing?.type || "doubles",
    name: cleanedPlayers.map((player) => player.name).join("/"),
    org: existing?.org || cleanedPlayers[0]?.org || "",
    orgCode: existing?.orgCode || cleanedPlayers[0]?.orgCode || "",
    players: cleanedPlayers,
  };
}

function isTeamSubMatchPlaceholderCompetitor(competitor, team) {
  if (!competitor) {
    return false;
  }
  const id = String(competitor.id || "").trim();
  if (/^T[MW][A-Z]{3}/i.test(id)) {
    return true;
  }
  const name = normalizeTeamSideToken(competitor.name);
  if (!name) {
    return true;
  }
  return getTeamSideTokens(team).has(name);
}

function hydrateTeamMatchDoublesFromSingles(match) {
  if (!match || match.matchType !== "team" || !Array.isArray(match.singles)) {
    return match;
  }

  const first = match.singles.find((single) => Number(single?.order) === 1) || match.singles[0];
  const second = match.singles.find((single) => Number(single?.order) === 2) || match.singles[1];
  const thirdIndex = match.singles.findIndex((single) => Number(single?.order) === 3);
  if (!first || !second || thirdIndex < 0) {
    return match;
  }

  const third = match.singles[thirdIndex];
  if (normalizeDiscipline(third?.discipline || third?.categoryName || third?.subEventType) === "singles") {
    return match;
  }
  const competitors = Array.isArray(third?.competitors) ? third.competitors : [];
  const shouldHydrateThirdMatch = competitors.length >= 2 && competitors.some((competitor, index) => {
    const namedPlayers = Array.isArray(competitor?.players)
      ? competitor.players.filter((player) => String(player?.name || "").trim())
      : [];
    return namedPlayers.length < 2 && isTeamSubMatchPlaceholderCompetitor(competitor, match.teams?.[index]);
  });
  if (!shouldHydrateThirdMatch) {
    return match;
  }

  const leftPlayers = [
    getFirstTeamSubMatchPlayer(first, 0),
    getFirstTeamSubMatchPlayer(second, 0),
  ].filter(Boolean);
  const rightPlayers = [
    getFirstTeamSubMatchPlayer(first, 1),
    getFirstTeamSubMatchPlayer(second, 1),
  ].filter(Boolean);
  if (leftPlayers.length < 2 || rightPlayers.length < 2) {
    return match;
  }

  const nextSingles = match.singles.map((single, index) => {
    if (index !== thirdIndex) {
      return single;
    }
    return {
      ...single,
      competitors: [
        buildTeamSubMatchDoublesCompetitor(competitors[0], leftPlayers),
        buildTeamSubMatchDoublesCompetitor(competitors[1], rightPlayers),
      ],
    };
  });

  return {
    ...match,
    singles: nextSingles,
  };
}

function inferWinnerOrg(result) {
  const score = String(result?.overallScores || "");
  const values = score
    .replace(/[^\d-]/g, "")
    .split("-")
    .map((part) => Number(part));

  if (values.length !== 2 || values.some(Number.isNaN)) {
    return null;
  }

  const competitors = Array.isArray(result?.competitiors)
    ? result.competitiors
    : Array.isArray(result?.Competitiors)
      ? result.Competitiors
      : [];

  if (competitors.length < 2) {
    return null;
  }

  if (values[0] > values[1]) {
    return competitors[0]?.competitiorOrg ?? null;
  }
  if (values[1] > values[0]) {
    return competitors[1]?.competitiorOrg ?? null;
  }
  return null;
}

function padTwoDigits(value) {
  return String(value).padStart(2, "0");
}

function buildSearchDateTokens(startDateLocal, startDateUtc) {
  const tokens = new Set();

  const localText = String(startDateLocal || "").trim();
  if (localText) {
    tokens.add(localText);
    const localMatch = localText.match(/^(\d{2})\/(\d{2})\/(\d{4})\s+(\d{2}):(\d{2})(?::(\d{2}))?$/);
    if (localMatch) {
      const [, month, day, year, hour, minute] = localMatch;
      tokens.add(`${year}${month}${day}${hour}${minute}`);
      tokens.add(`${year}${month}${day}${hour}${minute}-`);
      tokens.add(`${year}-${month}-${day}`);
      tokens.add(`${year}-${month}-${day} ${hour}:${minute}`);
      tokens.add(`${year}/${month}/${day}`);
      tokens.add(`${year}/${month}/${day} ${hour}:${minute}`);
    }
  }

  const utcText = String(startDateUtc || "").trim();
  if (utcText) {
    tokens.add(utcText);
    const parsedUtc = new Date(utcText);
    if (!Number.isNaN(parsedUtc.getTime())) {
      const year = parsedUtc.getUTCFullYear();
      const month = padTwoDigits(parsedUtc.getUTCMonth() + 1);
      const day = padTwoDigits(parsedUtc.getUTCDate());
      const hour = padTwoDigits(parsedUtc.getUTCHours());
      const minute = padTwoDigits(parsedUtc.getUTCMinutes());
      tokens.add(`${year}${month}${day}${hour}${minute}`);
      tokens.add(`${year}${month}${day}${hour}${minute}-`);
      tokens.add(`${year}-${month}-${day}`);
      tokens.add(`${year}-${month}-${day} ${hour}:${minute}`);
    }
  }

  return [...tokens];
}

function extractMatchSchedule(card, item = null) {
  const startDateLocal = String(
    card?.matchDateTime?.startDateLocal ||
    item?.startDateLocal ||
    "",
  ).trim() || null;
  const startDateUtc = String(
    card?.matchDateTime?.startDateUTC ||
    card?.matchStartTimeUTC ||
    "",
  ).trim() || null;

  return {
    startDateLocal,
    startDateUtc,
    searchDateTokens: buildSearchDateTokens(startDateLocal, startDateUtc),
  };
}

function normalizeTeamMatch(item) {
  const card = item?.match_card;
  if (!card?.teamParentData) {
    return null;
  }

  const competitors = Array.isArray(card.competitiors) ? card.competitiors.map(normalizeCompetitor) : [];
  const rawCategoryName = item.subEventType ?? card.subEventName ?? null;
  const discipline = normalizeDiscipline(rawCategoryName);
  const gender = inferGender(rawCategoryName);
  const categoryName = resolveCanonicalCategoryName(rawCategoryName, card.subEventDescription, gender, discipline);
  if (!/\bTeams$/i.test(String(categoryName || "").trim())) {
    return null;
  }
  const teams = competitors.map((competitor) => ({
    name: competitor?.name ?? null,
    org: competitor?.org ?? null,
  }));
  const round = extractRound(card.subEventDescription);
  const nested = card?.teamParentData?.extended_info?.matches;
  const schedule = extractMatchSchedule(card, item);

  return hydrateTeamMatchDoublesFromSingles({
    matchType: "team",
    id: item.id ?? null,
    eventId: item.eventId ?? card.eventId ?? null,
    documentCode: item.documentCode ?? card.documentCode ?? null,
    subEventType: rawCategoryName,
    categoryName,
    discipline,
    gender,
    roundLabel: round.roundLabel,
    roundKey: round.roundKey,
    matchNumber: extractMatchNumber(card.subEventDescription),
    description: card.subEventDescription ?? null,
    venue: card.venueName ?? null,
    table: card.tableName ?? card.tableNumber ?? null,
    startDateLocal: schedule.startDateLocal,
    startDateUtc: schedule.startDateUtc,
    searchDateTokens: schedule.searchDateTokens,
    overallScore: card.overallScores ?? null,
    resultStatus: card.resultStatus ?? item.fullResults ?? null,
    ...((card.resultOutcomeMissing === true || item.resultOutcomeMissing === true) ? { resultOutcomeMissing: true } : {}),
    ...((card.participantDetailMissing === true || item.participantDetailMissing === true) ? { participantDetailMissing: true } : {}),
    ...((card.scoreDetailMissing === true || item.scoreDetailMissing === true) ? { scoreDetailMissing: true } : {}),
    teams,
    singles: Array.isArray(nested) ? nested.map(normalizeIndividualMatch) : [],
    competitors: [],
    gameScores: [],
  });
}

function normalizeStandaloneMatch(item) {
  const card = item?.match_card;
  if (!card || card?.teamParentData) {
    return null;
  }

  const competitors = Array.isArray(card.competitiors) ? card.competitiors.map(normalizeCompetitor) : [];
  const rawCategoryName = item.subEventType ?? card.subEventName ?? null;
  const discipline = normalizeDiscipline(rawCategoryName);
  const gender = inferGender(rawCategoryName);
  const documentCode = item.documentCode ?? card.documentCode ?? null;
  const paraCategoryName = resolveParaCategoryName(rawCategoryName, card.subEventDescription, documentCode);
  const round = extractRound(card.subEventDescription);
  const schedule = extractMatchSchedule(card, item);

  return {
    matchType: "individual",
    id: item.id ?? null,
    eventId: item.eventId ?? card.eventId ?? null,
    documentCode,
    subEventType: rawCategoryName,
    categoryName: paraCategoryName || resolveCanonicalCategoryName(rawCategoryName, card.subEventDescription, gender, discipline),
    discipline,
    gender,
    roundLabel: round.roundLabel,
    roundKey: round.roundKey,
    matchNumber: extractMatchNumber(card.subEventDescription),
    description: card.subEventDescription ?? null,
    venue: card.venueName ?? null,
    table: card.tableName ?? card.tableNumber ?? null,
    startDateLocal: schedule.startDateLocal,
    startDateUtc: schedule.startDateUtc,
    searchDateTokens: schedule.searchDateTokens,
    overallScore: card.overallScores ?? null,
    resultStatus: card.resultStatus ?? item.fullResults ?? null,
    ...((card.resultOutcomeMissing === true || item.resultOutcomeMissing === true) ? { resultOutcomeMissing: true } : {}),
    ...((card.participantDetailMissing === true || item.participantDetailMissing === true) ? { participantDetailMissing: true } : {}),
    ...((card.scoreDetailMissing === true || item.scoreDetailMissing === true) ? { scoreDetailMissing: true } : {}),
    isParaClass: Boolean(paraCategoryName),
    teams: [],
    singles: [],
    competitors,
    gameScores: chooseGameScores(card.resultsGameScores, card.gameScores),
  };
}

function normalizeOfficialResultItem(item) {
  return normalizeTeamMatch(item) || normalizeStandaloneMatch(item);
}

function isPreNormalizedMatch(item) {
  return Boolean(
    item &&
    typeof item === "object" &&
    typeof item.matchType === "string" &&
    Array.isArray(item.competitors) &&
    typeof item.categoryName === "string",
  );
}

function normalizePreNormalizedMatch(item) {
  if (!isPreNormalizedMatch(item)) {
    return null;
  }
  const paraCategoryName = resolveParaCategoryName(
    item.subEventType || item.categoryName,
    item.description,
    item.documentCode,
  );
  const categoryName = resolveCanonicalCategoryName(
    paraCategoryName || item.subEventType || item.categoryName,
    item.description,
    item.gender,
    item.discipline,
  );
  const isParaClass = Boolean(item.isParaClass || paraCategoryName);
  if (!categoryName || (categoryName === item.categoryName && isParaClass === Boolean(item.isParaClass))) {
    return hydrateTeamMatchDoublesFromSingles(item);
  }
  return hydrateTeamMatchDoublesFromSingles({
    ...item,
    categoryName,
    isParaClass,
  });
}

function getZennihonResultBaseUrl(eventId) {
  return `${ZENNIHON_BASE_URL}/result${String(eventId || "").trim()}/`;
}

async function fetchText(url, encoding = "utf-8") {
  const response = await fetch(url, {
    headers: {
      accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
      "user-agent": "Mozilla/5.0 (compatible; Codex/1.0)",
    },
  });

  if (!response.ok) {
    throw new Error(`Failed to fetch ${url}: ${response.status} ${response.statusText}`);
  }

  const arrayBuffer = await response.arrayBuffer();
  return new TextDecoder(encoding).decode(arrayBuffer);
}

function decodeHtmlText(value) {
  return String(value || "")
    .replace(/&nbsp;/g, " ")
    .replace(/&rsquo;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, "\"")
    .replace(/&#39;/g, "'")
    .replace(/<br\s*\/?>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function getHtmlAttribute(value, attributeName) {
  const html = String(value || "");
  const doubleQuoted = html.match(new RegExp(`${attributeName}="([^"]*)"`, "i"));
  if (doubleQuoted) {
    return decodeHtmlText(doubleQuoted[1]);
  }
  const singleQuoted = html.match(new RegExp(`${attributeName}='([^']*)'`, "i"));
  return singleQuoted ? decodeHtmlText(singleQuoted[1]) : "";
}

function normalizeWebgenPlayerName(value) {
  const text = decodeHtmlText(value);
  const commaIndex = text.indexOf(",");
  if (commaIndex >= 0) {
    const familyName = text.slice(0, commaIndex).trim();
    const givenNames = text.slice(commaIndex + 1).trim();
    if (familyName && givenNames) {
      return `${familyName} ${givenNames}`;
    }
  }
  return text;
}

function parseWebgenDataI18nOptions(value) {
  const raw = getHtmlAttribute(value, "data-i18n-options");
  if (!raw) {
    return {};
  }
  try {
    return JSON.parse(raw.replace(/&quot;/g, "\""));
  } catch {
    return {};
  }
}

function parseWebgenEventLinks(eventsHtml) {
  const links = [];
  const pattern = /<a\s+href="([^"]+\.html)"[^>]*>\s*<span>([\s\S]*?)<\/span>\s*<\/a>/gi;
  let match;
  while ((match = pattern.exec(eventsHtml)) !== null) {
    const href = String(match[1] || "").trim();
    const name = decodeHtmlText(match[2]);
    if (href && name) {
      links.push({ code: href.replace(/\.html$/i, ""), href, name });
    }
  }
  return links;
}

function parseWebgenDateLinks(datesHtml) {
  return Array.from(String(datesHtml || "").matchAll(/href="(\d{4}-\d{2}-\d{2}\.html)"/g))
    .map((match) => match[1])
    .filter(Boolean);
}

function parseWebgenPlayers(sideHtml) {
  const players = [];
  const pattern = /<div class="player">([\s\S]*?)<\/div>/gi;
  let match;
  while ((match = pattern.exec(sideHtml)) !== null) {
    const playerHtml = match[1];
    const nameMatch = playerHtml.match(/<span class="name">([\s\S]*?)<\/span>/i);
    const assocMatch = playerHtml.match(/<span class="assoc">([\s\S]*?)<\/span>/i);
    const idMatch = playerHtml.match(/<span class="plnr">([\s\S]*?)<\/span>/i);
    const name = normalizeWebgenPlayerName(nameMatch?.[1] || "");
    if (!name) {
      continue;
    }
    const org = decodeHtmlText(assocMatch?.[1] || "");
    players.push({
      id: decodeHtmlText(idMatch?.[1] || ""),
      name,
      org,
      orgCode: org,
    });
  }
  return players;
}

function buildWebgenCompetitor(sideHtml) {
  const players = parseWebgenPlayers(sideHtml);
  if (players.length === 0) {
    return null;
  }
  const orgs = [...new Set(players.map((player) => player.org).filter(Boolean))];
  return {
    id: players.map((player) => player.id).filter(Boolean).join("/"),
    name: players.map((player) => player.name).join("/"),
    org: orgs.join("/"),
    orgCode: orgs.join("/"),
    players,
  };
}

function parseWebgenScore(matchHtml) {
  const hasWalkover = /w\s*\/\s*o|walkover|\bwo\b|data-i18n="result\.format\.short\.wo"/i.test(String(matchHtml || ""));
  const resultMatch = String(matchHtml || "").match(/<td class="result">([\s\S]*?)<\/td>/i);
  const resultHtml = resultMatch?.[1] || "";
  if (hasWalkover && !resultHtml) {
    return { overallScore: "W-L", resultStatus: "WO" };
  }
  const leftResult = resultHtml.match(/<div class="left[^"]*">([\s\S]*?)<\/div>/i);
  const rightResult = resultHtml.match(/<div class="right[^"]*">([\s\S]*?)<\/div>/i);
  const leftSets = decodeHtmlText(leftResult?.[1] || "");
  const rightSets = decodeHtmlText(rightResult?.[1] || "");
  const overallScore = leftSets || rightSets ? `${leftSets || "0"}-${rightSets || "0"}` : "0-0";

  const gameScores = [];
  const gamePattern = /<td class="game(?! empty)[^"]*">([\s\S]*?)<\/td>/gi;
  let gameMatch;
  while ((gameMatch = gamePattern.exec(matchHtml)) !== null) {
    const gameHtml = gameMatch[1];
    const leftGame = gameHtml.match(/<div class="left[^"]*">([\s\S]*?)<\/div>/i);
    const rightGame = gameHtml.match(/<div class="right[^"]*">([\s\S]*?)<\/div>/i);
    const leftPoints = decodeHtmlText(leftGame?.[1] || "");
    const rightPoints = decodeHtmlText(rightGame?.[1] || "");
    if (leftPoints || rightPoints) {
      gameScores.push(`${leftPoints || "0"}-${rightPoints || "0"}`);
    }
  }

  return { overallScore, gameScores, resultStatus: hasWalkover ? "WO" : "" };
}

function getWebgenRoundLabel(groupName, roundText) {
  const group = String(groupName || "").trim();
  if (/^Group\s+\d+/i.test(group)) {
    return group;
  }
  if (/Main Draw/i.test(group)) {
    return roundText || group;
  }
  return group || roundText || "";
}

function getWebgenRoundText(roundSpan) {
  const html = String(roundSpan || "");
  const key = getHtmlAttribute(html, "data-i18n");
  const options = parseWebgenDataI18nOptions(html);

  if (key === "rr.format.short.round" && options.round) {
    return `Round ${options.round}`;
  }
  if (key === "ko.format.short.roundof" && options.entries) {
    return `Round of ${options.entries}`;
  }
  if (key === "ko.format.short.final") {
    return "Final";
  }
  if (key === "ko.format.short.semifinal") {
    return "Semifinal";
  }
  if (key === "ko.format.short.quarterfinal") {
    return "Quarterfinal";
  }

  return "";
}

function parseWebgenDateMatches(html, eventId, dateText, eventNameByCode) {
  const matches = [];
  const blocks = String(html || "").split(/<tbody>/i).slice(1);
  let index = 0;

  for (const block of blocks) {
    const tbody = block.split(/<\/tbody>/i)[0] || "";
    const headerMatch = tbody.match(/<tr class="header">([\s\S]*?)<\/tr>/i);
    const matchMatch = tbody.match(/<tr class="match">([\s\S]*?)<\/tr>/i);
    if (!headerMatch || !matchMatch) {
      continue;
    }

    const headerHtml = headerMatch[1];
    const matchHtml = matchMatch[1];
    const eventCode = decodeHtmlText(headerHtml.match(/<span class="event">([\s\S]*?)<\/span>/i)?.[1] || "");
    const groupName = decodeHtmlText(headerHtml.match(/<span class="group">([\s\S]*?)<\/span>/i)?.[1] || "");
    const roundSpan = headerHtml.match(/<span class="round"[\s\S]*?<\/span>/i)?.[0] || "";
    const roundText = getWebgenRoundText(roundSpan);
    const tableOptions = parseWebgenDataI18nOptions(headerHtml.match(/<span class="mttable"[\s\S]*?<\/span>/i)?.[0] || "");
    const sideBlocks = Array.from(matchHtml.matchAll(/<div class="(left|right)[^"]*">([\s\S]*?)<\/div>\s*<\/div>/gi));
    if (sideBlocks.length < 2) {
      continue;
    }

    const leftCompetitor = buildWebgenCompetitor(sideBlocks[0][0]);
    const rightCompetitor = buildWebgenCompetitor(sideBlocks[1][0]);
    if (!leftCompetitor || !rightCompetitor) {
      continue;
    }

    const categoryName = eventNameByCode[eventCode] || eventCode;
    const roundLabel = getWebgenRoundLabel(groupName, roundText);
    const score = parseWebgenScore(matchHtml);
    index += 1;
    matches.push({
      matchType: "individual",
      id: `${eventId}-${dateText}-${index}`,
      eventId,
      documentCode: `${dateText}-${index}`,
      source: "webgen",
      subEventType: categoryName,
      categoryName,
      discipline: normalizeDiscipline(categoryName),
      gender: inferGender(categoryName),
      roundLabel,
      roundKey: normalizeRound(roundLabel),
      matchNumber: index,
      description: `${categoryName} - ${roundLabel} - Match ${index}`,
      venue: "",
      table: tableOptions.table ? String(tableOptions.table) : "",
      startDateLocal: dateText,
      startDateUtc: "",
      searchDateTokens: [dateText],
      overallScore: score.overallScore,
      resultStatus: score.resultStatus,
      teams: [],
      singles: [],
      competitors: [leftCompetitor, rightCompetitor],
      gameScores: score.gameScores || [],
    });
  }

  return matches;
}

async function fetchWebgenOfficialResults(eventId) {
  const normalizedId = String(eventId || "").trim().toLowerCase();
  const config = WTT_WEBGEN_EVENTS[normalizedId];
  if (!config) {
    return null;
  }

  const baseUrl = config.baseUrl;
  const [eventsHtml, datesHtml] = await Promise.all([
    fetchText(new URL("events.html", baseUrl).toString()),
    fetchText(new URL("dates.html", baseUrl).toString()),
  ]);
  const eventNameByCode = Object.fromEntries(
    parseWebgenEventLinks(eventsHtml).map((event) => [event.code, event.name]),
  );
  const dateLinks = parseWebgenDateLinks(datesHtml);
  const pages = await Promise.all(
    dateLinks.map(async (href) => ({
      dateText: href.replace(/\.html$/i, ""),
      html: await fetchText(new URL(href, baseUrl).toString()),
    })),
  );

  return pages.flatMap((page) => parseWebgenDateMatches(page.html, normalizedId, page.dateText, eventNameByCode));
}

async function fetchJson(url, { allowNotFound = false, headers = null, timeoutMs = 0 } = {}) {
  const controller = timeoutMs > 0 ? new AbortController() : null;
  const timeout = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;

  let response;
  try {
    response = await fetch(url, {
      headers: {
        accept: "application/json, text/plain, */*",
        "user-agent": "Mozilla/5.0 (compatible; Codex/1.0)",
        ...(headers || {}),
      },
      signal: controller?.signal,
    });
  } catch (error) {
    if (error?.name === "AbortError") {
      throw new Error(`Timed out fetching ${url}`);
    }
    throw error;
  } finally {
    if (timeout) {
      clearTimeout(timeout);
    }
  }

  if (allowNotFound && response.status === 404) {
    return null;
  }

  if (!response.ok) {
    throw new Error(`Failed to fetch ${url}: ${response.status} ${response.statusText}`);
  }

  const text = await response.text();
  const contentType = String(response.headers.get("content-type") || "").toLowerCase();
  const snippet = text.trim().replace(/\s+/g, " ").slice(0, 120);
  const trimmed = text.trim();

  if (!trimmed) {
    throw new Error(`Failed to fetch ${url}: empty response`);
  }

  try {
    return JSON.parse(trimmed);
  } catch (error) {
    const isHtml = contentType.includes("html") || /^<!doctype\s+html/i.test(trimmed) || /^<html[\s>]/i.test(trimmed);
    const kind = isHtml ? "HTML response" : "non-JSON response";
    throw new Error(`Failed to fetch ${url}: ${kind} (${contentType || "unknown"}) ${snippet}`);
  }
}

function parseZennihonShowQueriesFromTimetable(html) {
  const source = String(html || "");
  const linkedTokens = [...source.matchAll(/show\.cgi\?([A-Z]{2}\d{3,4}(?:-[A-Z]{2}\d{3,4})?)/g)]
    .map((match) => match[1]);
  const stagedRangeTokens = [...source.matchAll(
    /(?:MS|WS|MD|WD|XD|JB|JG)(?:準々決勝|準決勝|決勝)<br>\s*※?\s*((MS|WS|MD|WD|XD|JB|JG)-(\d{3,4}))/g,
  )].flatMap((match) => {
    const [, , kind, startRaw] = match;
    const stageLabel = match[0];
    const start = Number(startRaw);
    if (!Number.isFinite(start)) {
      return [];
    }

    if (stageLabel.includes("準々決勝")) {
      return [`${kind}${start}-${kind}${start + 3}`];
    }
    if (stageLabel.includes("準決勝")) {
      return [`${kind}${start}-${kind}${start + 1}`];
    }
    return [`${kind}${start}`];
  });
  const plainTokens = [...source.matchAll(/\b(MS|WS|MD|WD|XD|JB|JG)-(\d{3,4})\b/g)]
    .map((match) => `${match[1]}${match[2]}`);

  return [...new Set([...linkedTokens, ...stagedRangeTokens, ...plainTokens])];
}

function extractZennihonTimetablePaths(indexHtml) {
  const matches = [...String(indexHtml || "").matchAll(/href="(timetable[0-9A-Z]+\.shtml)"/gi)];
  return [...new Set(matches.map((match) => match[1]))];
}

function parseZennihonQueryToken(token) {
  const match = String(token || "").match(/^([A-Z]{2})(\d{3,4})$/);
  if (!match) {
    return null;
  }

  return {
    kind: match[1],
    number: Number(match[2]),
  };
}

function isZennihonQueryCoveredByRanges(singleToken, rangeTokens) {
  const single = parseZennihonQueryToken(singleToken);
  if (!single) {
    return false;
  }

  return rangeTokens.some((rangeToken) => {
    const rangeMatch = String(rangeToken).match(/^([A-Z]{2})(\d{3,4})-\1(\d{3,4})$/);
    if (!rangeMatch) {
      return false;
    }
    const [, kind, startRaw, endRaw] = rangeMatch;
    const start = Number(startRaw);
    const end = Number(endRaw);
    return single.kind === kind && single.number >= start && single.number <= end;
  });
}

async function collectZennihonShowQueries(eventId) {
  const baseUrl = getZennihonResultBaseUrl(eventId);
  const indexHtml = await fetchText(baseUrl, "euc-jp");
  const timetablePaths = extractZennihonTimetablePaths(indexHtml);
  if (timetablePaths.length === 0) {
    throw new Error(`No timetable pages found for zennihon event ${eventId}`);
  }

  const pages = await Promise.all(
    timetablePaths.map((pagePath) =>
      fetchText(new URL(pagePath, baseUrl).toString(), "euc-jp"),
    ),
  );

  const allTokens = [...new Set(pages.flatMap(parseZennihonShowQueriesFromTimetable))];
  const rangeTokens = allTokens.filter((token) => token.includes("-"));
  const singleTokens = allTokens.filter((token) => !token.includes("-"));
  const uncoveredSingles = singleTokens.filter((token) => !isZennihonQueryCoveredByRanges(token, rangeTokens));
  return [...rangeTokens, ...uncoveredSingles];
}

function getZennihonCategoryInfo(kind) {
  const definitions = {
    MS: { categoryName: "Men Singles", discipline: "singles", gender: "men" },
    WS: { categoryName: "Women Singles", discipline: "singles", gender: "women" },
    MD: { categoryName: "Men Doubles", discipline: "doubles", gender: "men" },
    WD: { categoryName: "Women Doubles", discipline: "doubles", gender: "women" },
    XD: { categoryName: "Mixed Doubles", discipline: "mixed", gender: "mixed" },
    JB: { categoryName: "Junior Boys Singles", discipline: "singles", gender: "men" },
    JG: { categoryName: "Junior Girls Singles", discipline: "singles", gender: "women" },
  };

  const base = definitions[kind] || { categoryName: kind, discipline: "singles", gender: null };
  return {
    ...base,
    categoryName: toCanonicalCategoryName(base.categoryName, base.gender, base.discipline),
  };
}

function parseZennihonAffiliation(rawValue) {
  const text = stripHtml(rawValue);
  const match = text.match(/^(.*?)(?:\(([^()]*)\))?$/);
  return {
    affiliation: match ? match[1].trim() : text,
    prefecture: match && match[2] ? match[2].trim() : "",
  };
}

function buildZennihonCompetitor(rawBlockHtml) {
  const entries = [...String(rawBlockHtml || "").matchAll(/<dt>\s*<a[^>]*>([\s\S]*?)<\/a>\s*<dd>([\s\S]*?)(?=\s*<dt>|\s*<\/dl>)/g)];
  const players = entries.map(([, rawNameHtml, rawAffiliationHtml], index) => {
    const names = normalizeZennihonCompetitorNames(rawNameHtml);
    const affiliationInfo = parseZennihonAffiliation(rawAffiliationHtml);
    return {
      id: null,
      name: names.join(" ").trim(),
      org: affiliationInfo.affiliation || "",
      position: index + 1,
    };
  }).filter((player) => player.name);

  if (players.length === 0) {
    const fallbackName = normalizeZennihonName(stripHtml(rawBlockHtml));
    return {
      type: "player",
      id: null,
      name: fallbackName,
      org: "",
      irm: null,
      players: fallbackName ? [{ id: null, name: fallbackName, org: "", position: 1 }] : [],
    };
  }

  const orgs = [...new Set(players.map((player) => player.org).filter(Boolean))];
  return {
    type: players.length >= 2 ? "pair" : "player",
    id: null,
    name: players.map((player) => player.name).join(" / "),
    org: orgs.length === 1 ? orgs[0] : orgs.join(" / "),
    irm: null,
    players,
  };
}

function parseZennihonGameScores(rawScoresHtml) {
  return decodeHtmlEntities(String(rawScoresHtml || ""))
    .split(/<br\s*\/?>/i)
    .map((score) => stripHtml(score))
    .filter(Boolean);
}

function parseZennihonShowTables(html, eventId) {
  const tables = [...String(html || "").matchAll(/<table class="game"[\s\S]*?<\/table>/g)];
  const matches = [];

  for (const tableMatch of tables) {
    const tableHtml = tableMatch[0];
    const headerMatch = tableHtml.match(/<td colspan="5">\s*([^:]+?)(?:\s+([^:]+?))?:\s*<a href="show\.cgi\?([A-Z]{2}\+[A-Z]{2}\d{3,4})">試合番号\s*(\d+)<\/a>/);
    const blockMatch = tableHtml.match(
      /<td rowspan="2">([\s\S]*?)<\/td>\s*<td rowspan="2">([\s\S]*?<dl>[\s\S]*?<\/dl>[\s\S]*?)<\/td>[\s\S]*?<th>([^<]+)<\/th>\s*<td rowspan="2">([\s\S]*?<dl>[\s\S]*?<\/dl>[\s\S]*?)<\/td>\s*<td rowspan="2">([\s\S]*?)<\/td>[\s\S]*?<td align="center">([\s\S]*?)<\/td>[\s\S]*?<td colspan="5">勝者:\s*([\s\S]*?)<\/td>/,
    );

    if (!headerMatch || !blockMatch) {
      continue;
    }

    const [, categoryLabelRaw, roundLabelRaw = "", documentCode, matchNumberRaw] = headerMatch;
    const [, leftIdRaw, leftBlockHtml, overallScore, rightBlockHtml, rightIdRaw, gameScoresHtml, winnerNameRaw] = blockMatch;
    const kind = documentCode.slice(0, 2);
    const categoryInfo = getZennihonCategoryInfo(kind);
    const roundLabel = stripHtml(roundLabelRaw);
    const leftCompetitor = buildZennihonCompetitor(leftBlockHtml);
    const rightCompetitor = buildZennihonCompetitor(rightBlockHtml);
    const competitors = [leftCompetitor, rightCompetitor];

    matches.push({
      matchType: "individual",
      id: null,
      eventId: String(eventId),
      documentCode,
      source: "zennihon",
      subEventType: stripHtml(categoryLabelRaw),
      categoryName: categoryInfo.categoryName,
      discipline: categoryInfo.discipline,
      gender: categoryInfo.gender,
      roundLabel,
      roundKey: normalizeRound(roundLabel),
      matchNumber: Number(matchNumberRaw),
      description: `${categoryInfo.categoryName} - ${roundLabel} - Match ${matchNumberRaw}`,
      venue: null,
      table: null,
      overallScore: stripHtml(overallScore),
      resultStatus: stripHtml(winnerNameRaw) ? `Winner: ${stripHtml(winnerNameRaw)}` : null,
      isParaClass: false,
      teams: [],
      singles: [],
      competitors: competitors.map((competitor, index) => ({
        type: competitor.type,
        id: index === 0 ? stripHtml(leftIdRaw) : stripHtml(rightIdRaw),
        name: competitor.name,
        org: competitor.org,
        irm: null,
        players: competitor.players,
      })),
      gameScores: parseZennihonGameScores(gameScoresHtml),
    });
  }

  return matches;
}

function hasZennihonPublishedWinner(value) {
  const name = stripHtml(value || "").trim();
  return Boolean(name && !/^(?:[-–—ー－\s]+|未定|なし)$/.test(name));
}

function parseZennihonLiveResultPage(html, eventId) {
  const matches = parseZennihonShowTables(html, eventId).filter((match) =>
    hasZennihonPublishedWinner(match.resultStatus?.replace(/^Winner:\s*/, "")) &&
    match.competitors.every((competitor) => competitor.name));
  const winnerCells = [...html.matchAll(/<td colspan="5">勝者:\s*([\s\S]*?)<\/td>/g)]
    .filter((entry) => hasZennihonPublishedWinner(entry[1])).length;
  return { matches, partial: winnerCells > matches.length };
}

function inferZennihonMissingRounds(matches) {
  const grouped = new Map();

  for (const match of matches) {
    const key = [
      match?.source || "",
      match?.eventId || "",
      match?.categoryName || "",
    ].join("::");
    if (!grouped.has(key)) {
      grouped.set(key, []);
    }
    grouped.get(key).push(match);
  }

  for (const group of grouped.values()) {
    const sorted = [...group].sort((left, right) => {
      const leftNumber = Number.isFinite(left?.matchNumber) ? left.matchNumber : Number.MAX_SAFE_INTEGER;
      const rightNumber = Number.isFinite(right?.matchNumber) ? right.matchNumber : Number.MAX_SAFE_INTEGER;
      return leftNumber - rightNumber;
    });

    let index = 0;
    while (index < sorted.length) {
      if (String(sorted[index]?.roundLabel || "").trim()) {
        index += 1;
        continue;
      }

      const start = index;
      while (index < sorted.length && !String(sorted[index]?.roundLabel || "").trim()) {
        index += 1;
      }

      const end = index - 1;
      const previousLabeled = start > 0 ? sorted[start - 1] : null;
      const nextLabeled = index < sorted.length ? sorted[index] : null;

      let inferredRoundLabel = "";
      if (previousLabeled && nextLabeled && previousLabeled.roundLabel === nextLabeled.roundLabel) {
        inferredRoundLabel = nextLabeled.roundLabel;
      } else if (!previousLabeled && nextLabeled) {
        inferredRoundLabel = nextLabeled.roundLabel;
      } else if (previousLabeled && nextLabeled) {
        const previousRound = String(previousLabeled.roundKey || "").match(/^knockout_round_(\d+)$/);
        const nextRound = String(nextLabeled.roundKey || "").match(/^knockout_round_(\d+)$/);
        if (previousRound && nextRound && Number(nextRound[1]) === Number(previousRound[1]) + 1) {
          inferredRoundLabel = previousLabeled.roundLabel;
        }
      } else if (previousLabeled && !nextLabeled) {
        inferredRoundLabel = previousLabeled.roundLabel;
      }

      if (!String(inferredRoundLabel || "").trim()) {
        continue;
      }

      for (let runIndex = start; runIndex <= end; runIndex += 1) {
        sorted[runIndex].roundLabel = inferredRoundLabel;
        sorted[runIndex].roundKey = normalizeRound(inferredRoundLabel);
        sorted[runIndex].description = `${sorted[runIndex].categoryName} - ${inferredRoundLabel} - Match ${sorted[runIndex].matchNumber}`;
      }
    }
  }

  return matches;
}

function fetchZennihonLiveSnapshot(eventId, cacheDir, refresh) {
  return getZennihonLiveResults(eventId, {
    cacheDir,
    refresh,
    extractTimetablePaths: extractZennihonTimetablePaths,
    parseTimetableQueries: parseZennihonShowQueriesFromTimetable,
    parseResultPage: parseZennihonLiveResultPage,
    finalizeMatches: inferZennihonMissingRounds,
  });
}

async function fetchZennihonOfficialResults(eventId, options = {}) {
  const archiveDir = options.zennihonArchiveDir || DEFAULT_ZENNIHON_ARCHIVE_DIR;
  const wantsArchive = shouldUseZennihonArchive(eventId);
  const archived = readZennihonArchive(archiveDir, eventId);
  if (archived) {
    return archived;
  }

  if (wantsArchive && !options.allowNetworkForZennihonArchiveMiss) {
    throw new Error(`全日本アーカイブが見つかりません: ${eventId}`);
  }

  const baseUrl = getZennihonResultBaseUrl(eventId);
  const queries = await collectZennihonShowQueries(eventId);
  const pages = await Promise.all(
    queries.map((query) => fetchText(new URL(`show.cgi?${query}`, baseUrl).toString(), "euc-jp")),
  );

  const deduped = new Map();
  for (const html of pages) {
    for (const match of parseZennihonShowTables(html, eventId)) {
      deduped.set(match.documentCode, match);
    }
  }

  const normalized = inferZennihonMissingRounds([...deduped.values()]);
  if (wantsArchive || options.writeZennihonArchive) {
    writeZennihonArchive(archiveDir, eventId, normalized);
  }
  return normalized;
}

function getBornanBaseUrls(eventId) {
  const normalizedId = String(eventId || "").trim();
  if (!normalizedId) {
    return [];
  }

  return [
    {
      source: "bornan",
      baseUrl: `${ITTF_RESULTS_BASE_URL}/TTE${normalizedId}/`,
    },
    {
      source: "ittf",
      baseUrl: `${ITTF_RESULTS_BASE_URL}/${normalizedId}/`,
    },
  ];
}

async function fetchBornanChamp(eventId, options = {}) {
  for (const candidate of getBornanBaseUrls(eventId)) {
    const champ = await fetchJson(new URL("champ.json", candidate.baseUrl).toString(), {
      allowNotFound: true,
      timeoutMs: options.timeoutMs || 0,
    });
    if (champ) {
      return {
        ...candidate,
        champ,
      };
    }
  }

  return null;
}

function getBornanEventKey(matchKey) {
  const parts = String(matchKey || "").split(".");
  return parts.length >= 2 ? `${parts[0]}.${parts[1]}` : "";
}

function getBornanRoundLabelFromCode(matchKey) {
  const roundCode = String(matchKey || "").split(".")[2] || "";
  const roundLabels = {
    R64: "Round of 64",
    R32: "Round of 32",
    "8FNL": "Round of 16",
    QFNL: "Quarterfinals",
    SFNL: "Semifinals",
    "FNL-": "Finals",
  };

  if (roundLabels[roundCode]) {
    return roundLabels[roundCode];
  }

  const groupMatch = roundCode.match(/^GP(\d{2})$/);
  if (groupMatch) {
    return `Group ${Number(groupMatch[1])}`;
  }

  const positionMatch = roundCode.match(/^(\d{3})-$/);
  if (positionMatch) {
    const digits = positionMatch[1];
    return `Pos. ${Number(digits.slice(0, 1))}-${Number(digits.slice(1))}`;
  }

  return "";
}

function buildBornanCategoryInfo(categoryName, documentCode = null) {
  const rawCategoryName = String(categoryName || "").trim();
  const discipline = normalizeDiscipline(rawCategoryName);
  const gender = inferGender(rawCategoryName);
  const paraCategoryName = resolveParaCategoryName(rawCategoryName, rawCategoryName, documentCode);
  return {
    categoryName: paraCategoryName || toCanonicalCategoryName(rawCategoryName, gender, discipline),
    discipline,
    gender,
    isParaClass: Boolean(paraCategoryName),
  };
}

function normalizeBornanSplitScores(homeSplits, awaySplits) {
  const length = Math.max(homeSplits.length, awaySplits.length);
  const scores = [];

  for (let index = 0; index < length; index += 1) {
    const home = String(homeSplits[index]?.Res || "").trim();
    const away = String(awaySplits[index]?.Res || "").trim();
    if (!home && !away) {
      continue;
    }
    scores.push(`${home || "0"}-${away || "0"}`);
  }

  return scores;
}

function normalizeBornanPlayers(side, fallbackType) {
  const members = Array.isArray(side?.Members) ? side.Members : [];
  if (members.length > 0) {
    return members.map((member, index) => ({
      id: member?.Reg ?? null,
      name: member?.Desc ?? "",
      org: member?.OrgDesc ?? side?.OrgDesc ?? member?.Org ?? side?.Org ?? "",
      orgCode: member?.Org ?? side?.Org ?? null,
      position: index + 1,
    }));
  }

  const name = String(side?.Desc || "").trim();
  if (!name) {
    return [];
  }

  return [{
    id: side?.Reg ?? null,
    name,
    org: side?.OrgDesc ?? side?.Org ?? "",
    orgCode: side?.Org ?? null,
    position: 1,
  }];
}

function normalizeBornanCompetitor(side, fallbackType = "player") {
  const players = normalizeBornanPlayers(side, fallbackType);
  const uniqueOrgs = [...new Set(players.map((player) => player.org).filter(Boolean))];
  const name = String(side?.Desc || "").trim() || players.map((player) => player.name).filter(Boolean).join(" / ");
  const org = side?.OrgDesc || (uniqueOrgs.length === 1 ? uniqueOrgs[0] : side?.Org || "");
  const type = fallbackType === "team"
    ? "team"
    : players.length >= 2
      ? "pair"
      : "player";

  return {
    type,
    id: side?.Reg ?? null,
    name,
    org,
    orgCode: side?.Org ?? null,
    irm: null,
    players,
  };
}

function normalizeBornanSubMatch(subMatch, order) {
  const home = normalizeBornanCompetitor(subMatch?.Home);
  const away = normalizeBornanCompetitor(subMatch?.Away);

  return {
    order,
    documentCode: null,
    description: null,
    overallScore: `${subMatch?.Home?.Res ?? "0"}-${subMatch?.Away?.Res ?? "0"}`,
    resultStatus: null,
    gameScores: normalizeBornanSplitScores(subMatch?.Home?.Splits || [], subMatch?.Away?.Splits || []),
    competitors: [home, away],
    winnerOrg: home?.org && subMatch?.Home?.Win ? home.org : away?.org && subMatch?.Away?.Win ? away.org : null,
  };
}

function normalizeBornanMatch(match, eventId, eventDescriptions) {
  const eventKey = getBornanEventKey(match?.Key);
  const categoryName = eventDescriptions.get(eventKey) || String(match?.Desc || "").split(" - ")[0] || eventKey;
  const categoryInfo = buildBornanCategoryInfo(categoryName, match?.Key);
  const roundLabel = String(match?.Desc || "").split(" - ")[1] || getBornanRoundLabelFromCode(match?.Key);
  const matchNumberMatch = String(match?.Desc || "").match(/\bMatch\s+(\d+)\b/i);
  const matchNumber = matchNumberMatch ? Number(matchNumberMatch[1]) : null;

  if (match?.Home?.Org === "BYE" || match?.Away?.Org === "BYE") {
    return null;
  }

  if (match?.IsTeam) {
    const homeTeam = normalizeBornanCompetitor(match?.Home, "team");
    const awayTeam = normalizeBornanCompetitor(match?.Away, "team");

    return {
      matchType: "team",
      id: null,
      eventId: String(eventId),
      documentCode: match?.Key ?? null,
      subEventType: categoryName,
      categoryName: categoryInfo.categoryName,
      discipline: categoryInfo.discipline,
      gender: categoryInfo.gender,
      roundLabel,
      roundKey: normalizeRound(roundLabel),
      matchNumber,
      description: match?.Desc || `${categoryName} - ${roundLabel}`,
      venue: match?.Venue || null,
      table: match?.LocDesc || match?.Loc || null,
      overallScore: `${match?.Home?.Res ?? "0"}-${match?.Away?.Res ?? "0"}`,
      resultStatus: String(match?.Status || "").trim() || null,
      isParaClass: categoryInfo.isParaClass,
      teams: [
        { name: homeTeam.name, org: homeTeam.org, orgCode: homeTeam.orgCode },
        { name: awayTeam.name, org: awayTeam.org, orgCode: awayTeam.orgCode },
      ],
      singles: Array.isArray(match?.SubMatches)
        ? match.SubMatches.map((subMatch, index) => normalizeBornanSubMatch(subMatch, index + 1))
        : [],
      competitors: [],
      gameScores: [],
      source: "wtt",
    };
  }

  return {
    matchType: "individual",
    id: null,
    eventId: String(eventId),
    documentCode: match?.Key ?? null,
    subEventType: categoryName,
    categoryName: categoryInfo.categoryName,
    discipline: categoryInfo.discipline,
    gender: categoryInfo.gender,
    roundLabel,
    roundKey: normalizeRound(roundLabel),
    matchNumber,
    description: match?.Desc || `${categoryName} - ${roundLabel}`,
    venue: match?.Venue || null,
    table: match?.LocDesc || match?.Loc || null,
    overallScore: `${match?.Home?.Res ?? "0"}-${match?.Away?.Res ?? "0"}`,
    resultStatus: String(match?.Status || "").trim() || null,
    isParaClass: categoryInfo.isParaClass,
    teams: [],
    singles: [],
    competitors: [
      normalizeBornanCompetitor(match?.Home, categoryInfo.discipline === "doubles" || categoryInfo.discipline === "mixed" ? "pair" : "player"),
      normalizeBornanCompetitor(match?.Away, categoryInfo.discipline === "doubles" || categoryInfo.discipline === "mixed" ? "pair" : "player"),
    ],
    gameScores: normalizeBornanSplitScores(match?.Home?.Splits || [], match?.Away?.Splits || []),
    source: "wtt",
  };
}

async function fetchBornanOfficialResults(eventId) {
  const resolved = await fetchBornanChamp(eventId);
  const baseUrl = resolved?.baseUrl;
  const champ = resolved?.champ;
  if (!baseUrl || !champ || !Array.isArray(champ.dates) || champ.dates.length === 0) {
    return null;
  }

  const eventDescriptions = new Map(
    (Array.isArray(champ.events) ? champ.events : []).map((event) => [event?.Key, event?.Desc]),
  );

  const pages = await Promise.all(
    champ.dates
      .map((date) => date?.raw)
      .filter(Boolean)
      .map((rawDate) => fetchJson(new URL(`match/d${rawDate}.json`, baseUrl).toString(), { allowNotFound: true })),
  );

  const deduped = new Map();
  for (const page of pages) {
    if (!Array.isArray(page)) {
      continue;
    }
    for (const item of page) {
      const normalized = normalizeBornanMatch(item, eventId, eventDescriptions);
      if (normalized) {
        normalized.startDateLocal = item.DateTimeRaw || item.DateTime || null;
        normalized.recordSource = "ittf";
        normalized.recordEventId = String(eventId).replace(/^TTE/i, "");
        normalized.recordUrl = new URL("results.html#/results", baseUrl).toString();
        normalized.recordStartDate = champ.dates[0]?.raw || null;
        normalized.recordEndDate = champ.dates[champ.dates.length - 1]?.raw || null;
      }
      if (normalized?.documentCode) {
        deduped.set(normalized.documentCode, normalized);
      }
    }
  }

  return [...deduped.values()];
}

const ASIAN_GAMES_2026_API_BASE_URL = "https://back.results.asiangames2026.org";
const ASIAN_GAMES_2026_CHAMP = "AG2026";
const ASIAN_GAMES_2026_DISCIPLINE = "TTE";
const ASIAN_GAMES_2026_COMPLETED_STATUSES = new Set([
  "FINISHED",
  "UNCONFIRMED",
  "UNOFFICIAL",
  "OFFICIAL",
  "PROTESTED",
]);

function decodeAsianGames2026Payload(buffer, url) {
  const encodedText = Buffer.from(buffer).toString("utf8");
  const compressed = Buffer.from(Array.from(encodedText, (character) => character.charCodeAt(0)));
  try {
    return JSON.parse(zlib.inflateSync(compressed).toString("utf8"));
  } catch (error) {
    throw new Error(`Failed to decode Asian Games 2026 response ${url}: ${error.message}`);
  }
}

async function fetchAsianGames2026Json(pathname, config = {}) {
  const url = new URL(pathname, config.apiBaseUrl || ASIAN_GAMES_2026_API_BASE_URL).toString();
  const response = await fetch(url, {
    headers: {
      accept: "text/plain, */*",
      origin: config.publicBaseUrl || "https://results.asiangames2026.org",
      referer: `${config.publicBaseUrl || "https://results.asiangames2026.org"}/`,
      "user-agent": "Mozilla/5.0 (compatible; TeamMatchExtractor/1.0)",
    },
  });
  if (!response.ok) {
    throw new Error(`Failed to fetch ${url}: ${response.status} ${response.statusText}`);
  }
  return decodeAsianGames2026Payload(await response.arrayBuffer(), url);
}

function toLegacyBornanSide(side) {
  if (!side) {
    return null;
  }
  return {
    ...side,
    Desc: side.Desc || side.Name || "",
    Res: side.Res ?? side.Result ?? "",
    Win: side.Win ?? side.Winner ?? String(side.WLT || "").toUpperCase() === "W",
    OrgDesc: side.OrgDesc || side.Org || "",
    Members: (Array.isArray(side.Members) ? side.Members : []).map((member) => ({
      ...member,
      Desc: member?.Desc || member?.Name || "",
      OrgDesc: member?.OrgDesc || member?.Org || side.OrgDesc || side.Org || "",
    })),
    Splits: (Array.isArray(side.Splits) ? side.Splits : []).map((split) => ({
      ...split,
      Res: split?.Res ?? split?.Result ?? "",
    })),
  };
}

function toLegacyAsianGames2026SubMatch(subUnit) {
  const competitors = Array.isArray(subUnit?.Competitors) ? subUnit.Competitors : [];
  const completedPeriods = Number(subUnit?.Results?.CurrentPeriod || 0);
  const normalizeSide = (side) => {
    const normalized = toLegacyBornanSide(side);
    if (normalized && completedPeriods > 0) {
      normalized.Splits = normalized.Splits.slice(0, completedPeriods);
    }
    return normalized;
  };
  return {
    Key: subUnit?.Info?.Key || subUnit?.Info?.RSC || null,
    Status: subUnit?.Info?.Status || null,
    Home: normalizeSide(competitors[0]),
    Away: normalizeSide(competitors[1]),
  };
}

function toLegacyAsianGames2026Match(unit, detail = null) {
  const categoryName = String(unit?.EventDesc || detail?.Info?.EventDesc || "").trim().replace(/\bDouble\b/g, "Doubles");
  const roundLabel = String(unit?.PhaseDescA || detail?.Info?.PhaseDescA || "").trim();
  const matchLabel = String(unit?.UnitDescA || detail?.Info?.UnitDescA || "").trim();
  const description = [categoryName, roundLabel, matchLabel].filter(Boolean).join(" - ");
  const isTeam = /\.TEAM/.test(String(unit?.Event || unit?.Key || detail?.Info?.Key || ""));
  return {
    ...unit,
    Key: unit?.Key || detail?.Info?.Key || null,
    Desc: description,
    Status: unit?.Status || detail?.Info?.Status || null,
    IsTeam: isTeam,
    Home: toLegacyBornanSide(unit?.Home || detail?.Competitors?.[0]),
    Away: toLegacyBornanSide(unit?.Away || detail?.Competitors?.[1]),
    SubMatches: isTeam
      ? (Array.isArray(detail?.SubUnits) ? detail.SubUnits : [])
        .filter((subUnit) => ASIAN_GAMES_2026_COMPLETED_STATUSES.has(String(subUnit?.Info?.Status || "").toUpperCase()))
        .map(toLegacyAsianGames2026SubMatch)
      : [],
  };
}

async function fetchAsianGames2026OfficialResults(eventId, config = {}) {
  const prefix = `/s/${config.champ || ASIAN_GAMES_2026_CHAMP}/en/${ASIAN_GAMES_2026_DISCIPLINE}`;
  const fetchResultsJson = (pathname) => fetchAsianGames2026Json(pathname, config);
  const discipline = await fetchResultsJson(`${prefix}/disc/data`);
  const days = (Array.isArray(discipline?.Days) ? discipline.Days : [])
    .map((day) => String(day?.raw || "").trim())
    .filter(Boolean);
  if (days.length === 0) {
    return [];
  }

  const dailyPages = await mapWithConcurrency(days, 3, (day) => (
    fetchResultsJson(`${prefix}/schedule/daily/${encodeURIComponent(day)}`)
  ));
  const completedUnits = dailyPages
    .flatMap((page) => (Array.isArray(page) ? page : []))
    .filter((unit) => (
      unit?.Key &&
      ASIAN_GAMES_2026_COMPLETED_STATUSES.has(String(unit?.Status || "").toUpperCase()) &&
      unit?.Home &&
      unit?.Away
    ));
  const teamDetails = new Map();
  const teamUnits = completedUnits.filter((unit) => /\.TEAM/.test(String(unit.Event || unit.Key || "")));
  await mapWithConcurrency(teamUnits, 4, async (unit) => {
    const detail = await fetchResultsJson(`${prefix}/results/${encodeURIComponent(unit.Key)}`);
    teamDetails.set(unit.Key, detail);
  });

  const eventDescriptions = new Map(
    (Array.isArray(discipline?.Events) ? discipline.Events : []).map((event) => [event?.EvKey, String(event?.Desc || "").replace(/\bDouble\b/g, "Doubles")]),
  );
  const deduped = new Map();
  for (const unit of completedUnits) {
    const legacyMatch = toLegacyAsianGames2026Match(unit, teamDetails.get(unit.Key));
    const normalized = normalizeBornanMatch(legacyMatch, eventId, eventDescriptions);
    if (normalized?.documentCode) {
      normalized.startDateLocal = unit.DateTimeRaw || null;
      normalized.recordSource = config.recordSource || "asian-games-2026";
      normalized.recordEventId = config.champ || ASIAN_GAMES_2026_CHAMP;
      normalized.recordUrl = `${config.publicBaseUrl || "https://results.asiangames2026.org"}/#/discipline/TTE/results`;
      deduped.set(normalized.documentCode, normalized);
    }
  }
  return [...deduped.values()];
}

async function fetchBornanEventMeta(eventId, options = {}) {
  const resolved = await fetchBornanChamp(eventId, options);
  const champ = resolved?.champ;
  if (!champ) {
    return null;
  }

  const rawDates = Array.isArray(champ.dates)
    ? champ.dates.map((date) => String(date?.raw || "")).filter(Boolean)
    : [];
  const startDate = rawDates[0] || null;
  const endDate = rawDates[rawDates.length - 1] || null;
  const today = getLocalDateStamp();
  const isFinished = Boolean(champ.isFinished) || Boolean(endDate && endDate < today);

  return {
    eventId: String(eventId),
    source: resolved.source,
    title: String(champ.champDesc || champ.champ || ""),
    startDate,
    endDate,
    isFinished,
    canAutoArchive: true,
  };
}

function normalizeEventTitleForResolution(value) {
  return String(value || "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/\b\d{4}\b/g, " ")
    .replace(/\bfinals?\b/g, " ")
    .replace(/\bchampionships?\b/g, "championship")
    .replace(/\basian\b/g, "asia")
    .replace(/\bcontinental\b/g, "continental")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function getResolutionTokens(value) {
  const stopWords = new Set(["of", "the", "and", "presented", "by"]);
  return normalizeEventTitleForResolution(value)
    .split(/\s+/)
    .filter((token) => token && !stopWords.has(token));
}

function getTitleTokenScore(wttTitle, bornanTitle) {
  const wttTokens = new Set(getResolutionTokens(wttTitle));
  const bornanTokens = new Set(getResolutionTokens(bornanTitle));
  if (wttTokens.size === 0 || bornanTokens.size === 0) {
    return 0;
  }

  let overlap = 0;
  for (const token of wttTokens) {
    if (bornanTokens.has(token)) {
      overlap += 1;
    }
  }

  return overlap / wttTokens.size;
}

function datesOverlapOrMatch(aStart, aEnd, bStart, bEnd) {
  if (!aStart || !bStart) {
    return false;
  }
  const leftStart = String(aStart);
  const leftEnd = String(aEnd || aStart);
  const rightStart = String(bStart);
  const rightEnd = String(bEnd || bStart);
  return leftStart <= rightEnd && rightStart <= leftEnd;
}

function getMatchDateStamp(match) {
  const values = [
    match?.recordStartDate,
    match?.startDateLocal,
    match?.startDateUtc,
    match?.matchDateTime?.startDateLocal,
    match?.matchDateTime?.startDateUTC,
    match?.match_card?.matchDateTime?.startDateLocal,
    match?.match_card?.matchDateTime?.startDateUTC,
  ];
  for (const value of values) {
    const text = String(value || "").trim();
    const iso = text.match(/(\d{4})[-/](\d{1,2})[-/](\d{1,2})/);
    if (iso) {
      return `${iso[1]}-${String(Number(iso[2])).padStart(2, "0")}-${String(Number(iso[3])).padStart(2, "0")}`;
    }
    const local = text.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})/);
    if (local) {
      return `${local[3]}-${String(Number(local[1])).padStart(2, "0")}-${String(Number(local[2])).padStart(2, "0")}`;
    }
  }
  return "";
}

function isWttPayloadDateCompatible(payload, eventId, options = {}) {
  const seed = getWttResolutionSeedMeta(eventId, options);
  if (!seed.startDate) {
    return true;
  }
  const toleranceDays = 1;
  const start = new Date(`${seed.startDate}T00:00:00Z`);
  const end = new Date(`${seed.endDate || seed.startDate}T00:00:00Z`);
  if (!Number.isFinite(start.getTime()) || !Number.isFinite(end.getTime())) {
    return true;
  }
  start.setUTCDate(start.getUTCDate() - toleranceDays);
  end.setUTCDate(end.getUTCDate() + toleranceDays);
  const compatibleStart = start.toISOString().slice(0, 10);
  const compatibleEnd = end.toISOString().slice(0, 10);
  const dates = (Array.isArray(payload) ? payload : [])
    .map(getMatchDateStamp)
    .filter(Boolean);
  if (dates.length === 0) {
    return true;
  }
  const compatible = dates.filter((date) => date >= compatibleStart && date <= compatibleEnd);
  return compatible.length === dates.length;
}

function getWttPayloadFormat(payload) {
  const documentCodes = (Array.isArray(payload) ? payload : [])
    .map((item) => String(item?.documentCode ?? item?.match_card?.documentCode ?? "").trim())
    .filter(Boolean)
    .slice(0, 20);
  if (documentCodes.length === 0) {
    return "unknown";
  }
  if (documentCodes.every((code) => /^TTE[A-Z0-9]/i.test(code))) {
    return "wtt";
  }
  if (documentCodes.every((code) => /^[MWX]\./i.test(code))) {
    return "ittf";
  }
  return "mixed";
}

function isWttPayloadSourceCompatible(payload, eventId, options = {}) {
  const eventIdText = String(eventId || "").trim();
  if (eventIdText === "DAKAR2026") {
    return Array.isArray(payload) && payload.length > 0 && payload.every(match =>
      match.eventId === eventIdText && match.recordSource === "dakar2026" &&
      /^TTE[MWX]/.test(match.documentCode) &&
      /^(?:2026-10-31|2026-11-0[1-5])/.test(match.startDateLocal || ""));
  }
  if (/^ETTU/i.test(eventIdText)) {
    const config = getEttuHistoryEvent(eventIdText);
    return Boolean(config) && Array.isArray(payload) && payload.length > 0 && payload.every((match) => (
      match?.eventId === config.eventId &&
      ["webgen", "ettu-archive", "ettu"].includes(match?.recordSource) &&
      (!config.startDate || (
        match.recordStartDate === config.startDate && match.recordEndDate === config.endDate
      ))
    ));
  }
  if (/^TTE\d+$/i.test(eventIdText)) {
    return true;
  }
  const seed = getWttResolutionSeedMeta(eventIdText, options);
  if (seed.resultSource === "ettu") {
    return Array.isArray(payload) && payload.length > 0 && payload.every((match) => (
      match?.eventId === eventIdText && match?.recordSource === "ettu" &&
      match?.recordEventId === "167" && Boolean(getMatchDateStamp(match))
    ));
  }
  if (seed.resultSource === "south-american-games-2026") {
    return Array.isArray(payload) && payload.length > 0 && payload.every((match) => (
      match?.recordSource === seed.resultSource &&
      match?.recordEventId === "JSUD2026" &&
      Boolean(getMatchDateStamp(match))
    ));
  }
  const explicitlyMappedToIttf = WTT_RECORD_SOURCE_OVERRIDES[eventIdText]?.recordSource === "ittf";
  const isWttHostedEvent = /^WTT\b/i.test(seed.title);
  return !isWttHostedEvent || explicitlyMappedToIttf || getWttPayloadFormat(payload) !== "ittf";
}

function getBornanSearchRangesForYear(year) {
  const numericYear = Number(year);
  if (!Number.isFinite(numericYear)) {
    return [];
  }

  if (numericYear <= 2021) {
    return [[2200, 2550]];
  }
  if (numericYear === 2022) {
    return [[2450, 2750]];
  }
  if (numericYear === 2023) {
    return [[2650, 2920]];
  }
  if (numericYear === 2024) {
    return [[2750, 3050]];
  }
  if (numericYear === 2025) {
    return [[2980, 3230]];
  }
  if (numericYear === 2026) {
    return [[3200, 3550]];
  }
  return [[2200, 3600]];
}

function getBornanResolutionCandidateIds(startDate, endDate) {
  const years = new Set(
    [startDate, endDate]
      .map((date) => String(date || "").slice(0, 4))
      .filter((year) => /^\d{4}$/.test(year)),
  );
  const ids = new Set();
  for (const year of years) {
    for (const [start, end] of getBornanSearchRangesForYear(year)) {
      for (let id = start; id <= end; id += 1) {
        ids.add(String(id));
      }
    }
  }
  return [...ids];
}

function readWttRecordResolutionCache(cachePath) {
  try {
    if (!cachePath || !fs.existsSync(cachePath)) {
      return {};
    }
    return JSON.parse(fs.readFileSync(cachePath, "utf8"));
  } catch {
    return {};
  }
}

function writeWttRecordResolutionCache(cachePath, payload) {
  if (!cachePath) {
    return;
  }
  ensureDir(path.dirname(cachePath));
  fs.writeFileSync(cachePath, JSON.stringify(payload, null, 2) + "\n", "utf8");
}

function getWttResolutionSeedMeta(eventId, options = {}) {
  const eventIdText = String(eventId || "").trim();
  const archiveIndex = readWttArchiveIndex(options.wttArchiveIndexPath || DEFAULT_WTT_ARCHIVE_INDEX_PATH);
  const dateIndex = readWttDateIndex(options.wttDateIndexPath || DEFAULT_WTT_DATE_INDEX_PATH);
  const merged = applyWttEventMetadataOverride(eventIdText, {
    ...(archiveIndex[eventIdText] || {}),
    ...(dateIndex[eventIdText] || {}),
  });
  return {
    eventId: eventIdText,
    title: String(merged.eventName || merged.title || "").trim(),
    startDate: merged.startDate || null,
    endDate: merged.endDate || null,
    resultSource: String(merged.resultSource || "").trim().toLowerCase(),
  };
}

async function mapWithConcurrency(items, concurrency, mapper) {
  const results = new Array(items.length);
  let nextIndex = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (nextIndex < items.length) {
      const currentIndex = nextIndex;
      nextIndex += 1;
      results[currentIndex] = await mapper(items[currentIndex], currentIndex);
    }
  });
  await Promise.all(workers);
  return results;
}

async function resolveWttRecordSourceByNameDate(eventId, options = {}) {
  const seed = getWttResolutionSeedMeta(eventId, options);
  const override = WTT_RECORD_SOURCE_OVERRIDES[seed.eventId];
  if (override) {
    return {
      publicSource: "wtt",
      publicEventId: seed.eventId,
      startDate: seed.startDate,
      endDate: seed.endDate,
      ...override,
    };
  }

  if (!seed.title || !seed.startDate) {
    return null;
  }

  const cachePath = options.wttRecordResolutionCachePath || DEFAULT_WTT_RECORD_RESOLUTION_CACHE_PATH;
  const cache = readWttRecordResolutionCache(cachePath);
  const cached = cache[seed.eventId];
  if (
    cached?.recordSource === "ittf" &&
    cached?.recordEventId &&
    cached?.confidence === "high" &&
    datesOverlapOrMatch(seed.startDate, seed.endDate, cached.startDate, cached.endDate)
  ) {
    return cached;
  }
  if (options.onlyKnownWttRecordSources) return null;

  const candidateIds = getBornanResolutionCandidateIds(seed.startDate, seed.endDate);
  const candidates = (await mapWithConcurrency(candidateIds, 24, async (candidateId) => {
    try {
      const resolved = await fetchBornanChamp(candidateId, { timeoutMs: 2500 });
      const champ = resolved?.champ;
      const rawDates = Array.isArray(champ?.dates)
        ? champ.dates.map((date) => String(date?.raw || "")).filter(Boolean)
        : [];
      const candidateStartDate = rawDates[0] || null;
      const candidateEndDate = rawDates[rawDates.length - 1] || null;
      const title = String(champ?.champDesc || champ?.champ || "").trim();
      if (!title || !datesOverlapOrMatch(seed.startDate, seed.endDate, candidateStartDate, candidateEndDate)) {
        return null;
      }
      const titleScore = getTitleTokenScore(seed.title, title);
      if (titleScore < 0.75) {
        return null;
      }
      return {
        publicSource: "wtt",
        publicEventId: seed.eventId,
        recordSource: "ittf",
        recordEventId: candidateId,
        recordUrl: `${ITTF_RESULTS_BASE_URL}/TTE${candidateId}/results.html#/results`,
        title,
        startDate: candidateStartDate,
        endDate: candidateEndDate,
        titleScore,
        confidence: "high",
        resolvedBy: "name_date_match",
        resolvedAt: new Date().toISOString(),
      };
    } catch {
      return null;
    }
  })).filter(Boolean);

  if (candidates.length !== 1) {
    return null;
  }

  const resolution = candidates[0];
  cache[seed.eventId] = resolution;
  writeWttRecordResolutionCache(cachePath, cache);
  return resolution;
}

async function fetchWttOfficialResultsFromApi(eventId, take, options = {}) {
  let lastError = null;
  const takeValues = [];
  const requestedTake = Number.isFinite(Number(take)) ? Number(take) : DEFAULT_TAKE;

  if (requestedTake > 0) {
    takeValues.push(requestedTake);
  }
  if (requestedTake > 800) {
    takeValues.push(800);
  }
  if (requestedTake > 400) {
    takeValues.push(400);
  }
  if (requestedTake > 300) {
    takeValues.push(300);
  }
  if (requestedTake > 200) {
    takeValues.push(200);
  }

  const uniqueTakeValues = [...new Set(takeValues.filter((value) => Number.isFinite(value) && value > 0))];

  const responses = [];

  for (const baseUrl of WTT_OFFICIAL_RESULT_URLS) {
    const results = await Promise.all(
      uniqueTakeValues.map(async (takeValue) => {
        const url = new URL(baseUrl);
        url.searchParams.set("EventId", String(eventId));
        url.searchParams.set("include_match_card", "true");
        url.searchParams.set("take", String(takeValue));
        if (options.refreshWttApi) {
          url.searchParams.set("_cacheBust", `${Date.now()}-${eventId}-${takeValue}`);
        }

        try {
          return await fetchJson(url.toString(), {
            headers: options.refreshWttApi
              ? { ...WTT_API_HEADERS, "cache-control": "no-cache", pragma: "no-cache" }
              : WTT_API_HEADERS,
            timeoutMs: 6000,
          });
        } catch (error) {
          lastError = error;
          return null;
        }
      }),
    );

    for (const payload of results) {
      if (!payload) {
        continue;
      }
      if (!Array.isArray(payload)) {
        return payload;
      }
      responses.push(payload);
    }

    if (responses.length > 0) {
      break;
    }
  }

  if (responses.length > 0) {
    const merged = [];
    const seen = new Set();
    for (const payload of responses) {
      for (const item of payload) {
        const code = normalizeWttDocumentCode(item?.documentCode ?? item?.match_card?.documentCode ?? "");
        if (code) {
          if (seen.has(code)) {
            continue;
          }
          seen.add(code);
        }
        merged.push(item);
      }
    }
    return merged;
  }

  throw lastError || new Error("WTT official result request failed");
}

async function fetchAttuOfficialResultsFromApi(eventId, take, options = {}) {
  const url = new URL(ATTU_OFFICIAL_RESULT_URL);
  url.searchParams.set("EventId", String(eventId));
  url.searchParams.set("include_match_card", "true");
  url.searchParams.set("take", String(Number.isFinite(Number(take)) ? Number(take) : DEFAULT_TAKE));
  if (options.refreshWttApi) {
    url.searchParams.set("_cacheBust", `${Date.now()}-${eventId}`);
  }
  const payload = await fetchJson(url.toString(), {
    headers: options.refreshWttApi
      ? { ...ATTU_API_HEADERS, "cache-control": "no-cache", pragma: "no-cache" }
      : ATTU_API_HEADERS,
    timeoutMs: 20000,
  });
  return Array.isArray(payload) ? payload : [];
}

async function fetchWttOfficialResultsFromArchive(eventId) {
  const eventIdText = String(eventId || "").trim();
  if (!eventIdText) {
    return null;
  }

  for (const baseUrl of WTT_OFFICIAL_RESULT_ARCHIVE_BASE_URLS) {
    const url = `${baseUrl}/${eventIdText}/officialresult/officialresult.json`;
    const payload = await fetchJson(url, {
      headers: WTT_API_HEADERS,
      timeoutMs: 12000,
      allowNotFound: true,
    }).catch(() => null);

    if (Array.isArray(payload) && payload.length > 0) {
      return payload;
    }
  }

  return null;
}

async function fetchWttOfficialResultMinimal(eventId) {
  const eventIdText = String(eventId || "").trim();
  if (!eventIdText) {
    return [];
  }

  for (const baseUrl of WTT_OFFICIAL_RESULT_STATIC_BASE_URLS) {
    const url = `${baseUrl}/${eventIdText}/officialresult/officialresult_minimal.json`;

    const payload = await fetchJson(url, {
      headers: WTT_API_HEADERS,
      timeoutMs: 8000,
      allowNotFound: true,
    }).catch(() => null);

    if (Array.isArray(payload)) {
      return payload;
    }
  }

  for (const baseUrl of WTT_OFFICIAL_RESULT_MINIMAL_URLS) {
    const url = new URL(baseUrl);
    url.searchParams.set("EventId", eventIdText);

    const payload = await fetchJson(url.toString(), {
      headers: WTT_API_HEADERS,
      timeoutMs: 20000,
    }).catch(() => null);

    if (Array.isArray(payload)) {
      return payload;
    }
  }

  return [];
}

async function fetchWttOfficialResultByDocumentCode(eventId, documentCode) {
  const eventIdText = String(eventId || "").trim();
  const normalizedCode = String(documentCode || "").trim();
  if (!eventIdText || !normalizedCode) {
    return null;
  }

  for (const baseUrl of WTT_OFFICIAL_RESULT_URLS) {
    const url = new URL(baseUrl);
    url.searchParams.set("EventId", eventIdText);
    url.searchParams.set("include_match_card", "true");
    url.searchParams.set("documentCode", normalizedCode);

    const payload = await fetchJson(url.toString(), {
      headers: WTT_API_HEADERS,
      timeoutMs: 20000,
    }).catch(() => null);

    if (Array.isArray(payload) && payload.length > 0) {
      return payload[0];
    }
  }

  return null;
}

async function fetchWttSubEventsDetails(eventId) {
  const eventIdText = String(eventId || "").trim();
  if (!eventIdText) {
    return [];
  }

  for (const baseUrl of WTT_SUBEVENTS_DETAILS_URLS) {
    const url = `${baseUrl}/${encodeURIComponent(eventIdText)}`;
    const payload = await fetchJson(url, {
      headers: WTT_API_HEADERS,
      timeoutMs: 12000,
    }).catch(() => null);

    if (Array.isArray(payload)) {
      return payload;
    }
  }

  return [];
}

async function fetchWttOfficialResultsBySearchText(eventId, searchText) {
  const eventIdText = String(eventId || "").trim();
  const queryText = String(searchText || "").trim();
  if (!eventIdText || !queryText) {
    return null;
  }

  for (const baseUrl of WTT_OFFICIAL_RESULT_URLS) {
    const url = new URL(baseUrl);
    url.searchParams.set("EventId", eventIdText);
    url.searchParams.set("include_match_card", "true");
    url.searchParams.set("take", String(WTT_RESULT_FALLBACK_PAGE_SIZE));
    url.searchParams.set("search_text", queryText);

    const payload = await fetchJson(url.toString(), {
      headers: WTT_API_HEADERS,
      timeoutMs: 3000,
    }).catch(() => null);

    if (Array.isArray(payload)) {
      return payload;
    }
  }

  return null;
}

function getWttSubEventFallbackSearchTexts(subEventName) {
  const name = String(subEventName || "").trim();
  if (!name) {
    return [];
  }

  return [
    name,
    `${name} Semifinal`,
    `${name} Quarterfinal`,
    `${name} Round of 16`,
    `${name} Round of 32`,
  ];
}

async function fetchWttOfficialResultsBySubEvents(eventId) {
  const subEvents = await fetchWttSubEventsDetails(eventId);
  const subEventNames = [...new Set(
    subEvents
      .map((item) => String(item?.subEventName || "").trim())
      .filter(Boolean),
  )];

  if (subEventNames.length === 0) {
    return [];
  }

  const supplementalPayloads = await Promise.all(
    subEventNames.map(async (subEventName) => {
      const searchTexts = getWttSubEventFallbackSearchTexts(subEventName);
      const primaryPayload = await fetchWttOfficialResultsBySearchText(eventId, searchTexts[0]);
      if (
        Array.isArray(primaryPayload) &&
        primaryPayload.length > 0 &&
        primaryPayload.length < WTT_RESULT_FALLBACK_PAGE_SIZE
      ) {
        return primaryPayload;
      }

      const fallbackPayloads = await Promise.all(
        searchTexts
          .slice(1)
          .map((searchText) => fetchWttOfficialResultsBySearchText(eventId, searchText)),
      );

      return [
        ...(Array.isArray(primaryPayload) ? primaryPayload : []),
        ...fallbackPayloads.filter(Array.isArray).flat(),
      ];
    }),
  );

  return supplementalPayloads.flat();
}

function isKnockoutWttDocumentCode(documentCode) {
  const code = normalizeWttDocumentCode(documentCode);
  return /(?:R32|R16|QF|SF|FN)/.test(code);
}

async function hydrateMissingWttOfficialResults(eventId, primaryPayload) {
  if (!Array.isArray(primaryPayload) || primaryPayload.length === 0) {
    return primaryPayload;
  }

  const minimalPayload = await fetchWttOfficialResultMinimal(eventId).catch(() => []);
  if (!Array.isArray(minimalPayload) || minimalPayload.length === 0) {
    return primaryPayload;
  }

  const existingCodes = new Set(
    primaryPayload
      .map((item) => normalizeWttDocumentCode(getRawWttDocumentCode(item)))
      .filter(Boolean),
  );

  const missingCodes = [];
  for (const item of minimalPayload) {
    const documentCode = normalizeWttDocumentCode(getRawWttDocumentCode(item));
    if (!documentCode || existingCodes.has(documentCode) || !isKnockoutWttDocumentCode(documentCode)) {
      continue;
    }
    existingCodes.add(documentCode);
    missingCodes.push(documentCode);
  }

  if (missingCodes.length === 0) {
    return primaryPayload;
  }

  const recoveredItems = (
    await Promise.all(
      missingCodes.map((documentCode) => fetchWttOfficialResultByDocumentCode(eventId, documentCode)),
    )
  ).filter(Boolean);

  if (recoveredItems.length === 0) {
    return primaryPayload;
  }

  return mergeWttOfficialResultPayloads(recoveredItems, primaryPayload);
}

function parsePoolStandingUnit(unit) {
  const text = String(unit || "").trim();
  const match = text.match(/GP(\d{2})(\d{4})/i);
  if (!match) {
    return {
      roundLabel: null,
      roundKey: null,
      matchNumber: null,
    };
  }

  const groupNumber = Number(match[1]);
  const matchNumber = Number(match[2]);
  return {
    roundLabel: `Group ${groupNumber}`,
    roundKey: `group ${groupNumber}`,
    matchNumber,
  };
}

function formatPoolStandingStartDateLocal(date, time) {
  const dateText = String(date || "").trim();
  const timeText = String(time || "").trim();
  const dateMatch = dateText.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  const timeMatch = timeText.match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
  if (!dateMatch || !timeMatch) {
    return null;
  }

  const [, year, month, day] = dateMatch;
  const hour = padTwoDigits(timeMatch[1]);
  const minute = timeMatch[2];
  const second = padTwoDigits(timeMatch[3] || "00");
  return `${month}/${day}/${year} ${hour}:${minute}:${second}`;
}

function parsePoolStandingOverallScore(result) {
  const text = String(result || "").trim();
  const match = text.match(/^(\d+)-(\d+)/);
  return match ? `${match[1]}-${match[2]}` : "0-0";
}

function isZeroScoreline(score) {
  return String(score || "").trim() === "0-0";
}

function buildPoolStandingTeamMatch(eventId, block, team, opponent) {
  const unit = String(opponent?.Unit || "").trim();
  const parsedUnit = parsePoolStandingUnit(unit);
  const rawCategoryName = String(
    block?.MessagePayload?.Competition?.ExtendedInfos?.SportDescription?.EventName ||
    "",
  ).trim() || null;
  const discipline = normalizeDiscipline(rawCategoryName);
  const gender = inferGender(rawCategoryName);
  const categoryName = resolveCanonicalCategoryName(
    rawCategoryName,
    `${rawCategoryName || ""} - ${parsedUnit.roundLabel || ""}`.trim(),
    gender,
    discipline,
  );
  const startDateLocal = formatPoolStandingStartDateLocal(opponent?.Date, opponent?.Time);
  const overallScore = parsePoolStandingOverallScore(opponent?.Result);

  return {
    matchType: "team",
    id: null,
    eventId: String(eventId),
    documentCode: unit || null,
    subEventType: rawCategoryName,
    categoryName,
    discipline,
    gender,
    roundLabel: parsedUnit.roundLabel,
    roundKey: parsedUnit.roundKey,
    matchNumber: parsedUnit.matchNumber,
    description: `${rawCategoryName || categoryName} - ${parsedUnit.roundLabel || ""} - Match ${parsedUnit.matchNumber || ""}`.trim(),
    venue: block?.MessagePayload?.Competition?.ExtendedInfos?.VenueDescription?.VenueName || null,
    table: null,
    startDateLocal,
    startDateUtc: null,
    searchDateTokens: buildSearchDateTokens(startDateLocal, null),
    overallScore,
    resultStatus: isZeroScoreline(overallScore) ? "0" : "1",
    teams: [
      {
        name: team?.Competitor?.Description?.TeamName || team?.Competitor?.Description?.IfId || team?.Competitor?.Organization || null,
        org: team?.Competitor?.Organization || null,
        orgCode: team?.Competitor?.Organization || null,
      },
      {
        name: opponent?.Description?.TeamName || opponent?.Description?.IfId || opponent?.Organization || null,
        org: opponent?.Organization || null,
        orgCode: opponent?.Organization || null,
      },
    ],
    singles: [],
    competitors: [],
    gameScores: [],
    source: "wtt",
  };
}

function chooseBetterPoolStandingMatch(existing, candidate) {
  if (!existing) {
    return candidate;
  }

  if (isZeroScoreline(existing.overallScore) && !isZeroScoreline(candidate.overallScore)) {
    return candidate;
  }

  if (!existing.startDateLocal && candidate.startDateLocal) {
    return candidate;
  }

  return existing;
}

function normalizeWttDocumentCode(value) {
  return String(value || "").trim().replace(/-+$/, "");
}

function getRawWttDocumentCode(item) {
  return item?.documentCode ?? item?.match_card?.documentCode ?? null;
}

function getRawWttNestedMatchCount(item) {
  const nested = item?.match_card?.teamParentData?.extended_info?.matches;
  return Array.isArray(nested) ? nested.length : 0;
}

function hasWttTeamOfficialResultPayload(payload) {
  return (Array.isArray(payload) ? payload : []).some((item) => {
    const card = item?.match_card || {};
    const rawCategoryName = item?.subEventType ?? card?.subEventName ?? "";
    return Boolean(card?.teamParentData) || /\bteams?$/i.test(String(rawCategoryName || "").trim());
  });
}

function getRawWttCompetitorCount(item) {
  const competitors = item?.match_card?.competitiors;
  return Array.isArray(competitors) ? competitors.length : 0;
}

function getRawWttOverallScore(item) {
  return String(item?.match_card?.overallScores ?? item?.overallScores ?? "").trim();
}

function getRawWttStartDateLocal(item) {
  return String(item?.match_card?.matchDateTime?.startDateLocal ?? item?.startDateLocal ?? "").trim();
}

function chooseBetterWttOfficialResultItem(preferred, fallback) {
  if (!preferred) {
    return fallback;
  }
  if (!fallback) {
    return preferred;
  }

  const preferredNested = getRawWttNestedMatchCount(preferred);
  const fallbackNested = getRawWttNestedMatchCount(fallback);
  if (preferredNested !== fallbackNested) {
    return preferredNested > fallbackNested ? preferred : fallback;
  }

  const preferredCompetitors = getRawWttCompetitorCount(preferred);
  const fallbackCompetitors = getRawWttCompetitorCount(fallback);
  if (preferredCompetitors !== fallbackCompetitors) {
    return preferredCompetitors > fallbackCompetitors ? preferred : fallback;
  }

  const preferredScore = getRawWttOverallScore(preferred);
  const fallbackScore = getRawWttOverallScore(fallback);
  if (isZeroScoreline(preferredScore) !== isZeroScoreline(fallbackScore)) {
    return isZeroScoreline(preferredScore) ? fallback : preferred;
  }

  const preferredStart = getRawWttStartDateLocal(preferred);
  const fallbackStart = getRawWttStartDateLocal(fallback);
  if (Boolean(preferredStart) !== Boolean(fallbackStart)) {
    return preferredStart ? preferred : fallback;
  }

  return preferred;
}

function mergeWttOfficialResultPayloads(primaryPayload, archivedPayload) {
  const merged = [];
  const indexByDocumentCode = new Map();

  for (const item of Array.isArray(archivedPayload) ? archivedPayload : []) {
    const documentCode = getRawWttDocumentCode(item);
    if (!documentCode) {
      merged.push(item);
      continue;
    }
    indexByDocumentCode.set(normalizeWttDocumentCode(documentCode), merged.length);
    merged.push(item);
  }

  for (const item of Array.isArray(primaryPayload) ? primaryPayload : []) {
    const documentCode = getRawWttDocumentCode(item);
    if (!documentCode) {
      merged.push(item);
      continue;
    }
    const key = normalizeWttDocumentCode(documentCode);
    const existingIndex = indexByDocumentCode.get(key);
    if (existingIndex === undefined) {
      indexByDocumentCode.set(key, merged.length);
      merged.push(item);
      continue;
    }
    merged[existingIndex] = chooseBetterWttOfficialResultItem(item, merged[existingIndex]);
  }

  return merged;
}

function shouldPreferSupplementalMatch(existing, supplemental) {
  if (!existing) {
    return true;
  }

  if (isPreNormalizedMatch(existing)) {
    if (Array.isArray(existing.singles) && existing.singles.length > 0) {
      return false;
    }
    if (existing.matchType !== "team") {
      return true;
    }
    if (existing.discipline !== "teams") {
      return true;
    }
    if (!Array.isArray(existing.teams) || existing.teams.length < 2) {
      return true;
    }
    if (!existing.startDateLocal && supplemental.startDateLocal) {
      return true;
    }
    if (isZeroScoreline(existing.overallScore) && !isZeroScoreline(supplemental.overallScore)) {
      return true;
    }
    return false;
  }

  const card = existing?.match_card;
  if (!card?.teamParentData) {
    return true;
  }

  const nestedMatches = card?.teamParentData?.extended_info?.matches;
  if (Array.isArray(nestedMatches) && nestedMatches.length > 0) {
    return false;
  }

  const competitorCount = Array.isArray(card?.competitiors) ? card.competitiors.length : 0;
  if (competitorCount < 2) {
    return true;
  }

  const startDateLocal = String(card?.matchDateTime?.startDateLocal || "").trim();
  if (!startDateLocal && supplemental.startDateLocal) {
    return true;
  }

  const overallScore = String(card?.overallScores || "").trim();
  if (isZeroScoreline(overallScore) && !isZeroScoreline(supplemental.overallScore)) {
    return true;
  }

  return false;
}

async function fetchWttPoolStandingMatches(eventId) {
  const eventIdText = String(eventId || "").trim();
  if (!eventIdText) {
    return [];
  }

  const subEventCodes = ["MTEAM---", "WTEAM---"];
  const responses = await Promise.all(
    subEventCodes.map(async (subeventcode) => {
      for (const baseUrl of WTT_POOL_STANDINGS_URLS) {
        const response = await fetchJson(`${baseUrl}/${eventIdText}?subeventcode=${subeventcode}`, {
          allowNotFound: true,
          headers: WTT_API_HEADERS,
          timeoutMs: 15000,
        }).catch(() => null);
        if (Array.isArray(response)) {
          return response;
        }
      }
      return null;
    }),
  );

  const deduped = new Map();

  for (const response of responses) {
    if (!Array.isArray(response)) {
      continue;
    }

    for (const block of response) {
      for (const team of block?.MessagePayload?.Competition?.Result || []) {
        const opponents = Array.isArray(team?.Competitor?.Opponent) ? team.Competitor.Opponent : [];
        for (const opponent of opponents) {
          if (!opponent?.Unit || !team?.Competitor?.Organization || !opponent?.Organization) {
            continue;
          }

          const candidate = buildPoolStandingTeamMatch(eventIdText, block, team, opponent);
          if (!candidate.documentCode) {
            continue;
          }

          deduped.set(
            candidate.documentCode,
            chooseBetterPoolStandingMatch(deduped.get(candidate.documentCode), candidate),
          );
        }
      }
    }
  }

  return [...deduped.values()];
}

function mergeWttSupplementalMatches(primaryPayload, supplementalMatches) {
  const merged = [];
  const indexByDocumentCode = new Map();

  for (const item of Array.isArray(primaryPayload) ? primaryPayload : []) {
    const documentCode = item?.documentCode ?? item?.match_card?.documentCode ?? null;
    if (!documentCode) {
      merged.push(item);
      continue;
    }
    indexByDocumentCode.set(normalizeWttDocumentCode(documentCode), merged.length);
    merged.push(item);
  }

  for (const supplemental of Array.isArray(supplementalMatches) ? supplementalMatches : []) {
    const documentCode = supplemental?.documentCode;
    if (!documentCode) {
      merged.push(supplemental);
      continue;
    }

    const key = normalizeWttDocumentCode(documentCode);
    const existingIndex = indexByDocumentCode.get(key);
    if (existingIndex === undefined) {
      indexByDocumentCode.set(key, merged.length);
      merged.push(supplemental);
      continue;
    }

    if (shouldPreferSupplementalMatch(merged[existingIndex], supplemental)) {
      merged[existingIndex] = supplemental;
    }
  }

  return merged;
}

function enrichWttTeamMatchesWithArchivedDetails(matches, archivedMatches) {
  const archivedByCode = new Map();

  for (const match of Array.isArray(archivedMatches) ? archivedMatches : []) {
    if (match?.matchType !== "team" || !Array.isArray(match?.singles) || match.singles.length === 0) {
      continue;
    }
    const key = normalizeWttDocumentCode(match.documentCode);
    if (key) {
      archivedByCode.set(key, match);
    }
  }

  return (Array.isArray(matches) ? matches : []).map((match) => {
    if (match?.matchType !== "team" || (Array.isArray(match?.singles) && match.singles.length > 0)) {
      return match;
    }

    const archived = archivedByCode.get(normalizeWttDocumentCode(match.documentCode));
    if (!archived) {
      return match;
    }

    return {
      ...match,
      venue: match.venue || archived.venue,
      table: match.table || archived.table,
      singles: archived.singles,
    };
  });
}


function isLikelyBornanFallbackCandidate(eventId) {
  return /^(?:TTE)?\d+$/i.test(String(eventId || "").trim());
}

async function getWttEventLifecycleMeta(eventId, options = {}) {
  const eventIdText = String(eventId || "").trim();
  const archiveIndexPath = options.wttArchiveIndexPath || DEFAULT_WTT_ARCHIVE_INDEX_PATH;
  const dateIndexPath = options.wttDateIndexPath || DEFAULT_WTT_DATE_INDEX_PATH;
  const archiveIndex = readWttArchiveIndex(archiveIndexPath);
  const dateIndex = readWttDateIndex(dateIndexPath);
  const indexedEntry = archiveIndex[eventIdText];
  const datedEntry = dateIndex[eventIdText];

  const mergedEntry = applyWttEventMetadataOverride(eventIdText, {
    ...(indexedEntry || {}),
    ...(datedEntry || {}),
  });
  const isDefinitelyFinished = isIsoDateBeforeToday(mergedEntry?.endDate);

  if (indexedEntry?.archived && !indexedEntry?.forced && isDefinitelyFinished) {
    return {
      eventId: eventIdText,
      source: mergedEntry.source || "wtt",
      title: mergedEntry.title || indexedEntry.title || "",
      startDate: mergedEntry.startDate || null,
      endDate: mergedEntry.endDate || null,
      isFinished: true,
      canAutoArchive: Boolean(indexedEntry.canAutoArchive),
      archived: true,
      mode: "archived",
    };
  }

  if (isDefinitelyFinished) {
    return {
      eventId: eventIdText,
      source: mergedEntry?.source || "wtt",
      title: mergedEntry?.title || mergedEntry?.eventName || "",
      startDate: mergedEntry?.startDate || null,
      endDate: mergedEntry?.endDate || null,
      isFinished: true,
      canAutoArchive: Boolean(indexedEntry?.canAutoArchive),
      archived: false,
      mode: "finished",
    };
  }

  if (!mergedEntry?.startDate && !mergedEntry?.endDate && isLikelyBornanFallbackCandidate(eventIdText)) {
    const bornanMeta = await fetchBornanEventMeta(eventIdText);
    if (bornanMeta) {
      return {
        ...bornanMeta,
        archived: false,
        mode: bornanMeta.isFinished ? "finished" : "live",
      };
    }
  }

  return {
    eventId: eventIdText,
    source: mergedEntry?.source || "wtt",
    title: mergedEntry?.title || mergedEntry?.eventName || "",
    startDate: mergedEntry?.startDate || null,
    endDate: mergedEntry?.endDate || null,
    isFinished: false,
    canAutoArchive: false,
    archived: false,
    mode: "live",
  };
}

async function fetchWttOfficialResults(eventId, take, options = {}) {
  if (String(eventId).toUpperCase() === "DAKAR2026") {
    const matches = await require("./dakar_results").fetchDakarResults();
    return matches.map(match => ({ ...match, roundKey: normalizeRound(match.roundLabel) }));
  }
  if (/^ETTU/i.test(String(eventId))) {
    const config = getEttuHistoryEvent(eventId);
    if (!config) throw new Error(`Unverified ETTU event identity: ${eventId}`);
    const { fetchEttuHistoryResults } = require("./import_ettu_history");
    const result = await fetchEttuHistoryResults(config, options);
    if (!isWttPayloadSourceCompatible(result.matches, eventId, options)) {
      throw new Error(`ETTU history payload does not match event ${eventId}`);
    }
    return result.matches;
  }
  if (/^TTE\d+$/i.test(String(eventId || "").trim())) {
    const bornanPayload = await fetchBornanOfficialResults(eventId);
    return Array.isArray(bornanPayload) ? bornanPayload : [];
  }

  const seed = getWttResolutionSeedMeta(eventId, options);
  if (seed.resultSource === "ettu") {
    const payload = await fetchEttuOfficialResults(String(eventId), options);
    if (!isWttPayloadDateCompatible(payload, eventId, options) || !isWttPayloadSourceCompatible(payload, eventId, options)) {
      throw new Error(`ETTU result payload does not match event ${eventId}`);
    }
    return payload;
  }
  if (seed.resultSource === "xtresults") {
    const url = new URL("https://wtt-website-api-vm-frontdoor-hhaec5epbhdyfugz.a01.azurefd.net/liveeventsapi/api/cms/GetOfficialResult");
    url.searchParams.set("EventId", String(eventId));
    url.searchParams.set("include_match_card", "true");
    url.searchParams.set("take", String(DEFAULT_TAKE));
    if (options.refreshWttApi) url.searchParams.set("_cacheBust", String(Date.now()));
    const payload = await fetchJson(url.toString(), {
      headers: { ...WTT_API_HEADERS, origin: "https://xtresults.ittf.com", referer: "https://xtresults.ittf.com/" },
      timeoutMs: 20000,
    });
    if (!Array.isArray(payload) || !isWttPayloadDateCompatible(payload, eventId, options)) {
      throw new Error(`ITTF result payload does not match event ${eventId}`);
    }
    return payload;
  }
  if (seed.resultSource === "south-american-games-2026") {
    const payload = await fetchAsianGames2026OfficialResults(eventId, {
      champ: "JSUD2026",
      apiBaseUrl: "https://back.results.santafe2026.org",
      publicBaseUrl: "https://results.santafe2026.org",
      recordSource: seed.resultSource,
    });
    if (!isWttPayloadDateCompatible(payload, eventId, options) || !isWttPayloadSourceCompatible(payload, eventId, options)) {
      throw new Error(`South American Games result payload does not match event ${eventId}`);
    }
    return payload;
  }
  if (seed.resultSource === "attu") {
    const attuPayload = await fetchAttuOfficialResultsFromApi(eventId, take, options);
    if (
      attuPayload.length > 0 &&
      isWttPayloadDateCompatible(attuPayload, eventId, options) &&
      isWttPayloadSourceCompatible(attuPayload, eventId, options)
    ) {
      return attuPayload;
    }
    throw new Error(`ATTU result payload does not match event ${eventId}`);
  }
  if (seed.resultSource === "asian-games-2026") {
    const asianGamesPayload = await fetchAsianGames2026OfficialResults(eventId);
    if (asianGamesPayload.length > 0) {
      return asianGamesPayload;
    }
    throw new Error(`Asian Games 2026 result payload is empty for event ${eventId}`);
  }

  const webgenPayload = await fetchWebgenOfficialResults(eventId);
  if (Array.isArray(webgenPayload)) {
    return webgenPayload;
  }

  const archivedPayload = options.refreshWttApi && !options.preferOfficialWttArchive
    ? null
    : await fetchWttOfficialResultsFromArchive(eventId);
  if (
    Array.isArray(archivedPayload) &&
    archivedPayload.length > 0 &&
    isWttPayloadDateCompatible(archivedPayload, eventId, options) &&
    isWttPayloadSourceCompatible(archivedPayload, eventId, options)
  ) {
    if (options.preferOfficialWttArchive && (WTT_SUSPICIOUS_RESULT_COUNTS.has(archivedPayload.length) || archivedPayload.length === take)) {
      const supplemental = await fetchWttOfficialResultsBySubEvents(eventId).catch(() => []);
      if (supplemental.length > 0 && isWttPayloadDateCompatible(supplemental, eventId, options) &&
          isWttPayloadSourceCompatible(supplemental, eventId, options)) {
        return mergeWttOfficialResultPayloads(supplemental, archivedPayload);
      }
    }
    return archivedPayload;
  }

  let primaryPayload = null;
  let primaryError = null;

  try {
    primaryPayload = await fetchWttOfficialResultsFromApi(eventId, take, options);
    if (Array.isArray(primaryPayload)) {
      if (
        !isWttPayloadDateCompatible(primaryPayload, eventId, options) ||
        !isWttPayloadSourceCompatible(primaryPayload, eventId, options)
      ) {
        throw new Error(`WTT result payload dates do not match event ${eventId}`);
      }
      if (primaryPayload.length === WTT_RESULT_FALLBACK_PAGE_SIZE && !options.skipWttMinimalHydration) {
        primaryPayload = await hydrateMissingWttOfficialResults(eventId, primaryPayload).catch(() => primaryPayload);
      }
      const supplementalMatches = hasWttTeamOfficialResultPayload(primaryPayload)
        ? await fetchWttPoolStandingMatches(eventId).catch(() => [])
        : [];
      let mergedPayload = mergeWttSupplementalMatches(primaryPayload, supplementalMatches);
      const needsSubEventSupplement = options.forceWttSubEventSupplement ||
        WTT_SUSPICIOUS_RESULT_COUNTS.has(mergedPayload.length);
      if (needsSubEventSupplement) {
        const subEventPayload = await fetchWttOfficialResultsBySubEvents(eventId).catch(() => []);
        if (
          subEventPayload.length === 0 &&
          options.requireWttSubEventSupplementForSuspicious &&
          !isWttPayloadDateCompatible(primaryPayload, eventId, options)
        ) {
          throw new Error(`WTT subevent supplement unavailable for suspicious result count ${mergedPayload.length}`);
        }
        if (subEventPayload.length > 0) {
          mergedPayload = mergeWttOfficialResultPayloads(subEventPayload, mergedPayload);
        }
        if (
          options.requireWttSubEventSupplementForSuspicious &&
          WTT_SUSPICIOUS_RESULT_COUNTS.has(mergedPayload.length) &&
          !isWttPayloadDateCompatible(mergedPayload, eventId, options)
        ) {
          throw new Error(`WTT suspicious result count remained after supplement: ${mergedPayload.length}`);
        }
      }
      if (mergedPayload.length > 0) {
        return mergedPayload;
      }
      primaryPayload = mergedPayload;
    }
  } catch (error) {
    primaryError = error;
  }

  let resolvedRecordError = null;
  if (options.allowWttRecordSourceResolution !== false) {
    try {
      const recordResolution = await resolveWttRecordSourceByNameDate(eventId, options);
      if (recordResolution?.recordSource === "ittf" && recordResolution.recordEventId) {
        const resolvedPayload = await fetchBornanOfficialResults(recordResolution.recordEventId);
        if (
          Array.isArray(resolvedPayload) &&
          resolvedPayload.length > 0 &&
          isWttPayloadDateCompatible(resolvedPayload, eventId, options)
        ) {
          return resolvedPayload.map((match) => ({
            ...match,
            eventId: String(eventId),
            recordSource: recordResolution.recordSource,
            recordEventId: String(recordResolution.recordEventId),
            recordUrl: recordResolution.recordUrl,
          }));
        }
      }
    } catch (error) {
      resolvedRecordError = error;
    }
  }

  let bornanError = null;
  if (options.allowBornanFallback !== false && isLikelyBornanFallbackCandidate(eventId)) {
    try {
      const bornanPayload = await fetchBornanOfficialResults(eventId);
      if (
        Array.isArray(bornanPayload) &&
        bornanPayload.length > 0 &&
        isWttPayloadDateCompatible(bornanPayload, eventId, options) &&
        isWttPayloadSourceCompatible(bornanPayload, eventId, options)
      ) {
        return bornanPayload;
      }
    } catch (error) {
      bornanError = error;
    }
  }

  if (primaryError) {
    throw primaryError;
  }
  if (resolvedRecordError) {
    throw resolvedRecordError;
  }
  if (bornanError) {
    throw bornanError;
  }

  return primaryPayload || [];
}

async function fetchSourceResults(source, eventId, take, options = {}) {
  if (source === "wtt") {
    return fetchWttOfficialResults(eventId, take, options);
  }

  if (source === "zennihon") {
    return fetchZennihonOfficialResults(eventId, options);
  }

  throw new Error(`Unsupported source: ${source}`);
}

function normalizeWttMatch(item) {
  return isPreNormalizedMatch(item) ? normalizePreNormalizedMatch(item) : normalizeOfficialResultItem(item);
}

function normalizeWttCoveragePayload(payload) {
  return (Array.isArray(payload) ? payload : []).map(normalizeWttMatch).filter(Boolean);
}

async function fetchOfficialWttCoverageMatches(eventId, take, options) {
  // A coverage check must never compare the persisted archive with itself.
  const endDate = Date.parse(getWttResolutionSeedMeta(eventId, options).endDate || "");
  const payload = await fetchWttOfficialResults(eventId, take, {
    ...options,
    refreshWttApi: true,
    // For older events the live endpoint can be empty; this is WTT's hosted archive.
    preferOfficialWttArchive: Number.isFinite(endDate) && Date.now() - endDate > 7 * 24 * 60 * 60_000,
    onlyKnownWttRecordSources: true,
    retainRawPages: false,
  });
  if (!isWttPayloadDateCompatible(payload, eventId, options) || !isWttPayloadSourceCompatible(payload, eventId, options)) {
    return [];
  }
  return normalizeWttCoveragePayload(payload);
}

function readStoredWttCoverageMatches(eventId, options, { originalOnly = false, maxBytes = 12 * 1024 * 1024 } = {}) {
  const isIttf = /^TTE\d+$/i.test(eventId);
  const archiveDir = isIttf ? options.ittfArchiveDir : options.wttArchiveDir;
  const fallbackDir = isIttf ? options.bundledIttfArchiveDir : options.bundledWttArchiveDir;
  const readOptions = originalOnly ? {
    ...options,
    ittfSlimArchiveDir: null,
    bundledIttfSlimArchiveDir: null,
    wttSlimArchiveDir: null,
    bundledWttSlimArchiveDir: null,
  } : options;
  const legacyDirs = originalOnly && isIttf ? [options.wttArchiveDir, options.bundledWttArchiveDir].filter(Boolean) : [];
  // A large archive is an unchecked stage, not evidence of a missing match.
  const oversized = [...getWttArchiveReadDirs(archiveDir, eventId, fallbackDir, readOptions), ...legacyDirs].some((dir) =>
    (fs.statSync(getWttArchivePath(dir, eventId), { throwIfNoEntry: false })?.size || 0) > maxBytes);
  if (oversized) return { matches: null, skipped: true };
  const payload = readWttArchiveWithFallback(archiveDir, eventId, fallbackDir, readOptions)
    || (legacyDirs.length ? readWttArchiveWithFallback(legacyDirs[0], eventId, legacyDirs[1], {
      wttDateIndexPath: options.wttDateIndexPath,
      wttArchiveIndexPath: options.wttArchiveIndexPath,
    }) : null);
  const matches = payload ? normalizeWttCoveragePayload(payload) : null;
  // Older raw files can preserve the official match headers with all three
  // detail fields empty. Those matches are present, but their results are not.
  const headerOnlyCodes = originalOnly && Array.isArray(payload) ? payload.filter((row) => row && !row.matchType &&
    [row.match_card, row.extended_info, row.messagePayload].every((field) => !field || Object.keys(field).length === 0))
    .map((row) => normalizeWttDocumentCode(getRawWttDocumentCode(row)).toUpperCase()).filter(Boolean) : [];
  return {
    matches: originalOnly || !matches ? matches : supplementVerifiedWttResults(eventId, matches),
    skipped: false,
    headerOnlyCodes,
  };
}

async function fetchOfficialResultsCached(source, eventId, take, cacheDir, refreshCache, options = {}) {
  if (source === "wtt") {
    if (options.wttOutputSlimOnly) {
      if (!refreshCache && options.originalWttOutput && options.verifiedSlimOutput) {
        const slim = await readWttOutputArchive(eventId, options, cacheDir, { slimOnly: true });
        if (slim?.[WTT_OUTPUT_ARCHIVE_INFO]?.kind === "slim") return slim;
      }
      const error = new Error(`WTT verified slim output requires worker for event ${eventId}`);
      error.code = "WTT_OUTPUT_REQUIRES_WORKER";
      throw error;
    }
    const { archiveDir, fallbackArchiveDir } = getWttOutputArchiveDirs(eventId, options);
    const archiveIndexPath = options.wttArchiveIndexPath || DEFAULT_WTT_ARCHIVE_INDEX_PATH;
    let archived = null;
    const readArchive = () => {
      if (!options.originalWttOutput) return readWttArchiveWithFallback(archiveDir, eventId, fallbackArchiveDir, options);
      return !refreshCache && options.verifiedSlimOutput
        ? readWttOutputArchive(eventId, options, cacheDir)
        : readOriginalWttOutputArchive(eventId, options);
    };
    const shouldServeFinishedArchive = (candidate) => candidate && (!refreshCache ||
      // Refresh the saved original without downloading and buffering another large result set.
      candidate[WTT_OUTPUT_ARCHIVE_INFO]?.size > LARGE_WTT_OUTPUT_ARCHIVE_BYTES);
    const localArchiveMeta = getWttLocalArchiveMeta(eventId, options);
    if (localArchiveMeta.canServeArchiveImmediately && (!refreshCache || options.originalWttOutput)) {
      archived = await readArchive();
      if (shouldServeFinishedArchive(archived)) {
        return archived;
      }
    }

    const meta = await getWttEventLifecycleMeta(eventId, options);

    if (meta.isFinished) {
      archived = archived || await readArchive();
      // Ordinary explicit refreshes can pick up late results from upstream.
      if (shouldServeFinishedArchive(archived)) {
        return archived;
      }
    }

    const livePayloadCacheKey = getLiveWttPayloadCacheKey(eventId, take);
    if (!refreshCache && !options.originalWttOutput) {
      const liveCached = readLiveWttPayloadCache(livePayloadCacheKey);
      if (
        shouldReuseCachedPayload(source, liveCached) &&
        isWttPayloadDateCompatible(liveCached, eventId, options) &&
        isWttPayloadSourceCompatible(liveCached, eventId, options)
      ) {
        return liveCached;
      }
    }

    try {
      const payload = await fetchSourceResults(source, eventId, take, {
        ...options,
        allowBornanFallback: options.allowBornanFallback,
      });
      // A refresh request must not replace a usable finished archive with an
      // empty or truncated upstream response. WTT's result endpoints can
      // temporarily return an incomplete snapshot for an existing event.
      const storedArchive = archived || await readArchive();
      const originalInfo = storedArchive?.[WTT_OUTPUT_ARCHIVE_INFO];
      const usable = Array.isArray(payload) && payload.some(normalizeWttMatch);
      if (
        storedArchive &&
        (originalInfo || isWttPayloadSourceCompatible(storedArchive, eventId, options)) &&
        (
          !usable ||
          payload.length < (originalInfo?.count ?? storedArchive.length) ||
          losesWttTeamGameScores(storedArchive, payload)
        )
      ) {
        return storedArchive;
      }
      const mergedPayload = options.mergeLiveWttArchive && !options.originalWttOutput
        ? mergeWttOfficialResultPayloads(payload, storedArchive)
        : payload;

      if (usable) {
        writeLiveWttPayloadCache(livePayloadCacheKey, mergedPayload);
        const timestamp = new Date().toISOString();
        const largeExistingOriginal = options.originalWttOutput &&
          fs.statSync(getWttArchivePath(archiveDir, eventId), { throwIfNoEntry: false })?.size > LARGE_WTT_OUTPUT_ARCHIVE_BYTES;
        const archiveWrite = options.skipWttArchiveWrite || largeExistingOriginal
          ? { written: false, skipped: true }
          : isWebgenWttEvent(eventId)
          ? { written: false }
          : writeWttArchiveIfNotSmaller(archiveDir, eventId, mergedPayload, { force: refreshCache });
        if (archiveWrite.written) {
          updateWttArchiveIndexEntry(archiveIndexPath, eventId, {
            pooled: true,
            source: meta.source || "wtt",
            title: meta.title || "",
            startDate: meta.startDate || null,
            endDate: meta.endDate || null,
            canAutoArchive: Boolean(meta.canAutoArchive),
            lastFetchedAt: timestamp,
            ...(meta.isFinished
              ? {
                  archived: true,
                  archivedAt: timestamp,
                }
              : {}),
          });
        }
      }

      return mergedPayload;
    } catch (error) {
      archived = archived || await readArchive();
      if (archived) {
        if (meta.isFinished || isLikelyTransientExternalFetchError(error)) {
          return archived;
        }

        const lastUpdatedAt = getWttArchiveLastUpdatedAt(archiveDir, eventId, archiveIndexPath);
        const staleMinutes = Number.isFinite(lastUpdatedAt)
          ? Math.max(1, Math.round((Date.now() - lastUpdatedAt) / 60000))
          : null;
        const staleLabel = staleMinutes ? `${staleMinutes} minutes old` : "too old";
        throw new Error(
          `WTT live fetch failed and local archive is stale (${staleLabel}) for event ${eventId}: ${error.message}`,
        );
      }
      throw error;
    }
  }

  if (source === "zennihon" && shouldUseZennihonArchive(eventId)) {
    const archived = readZennihonArchive(options.zennihonArchiveDir || DEFAULT_ZENNIHON_ARCHIVE_DIR, eventId);
    if (archived) {
      return archived;
    }
    if (!refreshCache && !options.allowNetworkForZennihonArchiveMiss) {
      throw new Error(`全日本アーカイブが見つかりません: ${eventId}`);
    }
  }

  const cachePath = getCachePath(cacheDir, source, eventId, take);
  if (!refreshCache) {
    const cached = readCache(cachePath);
    if (shouldReuseCachedPayload(source, cached)) {
      return cached;
    }
    if (source === "wtt") {
      const legacyCached = readCache(getLegacyWttCachePath(cacheDir, eventId, take));
      if (shouldReuseCachedPayload(source, legacyCached)) {
        return legacyCached;
      }
    }
  }
  const payload = await fetchSourceResults(source, eventId, take, options);
  writeCache(cachePath, payload);
  return payload;
}

function getRoundContextKey(match) {
  return [
    match?.source || "",
    match?.categoryName || "",
    match?.gender || "",
    match?.discipline || "",
  ].join("\u0000");
}

function buildRoundContextsByCategory(matches) {
  const grouped = new Map();
  for (const match of matches) {
    const key = getRoundContextKey(match);
    if (!grouped.has(key)) {
      grouped.set(key, []);
    }
    grouped.get(key).push(match);
  }

  return new Map([...grouped.entries()].map(([key, categoryMatches]) => [
    key,
    buildJaRoundContext(categoryMatches),
  ]));
}

function applyFilters(matches, args, translations) {
  let filtered = matches.filter(Boolean);

  if (args.category) {
    const categoryBase = filtered;
    const wantedLabel = normalizeCategoryLabel(args.category);
    const normalizedCategoryMatches = categoryBase.filter(
      (match) => normalizeCategoryLabel(match.categoryName) === wantedLabel,
    );

    if (normalizedCategoryMatches.length > 0) {
      filtered = normalizedCategoryMatches;
    } else {
      const wantedCategory = normalizeCategory(args.category);
      if (wantedCategory.isExactCategory && wantedCategory.categoryName) {
        filtered = categoryBase.filter(
          (match) => normalizeCategoryLabel(match.categoryName) === normalizeCategoryLabel(wantedCategory.categoryName),
        );
      }
    }

    if (filtered.length === 0) {
      const wantedCategory = normalizeCategory(args.category);
      if (!wantedCategory.isExactCategory) {
        filtered = categoryBase;
      }
    }
  }

  if (args.gender) {
    const wantedGender = inferGender(args.gender);
    filtered = filtered.filter((match) => match.gender === wantedGender);
  }

  if (args.discipline) {
    const wantedDiscipline = normalizeDiscipline(args.discipline);
    filtered = filtered.filter((match) => match.discipline === wantedDiscipline);
  }

  if (args.round) {
    const roundContextsByCategory = buildRoundContextsByCategory(filtered);
    const fallbackRoundContext = buildJaRoundContext(filtered);
    const wantedRounds = (Array.isArray(args.round) ? args.round : [args.round])
      .map((round) => normalizeRound(round))
      .filter(Boolean);
    filtered = filtered.filter((match) =>
      wantedRounds.some((wantedRound) => normalizeRound(match.roundLabel) === wantedRound || matchesRoundFilter(
        match.roundKey,
        wantedRound,
        roundContextsByCategory.get(getRoundContextKey(match)) || fallbackRoundContext,
      )),
    );
  }

  if (args.contains) {
    filtered = filtered.filter((match) => matchesContainsQuery(match, translations, args.contains));
  }

  if (args.docCode) {
    filtered = filtered.filter((match) => match.documentCode === args.docCode);
  }

  if (Number.isInteger(args.limit) && args.limit > 0) {
    filtered = filtered.slice(0, args.limit);
  }

  return filtered;
}

function formatGameScoreForWinnerPerspective(score, winnerIndex) {
  const [leftRaw, rightRaw] = String(score).split("-");
  const left = Number(leftRaw);
  const right = Number(rightRaw);

  if (Number.isNaN(left) || Number.isNaN(right)) {
    return score;
  }

  const winnerPoints = winnerIndex === 0 ? left : right;
  const loserPoints = winnerIndex === 0 ? right : left;
  return `${loserPoints === 0 ? 0 : loserPoints > winnerPoints ? `-${winnerPoints}` : winnerPoints === 0 ? 0 : winnerPoints === left && winnerIndex === 0 ? loserPoints : winnerPoints === right && winnerIndex === 1 ? loserPoints : ""}`;
}

function parseScoreTokenValue(rawToken) {
  const text = String(rawToken || "").trim().toUpperCase();
  if (!text) {
    return null;
  }
  if (text === "W") {
    return Number.POSITIVE_INFINITY;
  }
  if (text === "L") {
    return Number.NEGATIVE_INFINITY;
  }

  const numericMatch = text.match(/^-?\d+/);
  if (!numericMatch) {
    return null;
  }
  const value = Number(numericMatch[0]);
  return Number.isNaN(value) ? null : value;
}

function getWinnerIndexFromScore(score) {
  const [leftRaw, rightRaw] = String(score || "").split("-");
  const leftToken = String(leftRaw || "").trim().toUpperCase();
  const rightToken = String(rightRaw || "").trim().toUpperCase();

  if (leftToken === "W" && rightToken === "L") {
    return 0;
  }
  if (leftToken === "L" && rightToken === "W") {
    return 1;
  }

  const left = parseScoreTokenValue(leftRaw);
  const right = parseScoreTokenValue(rightRaw);
  if (left === null || right === null) {
    return null;
  }
  if (left > right) {
    return 0;
  }
  if (right > left) {
    return 1;
  }
  return null;
}

function getSetWinCountsFromGameScores(gameScores) {
  const games = Array.isArray(gameScores) ? gameScores : [];
  let left = 0;
  let right = 0;

  games.forEach((game) => {
    const [rawLeft, rawRight] = String(game || "").split("-");
    const leftPoints = Number(rawLeft);
    const rightPoints = Number(rawRight);
    if (Number.isNaN(leftPoints) || Number.isNaN(rightPoints) || leftPoints === rightPoints) {
      return;
    }
    if (leftPoints > rightPoints) {
      left += 1;
    } else {
      right += 1;
    }
  });

  return { left, right };
}

function getInferredOverallScore(match) {
  const rawOverall = String(match?.overallScore || "").trim();
  if (!isZeroScoreline(rawOverall)) {
    return rawOverall;
  }

  const counts = getSetWinCountsFromGameScores(match?.gameScores);
  if (!counts.left && !counts.right) {
    return rawOverall;
  }
  return `${counts.left}-${counts.right}`;
}

function getWinnerIndexForMatch(match) {
  if (match?.resultOutcomeMissing === true && (match.recordWinnerIndex === 0 || match.recordWinnerIndex === 1) &&
    match.recordWinnerEvidence?.method === "knockout-next-round" &&
    match.recordWinnerEvidence.sourceDocumentCode === match.documentCode &&
    match.recordWinnerEvidence.nextDocumentCode && match.recordWinnerEvidence.nextDocumentCode !== match.documentCode) {
    return match.recordWinnerIndex;
  }
  if (match?.resultOutcomeMissing === true) {
    return null;
  }
  const winnerIndex = getWinnerIndexFromScore(match?.overallScore);
  if (winnerIndex !== null) {
    return winnerIndex;
  }
  return getWinnerIndexFromScore(getInferredOverallScore(match));
}

function getSpecialResultJa(match) {
  const rawOverall = String(match?.overallScore || "").trim();
  const rawGames = Array.isArray(match?.gameScores) ? match.gameScores.join(" ") : "";
  const rawStatus = String(match?.resultStatus || "");
  const combined = `${rawOverall} ${rawGames} ${rawStatus}`.toLowerCase();

  if (/\bw\s*[-/]\s*l\b|\bl\s*[-/]\s*w\b|w\s*\/\s*o|walkover|wo\b/.test(combined)) {
    return "不戦勝";
  }
  if (/\bret\b|retired|棄権/.test(combined)) {
    return "棄権";
  }
  if (/\bins\b|injury|inj\./.test(combined)) {
    return "棄権";
  }

  return "";
}

function getSpecialResultEn(match) {
  const rawOverall = String(match?.overallScore || "").trim();
  const rawGames = Array.isArray(match?.gameScores) ? match.gameScores.join(" ") : "";
  const rawStatus = String(match?.resultStatus || "");
  const combined = `${rawOverall} ${rawGames} ${rawStatus}`.toLowerCase();

  if (/\bw\s*[-/]\s*l\b|\bl\s*[-/]\s*w\b|w\s*\/\s*o|walkover|wo\b/.test(combined)) {
    return "W/O";
  }
  if (/\bret\b|retired|棄権/.test(combined)) {
    return "RET";
  }
  if (/\bins\b|injury|inj\./.test(combined)) {
    return "RET";
  }

  return "";
}

function getTieDisplaySide(match) {
  const winnerIndex = getWinnerIndexForMatch(match);
  return winnerIndex === 1 ? 1 : 0;
}

function getDisplayedTeamIndexes(match) {
  const leftIndex = getTieDisplaySide(match);
  return {
    leftIndex,
    rightIndex: leftIndex === 0 ? 1 : 0,
    leftTeam: match?.teams?.[leftIndex] || null,
    rightTeam: match?.teams?.[leftIndex === 0 ? 1 : 0] || null,
    leftOrg: match?.teams?.[leftIndex]?.org ?? null,
    rightOrg: match?.teams?.[leftIndex === 0 ? 1 : 0]?.org ?? null,
  };
}

function normalizeTeamSideToken(value) {
  return String(value || "")
    .replace(/['’]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .toUpperCase();
}

function getTeamSideTokens(team) {
  const tokens = new Set();
  [
    team?.orgCode,
    team?.org,
    team?.name,
  ].forEach((value) => {
    const normalized = normalizeTeamSideToken(value);
    if (!normalized || normalized === "MIX" || normalized === "MIXED") {
      return;
    }
    tokens.add(normalized);
    normalized.split(/[-/]/).forEach((part) => {
      const token = normalizeTeamSideToken(part);
      if (token && token !== "MIX" && token !== "MIXED") {
        tokens.add(token);
      }
    });
  });
  return tokens;
}

function getCompetitorSideTokens(competitor) {
  const tokens = new Set();
  [
    competitor?.orgCode,
    competitor?.org,
    ...(Array.isArray(competitor?.players)
      ? competitor.players.flatMap((player) => [player?.orgCode, player?.org])
      : []),
  ].forEach((value) => {
    const token = normalizeTeamSideToken(value);
    if (token) {
      tokens.add(token);
    }
  });
  return tokens;
}

function competitorMatchesTeamSide(competitor, team) {
  const teamTokens = getTeamSideTokens(team);
  const competitorTokens = getCompetitorSideTokens(competitor);
  for (const token of competitorTokens) {
    if (teamTokens.has(token)) {
      return true;
    }
  }
  return false;
}

function getSingleDisplayIndexes(single, displayedTeams) {
  const leftOrg = displayedTeams?.leftOrg ?? null;
  const rightOrg = displayedTeams?.rightOrg ?? null;
  const competitors = Array.isArray(single?.competitors) ? single.competitors : [];

  const leftByOrg = competitors.findIndex((competitor) =>
    competitorMatchesTeamSide(competitor, displayedTeams?.leftTeam)
      || (competitor?.org && competitor.org === leftOrg),
  );
  const rightByOrg = competitors.findIndex((competitor) =>
    competitorMatchesTeamSide(competitor, displayedTeams?.rightTeam)
      || (competitor?.org && competitor.org === rightOrg),
  );

  if (leftByOrg >= 0 && rightByOrg >= 0 && leftByOrg !== rightByOrg) {
    return {
      leftCompetitorIndex: leftByOrg,
      rightCompetitorIndex: rightByOrg,
    };
  }

  const leftCompetitorIndex = single?.tieLeftCompetitorIndex ?? 0;
  return {
    leftCompetitorIndex,
    rightCompetitorIndex: leftCompetitorIndex === 0 ? 1 : 0,
  };
}

function getIndividualDisplayIndexes(match) {
  const winnerIndex = getWinnerIndexForMatch(match);
  return {
    leftCompetitorIndex: winnerIndex === 1 ? 1 : 0,
    rightCompetitorIndex: winnerIndex === 1 ? 0 : 1,
  };
}

function isMixedTeamMatch(match) {
  return match?.matchType === "team" && match?.discipline === "teams" && match?.gender === "mixed";
}

function getDisplayedOverallScoreValues(matchLike, leftIndex) {
  // Official scores can carry a result marker, for example "0-3 WO".
  const [, rawLeft = "0", rawRight = "0"] = String(matchLike?.overallScore || "").match(/^\s*(\d+)\s*-\s*(\d+)(?=\s|[()]|$)/) || [];
  const left = Number(rawLeft);
  const right = Number(rawRight);
  return leftIndex === 0 ? { left, right } : { left: right, right: left };
}

function getMixedTeamGameTotals(match, displayedTeams) {
  return (match.singles || []).reduce(
    (totals, single) => {
      const { leftCompetitorIndex } = getSingleDisplayIndexes(single, displayedTeams);
      const score = getDisplayedOverallScoreValues(single, leftCompetitorIndex);
      totals.left += score.left;
      totals.right += score.right;
      return totals;
    },
    { left: 0, right: 0 },
  );
}

function getCompetitorDisplayName(competitor, translations) {
  if (!competitor || competitor.participantDetailMissing === true) {
    return "";
  }

  const sourcePlayers = Array.isArray(competitor.players) ? competitor.players : [];
  const players = sourcePlayers
    .map((player) => ({
      name: translatePlayerWithOrg(player?.name || "", player?.orgCode || player?.org || competitor.orgCode || competitor.org, translations),
      org: translateOrg(player?.org || competitor.org || "", translations, {
        orgCode: player?.orgCode || competitor.orgCode,
      }),
    }));
  if (sourcePlayers.length > 1 && players.some((player) => !player.name)) {
    return players.map((player) => player.name ? (player.org ? `${player.name}（${halfwidthAffiliation(player.org)}）` : player.name) : "").join("／");
  }
  const namedPlayers = players.filter((player) => player.name);

  if (namedPlayers.length >= 2) {
    const names = namedPlayers.map((player) => player.name).join("／");
    const orgs = [...new Set(namedPlayers.map((player) => player.org).filter(Boolean))];
    if (orgs.length === 0) {
      return names;
    }
    return `${names}（${halfwidthAffiliation(orgs.join("／"))}）`;
  }

  if (namedPlayers.length === 1) {
    return namedPlayers[0].org ? `${namedPlayers[0].name}（${halfwidthAffiliation(namedPlayers[0].org)}）` : namedPlayers[0].name;
  }

  const name = translatePlayerWithOrg(competitor.name || "", competitor.orgCode || competitor.org, translations);
  const translatedOrg = translateOrg(competitor.org || "", translations, {
    orgCode: competitor.orgCode,
  });
  return translatedOrg ? `${name}（${halfwidthAffiliation(translatedOrg)}）` : name;
}

function getTeamSubMatchCompetitorName(competitor, translations) {
  if (!competitor || competitor.participantDetailMissing === true) {
    return "";
  }

  const sourcePlayers = Array.isArray(competitor.players) ? competitor.players : [];
  const players = sourcePlayers
    .map((player) => translatePlayerWithOrg(player?.name || "", player?.orgCode || player?.org || competitor.orgCode || competitor.org, translations));

  if (sourcePlayers.length > 1 && players.some((name) => !name)) {
    return players.join("／");
  }
  const namedPlayers = players.filter(Boolean);

  if (namedPlayers.length >= 2) {
    return namedPlayers.join("／");
  }
  if (namedPlayers.length === 1) {
    return namedPlayers[0];
  }

  return translatePlayerWithOrg(competitor.name || "", competitor.orgCode || competitor.org, translations);
}

function getPlayerIdentityKey(player) {
  if (!player) {
    return "";
  }
  const id = String(player.id || "").trim();
  if (id) {
    return `id:${id}`;
  }
  return `name:${String(player.name || "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase()}`;
}

function getSinglePlayerFromCompetitor(competitor) {
  if (!competitor) {
    return null;
  }
  const players = Array.isArray(competitor.players) ? competitor.players.filter(Boolean) : [];
  if (players.length > 0) {
    return players[0];
  }
  const name = String(competitor.name || "").trim();
  if (!name) {
    return null;
  }
  return {
    id: competitor.id || "",
    name,
    org: competitor.org || "",
    orgCode: competitor.orgCode || "",
  };
}

function getSingleSidePlayersByType(single) {
  if (!single) {
    return null;
  }

  const competitors = Array.isArray(single.competitors) ? single.competitors : [];
  const homeCompetitor = competitors.find((competitor) => competitor?.type === "H") || competitors[0] || null;
  const awayCompetitor = competitors.find((competitor) => competitor?.type === "A") || competitors[1] || null;
  const home = getSinglePlayerFromCompetitor(homeCompetitor);
  const away = getSinglePlayerFromCompetitor(awayCompetitor);

  if (!home || !away) {
    return null;
  }

  return { home, away };
}

function getPendingTeamPairKey(leftPlayer, rightPlayer) {
  const leftKey = getPlayerIdentityKey(leftPlayer);
  const rightKey = getPlayerIdentityKey(rightPlayer);
  if (!leftKey || !rightKey) {
    return "";
  }
  return `${leftKey}__${rightKey}`;
}

function inferOlympicPendingTeamSchedule(match, displayedTeams) {
  if (match?.recordSource === "south-american-games-2026") {
    return null;
  }
  if (!match || match.discipline !== "teams" || match.singles.length < 3) {
    return null;
  }

  const [doublesMatch, secondMatch, thirdMatch] = match.singles;
  if (!doublesMatch || !secondMatch || !thirdMatch) {
    return null;
  }

  const { leftIndex, rightIndex } = displayedTeams;
  const doublesLeft = doublesMatch.competitors?.[leftIndex];
  const doublesRight = doublesMatch.competitors?.[rightIndex];
  const secondLeft = getSinglePlayerFromCompetitor(secondMatch.competitors?.[leftIndex]);
  const secondRight = getSinglePlayerFromCompetitor(secondMatch.competitors?.[rightIndex]);
  const thirdLeft = getSinglePlayerFromCompetitor(thirdMatch.competitors?.[leftIndex]);
  const thirdRight = getSinglePlayerFromCompetitor(thirdMatch.competitors?.[rightIndex]);

  const doublesLeftPlayers = Array.isArray(doublesLeft?.players) ? doublesLeft.players.filter(Boolean) : [];
  const doublesRightPlayers = Array.isArray(doublesRight?.players) ? doublesRight.players.filter(Boolean) : [];

  if (
    doublesLeftPlayers.length < 2 ||
    doublesRightPlayers.length < 2 ||
    !secondLeft ||
    !secondRight ||
    !thirdLeft ||
    !thirdRight
  ) {
    return null;
  }

  const thirdLeftKey = getPlayerIdentityKey(thirdLeft);
  const thirdRightKey = getPlayerIdentityKey(thirdRight);
  const remainingLeft = doublesLeftPlayers.find((player) => getPlayerIdentityKey(player) !== thirdLeftKey);
  const remainingRight = doublesRightPlayers.find((player) => getPlayerIdentityKey(player) !== thirdRightKey);

  if (!remainingLeft || !remainingRight) {
    return null;
  }

  return [
    [remainingLeft.name || "", secondRight.name || ""],
    [secondLeft.name || "", remainingRight.name || ""],
  ];
}

function inferStandardPendingTeamSchedule(match, displayedTeams) {
  if (match?.recordSource === "south-american-games-2026") {
    return null;
  }
  if (!match || match.discipline !== "teams" || match.singles.length < 3) {
    return null;
  }

  const typedSingles = match.singles
    .map((single) => getSingleSidePlayersByType(single))
    .filter(Boolean);
  const [firstMatch, secondMatch, thirdMatch] = typedSingles;

  if (!firstMatch || !secondMatch || !thirdMatch) {
    return null;
  }

  const firstHome = firstMatch.home;
  const firstAway = firstMatch.away;
  const secondHome = secondMatch.home;
  const secondAway = secondMatch.away;
  const thirdHome = thirdMatch.home;
  const thirdAway = thirdMatch.away;

  if (
    !firstHome ||
    !firstAway ||
    !secondHome ||
    !secondAway ||
    !thirdHome ||
    !thirdAway
  ) {
    return null;
  }

  const firstHomeKey = getPlayerIdentityKey(firstHome);
  const secondHomeKey = getPlayerIdentityKey(secondHome);
  const firstAwayKey = getPlayerIdentityKey(firstAway);
  const secondAwayKey = getPlayerIdentityKey(secondAway);
  const thirdHomeKey = getPlayerIdentityKey(thirdHome);
  const thirdAwayKey = getPlayerIdentityKey(thirdAway);

  if (
    !firstHomeKey ||
    !secondHomeKey ||
    !firstAwayKey ||
    !secondAwayKey ||
    firstHomeKey === secondHomeKey ||
    firstAwayKey === secondAwayKey ||
    thirdHomeKey === firstHomeKey ||
    thirdHomeKey === secondHomeKey ||
    thirdAwayKey === firstAwayKey ||
    thirdAwayKey === secondAwayKey
  ) {
    return null;
  }

  const canonicalSchedule = [
    { home: firstHome, away: firstAway },
    { home: secondHome, away: secondAway },
    { home: thirdHome, away: thirdAway },
    { home: firstHome, away: secondAway },
    { home: secondHome, away: firstAway },
  ];

  const playedPairKeys = new Set(
    typedSingles
      .map((single) => getPendingTeamPairKey(single.home, single.away))
      .filter(Boolean),
  );

  return canonicalSchedule
    .slice(3)
    .filter((pair) => !playedPairKeys.has(getPendingTeamPairKey(pair.home, pair.away)))
    .map((pair) => {
      const homeOrg = match?.teams?.[0]?.org ?? null;
      const awayOrg = match?.teams?.[1]?.org ?? null;
      if (displayedTeams?.leftOrg && displayedTeams.leftOrg === homeOrg && displayedTeams.rightOrg === awayOrg) {
        return [pair.home.name || "", pair.away.name || ""];
      }
      if (displayedTeams?.leftOrg && displayedTeams.leftOrg === awayOrg && displayedTeams.rightOrg === homeOrg) {
        return [pair.away.name || "", pair.home.name || ""];
      }
      return [pair.home.name || "", pair.away.name || ""];
    });
}

function formatIndividualScoreJa(match, leftCompetitorIndex, options = {}) {
  if (match?.resultOutcomeMissing === true || match?.scoreDetailMissing === true) {
    return "";
  }
  const specialResult = getSpecialResultJa(match);
  if (specialResult) {
    return specialResult;
  }

  const [rawLeftSets, rawRightSets] = String(getInferredOverallScore(match) || "-").split("-");
  const hasGameScores = Array.isArray(match.gameScores) && match.gameScores.some((game) => String(game || "").trim());
  if (rawLeftSets === "0" && rawRightSets === "0" && !hasGameScores) {
    return "-";
  }
  const leftSets = leftCompetitorIndex === 0 ? rawLeftSets : rawRightSets;
  const rightSets = leftCompetitorIndex === 0 ? rawRightSets : rawLeftSets;
  const normalizedGames = match.gameScores.map((game) => {
    const [rawLeft, rawRight] = String(game).split("-");
    const homePoints = Number(rawLeft);
    const awayPoints = Number(rawRight);
    if (Number.isNaN(homePoints) || Number.isNaN(awayPoints)) {
      return game;
    }

    const leftPoints = leftCompetitorIndex === 0 ? homePoints : awayPoints;
    const rightPoints = leftCompetitorIndex === 0 ? awayPoints : homePoints;
    return leftPoints > rightPoints ? String(rightPoints) : `-${leftPoints}`;
  });

  if (options.omitSetCounts) {
    return normalizedGames.join(",");
  }

  return `${leftSets}(${normalizedGames.join(",")})${rightSets}`;
}

function formatIndividualScoreEn(match, leftCompetitorIndex, options = {}) {
  if (match?.resultOutcomeMissing === true || match?.scoreDetailMissing === true) {
    return "";
  }
  const specialResult = getSpecialResultEn(match);
  if (specialResult) {
    return specialResult;
  }

  const [rawLeftSets, rawRightSets] = String(getInferredOverallScore(match) || "-").split("-");
  const hasGameScores = Array.isArray(match.gameScores) && match.gameScores.some((game) => String(game || "").trim());
  if (rawLeftSets === "0" && rawRightSets === "0" && !hasGameScores) {
    return "-";
  }
  const leftSets = leftCompetitorIndex === 0 ? rawLeftSets : rawRightSets;
  const rightSets = leftCompetitorIndex === 0 ? rawRightSets : rawLeftSets;
  const normalizedGames = match.gameScores.map((game) => {
    const [rawLeft, rawRight] = String(game).split("-");
    const homePoints = Number(rawLeft);
    const awayPoints = Number(rawRight);
    if (Number.isNaN(homePoints) || Number.isNaN(awayPoints)) {
      return game;
    }

    const leftPoints = leftCompetitorIndex === 0 ? homePoints : awayPoints;
    const rightPoints = leftCompetitorIndex === 0 ? awayPoints : homePoints;
    return leftPoints > rightPoints ? String(rightPoints) : `-${leftPoints}`;
  });

  if (options.omitSetCounts) {
    return normalizedGames.join(",");
  }

  return `${leftSets}(${normalizedGames.join(",")})${rightSets}`;
}

function buildJaRoundContext(matches) {
  const knockoutOrder = [
    "round_of_256",
    "round_of_128",
    "round_of_64",
    "round_of_32",
    "round_of_16",
    "quarterfinal",
    "semifinal",
    "final",
  ];
  const presentRounds = knockoutOrder.filter((roundKey) =>
    matches.some((match) => match.roundKey === roundKey),
  );
  const firstKnockoutRoundIndex = knockoutOrder.findIndex((roundKey) =>
    matches.some((match) => match.roundKey === roundKey),
  );
  const hasPreliminaryStage = matches.some((match) =>
    match.roundKey === "group" ||
    match.roundKey === "preliminary_round" ||
    match.roundKey === "qualification_elimination_round" ||
    /^qualifying_round_\d+$/.test(String(match.roundKey || "")) ||
    /\bgroup\b|\bpool\b|stage\s*1[ab].*_group/i.test(String(match.roundLabel || "")),
  );

  return {
    knockoutRoundNumbers: Object.fromEntries(
      presentRounds.map((roundKey, index) => [roundKey, `${index + 1}回戦`]),
    ),
    firstKnockoutRoundIndex,
    hasPreliminaryStage,
  };
}

function applyKnockoutPrefix(label, context, rules) {
  const text = String(label || "");
  if (context?.hasPreliminaryStage) {
    return text.startsWith(rules.labels.knockoutPrefix)
      ? text
      : `${rules.labels.knockoutPrefix}${text}`;
  }
  return text.replace(/^決勝トーナメント/, "");
}

function translateRoundJa(roundKey, roundLabel, translations, rules, context) {
  const mapped = translate(roundKey, translations.rounds);
  if (mapped && mapped !== roundKey) {
    return ["quarterfinal", "semifinal", "final"].includes(roundKey)
      ? applyKnockoutPrefix(mapped, context, rules)
      : mapped;
  }

  const dynamicKnockoutLabel = ["round_of_256", "round_of_128", "round_of_64", "round_of_32", "round_of_16"].includes(roundKey)
    ? context?.knockoutRoundNumbers?.[roundKey]
    : null;
  if (dynamicKnockoutLabel) {
    return applyKnockoutPrefix(dynamicKnockoutLabel, context, rules);
  }

  if (roundKey === "round_of_8") {
    return applyKnockoutPrefix("決勝トーナメント準々決勝", context, rules);
  }

  const qualifyingRoundMatch = String(roundKey || "").match(/^qualifying_round_(\d+)$/);
  if (qualifyingRoundMatch) {
    return `予選トーナメント${qualifyingRoundMatch[1]}回戦`;
  }

  if (roundKey === "qualification_elimination_round") {
    return "予選トーナメント決定戦";
  }

  const knockoutRoundMatch = String(roundKey || "").match(/^knockout_round_(\d+)$/);
  if (knockoutRoundMatch) {
    return `${knockoutRoundMatch[1]}回戦`;
  }

  const groupMatch = String(roundLabel || "").match(/^Group\s+([A-Z0-9]+)$/i);
  if (groupMatch) {
    return `${rules.labels.groupPrefix}${groupMatch[1]}`;
  }

  const stageGroupMatch = String(roundLabel || "").match(/^Stage\s*1([AB])(?:\s*[\(-]?\s*Group\s+(\d+)\)?)?$/i);
  if (stageGroupMatch) {
    const stageKey = `stage_1${stageGroupMatch[1].toLowerCase()}${stageGroupMatch[2] ? "_group" : ""}`;
    const stage = rules.labels.stageDisplay[stageKey] || `Stage1${stageGroupMatch[1].toUpperCase()}`;
    const groupNumber = stageGroupMatch[2];
    return groupNumber && !stage.includes(groupNumber) ? `${stage}${groupNumber}` : stage;
  }

  const splitStageGroupMatch = String(roundLabel || "").match(/^Stage\s*1([AB])\s*-\s*Group\s+(\d+)$/i);
  if (splitStageGroupMatch) {
    const stageKey = `stage_1${splitStageGroupMatch[1].toLowerCase()}_group`;
    const stage = rules.labels.stageDisplay[stageKey] || `Stage1${splitStageGroupMatch[1].toUpperCase()}グループ`;
    return `${stage}${splitStageGroupMatch[2]}`;
  }

  const fallback = {
    group: rules.labels.groupPrefix,
    stage_1a: rules.labels.stageDisplay.stage_1a || "Stage1A",
    stage_1a_group: rules.labels.stageDisplay.stage_1a_group || "Stage1Aグループ",
    stage_1b: rules.labels.stageDisplay.stage_1b || "Stage1B",
    stage_1b_group: rules.labels.stageDisplay.stage_1b_group || "Stage1Bグループ",
    bronze_medal_match: "3位決定戦",
    preliminary_round: rules.labels.preliminaryRound,
    ...rules.roundFallbacks,
  };
  const fallbackLabel = fallback[roundKey] || roundLabel || roundKey;
  return ["quarterfinal", "semifinal", "final"].includes(roundKey)
    ? applyKnockoutPrefix(fallbackLabel, context, rules)
    : fallbackLabel;
}

function translateRoundJaForMatch(match, translations, rules, context) {
  let roundLabel = String(
    translateRoundJa(match?.roundKey, match?.roundLabel, translations, rules, context) || match?.roundLabel || "",
  );
  const numberedRoundMatch = [match?.roundKey, match?.roundLabel]
    .map((value) => String(value || "").trim().match(/^round[\s_]*(\d+)$/i))
    .find(Boolean);
  if (
    match?.source !== "zennihon" &&
    match?.discipline === "teams" &&
    context?.hasPreliminaryStage &&
    numberedRoundMatch &&
    !roundLabel.startsWith("決勝トーナメント")
  ) {
    roundLabel = `決勝トーナメント${roundLabel}`;
  }
  if (match?.source === "zennihon") {
    return roundLabel.replace(/^決勝トーナメント/, "");
  }
  return roundLabel;
}

function getRoundSortValue(match, context) {
  const numberedRoundMatch = [match.roundKey, match.roundLabel]
    .map((value) => String(value || "").trim().match(/^round[\s_]*(\d+)$/i))
    .find(Boolean);
  if (numberedRoundMatch) {
    return 100 + Number(numberedRoundMatch[1]) / 100;
  }

  const knockoutRoundMatch = String(match.roundKey || "").match(/^knockout_round_(\d+)$/);
  if (knockoutRoundMatch) {
    return Number(knockoutRoundMatch[1]);
  }

  const groupMatch = String(match.roundLabel || "").match(/^Group\s+([A-Z0-9]+)$/i);
  if (groupMatch) {
    const groupValue = groupMatch[1].toUpperCase();
    return /^\d+$/.test(groupValue)
      ? Number(groupValue)
      : groupValue.charCodeAt(0) - 64;
  }

  const splitStageGroupMatch = String(match.roundLabel || "").match(/^Stage\s*1([AB])\s*-\s*Group\s+(\d+)$/i);
  if (splitStageGroupMatch) {
    const stageOffset = splitStageGroupMatch[1].toUpperCase() === "A" ? 0 : 100;
    return stageOffset + Number(splitStageGroupMatch[2]);
  }

  const stageGroupMatch = String(match.roundLabel || "").match(/^Stage\s*1([AB])(?:\s*[\(-]?\s*Group\s+(\d+)\)?)?$/i);
  if (stageGroupMatch && stageGroupMatch[2]) {
    const stageOffset = stageGroupMatch[1].toUpperCase() === "A" ? 0 : 100;
    return stageOffset + Number(stageGroupMatch[2]);
  }

  const qualifyingMatch = String(match.roundKey || "").match(/^qualifying_round_(\d+)$/);
  if (qualifyingMatch) {
    return 90 + Number(qualifyingMatch[1]);
  }

  if (match.roundKey === "qualification_elimination_round") {
    return 99;
  }

  if (match.roundKey === "preliminary_round") {
    return 99;
  }

  const knockoutLabel = context?.knockoutRoundNumbers?.[match.roundKey] || "";
  const knockoutMatch = knockoutLabel.match(/^(\d+)回戦$/);
  if (knockoutMatch) {
    return 100 + Number(knockoutMatch[1]);
  }

  if (match.roundKey === "quarterfinal") {
    return 103;
  }
  if (match.roundKey === "semifinal") {
    return 104;
  }
  if (match.roundKey === "final") {
    return 105;
  }

  return 999;
}

function getCategorySortValue(match) {
  const categoryName = String(match.categoryName || "").trim();
  const paraSortKey = getParaCategorySortValue(categoryName);
  if (paraSortKey) {
    return paraSortKey;
  }

  if (/^Junior Boys Singles$/i.test(categoryName)) {
    return [0, 0, -18, 0, categoryName.toLowerCase()];
  }
  if (/^Junior Girls Singles$/i.test(categoryName)) {
    return [0, 0, -18, 1, categoryName.toLowerCase()];
  }
  const youthMatch = categoryName.match(/^U\s*(\d+)\s+(Men|Women|Boys|Girls|Mixed)\s*'?s?\s+(Singles|Doubles|Teams)$/i);
  if (youthMatch) {
    const [, ageRaw, division, eventType] = youthMatch;
    const age = Number(ageRaw);
    const disciplineOrder = /^singles$/i.test(eventType) ? 0 : /^doubles$/i.test(eventType) ? 1 : 2;
    const divisionOrder = /^(men|boys)$/i.test(division) ? 0 : /^(women|girls)$/i.test(division) ? 1 : 2;
    return [0, disciplineOrder, -age, divisionOrder, categoryName.toLowerCase()];
  }

  const normalizedCategory = categoryName
    .replace(/['’]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
  const seniorOrder = {
    "men singles": [1, 0, 0],
    "mens singles": [1, 0, 0],
    "women singles": [1, 0, 1],
    "womens singles": [1, 0, 1],
    "men teams": [1, 1, 0],
    "mens teams": [1, 1, 0],
    "women teams": [1, 1, 1],
    "womens teams": [1, 1, 1],
    "mixed teams": [1, 1, 2],
    "mixed team": [1, 1, 2],
    "men doubles": [1, 1, 0],
    "mens doubles": [1, 1, 0],
    "women doubles": [1, 1, 1],
    "womens doubles": [1, 1, 1],
    "mixed doubles": [1, 1, 2],
    "mixed mixed": [1, 1, 2],
  };
  if (seniorOrder[normalizedCategory]) {
    return [...seniorOrder[normalizedCategory], normalizedCategory];
  }

  return [2, 0, 0, categoryName.toLowerCase()];
}

function getParaCategorySortValue(categoryName) {
  const text = String(categoryName || "")
    .replace(/['’]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  const match = text.match(/^(Men|Women|Mixed)\s+(Singles|Doubles)\s+Class(?:es)?\s+([A-Z]*)(\d+)(?:-(\d+))?$/i);
  if (!match) {
    return null;
  }

  const [, divisionRaw, eventTypeRaw, classPrefixRaw, classStartRaw, classEndRaw] = match;
  const eventType = eventTypeRaw.toLowerCase();
  const division = divisionRaw.toLowerCase();
  const classPrefix = classPrefixRaw.toUpperCase();
  const classStart = Number(classStartRaw);
  const classEnd = Number(classEndRaw || classStartRaw);
  const disciplineOrder = eventType === "singles" ? 0 : division === "mixed" ? 2 : 1;
  const divisionOrder = division === "men" ? 0 : division === "women" ? 1 : 2;

  return [
    1,
    disciplineOrder,
    divisionOrder,
    Number.isFinite(classStart) ? classStart : 999,
    Number.isFinite(classEnd) ? classEnd : 999,
    classPrefix,
    text.toLowerCase(),
  ];
}

function sortIndividualMatches(matches, context) {
  return [...matches].sort((a, b) => {
    const categoryA = getCategorySortValue(a);
    const categoryB = getCategorySortValue(b);
    for (let index = 0; index < Math.max(categoryA.length, categoryB.length); index += 1) {
      const left = categoryA[index];
      const right = categoryB[index];
      if (left < right) {
        return -1;
      }
      if (left > right) {
        return 1;
      }
    }

    const roundDiff = getRoundSortValue(a, context) - getRoundSortValue(b, context);
    if (roundDiff !== 0) {
      return roundDiff;
    }

    const matchNumberA = Number.isFinite(a.matchNumber) ? a.matchNumber : Number.MAX_SAFE_INTEGER;
    const matchNumberB = Number.isFinite(b.matchNumber) ? b.matchNumber : Number.MAX_SAFE_INTEGER;
    if (matchNumberA !== matchNumberB) {
      return matchNumberA - matchNumberB;
    }

    return String(a.description || "").localeCompare(String(b.description || ""));
  });
}

function formatMatchCategoryJa(match) {
  const categoryName = String(match.categoryName || "").trim();
  if (categoryName) {
    const paraMatch = categoryName.match(/^(Men|Women|Mixed)\s+(Singles|Doubles|Teams)\s+Class(?:es)?\s+([A-Z]*\d+(?:-\d+)?)$/i);
    if (paraMatch) {
      const [, division, eventType, classValue] = paraMatch;
      const divisionJa = /^men$/i.test(division) ? "男子" : /^women$/i.test(division) ? "女子" : "混合";
      const eventTypeJa = /^singles$/i.test(eventType)
        ? "シングルス"
        : /^doubles$/i.test(eventType)
          ? "ダブルス"
          : "団体";
      return `${divisionJa}${eventTypeJa}クラス${classValue.toUpperCase()}`;
    }

    const youthMatch = categoryName.match(/^U\s*(\d+)\s+(Men|Women|Boys|Girls|Mixed)\s*'?s?\s+(Singles|Doubles|Teams)$/i);
    if (youthMatch) {
      const [, age, division, eventType] = youthMatch;
      const divisionJa =
        /^(men|boys)$/i.test(division) ? "男子" : /^(women|girls)$/i.test(division) ? "女子" : "混合";
      const eventTypeJa = /^singles$/i.test(eventType)
        ? "シングルス"
        : /^doubles$/i.test(eventType)
          ? "ダブルス"
          : "団体";
      return `U${age}${divisionJa}${eventTypeJa}`;
    }

    const normalizedCategory = categoryName
      .replace(/['’]/g, "")
      .replace(/\s+/g, " ")
      .trim()
      .toLowerCase();
    const categoryLabels = {
      "junior boys singles": "ジュニア男子",
      "junior girls singles": "ジュニア女子",
      "men teams": "男子団体",
      "mens teams": "男子団体",
      "women teams": "女子団体",
      "womens teams": "女子団体",
      "mixed teams": "混合団体",
      "mixed team": "混合団体",
      "men singles": "男子シングルス",
      "mens singles": "男子シングルス",
      "women singles": "女子シングルス",
      "womens singles": "女子シングルス",
      "men doubles": "男子ダブルス",
      "mens doubles": "男子ダブルス",
      "women doubles": "女子ダブルス",
      "womens doubles": "女子ダブルス",
      "mixed doubles": "混合ダブルス",
      "mixed mixed": "混合ダブルス",
    };
    if (categoryLabels[normalizedCategory]) {
      return categoryLabels[normalizedCategory];
    }
  }

  if (match.gender === "men") {
    if (match.discipline === "teams") {
      return "男子団体";
    }
    return match.discipline === "doubles" ? "男子ダブルス" : "男子シングルス";
  }
  if (match.gender === "women") {
    if (match.discipline === "teams") {
      return "女子団体";
    }
    return match.discipline === "doubles" ? "女子ダブルス" : "女子シングルス";
  }
  if (match.gender === "mixed") {
    if (match.discipline === "teams") {
      return "混合団体";
    }
    return "混合ダブルス";
  }
  return "";
}

function formatCategoryNameEn(categoryName) {
  const rawCategoryName = String(categoryName || "").trim();
  if (!rawCategoryName) {
    return "";
  }

  const youthMatch = rawCategoryName.match(/^U\s*(\d+)\s+(Men|Women|Boys|Girls|Mixed)\s*'?s?\s+(Singles|Doubles|Teams)$/i);
  if (youthMatch) {
    const [, age, division, eventType] = youthMatch;
    const divisionLabel = /^men$/i.test(division)
      ? "Men's"
      : /^women$/i.test(division)
        ? "Women's"
        : /^boys$/i.test(division)
          ? "Boys'"
          : /^girls$/i.test(division)
            ? "Girls'"
            : "Mixed";
    return `U${age} ${divisionLabel} ${eventType}`;
  }

  const normalizedCategory = rawCategoryName
    .replace(/['’]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
  const categoryLabels = {
    "junior boys singles": "Junior Boys' Singles",
    "junior girls singles": "Junior Girls' Singles",
    "men teams": "Men's Teams",
    "mens teams": "Men's Teams",
    "women teams": "Women's Teams",
    "womens teams": "Women's Teams",
    "mixed teams": "Mixed Teams",
    "mixed team": "Mixed Teams",
    "men singles": "Men's Singles",
    "mens singles": "Men's Singles",
    "women singles": "Women's Singles",
    "womens singles": "Women's Singles",
    "men doubles": "Men's Doubles",
    "mens doubles": "Men's Doubles",
    "women doubles": "Women's Doubles",
    "womens doubles": "Women's Doubles",
    "mixed doubles": "Mixed Doubles",
    "mixed mixed": "Mixed Doubles",
  };

  return categoryLabels[normalizedCategory] || rawCategoryName;
}

function formatMatchCategoryEn(match) {
  const categoryName = formatCategoryNameEn(match.categoryName);
  if (categoryName) {
    return categoryName;
  }

  if (match.gender === "men") {
    if (match.discipline === "teams") {
      return "Men's Teams";
    }
    return match.discipline === "doubles" ? "Men's Doubles" : "Men's Singles";
  }
  if (match.gender === "women") {
    if (match.discipline === "teams") {
      return "Women's Teams";
    }
    return match.discipline === "doubles" ? "Women's Doubles" : "Women's Singles";
  }
  if (match.gender === "mixed") {
    if (match.discipline === "teams") {
      return "Mixed Teams";
    }
    return "Mixed Doubles";
  }
  return "";
}

function normalizeRoundLabelEn(roundLabel) {
  const rawRoundLabel = String(roundLabel || "").trim();
  if (!rawRoundLabel) {
    return "";
  }

  const normalizedRoundLabel = rawRoundLabel
    .replace(/_/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
  const labels = {
    final: "Final",
    finals: "Final",
    semifinal: "Semifinals",
    semifinals: "Semifinals",
    "semi final": "Semifinals",
    "semi finals": "Semifinals",
    "semi-final": "Semifinals",
    "semi-finals": "Semifinals",
    quarterfinal: "Quarterfinals",
    quarterfinals: "Quarterfinals",
    "quarter final": "Quarterfinals",
    "quarter finals": "Quarterfinals",
    "quarter-final": "Quarterfinals",
    "quarter-finals": "Quarterfinals",
    "bronze medal match": "Bronze Medal Match",
    "preliminary round": "Preliminary Round",
    group: "Group",
  };
  if (labels[normalizedRoundLabel]) {
    return labels[normalizedRoundLabel];
  }

  return rawRoundLabel;
}

function translateRoundEn(roundKey, roundLabel) {
  const normalizedRoundKey = String(roundKey || "").trim().toLowerCase();
  if (normalizedRoundKey === "group") {
    const groupMatch = String(roundLabel || "").trim().match(/^Group\s+([A-Z0-9]+)$/i);
    return groupMatch ? `Group ${groupMatch[1].toUpperCase()}` : "Group";
  }
  const roundLabels = {
    final: "Final",
    semifinal: "Semifinals",
    quarterfinal: "Quarterfinals",
    bronze_medal_match: "Bronze Medal Match",
    preliminary_round: "Preliminary Round",
    qualification_elimination_round: "Qualification Elimination Round",
    round_of_128: "Round of 128",
    round_of_64: "Round of 64",
    round_of_32: "Round of 32",
    round_of_16: "Round of 16",
    round_of_8: "Quarterfinals",
  };
  if (roundLabels[normalizedRoundKey]) {
    return roundLabels[normalizedRoundKey];
  }

  const qualifyingRoundMatch = normalizedRoundKey.match(/^qualifying_round_(\d+)$/);
  if (qualifyingRoundMatch) {
    return `Qualifying Round ${qualifyingRoundMatch[1]}`;
  }

  const knockoutRoundMatch = normalizedRoundKey.match(/^knockout_round_(\d+)$/);
  if (knockoutRoundMatch) {
    return `Round ${knockoutRoundMatch[1]}`;
  }

  return normalizeRoundLabelEn(roundLabel) || roundLabel || roundKey;
}

function formatEnHeader(match) {
  const categoryLabel = String(formatMatchCategoryEn(match) || "").trim();
  let roundLabel = String(translateRoundEn(match?.roundKey, match?.roundLabel) || "").trim();
  const numberedRoundMatch = [match?.roundKey, match?.roundLabel]
    .map((value) => String(value || "").trim().match(/^round[\s_]*(\d+)$/i))
    .find(Boolean);
  if (match?.discipline === "teams" && numberedRoundMatch && !/^Knockout\s+/i.test(roundLabel)) {
    roundLabel = `Knockout ${roundLabel}`;
  }
  return `▼${[categoryLabel, roundLabel].filter(Boolean).join(" ")}`.trim();
}

function getEnglishOrg(value, orgCode) {
  return String(value || orgCode || "").trim();
}

function formatNameWithOrgEn(name, org) {
  const normalizedName = String(name || "").trim();
  const normalizedOrg = String(org || "").trim();
  if (!normalizedName) {
    return "";
  }
  return normalizedOrg ? `${normalizedName} (${halfwidthAffiliation(normalizedOrg)})` : normalizedName;
}

function getCompetitorDisplayNameEn(competitor) {
  if (!competitor || competitor.participantDetailMissing === true) {
    return "";
  }

  const sourcePlayers = Array.isArray(competitor.players) ? competitor.players : [];
  const players = sourcePlayers
    .map((player) => ({
      name: String(player?.name || "").trim(),
      org: getEnglishOrg(player?.org || competitor.org, player?.orgCode || competitor.orgCode),
    }));
  if (sourcePlayers.length > 1 && players.some((player) => !player.name)) {
    return players.map((player) => player.name ? formatNameWithOrgEn(player.name, player.org) : "").join(" / ");
  }
  const namedPlayers = players.filter((player) => player.name);

  if (namedPlayers.length >= 2) {
    const names = namedPlayers.map((player) => player.name).join(" / ");
    const orgs = [...new Set(namedPlayers.map((player) => player.org).filter(Boolean))];
    if (orgs.length === 0) {
      return names;
    }
    if (orgs.length === 1) {
      return formatNameWithOrgEn(names, orgs[0]);
    }
    return namedPlayers.map((player) => formatNameWithOrgEn(player.name, player.org)).join(" / ");
  }

  if (namedPlayers.length === 1) {
    return formatNameWithOrgEn(namedPlayers[0].name, namedPlayers[0].org);
  }

  return formatNameWithOrgEn(competitor.name, getEnglishOrg(competitor.org, competitor.orgCode));
}

function getTeamSubMatchCompetitorNameEn(competitor) {
  if (!competitor) {
    return "";
  }

  const players = (competitor.players || [])
    .map((player) => String(player?.name || "").trim())
    .filter(Boolean);

  if (players.length >= 2) {
    return players.join(" / ");
  }
  if (players.length === 1) {
    return players[0];
  }

  return String(competitor.name || "").trim();
}

function getTeamNameEn(team) {
  return halfwidthAffiliation(String(team?.org || team?.orgCode || team?.name || "").trim());
}

function formatJaHeader(match, translations, rules) {
  const categoryLabel = String(formatMatchCategoryJa(match) || "").trim();
  const roundLabel = String(
    translateRoundJaForMatch(match, translations, rules, match.roundContext) || "",
  ).trim();
  const separator = categoryLabel.includes("クラス") && roundLabel ? " " : "";
  return `▼${categoryLabel}${separator}${roundLabel}`.trim();
}

function formatJaTeamLine(match, translations) {
  const displayedTeams = getDisplayedTeamIndexes(match);
  const { leftIndex, rightIndex } = displayedTeams;
  const left = halfwidthAffiliation(translateTeam(match.teams[leftIndex], translations));
  const right = halfwidthAffiliation(translateTeam(match.teams[rightIndex], translations));
  if (match.resultOutcomeMissing === true || match.scoreDetailMissing === true) {
    return `　${left}　　　${right}`;
  }
  if (isMixedTeamMatch(match)) {
    const totals = getMixedTeamGameTotals(match, displayedTeams);
    return `　${left}　【${totals.left}-${totals.right}】　${right}`;
  }
  const rawScore = String(match.overallScore || "-");
  const [scoreA, scoreB] = rawScore.split("-");
  const score = leftIndex === 1 ? `${scoreB}-${scoreA}` : rawScore;
  return `　${left}　${score}　${right}`;
}

function formatJaSinglesLine(single, translations, displayedTeams, options = {}) {
  const { leftCompetitorIndex, rightCompetitorIndex } = getSingleDisplayIndexes(single, displayedTeams);
  const score = formatIndividualScoreJa(
    single,
    leftCompetitorIndex,
    displayedTeams?.parentMatch && isMixedTeamMatch(displayedTeams.parentMatch)
      ? { ...options, omitSetCounts: true }
      : options,
  );
  const left = getTeamSubMatchCompetitorName(single.competitors[leftCompetitorIndex], translations);
  const right = getTeamSubMatchCompetitorName(single.competitors[rightCompetitorIndex], translations);
  if (displayedTeams?.parentMatch && isMixedTeamMatch(displayedTeams.parentMatch)) {
    const overall = getDisplayedOverallScoreValues(single, leftCompetitorIndex);
    return `【${overall.left}】${left}　${score}　${right}【${overall.right}】`;
  }
  const winnerIndex = getWinnerIndexForMatch(single);

  if (winnerIndex === leftCompetitorIndex) {
    return `○${left}　${score}　${right}`;
  }
  if (winnerIndex === rightCompetitorIndex) {
    return `　${left}　${score}　${right}○`;
  }
  return `　${left}　${score}　${right}`;
}

function formatJaIndividualMatchLine(match, translations, options = {}) {
  const { leftCompetitorIndex, rightCompetitorIndex } = getIndividualDisplayIndexes(match);
  const left = getCompetitorDisplayName(match.competitors[leftCompetitorIndex], translations);
  const right = getCompetitorDisplayName(match.competitors[rightCompetitorIndex], translations);
  const score = formatIndividualScoreJa(match, leftCompetitorIndex, options);
  if (match.discipline === "doubles" || match.discipline === "mixed") {
    return `${left}\n　${score}\n　　${right}`;
  }
  return `${left}　${score}　${right}`;
}

function getTeamSinglesForDisplay(match) {
  // An archive slot containing only its order is not an identified match.
  return (Array.isArray(match?.singles) ? match.singles : []).filter(single =>
    single && Object.keys(single).some(key => key !== "order"),
  );
}

function formatJapanese(matches, translations, rules, roundContext, options = {}) {
  const sortedMatches = sortIndividualMatches(matches, roundContext);
  const contextMatches = options.roundContextMatches || sortedMatches;
  const blocks = [];
  let individualGroup = null;
  const roundContextsByCategory = new Map();
  const getRoundContextForMatch = (match) => {
    const categoryKey = String(match?.categoryName || "").trim() || "__uncategorized";
    if (!roundContextsByCategory.has(categoryKey)) {
      roundContextsByCategory.set(
        categoryKey,
        buildJaRoundContext(contextMatches.filter((item) =>
          String(item?.categoryName || "").trim() === String(match?.categoryName || "").trim(),
        )),
      );
    }
    return roundContextsByCategory.get(categoryKey) || roundContext;
  };

  const flushIndividualGroup = () => {
    if (!individualGroup) {
      return;
    }
    const groupRoundContext = getRoundContextForMatch(individualGroup.matches[0]);
    blocks.push([
      formatJaHeader(
        {
          source: individualGroup.matches[0]?.source,
          gender: individualGroup.matches[0]?.gender,
          discipline: individualGroup.matches[0]?.discipline,
          categoryName: individualGroup.matches[0]?.categoryName,
          roundKey: individualGroup.roundKey,
          roundLabel: individualGroup.roundLabel,
          roundContext: groupRoundContext,
        },
        translations,
        rules,
      ),
      ...individualGroup.matches.map((match) => formatJaIndividualMatchLine(match, translations, options)),
    ].join("\n"));
    individualGroup = null;
  };

  for (const match of sortedMatches) {
    if (match.matchType === "individual") {
      if (
        individualGroup &&
        individualGroup.roundKey === match.roundKey &&
        individualGroup.roundLabel === match.roundLabel &&
        individualGroup.categoryName === match.categoryName
      ) {
        individualGroup.matches.push(match);
      } else {
        flushIndividualGroup();
        individualGroup = {
          categoryName: match.categoryName,
          roundKey: match.roundKey,
          roundLabel: match.roundLabel,
          matches: [match],
        };
      }
      continue;
    }

    flushIndividualGroup();

    const displayedTeams = getDisplayedTeamIndexes(match);
    displayedTeams.parentMatch = match;
    const matchRoundContext = getRoundContextForMatch(match);
    const singles = getTeamSinglesForDisplay(match);
    const lines = [
      formatJaHeader({ ...match, roundContext: matchRoundContext }, translations, rules),
      formatJaTeamLine(match, translations),
      ...singles.map((single) =>
        formatJaSinglesLine(single, translations, displayedTeams, options),
      ),
    ];

    if (singles.length > 0 && !(match.discipline === "teams" && match.gender === "mixed")) {
      const inferredSchedule = inferStandardPendingTeamSchedule(match, displayedTeams)
        || inferOlympicPendingTeamSchedule(match, displayedTeams);
      if (Array.isArray(inferredSchedule) && inferredSchedule.length > 0) {
        inferredSchedule.forEach((pair) => {
          lines.push(`　${translatePlayer(pair[0], translations)}　-　${translatePlayer(pair[1], translations)}`);
        });
      }
    }

    blocks.push(lines.join("\n"));
  }

  flushIndividualGroup();
  return blocks.join("\n\n");
}

function formatEnTeamLine(match) {
  const displayedTeams = getDisplayedTeamIndexes(match);
  const { leftIndex, rightIndex } = displayedTeams;
  const left = getTeamNameEn(match.teams[leftIndex]);
  const right = getTeamNameEn(match.teams[rightIndex]);
  if (match.resultOutcomeMissing === true || match.scoreDetailMissing === true) {
    return `  ${left}    ${right}`;
  }
  if (isMixedTeamMatch(match)) {
    const totals = getMixedTeamGameTotals(match, displayedTeams);
    return `  ${left} ${totals.left}-${totals.right} ${right}`;
  }
  const rawScore = String(match.overallScore || "-");
  const [scoreA, scoreB] = rawScore.split("-");
  const score = leftIndex === 1 ? `${scoreB}-${scoreA}` : rawScore;
  return `  ${left} ${score} ${right}`;
}

function formatEnSinglesLine(single, displayedTeams, options = {}) {
  const teamSideIndexes = getSingleDisplayIndexes(single, displayedTeams);
  const winnerIndex = getWinnerIndexForMatch(single);
  const leftCompetitorIndex = winnerIndex === 0 || winnerIndex === 1
    ? winnerIndex
    : teamSideIndexes.leftCompetitorIndex;
  const rightCompetitorIndex = leftCompetitorIndex === 0 ? 1 : 0;
  const score = formatIndividualScoreEn(
    single,
    leftCompetitorIndex,
    displayedTeams?.parentMatch && isMixedTeamMatch(displayedTeams.parentMatch)
      ? { ...options, omitSetCounts: true }
      : options,
  );
  const left = getTeamSubMatchCompetitorNameEn(single.competitors[leftCompetitorIndex]);
  const right = getTeamSubMatchCompetitorNameEn(single.competitors[rightCompetitorIndex]);

  if (winnerIndex === 0 || winnerIndex === 1) {
    return `  ${left} d. ${right} ${score}`;
  }

  return `  ${left} ${score} ${right}`;
}

function formatEnIndividualMatchLine(match, options = {}) {
  const { leftCompetitorIndex, rightCompetitorIndex } = getIndividualDisplayIndexes(match);
  const left = getCompetitorDisplayNameEn(match.competitors[leftCompetitorIndex]);
  const right = getCompetitorDisplayNameEn(match.competitors[rightCompetitorIndex]);
  const score = formatIndividualScoreEn(match, leftCompetitorIndex, options);
  const winnerIndex = getWinnerIndexForMatch(match);
  if (winnerIndex === 0 || winnerIndex === 1) {
    return `${left} d. ${right} ${score}`;
  }
  return `${left} ${score} ${right}`;
}

function formatEnglish(matches, roundContext, options = {}) {
  const sortedMatches = sortIndividualMatches(matches, roundContext);
  const blocks = [];
  let individualGroup = null;

  const flushIndividualGroup = () => {
    if (!individualGroup) {
      return;
    }
    blocks.push([
      formatEnHeader({
        source: individualGroup.matches[0]?.source,
        gender: individualGroup.matches[0]?.gender,
        discipline: individualGroup.matches[0]?.discipline,
        categoryName: individualGroup.matches[0]?.categoryName,
        roundKey: individualGroup.roundKey,
        roundLabel: individualGroup.roundLabel,
        roundContext,
      }),
      ...individualGroup.matches.map((match) => formatEnIndividualMatchLine(match, options)),
    ].join("\n"));
    individualGroup = null;
  };

  for (const match of sortedMatches) {
    if (match.matchType === "individual") {
      if (
        individualGroup &&
        individualGroup.roundKey === match.roundKey &&
        individualGroup.roundLabel === match.roundLabel &&
        individualGroup.categoryName === match.categoryName
      ) {
        individualGroup.matches.push(match);
      } else {
        flushIndividualGroup();
        individualGroup = {
          categoryName: match.categoryName,
          roundKey: match.roundKey,
          roundLabel: match.roundLabel,
          matches: [match],
        };
      }
      continue;
    }

    flushIndividualGroup();

    const displayedTeams = getDisplayedTeamIndexes(match);
    displayedTeams.parentMatch = match;
    const singles = getTeamSinglesForDisplay(match);
    const lines = [
      formatEnHeader({ ...match, roundContext }),
      formatEnTeamLine(match),
      ...singles.map((single) =>
        formatEnSinglesLine(single, displayedTeams, options),
      ),
    ];

    if (singles.length > 0 && !(match.discipline === "teams" && match.gender === "mixed")) {
      const inferredSchedule = inferStandardPendingTeamSchedule(match, displayedTeams)
        || inferOlympicPendingTeamSchedule(match, displayedTeams);
      if (Array.isArray(inferredSchedule) && inferredSchedule.length > 0) {
        inferredSchedule.forEach((pair) => {
          lines.push(`  ${pair[0]} - ${pair[1]}`);
        });
      }
    }

    blocks.push(lines.join("\n"));
  }

  flushIndividualGroup();
  return blocks.join("\n\n");
}

function formatList(matches) {
  return matches
    .map((match, index) => {
      if (match.matchType === "individual") {
        const leftCompetitor = match.competitors[0];
        const rightCompetitor = match.competitors[1];
        const left = leftCompetitor?.participantDetailMissing === true ? "" : getCompetitorDisplayName(leftCompetitor, { players: {}, teams: {} }) || "TBD";
        const right = rightCompetitor?.participantDetailMissing === true ? "" : getCompetitorDisplayName(rightCompetitor, { players: {}, teams: {} }) || "TBD";
        const score = match.resultOutcomeMissing === true || match.scoreDetailMissing === true ? "" : match.overallScore || "";
        return `${index + 1}. ${match.description} | ${left} ${score} ${right}`.trim();
      }

      const left = match.teams[0] ? `${match.teams[0].name} (${halfwidthAffiliation(match.teams[0].org)})` : "TBD";
      const right = match.teams[1] ? `${match.teams[1].name} (${halfwidthAffiliation(match.teams[1].org)})` : "TBD";
      return `${index + 1}. ${match.description} | ${left} ${match.overallScore || ""} ${right}`.trim();
    })
    .join("\n");
}

function formatText(matches) {
  return matches
    .map((match, index) => {
      const lines = [];

      if (match.matchType === "individual") {
        const home = match.competitors[0];
        const away = match.competitors[1];
        const missingScore = match.resultOutcomeMissing === true || match.scoreDetailMissing === true;
        const gameScores = missingScore ? "" : match.gameScores.length ? match.gameScores.join(", ") : "-";
        const overallScore = missingScore ? "" : match.overallScore || "-";
        const formatCompetitor = (competitor) => competitor?.participantDetailMissing === true
          ? ""
          : `${competitor?.name || "TBD"} (${halfwidthAffiliation(competitor?.org || "-")})`;
        lines.push(`[${index + 1}] ${match.description}`);
        lines.push(`${formatCompetitor(home)} ${overallScore} ${formatCompetitor(away)}`);
        if (gameScores) lines.push(`games: ${gameScores}`);
        return lines.join("\n");
      }

      const left = match.teams[0] ? `${match.teams[0].name} (${halfwidthAffiliation(match.teams[0].org)})` : "TBD";
      const right = match.teams[1] ? `${match.teams[1].name} (${halfwidthAffiliation(match.teams[1].org)})` : "TBD";

      lines.push(`[${index + 1}] ${match.description}`);
      lines.push(`${left} ${match.overallScore || "-"} ${right}`);

      for (const singles of match.singles) {
        const home = singles.competitors[0];
        const away = singles.competitors[1];
        const missingScore = singles.resultOutcomeMissing === true || singles.scoreDetailMissing === true;
        const gameScores = missingScore ? "" : singles.gameScores.length ? singles.gameScores.join(", ") : "-";
        const overallScore = missingScore ? "" : singles.overallScore || "-";
        const formatCompetitor = (competitor) => competitor?.participantDetailMissing === true
          ? ""
          : `${competitor?.name || "TBD"} (${halfwidthAffiliation(competitor?.org || "-")})`;
        lines.push(
          `${singles.order}. ${formatCompetitor(home)} vs ${formatCompetitor(away)} | ${overallScore} | ${gameScores}`,
        );
      }

      return lines.join("\n");
    })
    .join("\n\n");
}

function createArgs(overrides = {}) {
  const defaults = {
    source: "wtt",
    event: null,
    category: null,
    gender: null,
    discipline: null,
    round: null,
    contains: null,
    docCode: null,
    limit: null,
    take: DEFAULT_TAKE,
    json: false,
    list: false,
    pretty: true,
    ja: false,
    en: false,
    translations: DEFAULT_TRANSLATIONS_PATH,
    rules: DEFAULT_RULES_PATH,
    cacheDir: DEFAULT_CACHE_DIR,
    zennihonArchiveDir: DEFAULT_ZENNIHON_ARCHIVE_DIR,
    wttArchiveDir: DEFAULT_WTT_ARCHIVE_DIR,
    wttArchiveIndexPath: DEFAULT_WTT_ARCHIVE_INDEX_PATH,
    wttDateIndexPath: DEFAULT_WTT_DATE_INDEX_PATH,
    wttRecordResolutionCachePath: DEFAULT_WTT_RECORD_RESOLUTION_CACHE_PATH,
    allowNetworkForZennihonArchiveMiss: false,
    writeZennihonArchive: false,
    refreshCache: false,
    omitSetCounts: false,
    wttOutputSlimOnly: false,
  };

  return Object.fromEntries(
    Object.entries({ ...defaults, ...overrides }).map(([key, value]) => [
      key,
      value === undefined ? defaults[key] : value,
    ]),
  );
}

async function getProcessedMatches(options = {}) {
  const args = createArgs(options);
  args.source = normalizeSource(args.source);
  if (!args.event) {
    throw new Error("--event is required");
  }
  args.event = resolveEventId(args.source, args.event);
  if (args.source === "zennihon" && !args.event) throw new Error("全日本の年度または公式速報URLを指定してください。");

  let normalizedCategory = null;
  if (args.category) {
    normalizedCategory = normalizeCategory(args.category);
    if (!normalizedCategory.isExactCategory && !args.gender) {
      args.gender = normalizedCategory.gender;
    }
    if (!normalizedCategory.isExactCategory && !args.discipline) {
      args.discipline = normalizedCategory.discipline;
    }
  }

  const zennihonLive = args.source === "zennihon" && args.zennihonLiveMode
    ? await fetchZennihonLiveSnapshot(args.event, args.cacheDir, args.zennihonLiveMode === "refresh")
    : null;
  const payload = zennihonLive ? zennihonLive.matches : await fetchOfficialResultsCached(
    args.source,
    args.event,
    args.take,
    args.cacheDir,
    args.refreshCache,
    {
      zennihonArchiveDir: args.zennihonArchiveDir,
      wttArchiveDir: args.wttArchiveDir,
      wttSlimArchiveDir: args.wttSlimArchiveDir,
      ittfArchiveDir: args.ittfArchiveDir,
      ittfSlimArchiveDir: args.ittfSlimArchiveDir,
      bundledWttArchiveDir: args.bundledWttArchiveDir,
      bundledWttSlimArchiveDir: args.bundledWttSlimArchiveDir,
      bundledIttfArchiveDir: args.bundledIttfArchiveDir,
      bundledIttfSlimArchiveDir: args.bundledIttfSlimArchiveDir,
      wttArchiveIndexPath: args.wttArchiveIndexPath,
      wttDateIndexPath: args.wttDateIndexPath,
      wttRecordResolutionCachePath: args.wttRecordResolutionCachePath,
      allowNetworkForZennihonArchiveMiss: args.allowNetworkForZennihonArchiveMiss,
      writeZennihonArchive: args.writeZennihonArchive,
      skipWttMinimalHydration: args.skipWttMinimalHydration,
      forceWttSubEventSupplement: args.forceWttSubEventSupplement,
      requireWttSubEventSupplementForSuspicious: args.requireWttSubEventSupplementForSuspicious,
      refreshWttApi: args.refreshCache,
      skipWttArchiveWrite: args.skipWttArchiveWrite,
      originalWttOutput: args.originalWttOutput,
      verifiedSlimOutput: args.verifiedSlimOutput,
      wttOutputSlimOnly: args.wttOutputSlimOnly,
    },
  );
  const archiveInfo = payload[WTT_OUTPUT_ARCHIVE_INFO];
  const normalized = args.source === "zennihon" || archiveInfo
    ? payload.filter(Boolean)
    : payload.map(normalizeWttMatch).filter(Boolean);
  const resolvedNormalized = archiveInfo?.resolved ? normalized
    : args.source === "wtt" ? resolveWttOutputMatches(args.event, normalized) : resolveKnockoutOutcomes(normalized);
  const translations = readTranslations(args.translations);
  const filtered = applyFilters(resolvedNormalized, args, translations);
  const rules = readRules(args.rules);
  const jaRoundContext = buildJaRoundContext(
    resolvedNormalized.filter((match) => {
      if (normalizedCategory?.isExactCategory && normalizedCategory.categoryName) {
        return match.categoryName === normalizedCategory.categoryName;
      }
      if (args.gender && match.gender !== inferGender(args.gender)) {
        return false;
      }
      if (args.discipline && match.discipline !== normalizeDiscipline(args.discipline)) {
        return false;
      }
      return true;
    }),
  );

  return {
    args,
    payload,
    normalized: resolvedNormalized,
    filtered,
    translations,
    rules,
    jaRoundContext,
    archiveKind: archiveInfo?.kind,
    ...(zennihonLive ? { zennihonLive: {
      status: zennihonLive.status,
      checkedAt: zennihonLive.checkedAt,
      lastCompleteAt: zennihonLive.lastCompleteAt,
    } } : {}),
  };
}

function renderOutput(result) {
  const { args, filtered, translations, rules, jaRoundContext } = result;

  if (args.json) {
    const spacing = args.pretty ? 2 : 0;
    return JSON.stringify(filtered, null, spacing);
  }

  if (args.list) {
    return formatList(filtered);
  }

  if (args.ja) {
    return formatJapanese(filtered, translations, rules, jaRoundContext, {
      omitSetCounts: args.omitSetCounts,
    });
  }

  if (args.en) {
    return formatEnglish(filtered, jaRoundContext, {
      omitSetCounts: args.omitSetCounts,
    });
  }

  return formatText(filtered);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const result = await getProcessedMatches(args);
  console.log(renderOutput(result));
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error.message);
    process.exit(1);
  });
}

module.exports = {
  DEFAULT_DATA_DIR,
  DEFAULT_CACHE_DIR,
  DEFAULT_RULES_PATH,
  DEFAULT_TAKE,
  DEFAULT_TRANSLATIONS_PATH,
  WTT_RESULT_FALLBACK_PAGE_SIZE,
  WTT_SUSPICIOUS_RESULT_COUNTS,
  DEFAULT_WTT_ARCHIVE_DIR,
  DEFAULT_WTT_ARCHIVE_INDEX_PATH,
  DEFAULT_WTT_DATE_INDEX_PATH,
  DEFAULT_ZENNIHON_ARCHIVE_DIR,
  ZENNIHON_ARCHIVE_YEARS,
  applyFilters,
  buildJaRoundContext,
  createArgs,
  extractRound,
  fetchOfficialResultsCached,
  fetchOfficialWttCoverageMatches,
  fetchBornanEventMeta,
  fetchBornanOfficialResults,
  fetchAsianGames2026OfficialResults,
  formatEnglish,
  formatJaIndividualMatchLine,
  formatJapanese,
  formatList,
  formatText,
  getWttEventLifecycleMeta,
  getWttCategoryArchiveSignature,
  getWttOutputArchiveSignature,
  getWttOutputFileVersion,
  hasVerifiedWttArchiveDamage,
  getWttPayloadFormat,
  getNameTranslationCandidates,
  getProcessedMatches,
  getWinnerIndexForMatch,
  inferGender,
  matchesRoundFilter,
  normalizeCategory,
  normalizeDiscipline,
  normalizePreNormalizedMatch,
  normalizeSource,
  normalizeRound,
  normalizeOfficialResultItem,
  normalizeTeamMatch,
  normalizeStandaloneMatch,
  normalizeWttCoveragePayload,
  parseArgs,
  readZennihonArchive,
  readStoredWttCoverageMatches,
  readWttOriginalCategories,
  readRules,
  readTranslations,
  readWttArchive,
  readWttDateIndex,
  isWttPayloadSourceCompatible,
  renderOutput,
  restoreWttArchiveFromVerifiedCopy,
  resolveEventId,
  shouldUseZennihonArchive,
  translateRoundJa,
  translateRoundJaForMatch,
  updateWttArchiveIndexEntry,
  writeWttArchive,
  buildWttOutputArchiveProof,
  getWttOriginalDataRevision,
  writeWttArchiveIfNotSmaller,
  writeWttDateIndex,
  writeZennihonArchive,
};
