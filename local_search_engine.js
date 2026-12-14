"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const {
  buildJaRoundContext,
  formatJapanese,
  normalizeOfficialResultItem,
  normalizePreNormalizedMatch,
  getNameTranslationCandidates,
  readRules,
  readTranslations,
} = require("./extract_individual_matches");
const { resolveKnockoutOutcomes } = require("./record_knockout_outcome");
const { getPlayerIdentityAliases, getPlayerIdentityKey } = require("./player_identity_aliases");

const SOURCES = ["wtt", "ittf", "zennihon"];
const SOURCE_DIRS = {
  wtt: ["wtt-records", "wtt-records-slim"],
  ittf: ["ittf-records", "ittf-records-slim"],
  zennihon: ["zennihon-records"],
};
const DEFAULT_LIMITS = { players: 20, events: 30, matches: 1000 };

function readJson(file, { optional = false } = {}) {
  if (!fs.existsSync(file) && optional) return null;
  try { return JSON.parse(fs.readFileSync(file, "utf8")); }
  catch (error) { throw new Error(`Invalid JSON in ${file}: ${error.message}`); }
}

function listArchiveFiles(root, dir) {
  const full = path.join(root, dir);
  if (!fs.existsSync(full)) return [];
  return fs.readdirSync(full).filter(name => name.endsWith(".json")).sort()
    .map(name => ({ id: name.slice(0, -5), file: path.join(full, name), slim: /-slim$/.test(dir) }));
}

function snapshotEvents(root, manifest) {
  const files = new Map();
  for (const source of SOURCES) {
    for (const dir of SOURCE_DIRS[source]) {
      for (const entry of listArchiveFiles(root, dir)) {
        const canonicalSource = entry.id.startsWith("TTE") ? "ittf" : source;
        const key = `${canonicalSource}:${entry.id}`;
        const current = files.get(key) || { source, id: entry.id, raw: null, slim: null };
        current.source = canonicalSource;
        if (!entry.slim && (!current.raw || source === canonicalSource)) current.raw = entry.file;
        if (entry.slim && (!current.slim || source === canonicalSource)) current.slim = entry.file;
        files.set(key, current);
      }
    }
  }
  const entries = Array.isArray(manifest) ? manifest : manifest?.entries;
  for (const entry of entries || []) {
    const source = String(entry.source || "wtt").toLowerCase();
    const id = String(entry.eventId ?? entry.event ?? entry.id ?? "");
    if (!SOURCES.includes(source) || !id) continue;
    const key = `${source}:${id}`;
    if (!files.has(key)) files.set(key, { source, id, raw: null, slim: null });
  }
  return [...files.values()];
}

function payloadRows(payload) {
  if (Array.isArray(payload)) return payload;
  for (const key of ["matches", "results", "data", "items", "records"]) {
    if (Array.isArray(payload?.[key])) return payload[key];
  }
  return [];
}

function normalizeDate(value) {
  const raw = String(value || "").trim();
  let match = raw.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/);
  if (match) return validDate(match[1], match[2], match[3]);
  match = raw.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  if (match) return validDate(match[3], match[1], match[2]);
  return null;
}

function validDate(year, month, day) {
  const date = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day)));
  if (date.getUTCFullYear() !== Number(year) || date.getUTCMonth() !== Number(month) - 1 || date.getUTCDate() !== Number(day)) return null;
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

function archiveMatchDate(match) {
  for (const value of [match.startDateLocal, match.startDateUtc, match.matchDate, ...(match.searchDateTokens || [])]) {
    const date = normalizeDate(value);
    if (date) return date;
  }
  return null;
}

function loadMetadata(root) {
  const maybe = name => readJson(path.join(root, name), { optional: true }) || {};
  return {
    eventNames: maybe("event-names.json"),
    wttDates: maybe("wtt-date-index.json"),
    searchIndex: maybe("wtt-search-index.json"),
    ittfIndex: maybe("ittf-event-index.json").events || {},
    archiveIndex: maybe("wtt-archive-index.json"),
  };
}

