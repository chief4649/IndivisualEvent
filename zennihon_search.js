"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { normalizeZennihonEventId } = require("./zennihon_live_results");

const ZENNIHON_INDEX_FILE = "player-records-index/zennihon-singles.sqlite";
const VERSION = 1;
const CATEGORIES = new Map([
  ["MS", "男子シングルス"], ["WS", "女子シングルス"],
  ["JB", "ジュニア男子"], ["JG", "ジュニア女子"],
]);
const hash = (value) => createHash("sha256").update(value).digest("hex");
const identityText = (value) => String(value || "").normalize("NFC").replace(/\s+/gu, "");
const searchText = (value) => identityText(String(value || "").normalize("NFKC")).toLowerCase();
const editionId = (filename) => {
  const event = filename.match(/^(.+)\.json$/)?.[1] || "";
  return normalizeZennihonEventId(event) === event ? event : "";
};

async function listInputs(archiveDir, cacheDir, bundledArchiveDir) {
  const inputs = new Map();
  const directories = [[archiveDir, "archive"], [bundledArchiveDir, "bundled"], [cacheDir, "live"]];
  for (const [dir, origin] of directories) {
    if (!dir || (origin === "bundled" && dir === archiveDir)) continue;
    const live = origin === "live";
    const files = await fs.promises.readdir(dir, { withFileTypes: true }).catch((error) => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    for (const entry of files) {
      const { name } = entry;
      if (!entry.isFile() || (live && !name.startsWith("zennihon-live-"))) continue;
      const event = editionId(live ? name.slice("zennihon-live-".length) : name);
      if (!event || inputs.has(event)) continue;
      const file = path.join(dir, name);
      const { mtimeMs, size } = await fs.promises.stat(file);
      inputs.set(event, { event, origin, file, mtime: Math.trunc(mtimeMs), size });
    }
  }
  return [...inputs.values()].sort((a, b) => b.event.localeCompare(a.event));
}

// The archive worker preserves integer-millisecond mtimes across disks.
function inputRevision(inputs) {
  const entries = inputs.map(({ event, origin, mtime, size }) => [event, origin, origin === "bundled" ? null : mtime, size]);
  return hash(JSON.stringify([process.env.RENDER_GIT_COMMIT || "", entries]));
}

async function getZennihonInputRevision(archiveDir, cacheDir, bundledArchiveDir) {
  return inputRevision(await listInputs(archiveDir, cacheDir, bundledArchiveDir));
}

function roundRank(key) {
  const fixed = { final: 1000, semifinal: 999, quarterfinal: 998 };
  return fixed[key] || Number(/^knockout_round_(\d+)$/.exec(key)?.[1] || 0);
}

function playerEntry(competitor, match, event, side) {
  const name = String(competitor?.name || "").trim();
  if (!name || competitor.participantDetailMissing === true) return null;
  const org = String(competitor.org || "").trim();
  const entrant = String(competitor.id || "");
  return {
    org, name, entrant,
    key: JSON.stringify([match.gender, identityText(name), identityText(org)]),
    drawKey: JSON.stringify([event, match.categoryName, entrant || `${match.documentCode}:${side}`]),
  };
}

async function buildZennihonSearchIndex({ archiveDir, cacheDir, bundledArchiveDir, output, translationsPath, rulesPath }) {
  const { DatabaseSync } = require("node:sqlite");
  const {
    buildJaRoundContext, formatJaIndividualMatchLine, getWinnerIndexForMatch,
    readRules, readTranslations, translateRoundJaForMatch,
  } = require("./extract_individual_matches");
  const translations = readTranslations(translationsPath);
  const rules = readRules(rulesPath);
  const inputs = await listInputs(archiveDir, cacheDir, bundledArchiveDir);
  const revision = inputRevision(inputs);
  const rows = [];
  const conflicted = new Set();
  const eventIds = new Set();

  for (const { event, origin, file } of inputs) {
    const live = origin === "live";
    const data = JSON.parse(await fs.promises.readFile(file, "utf8"));
    const list = live ? data.matches : data;
    if (!Array.isArray(list)) throw new Error(`Invalid All Japan archive: ${event}`);
    const singles = list.filter((match) => match?.source === "zennihon" && match.discipline === "singles" && match.matchType === "individual");
    if (!singles.length && !live) throw new Error(`No singles in All Japan archive: ${event}`);
    const codes = new Set();
    const drawEntries = new Map();
    for (const [code, category] of CATEGORIES) {
      const matches = singles.filter((match) => match.documentCode?.startsWith(`${code}+`));
      const context = buildJaRoundContext(matches);
      matches.sort((a, b) => roundRank(b.roundKey) - roundRank(a.roundKey) || a.matchNumber - b.matchNumber);
      for (const match of matches) {
        if (codes.has(match.documentCode) || match.eventId !== event || match.competitors?.length !== 2) {
          throw new Error(`Invalid or duplicate All Japan match: ${event}/${match.documentCode}`);
        }
        codes.add(match.documentCode);
        const players = match.competitors.map((player, side) => playerEntry(player, match, event, side));
        for (const player of players) {
          if (!player?.entrant) continue;
          const prior = drawEntries.get(`${code}\0${player.key}`);
          if (prior && prior !== player.entrant) conflicted.add(player.key);
          drawEntries.set(`${code}\0${player.key}`, player.entrant);
        }
        const winner = getWinnerIndexForMatch(match);
        rows.push({
          event, code: match.documentCode, category, players, winner,
          round: translateRoundJaForMatch(match, translations, rules, context),
          line: formatJaIndividualMatchLine(match, translations, { omitSetCounts: true }),
        });
        eventIds.add(event);
      }
    }
    if (codes.size !== singles.length) throw new Error(`Unrecognized All Japan singles category: ${event}`);
  }
  if (!rows.length) throw new Error("No All Japan singles to index");

  const people = new Map();
  for (const row of rows) {
    row.ids = row.players.map((player) => {
      if (!player) return null;
      // Draw IDs are local to one category and edition, not career IDs.
      const separate = !player.org || conflicted.has(player.key);
      const key = separate ? `${player.key}\0${player.drawKey}` : player.key;
      const id = hash(key).slice(0, 32);
      if (!people.has(id)) people.set(id, {
        ...player, years: new Set(),
        entryLabel: separate ? `${row.category} ${player.entrant ? `選手番号${player.entrant}` : row.code}` : "",
      });
      people.get(id).years.add(row.event);
      return id;
    });
  }

  await fs.promises.mkdir(path.dirname(output), { recursive: true });
  const temp = `${output}.${process.pid}.tmp`;
  try {
    const db = new DatabaseSync(temp);
    try {
      db.exec(`PRAGMA user_version = ${VERSION};
        CREATE TABLE coverage (json TEXT NOT NULL);
        CREATE TABLE players (id TEXT PRIMARY KEY, name TEXT, search_name TEXT, org TEXT, years TEXT, latest TEXT, entry_label TEXT);
        CREATE TABLE matches (id INTEGER PRIMARY KEY, event TEXT, code TEXT, category TEXT, round TEXT, line TEXT, winner TEXT, pair_a TEXT, pair_b TEXT);
        CREATE INDEX match_pair ON matches(pair_a, pair_b, id);
        CREATE TABLE entries (player_id TEXT, match_id INTEGER, PRIMARY KEY(player_id, match_id)) WITHOUT ROWID;
        BEGIN`);
      const insertPlayer = db.prepare("INSERT INTO players VALUES (?, ?, ?, ?, ?, ?, ?)");
      const insertMatch = db.prepare("INSERT INTO matches VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)");
      const insertEntry = db.prepare("INSERT INTO entries VALUES (?, ?)");
      for (const [id, { name, org, years, entryLabel }] of people) {
        insertPlayer.run(id, name, searchText(name), org, JSON.stringify([...years]), [...years][0], entryLabel);
      }
      rows.forEach(({ event, code, category, round, line, winner, ids }, index) => {
        const pair = ids.every(Boolean) && ids[0] !== ids[1] ? [...ids].sort() : [null, null];
        insertMatch.run(index + 1, event, code, category, round, line, ids[winner] || null, ...pair);
        for (const id of new Set(ids.filter(Boolean))) insertEntry.run(id, index + 1);
      });
      db.prepare("INSERT INTO coverage VALUES (?)").run(JSON.stringify({ revision, years: [...eventIds], matchCount: rows.length }));
      db.exec("COMMIT");
      if (db.prepare("PRAGMA quick_check").get().quick_check !== "ok") throw new Error("Invalid All Japan search index");
    } finally {
      db.close();
    }
    if (revision !== await getZennihonInputRevision(archiveDir, cacheDir, bundledArchiveDir)) throw new Error("All Japan inputs changed during indexing");
    await fs.promises.rename(temp, output);
  } finally {
    await fs.promises.rm(temp, { force: true });
  }
  return { matchCount: rows.length, playerCount: people.size, years: [...eventIds] };
}

function publicPlayer(row) {
  return {
    playerId: row.id, name: row.name, org: row.org, years: JSON.parse(row.years),
    ...(row.entry_label ? { entryLabel: row.entry_label } : {}),
  };
}

function groupMatches(rows, eventLimit, matchLimit) {
  const events = new Map();
  let count = 0;
  for (const row of rows) {
    if (count >= matchLimit) break;
    let event = events.get(row.event);
    if (!event) {
      if (events.size >= eventLimit) break;
      event = {
        source: "zennihon", event: row.event, eventName: `全日本卓球選手権大会（${row.event}年度）`,
        eventUrl: `https://www.japantabletennis.com/AJ/result${encodeURIComponent(row.event)}/`,
        matchGroups: [],
      };
      events.set(row.event, event);
    }
    let group = event.matchGroups.at(-1);
    if (group?.categoryName !== row.category) {
      group = { categoryName: row.category, matches: [] };
      event.matchGroups.push(group);
    }
    group.matches.push({ documentCode: row.code, roundLabel: row.round, line: row.line });
    count++;
  }
  return { events: [...events.values()], meta: { returnedMatches: count, truncated: count < rows.length } };
}

function createZennihonSearch(...paths) {
  let current;
  function open() {
    for (const file of new Set(paths)) {
      const stat = fs.statSync(file, { throwIfNoEntry: false });
      if (!stat?.isFile()) continue;
      const stamp = `${file}:${stat.ino}:${stat.size}:${stat.mtimeMs}`;
      if (current?.stamp === stamp) return current;
      let db;
      try {
        const { DatabaseSync } = require("node:sqlite");
        db = new DatabaseSync(file, { readOnly: true });
        if (db.prepare("PRAGMA user_version").get().user_version !== VERSION) throw new Error("Unsupported index version");
        const coverage = JSON.parse(db.prepare("SELECT json FROM coverage").get().json);
        if (!coverage.years?.length || !(coverage.matchCount > 0)) throw new Error("Empty All Japan search index");
        const next = {
          db, stamp, coverage,
          candidates: db.prepare(`SELECT id, name, org, years, entry_label FROM players WHERE instr(search_name, ?) > 0
            ORDER BY instr(search_name, ?), length(search_name), latest DESC, name, org, id LIMIT ?`),
          player: db.prepare("SELECT id, name, org, years, entry_label FROM players WHERE id = ?"),
          records: db.prepare("SELECT m.* FROM entries e JOIN matches m ON m.id = e.match_id WHERE e.player_id = ? ORDER BY e.match_id"),
          headToHead: db.prepare("SELECT * FROM matches WHERE pair_a = ? AND pair_b = ? AND winner IS NOT NULL ORDER BY id"),
        };
        current?.db.close();
        current = next;
        return current;
      } catch {
        db?.close();
      }
    }
    return null;
  }

  function query(kind, params) {
    const index = open();
    if (!index) return { status: 503, payload: { error: "全日本の検索索引を準備中です。" } };
    const limit = (key, fallback, maximum) => Math.min(maximum, Math.max(1, Math.trunc(Number(params.get(key))) || fallback));
    const { revision, ...coverage } = index.coverage;
    if (kind === "search") {
      const q = searchText(params.get("q"));
      const results = q && q.length <= 100 ? index.candidates.all(q, q, limit("limit", 20, 100)).map(publicPlayer) : [];
      return { status: 200, payload: { source: "zennihon", results, coverage } };
    }
    const getPlayer = (param) => {
      const id = params.get(param) || "";
      return /^[a-f0-9]{32}$/.test(id) ? index.player.get(id) : null;
    };
    const eventLimit = limit("eventLimit", 80, 200);
    const matchLimit = limit("matchLimit", 500, 2000);
    if (kind === "records") {
      const player = getPlayer("playerId");
      if (player) return { status: 200, payload: {
        ...publicPlayer(player), coverage, ...groupMatches(index.records.all(player.id), eventLimit, matchLimit),
      } };
    } else if (kind === "head-to-head") {
      const a = getPlayer("playerAId");
      const b = getPlayer("playerBId");
      if (a && b && a.id !== b.id) {
        const rows = index.headToHead.all(...[a.id, b.id].sort());
        const playerAWins = rows.filter((row) => row.winner === a.id).length;
        return { status: 200, payload: {
          playerA: publicPlayer(a), playerB: publicPlayer(b), coverage,
          summary: { playerAWins, playerBWins: rows.length - playerAWins, totalMatches: rows.length },
          ...groupMatches(rows, eventLimit, matchLimit),
        } };
      }
    }
    return { status: 400, payload: { error: "全日本の選手候補から選び直してください。" } };
  }

  return { query, getRevision: () => open()?.coverage.revision, close: () => { current?.db.close(); current = null; } };
}

if (require.main === module) {
  const root = path.resolve(process.env.DATA_DIR || __dirname);
  buildZennihonSearchIndex({
    archiveDir: path.join(root, "zennihon-records"), cacheDir: path.join(root, ".cache"),
    bundledArchiveDir: path.join(__dirname, "zennihon-records"),
    output: path.join(root, ZENNIHON_INDEX_FILE),
    translationsPath: path.join(root, "translations.ja.json"), rulesPath: path.join(root, "rules.json"),
  }).then((result) => console.log("[zennihon-search]", JSON.stringify(result))).catch((error) => {
    console.error("[zennihon-search]", error.message);
    process.exitCode = 1;
  });
}

module.exports = { buildZennihonSearchIndex, createZennihonSearch, getZennihonInputRevision, ZENNIHON_INDEX_FILE };