function metadataFor(indexes, source, id, rawRows) {
  if (source === "zennihon") {
    const date = rawRows.map(archiveMatchDate).find(Boolean) || null;
    return {name: indexes.eventNames.zennihon?.[id] || `全日本 ${id}`, url: null, startDate: date, endDate: date, dateExplicit: false, dateLabel: date || ""};
  }
  const dates = Array.isArray(indexes.wttDates) ? indexes.wttDates : Object.values(indexes.wttDates);
  const meta = source === "ittf" ? (indexes.ittfIndex[id] || {}) : {};
  const indexed = { ...(indexes.searchIndex[id] || {}), ...(dates.find(item => String(item.event ?? item.eventId ?? item.id) === id) || {}) };
  const zenniName = source === "zennihon" ? indexes.eventNames.zennihon?.[id] : null;
  const record = indexes.archiveIndex[id] || {};
  const date = rawRows.map(archiveMatchDate).find(Boolean);
  const startDate = meta.startDate || indexed.startDate || record.startDate || date || null;
  const endDate = meta.endDate || indexed.endDate || record.endDate || startDate;
  return {
    name: meta.eventName || meta.title || indexed.eventName || indexed.title || record.title || zenniName || indexes.eventNames[id] || id,
    url: meta.eventUrl || meta.url || indexed.eventUrl || indexed.url || record.url || null,
    startDate, endDate, dateExplicit: Boolean(meta.startDate || indexed.startDate || record.startDate),
    dateLabel: meta.dateLabel || indexed.dateLabel || (startDate ? `${startDate}${endDate && endDate !== startDate ? ` – ${endDate}` : ""}` : ""),
  };
}

function nameWords(name) {
  const text = String(name || "").normalize("NFKC").toLocaleLowerCase().replace(/[’']/g, "").trim();
  if (!text) return [];
  const compact = text.replace(/(?<=[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}])\s+(?=[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}])/gu, "");
  return compact.match(/[\p{L}\p{N}]+/gu) || [];
}

function nameKey(name) {
  const words = nameWords(name);
  return words.length ? words.sort().join(" ") : String(name || "").normalize("NFKC").trim();
}

function identityNameKeys(name) {
  return [...new Set(getPlayerIdentityAliases(name).map(nameKey).filter(Boolean))];
}

function playerIdentityKey(name) {
  return getPlayerIdentityKey(nameKey(name));
}

function samePlayer(left, right) {
  return playerIdentityKey(left) === playerIdentityKey(right);
}

function placeholders(values) {
  return values.map(() => "?").join(",");
}

function eventSourceFilter(source) {
  if (!source) return ["wtt", "ittf"];
  const value = String(source).toLowerCase();
  if (value === "wtt") return ["wtt", "ittf"];
  if (value === "ittf") return ["ittf"];
  if (value === "zennihon") return ["zennihon"];
  throw new Error(`Unsupported source: ${source}`);
}

function roundRank(roundKey) {
  const key = String(roundKey || "").toLowerCase();
  if (key === "final") return 100;
  if (key === "semifinal") return 90;
  if (key === "quarterfinal") return 80;
  const m = key.match(/^round_of_(\d+)$/);
  if (m) return 70 - Math.log2(Number(m[1]) / 16) * 10;
  if (/^knockout_round_(\d+)$/.test(key)) return 70 - Number(key.match(/\d+/)[0]);
  return 0;
}

function resolveCandidate(query, candidates, playerTranslations) {
  const exact = playerIdentityKey(query);
  const direct = candidates.filter(item => item.names.some(name => playerIdentityKey(name) === exact));
  if (direct.length === 1) return { name: direct[0].name };
  const aliases = Object.entries(playerTranslations || {}).filter(([, translated]) => playerIdentityKey(translated) === exact)
    .flatMap(([name]) => getNameTranslationCandidates(name).map(playerIdentityKey));
  const translated = candidates.filter(item => item.names.some(name => aliases.includes(playerIdentityKey(name))));
  if (translated.length === 1) return { name: translated[0].name };
  if (candidates.length === 1) return { name: candidates[0].name };
  return { candidates: (translated.length ? translated : candidates).map(item => item.name) };
}

function sameOpposingSingles(match, leftKey, rightKey) {
  if (match.matchType !== "individual" || match.discipline !== "singles" || (match.competitors || []).length !== 2) return false;
  if ((match.competitors || []).some(competitor => (competitor.players || []).length > 1 || /\b(doubles?|mixed)\b/i.test(String(competitor.type || "")))) return false;
  if (/\bdoubles?\b/i.test(`${match.documentCode || ""} ${match.subEventType || ""}`)) return false;
  const sides = match.competitors.map(competitor => participantNames({ competitors: [competitor] }));
  return (sides[0].some(name => samePlayer(name, leftKey)) && sides[1].some(name => samePlayer(name, rightKey))) || (sides[1].some(name => samePlayer(name, leftKey)) && sides[0].some(name => samePlayer(name, rightKey)));
}

function individualTeamMatches(team, playerKey, opponentKey = null) {
  return (team.singles || []).flatMap(single => {
    if (!single || !Array.isArray(single.competitors) || single.competitors.length !== 2) return [];
    if (!single.overallScore && !(single.gameScores || []).length) return [];
    if (/^0\s*-\s*0$/.test(single.overallScore || "") && !(single.gameScores || []).length) return [];
    const doubles = single.competitors.some(side => (side.players || []).length > 1 || /[/／]/.test(side.name || ""));
    const match = { ...team, ...single, matchType: "individual", discipline: doubles ? "doubles" : "singles", teams: [], singles: [],
      categoryName: single.categoryName || team.categoryName, roundLabel: single.roundLabel || team.roundLabel,
      roundKey: single.roundKey || team.roundKey, startDateLocal: single.startDateLocal || team.startDateLocal };
    if (!participantNames(match).some(name => samePlayer(name, playerKey))) return [];
    if (opponentKey && !sameOpposingSingles(match, playerKey, opponentKey)) return [];
    return [match];
  });
}

function participantNames(match) {
  const names = [];
  const addCompetitor = competitor => {
    if (!competitor) return;
    if (competitor.name && (competitor.players || []).length <= 1) names.push(String(competitor.name));
    for (const player of competitor.players || []) if (player?.name) names.push(String(player.name));
  };
  for (const competitor of match.competitors || []) addCompetitor(competitor);
  for (const single of match.singles || []) {
    if (!single || Object.keys(single).every(key => key === "order")) continue;
    for (const competitor of single.competitors || []) addCompetitor(competitor);
  }
  return [...new Set(names)];
}

function normalizeRows(source, rows) {
  const normalized = rows.map(row => {
    if (source === "zennihon" && row?.matchType) return row;
    return row && typeof row.matchType === "string" && Array.isArray(row.competitors)
      ? normalizePreNormalizedMatch(row)
      : normalizeOfficialResultItem(row);
  }).filter(Boolean);
  return resolveKnockoutOutcomes(normalized);
}

function buildSchema(db) {
  db.exec(`
    PRAGMA journal_mode = DELETE;
    PRAGMA synchronous = FULL;
    CREATE TABLE events (
      event_key TEXT PRIMARY KEY, source TEXT NOT NULL, event_id TEXT NOT NULL,
      event_name TEXT NOT NULL, event_url TEXT, start_date TEXT, end_date TEXT,
      date_label TEXT, date_explicit INTEGER NOT NULL, raw_available INTEGER NOT NULL, slim_available INTEGER NOT NULL,
      raw_match_count INTEGER NOT NULL, slim_match_count INTEGER NOT NULL, missing_detail_count INTEGER NOT NULL, raw_file_present INTEGER NOT NULL
    );
    CREATE TABLE matches (
      match_id INTEGER PRIMARY KEY, event_key TEXT NOT NULL REFERENCES events(event_key),
      position INTEGER NOT NULL, match_type TEXT NOT NULL, discipline TEXT,
      category TEXT, round_label TEXT, round_key TEXT, match_date TEXT, json TEXT NOT NULL,
      UNIQUE(event_key, position)
    );
    CREATE TABLE participants (
      event_key TEXT NOT NULL, match_id INTEGER REFERENCES matches(match_id),
      name TEXT NOT NULL, name_key TEXT NOT NULL, name_search TEXT NOT NULL,
      is_individual INTEGER NOT NULL
    );
    CREATE INDEX participant_key_idx ON participants(name_key);
    CREATE INDEX participant_search_idx ON participants(name_search);
    CREATE INDEX match_event_idx ON matches(event_key, position);
    CREATE INDEX match_date_idx ON matches(match_date);
    CREATE INDEX event_name_idx ON events(event_name);
  `);
}

async function buildLocalIndex(snapshotDir, manifest, { onProgress } = {}) {
  const root = path.resolve(snapshotDir);
  const target = path.join(root, "search.sqlite");
  const temporary = path.join(root, `.search-${process.pid}-${Date.now()}.sqlite`);
  fs.mkdirSync(root, { recursive: true });
  const db = new DatabaseSync(temporary);
  let eventCount = 0;
  let matchCount = 0;
  let slimOnlyCount = 0;
  try {
    buildSchema(db);
    const indexes = loadMetadata(root);
    const insertEvent = db.prepare(`INSERT INTO events VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    const insertMatch = db.prepare(`INSERT INTO matches (event_key, position, match_type, discipline, category, round_label, round_key, match_date, json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    const insertParticipant = db.prepare(`INSERT INTO participants VALUES (?, ?, ?, ?, ?, ?)`);
    const events = snapshotEvents(root, manifest);
    db.exec("BEGIN");
    for (let eventIndex = 0; eventIndex < events.length; eventIndex += 1) {
      const entry = events[eventIndex];
      const raw = entry.raw ? readJson(entry.raw) : null;
      if (entry.raw && !Array.isArray(raw) && !payloadRows(raw).length) throw new Error(`Unrecognized raw archive shape in ${entry.raw}`);
      const rawRows = raw ? payloadRows(raw) : [];
      const emptyCards = rawRows.filter(item => item && Object.hasOwn(item, "match_card") && item.match_card === null);
      const emptyCardSet = new Set(emptyCards);
      const usableRows = rawRows.filter(item => !emptyCardSet.has(item));
      const normalized = entry.raw ? normalizeRows(entry.source, usableRows) : [];
      if (entry.raw && normalized.length !== usableRows.length) throw new Error(`Unrecognized match row in ${entry.raw}; refusing to publish an incomplete index.`);
      const slimPayload = entry.slim ? readJson(entry.slim) : null;
      if (entry.slim && !Array.isArray(slimPayload) && !payloadRows(slimPayload).length) throw new Error(`Unrecognized slim archive shape in ${entry.slim}`);
      const slim = slimPayload ? payloadRows(slimPayload) : [];
      const meta = metadataFor(indexes, entry.source, entry.id, rawRows);
      const eventKey = `${entry.source}:${entry.id}`;
      insertEvent.run(eventKey, entry.source, entry.id, meta.name, meta.url, meta.startDate, meta.endDate, meta.dateLabel, meta.dateExplicit ? 1 : 0, normalized.length ? 1 : 0, entry.slim ? 1 : 0, normalized.length, entry.slim ? slim.length : 0, emptyCards.length, entry.raw ? 1 : 0);
      if (entry.raw) {
        normalized.forEach((match, position) => {
          const matchDate = archiveMatchDate(match) || (meta.dateExplicit ? meta.startDate : null);
          const result = insertMatch.run(eventKey, position, match.matchType || "individual", match.discipline || null, match.categoryName || null, match.roundLabel || null, match.roundKey || null, matchDate, JSON.stringify(match));
          const matchId = Number(result.lastInsertRowid);
          const individual = match.matchType !== "team";
          for (const name of participantNames(match)) {
            const key = nameKey(name);
            if (!key) continue;
            const search = nameWords(name).join(" ") || name.toLocaleLowerCase();
            insertParticipant.run(eventKey, matchId, name, key, search, individual ? 1 : 0);
          }
          matchCount += 1;
        });
        if (slim.length > normalized.length) {
          for (const row of slim) for (const name of participantNames(row)) {
            insertParticipant.run(eventKey, null, name, nameKey(name), nameWords(name).join(" ") || name.toLocaleLowerCase(), 0);
          }
        }
      } else if (entry.slim) {
        slimOnlyCount += 1;
        // Slim names support discovery only; no match rows or results are emitted.
        for (const row of slim) for (const name of participantNames(row)) {
          insertParticipant.run(eventKey, null, name, nameKey(name), nameWords(name).join(" ") || name.toLocaleLowerCase(), 0);
        }
      }
      eventCount += 1;
      if (onProgress) await onProgress({ completed: eventIndex + 1, total: events.length, eventId: entry.id, source: entry.source });
    }
    db.exec("COMMIT");
    db.close();
    fs.renameSync(temporary, target);
    return { path: target, events: eventCount, matches: matchCount, slimOnlyEvents: slimOnlyCount };
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch {}
    db.close();
    try { fs.unlinkSync(temporary); } catch {}
    throw error;
  }
}

function createLocalSearch(snapshotDir) {
  const dbPath = path.join(path.resolve(snapshotDir), "search.sqlite");
  const db = new DatabaseSync(dbPath, { readOnly: true });
  const translations = readTranslations(path.join(snapshotDir, "translations.ja.json"));
  const rules = readRules(path.join(snapshotDir, "rules.json"));
  const translatedNames = new Map(Object.entries(translations.players || {}).map(([name, translated]) => [nameKey(name), translated]));
  const closedCheck = { closed: false };
  const status = () => {
    const counts = db.prepare(`SELECT COUNT(*) AS events, SUM(raw_available) AS rawEvents, SUM(raw_file_present) AS rawFiles, SUM(slim_available AND NOT raw_file_present) AS slimOnlyEvents, SUM(missing_detail_count > 0) AS missingDetailEvents FROM events`).get();
    const matches = db.prepare("SELECT COUNT(*) AS count FROM matches").get().count;
    return { ready: true, events: counts.events, rawEvents: counts.rawEvents || 0, rawFiles: counts.rawFiles || 0, slimOnlyEvents: counts.slimOnlyEvents || 0, missingDetailEvents: counts.missingDetailEvents || 0, matches };
  };
  const close = () => { if (!closedCheck.closed) { db.close(); closedCheck.closed = true; } };
  const searchPlayers = (query, limit = DEFAULT_LIMITS.players, source = "wtt") => {
    const q = String(query || "").trim();
    if (!q) return [];
    const folded = q.normalize("NFKC").toLocaleLowerCase();
    const exactKeys = identityNameKeys(q);
    const sources = eventSourceFilter(source);
    const exactClause = `p.name_key IN (${placeholders(exactKeys)})`;
    const rows = db.prepare(`SELECT p.name, p.name_key, COUNT(DISTINCT p.event_key) AS events FROM participants p JOIN events e USING(event_key) WHERE e.source IN (${sources.map(() => "?").join(",")}) AND (${exactClause} OR p.name_search LIKE ? OR p.name LIKE ?) GROUP BY p.name_key, p.name ORDER BY CASE WHEN ${exactClause} THEN 0 ELSE 1 END, events DESC, p.name LIMIT ?`)
      .all(...sources, ...exactKeys, `%${nameWords(q).join(" ")}%`, `%${folded}%`, ...exactKeys, Math.max(1, Math.min(100, Number(limit) || DEFAULT_LIMITS.players)));
    const grouped = new Map();
    for (const row of rows) {
      const identity = playerIdentityKey(row.name);
      const value = grouped.get(identity) || { name: row.name, names: [], events: 0 };
      if (!value.names.includes(row.name)) value.names.push(row.name);
      value.events = Math.max(value.events, row.events);
      grouped.set(identity, value);
    }
    const candidates = [...grouped.values()];
    for (const [name, japanese] of Object.entries(translations.players || {})) {
      if (String(japanese).normalize("NFKC").toLocaleLowerCase().includes(folded)) {
        const identity = playerIdentityKey(name);
        const keys = identityNameKeys(name);
        if (!grouped.has(identity) && db.prepare(`SELECT 1 FROM participants p JOIN events e USING(event_key) WHERE p.name_key IN (${placeholders(keys)}) AND e.source IN (${sources.map(() => "?").join(",")}) LIMIT 1`).get(...keys, ...sources)) {
          grouped.set(identity, { name, names: [name], events: 0 });
          candidates.push(grouped.get(identity));
        }
      }
    }
    return candidates.slice(0, Math.max(1, Math.min(100, Number(limit) || DEFAULT_LIMITS.players))).map(item => ({...item, translatedName: translatedNames.get(nameKey(item.name)) || ""}));
  };
  function resolvePlayer(query, source) {
    const sources = eventSourceFilter(source);
    const indexedNames = keys => db.prepare(`SELECT DISTINCT p.name FROM participants p JOIN events e USING(event_key) WHERE p.name_key IN (${placeholders(keys)}) AND e.source IN (${sources.map(() => "?").join(",")}) ORDER BY p.name`).all(...keys, ...sources);
    const key = nameKey(query);
    const direct = indexedNames(identityNameKeys(query));
    if (direct.length) return {name: direct.find(item => nameKey(item.name) === key)?.name || direct[0].name};
    const translated = new Map();
    for (const [name, label] of Object.entries(translations.players || {})) {
      if (nameKey(label) !== key) continue;
      for (const alias of getNameTranslationCandidates(name)) {
        const found = indexedNames(identityNameKeys(alias));
        if (found.length) for (const item of found) translated.set(playerIdentityKey(item.name), item.name);
      }
    }
    if (translated.size === 1) return {name: [...translated.values()][0]};
    if (translated.size > 1) return {candidates: [...translated.values()]};
    const candidates = searchPlayers(query, 100, source);
    return candidates.length ? resolveCandidate(query, candidates, translations.players) : {name: query};
  }
  const searchEvents = (query, limit = DEFAULT_LIMITS.events) => {
    const q = String(query || "").trim().toLocaleLowerCase();
    const rows = q
      ? db.prepare("SELECT source, event_id AS event, event_name AS eventName, event_url AS eventUrl, date_label AS dateLabel, start_date AS startDate, end_date AS endDate, raw_available AS rawAvailable FROM events WHERE lower(event_name) LIKE ? OR lower(event_id) LIKE ? ORDER BY COALESCE(start_date, '') DESC, event_name LIMIT ?").all(`%${q}%`, `%${q}%`, Math.max(1, Math.min(500, Number(limit) || DEFAULT_LIMITS.events)))
      : [];
    return rows;
  };
  function query(options = {}) {
    const opts = { ...options };
    const warnings = [];
    const active = [opts.player, opts.opponent, opts.event, opts.from, opts.to, opts.discipline, opts.category].some(Boolean);
    if (!active) throw new Error("Specify at least one of player, opponent, event, from, to, discipline, or category.");
    for (const field of ["from", "to"]) {
      const value = String(opts[field] || "");
      if (opts[field] && (!/^\d{4}-\d{2}-\d{2}$/.test(value) || normalizeDate(value) !== value)) throw new Error(`${field} must be a valid ISO date (YYYY-MM-DD).`);
    }
    if (opts.from && opts.to && opts.from > opts.to) throw new Error("from must be on or before to.");
    const sources = eventSourceFilter(opts.source);
    let playerKeys = null;
    let opponentKey = null;
    let ambiguity = null;
    if (opts.player) {
      const resolved = resolvePlayer(opts.player, opts.source);
      if (resolved.name) playerKeys = [resolved.name];
      else {
        ambiguity = resolved.candidates.slice(0, 20);
        warnings.push(`Ambiguous player query "${opts.player}"; choose one exact candidate from meta.candidates.`);
      }
    }
    if (opts.opponent) {
      const resolved = resolvePlayer(opts.opponent, opts.source);
      if (resolved.name) opponentKey = resolved.name;
      else {
        ambiguity = resolved.candidates.slice(0, 20);
        warnings.push(`Ambiguous opponent query "${opts.opponent}"; choose one exact candidate from meta.candidates.`);
      }
    }
    if (ambiguity) return { output: "", events: [], totalMatches: 0, warnings, meta: { ambiguous: true, candidates: ambiguity, slimOnlyEventIds: [] } };

    const eventMatches = opts.event ? searchEvents(opts.event, 500) : [];
    let selectedEventKeys = eventMatches.length ? eventMatches.map(row => `${row.source}:${row.event}`) : null;
    if (opts.event) {
      const idRows = db.prepare("SELECT source, event_id AS event FROM events WHERE event_id = ?").all(String(opts.event));
      if (idRows.length) selectedEventKeys = idRows.map(row => `${row.source}:${row.event}`);
      selectedEventKeys = selectedEventKeys?.filter(key => sources.includes(key.split(":")[0]));
      if (!selectedEventKeys?.length) return {output: "", events: [], totalMatches: 0, warnings: ["指定の大会は同期済みデータにありません。数字IDとTTE付きIDは別大会です。"], meta: {eventMissing: true, coverageIncomplete: true, candidates: [], slimOnlyEventIds: [], missingDetailEventIds: []}};
    }
    const clauses = [];
    const params = [];
    clauses.push(`e.source IN (${sources.map(() => "?").join(",")})`);
    params.push(...sources);
    if (selectedEventKeys) {
      clauses.push(`m.event_key IN (${selectedEventKeys.map(() => "?").join(",")})`);
      params.push(...selectedEventKeys);
    } else if (opts.event) {
      clauses.push("(lower(e.event_name) LIKE ? OR lower(e.event_id) LIKE ?)");
      params.push(`%${String(opts.event).toLowerCase()}%`, `%${String(opts.event).toLowerCase()}%`);
    }
    if (playerKeys) {
      const keys = identityNameKeys(playerKeys[0]);
      clauses.push(`m.match_id IN (SELECT match_id FROM participants WHERE name_key IN (${placeholders(keys)}))`);
      params.push(...keys);
    }
    if (opts.opponent) {
      const keys = identityNameKeys(opponentKey);
      clauses.push(`m.match_id IN (SELECT match_id FROM participants WHERE name_key IN (${placeholders(keys)}))`);
      params.push(...keys);
    }
    if (opts.discipline) {
      clauses.push(opts.player && opts.discipline !== "teams" ? "(lower(m.discipline) = ? OR m.match_type = 'team')" : "lower(m.discipline) = ?");
      params.push(String(opts.discipline).toLowerCase());
    }
    if (opts.category) { clauses.push("lower(m.category) LIKE ?"); params.push(`%${String(opts.category).toLowerCase()}%`); }
    const searchableDate = "CASE WHEN e.date_explicit = 1 THEN COALESCE(m.match_date, e.start_date) ELSE m.match_date END";
    let undatedCandidates = 0;
    if (opts.from || opts.to) {
      undatedCandidates = db.prepare(`SELECT COUNT(*) AS count FROM matches m JOIN events e USING(event_key) WHERE ${clauses.join(" AND ")} AND ${searchableDate} IS NULL`).get(...params).count;
      if (undatedCandidates) warnings.push(`日付を特定できない候補${undatedCandidates}件を期間指定から除外しました。大会IDでの検索では確認できます。`);
    }
    if (opts.from) { clauses.push(`${searchableDate} >= ?`); params.push(opts.from); }
    if (opts.to) { clauses.push(`${searchableDate} <= ?`); params.push(opts.to); }
    if (opts.from || opts.to) clauses.push(`${searchableDate} IS NOT NULL`);
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    const sort = !opts.event || opts.player || opts.opponent
      ? "COALESCE(m.match_date, e.start_date, '') DESC, m.match_id"
      : "m.event_key, m.position";
    let selected = db.prepare(`SELECT m.match_id, m.event_key, m.json, m.match_date, m.discipline, m.category, e.source, e.event_id, e.event_name, e.event_url, e.date_label, e.start_date, e.end_date, e.raw_available FROM matches m JOIN events e USING(event_key) ${where} ORDER BY ${sort}`).all(...params);
    if (opts.player) {
      const leftKey = playerKeys[0];
      selected = selected.flatMap(row => {
        const match = JSON.parse(row.json);
        if (match.matchType === "team" && opts.discipline !== "teams") {
          return individualTeamMatches(match, leftKey, opponentKey)
            .filter(single => !opts.discipline || single.discipline === opts.discipline)
            .map((single, index) => ({ ...row, match_id: `${row.match_id}:${index}`, json: JSON.stringify(single) }));
        }
        return !opponentKey || sameOpposingSingles(match, leftKey, opponentKey) ? [row] : [];
      });
    }
    const totalMatches = selected.length;
    const limit = Math.max(1, Math.min(10000, Number(opts.limit) || DEFAULT_LIMITS.matches));
    selected = selected.slice(0, limit);
    const grouped = new Map();
    for (const row of selected) {
      if (!grouped.has(row.event_key)) grouped.set(row.event_key, { row, matches: [] });
      grouped.get(row.event_key).matches.push(JSON.parse(row.json));
    }
    const careerSort = Boolean(opts.player || opts.opponent);
    const events = [...grouped.values()].map(({ row, matches }) => {
      if (careerSort) matches.sort((a, b) => roundRank(b.roundKey) - roundRank(a.roundKey) || Number(b.matchNumber || 0) - Number(a.matchNumber || 0));
      const allMatches = db.prepare("SELECT json FROM matches WHERE event_key = ? ORDER BY position").all(row.event_key).map(item => JSON.parse(item.json));
      const contexts = new Map();
      const contextFor = match => {
        if (!contexts.has(match.categoryName)) contexts.set(match.categoryName, buildJaRoundContext(allMatches.filter(item => item.categoryName === match.categoryName)));
        return contexts.get(match.categoryName);
      };
      const categories = new Map();
      for (const match of matches) {
        if (!categories.has(match.categoryName)) categories.set(match.categoryName, []);
        categories.get(match.categoryName).push(match);
      }
      const output = careerSort
        ? matches.map(match => formatJapanese([match], translations, rules, contextFor(match), {roundContextMatches: allMatches})).join("\n")
        : [...categories.values()].map(items => formatJapanese(items, translations, rules, contextFor(items[0]), {roundContextMatches: allMatches})).join("\n\n");
      return { event: row.event_id, source: row.source, eventName: row.event_name, eventUrl: row.event_url, dateLabel: row.date_label, matches, output };
    });
    const scopeKeys = selectedEventKeys || [];
    const gapRows = db.prepare(`SELECT event_key, event_id AS event, source, raw_available AS rawAvailable, raw_match_count AS rawMatches, slim_match_count AS slimMatches FROM events WHERE source IN (${sources.map(() => "?").join(",")}) AND slim_available = 1 AND slim_match_count > raw_match_count${scopeKeys.length ? ` AND event_key IN (${scopeKeys.map(() => "?").join(",")})` : ""}`).all(...sources, ...scopeKeys);
    let relevantGaps = gapRows;
    if (opts.player) {
      const keys = identityNameKeys(playerKeys[0]);
      relevantGaps = relevantGaps.filter(gap => db.prepare(`SELECT 1 FROM participants WHERE event_key = ? AND name_key IN (${placeholders(keys)}) LIMIT 1`).get(gap.event_key, ...keys));
    }
    const missingIds = [...new Set(relevantGaps.filter(gap => !gap.rawAvailable).map(item => item.event))];
    const incompleteEvents = relevantGaps.map(item => ({ event: item.event, source: item.source, rawMatches: item.rawMatches, slimMatches: item.slimMatches, missingMatches: item.slimMatches - item.rawMatches }));
    if (missingIds.length) warnings.push(`原本が未保存または試合詳細がないため結果を表示できない大会ID: ${missingIds.join(", ")}。Slimデータは検索候補の確認にのみ使用します。`);
    if (incompleteEvents.some(item => item.rawMatches > 0)) warnings.push(`原本の収録件数がSlimより少ない大会があります: ${incompleteEvents.filter(item => item.rawMatches > 0).map(item => `${item.event} (原本${item.rawMatches}件 / Slim${item.slimMatches}件)`).join(", ")}。不足分のスコアは補完していません。`);
    const allDetailGaps = db.prepare(`SELECT event_key, event_id AS event, missing_detail_count AS count FROM events WHERE missing_detail_count > 0 AND source IN (${sources.map(() => "?").join(",")})${scopeKeys.length ? ` AND event_key IN (${scopeKeys.map(() => "?").join(",")})` : ""}`).all(...sources, ...scopeKeys);
    let detailGaps = allDetailGaps;
    if (opts.player) {
      const keys = identityNameKeys(playerKeys[0]);
      detailGaps = allDetailGaps.filter(gap => db.prepare(`SELECT 1 FROM participants WHERE event_key = ? AND name_key IN (${placeholders(keys)}) LIMIT 1`).get(gap.event_key, ...keys));
    }
    if (detailGaps.length) warnings.push(`試合本体が未保存の記録を含む大会: ${detailGaps.map(item => `${item.event} (${item.count}件)`).join(", ")}。当該部分は出力されません。`);
    if (opts.player && allDetailGaps.length > detailGaps.length) warnings.push(`保存データ全体で${allDetailGaps.length}大会に試合詳細の欠落があり、出場有無を確認できない大会も含まれます。`);
    const output = events.map(event => [event.eventName, event.dateLabel, event.output].filter(Boolean).join("\n")).join("\n\n");
    return { output, events, totalMatches, warnings, meta: { truncated: totalMatches > selected.length, coverageIncomplete: warnings.length > 0, undatedCandidates, candidates: [], slimOnlyEventIds: missingIds, missingDetailEventIds: detailGaps.map(item => item.event), incompleteEvents } };
  }
  return { status, searchPlayers, searchEvents, query, close };
}

module.exports = { buildLocalIndex, createLocalSearch };
