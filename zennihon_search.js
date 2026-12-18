"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { normalizeZennihonEventId } = require("./zennihon_live_results");
const { halfwidthAffiliation } = require("./affiliation_display");
const reviewedLinks = require("./zennihon_identity_links.json");

const ZENNIHON_INDEX_FILE = "player-records-index/zennihon-singles.sqlite";
const VERSION = 6;
const MAX_CAREER_GAP_YEARS = 2;
const CATEGORIES = new Map([
  ["MS", "男子シングルス"], ["WS", "女子シングルス"],
  ["JB", "ジュニア男子"], ["JG", "ジュニア女子"],
]);
const hash = (value) => createHash("sha256").update(value).digest("hex");
const identityText = (value) => String(value || "").normalize("NFC").replace(/\s+/gu, "");
const nameIdentity = (gender, name) => JSON.stringify([gender, identityText(name)]);
const searchText = (value) => identityText(String(value || "").normalize("NFKC")).toLowerCase();
const variantNames = new Set(reviewedLinks.variants.flatMap(([gender, ...anchors]) =>
  anchors.map(([, name]) => nameIdentity(gender, name))));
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
  return hash(JSON.stringify([VERSION, process.env.RENDER_GIT_COMMIT || "", entries]));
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
  const org = String(competitor.players?.[0]?.org || competitor.org || "").trim();
  const entrant = String(competitor.id || "");
  return {
    org, name, entrant,
    nameKey: nameIdentity(match.gender, name),
    orgKey: identityText(org),
    drawKey: JSON.stringify([event, match.categoryName, entrant || `${match.documentCode}:${side}`]),
  };
}

function playerAffiliationKey(player) {
  return `${player.nameKey}\0${player.orgKey}`;
}

function careerGroup(player, conflictedNames) {
  return conflictedNames.has(player.nameKey) ? playerAffiliationKey(player) : player.nameKey;
}

function buildCareerPeriods(rows, conflictedNames) {
  const names = new Map();
  for (const { event, players } of rows) {
    const year = Number(event.slice(0, 4));
    for (const player of players) {
      if (!player?.orgKey) continue;
      const group = careerGroup(player, conflictedNames);
      if (!names.has(group)) names.set(group, { years: new Map(), canBridgeGaps: !conflictedNames.has(player.nameKey) });
      const { years } = names.get(group);
      if (!years.has(year)) years.set(year, new Set());
      years.get(year).add(player.orgKey);
    }
  }

  const careers = new Map();
  for (const [group, { years, canBridgeGaps }] of names) {
    const parent = new Map([...years.keys()].map((year) => [year, year]));
    const root = (year) => {
      while (parent.get(year) !== year) year = parent.get(year);
      return year;
    };
    const join = (a, b) => {
      const left = root(a);
      const right = root(b);
      parent.set(Math.max(left, right), Math.min(left, right));
    };
    const ordered = [...years.keys()].sort((a, b) => a - b);
    const byOrg = new Map();
    let previous = -Infinity;
    // No career IDs in the archives. Use continuity or a recurring affiliation,
    // and don't join distant, unrelated affiliation histories by name alone.
    for (const year of ordered) {
      if (year - previous <= MAX_CAREER_GAP_YEARS) join(year, previous);
      if (canBridgeGaps) {
        for (const org of years.get(year)) {
          if (byOrg.has(org)) join(year, byOrg.get(org));
          byOrg.set(org, year);
        }
      }
      previous = year;
    }
    careers.set(group, new Map(ordered.map((year) => [year, root(year)])));
  }
  return careers;
}

function resolveReviewedLinks(rows) {
  const anchorKey = (nameKey, year, orgKey) => JSON.stringify([nameKey, year, orgKey]);
  // The tuples are ordered oldest first, so the existing oldest career ID is retained.
  const specs = [false, true].flatMap((variant) => reviewedLinks[variant ? "variants" : "careers"]
    .map(([gender, ...anchors]) => ({
      variant, keys: anchors.map(([year, name, org]) => anchorKey(nameIdentity(gender, name), year, identityText(org))),
    })));
  const anchors = new Map(specs.flatMap(({ keys }) => keys.map((key) => [key, new Set()])));
  for (const { event, players, ids } of rows) {
    const year = Number(event.slice(0, 4));
    players.forEach((player, side) => {
      if (player?.orgKey) anchors.get(anchorKey(player.nameKey, year, player.orgKey))?.add(ids[side]);
    });
  }

  const groups = [];
  const groupById = new Map();
  for (const { variant, keys } of specs) {
    const hits = keys.map((key) => anchors.get(key));
    if (hits.some((matches) => matches.size !== 1)) continue;
    const ids = [...new Set(hits.map((matches) => matches.values().next().value))];
    if (ids.length < 2) continue;
    const group = { ids, variant, draws: new Map(), conflicted: false };
    groups.push(group);
    for (const id of ids) {
      const previous = groupById.get(id);
      if (previous) previous.conflicted = group.conflicted = true;
      else groupById.set(id, group);
    }
  }
  // Later data can expose two distinct entrants despite matching an approved anchor.
  for (const { event, category, players, ids } of rows) {
    const draw = `${event}\0${category}`;
    for (const [side, id] of ids.entries()) {
      const group = groupById.get(id);
      if (!group || group.conflicted) continue;
      const entrant = players[side].entrant;
      const previous = group.draws.get(draw);
      if (!previous) group.draws.set(draw, { id, entrant });
      else if (previous.id !== id && (!entrant || previous.entrant !== entrant || groupById.get(ids[1 - side]) === group)) {
        group.conflicted = true;
      }
    }
  }
  const links = new Map();
  const normalized = new Set();
  for (const { ids: [canonicalId, ...otherIds], variant, conflicted } of groups) {
    if (conflicted) continue;
    for (const id of otherIds) links.set(id, canonicalId);
    if (variant) normalized.add(canonicalId);
  }
  return { links, normalized };
}

function withReviewedNames(match, names) {
  if (!names.some(Boolean)) return match;
  return {
    ...match,
    competitors: match.competitors.map((competitor, side) => {
      const name = names[side];
      if (!name) return competitor;
      const players = competitor.players?.length === 1 ? [{ ...competitor.players[0], name }] : competitor.players;
      return { ...competitor, name, players };
    }),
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
  const conflictedNames = new Set();
  const conflictedAffiliations = new Set();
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
    const drawOrgEntries = new Map();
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
        if (players[0] && players[1] && players[0].nameKey === players[1].nameKey) {
          conflictedNames.add(players[0].nameKey);
          if (players[0].orgKey === players[1].orgKey) conflictedAffiliations.add(playerAffiliationKey(players[0]));
        }
        for (const player of players) {
          if (!player?.entrant) continue;
          const drawName = `${code}\0${player.nameKey}`;
          const affiliation = playerAffiliationKey(player);
          const drawOrg = `${code}\0${affiliation}`;
          if (drawEntries.has(drawName) && drawEntries.get(drawName) !== player.entrant) conflictedNames.add(player.nameKey);
          if (drawOrgEntries.has(drawOrg) && drawOrgEntries.get(drawOrg) !== player.entrant) conflictedAffiliations.add(affiliation);
          drawEntries.set(drawName, player.entrant);
          drawOrgEntries.set(drawOrg, player.entrant);
        }
        const winner = getWinnerIndexForMatch(match);
        const hasVariant = players.some((player) => variantNames.has(player?.nameKey));
        rows.push({
          event, code: match.documentCode, category, players, winner,
          round: translateRoundJaForMatch(match, translations, rules, context),
          ...(hasVariant ? { match } : { line: formatJaIndividualMatchLine(match, translations, { omitSetCounts: true }) }),
        });
        eventIds.add(event);
      }
    }
    if (codes.size !== singles.length) throw new Error(`Unrecognized All Japan singles category: ${event}`);
  }
  if (!rows.length) throw new Error("No All Japan singles to index");

  const careers = buildCareerPeriods(rows, conflictedNames);
  for (const row of rows) {
    row.ids = row.players.map((player) => {
      if (!player) return null;
      // Draw IDs are local to one category and edition, not career IDs.
      const affiliation = playerAffiliationKey(player);
      const separate = !player.orgKey || conflictedAffiliations.has(affiliation);
      const year = Number(row.event.slice(0, 4));
      const group = careerGroup(player, conflictedNames);
      const key = separate ? ["draw", affiliation, player.drawKey]
        : ["person", group, careers.get(group).get(year)];
      return hash(JSON.stringify(key)).slice(0, 32);
    });
  }
  const { links: linkedIdentities, normalized } = resolveReviewedLinks(rows);
  const people = new Map();
  const identitiesPerName = new Map();
  for (const row of rows) {
    row.ids = row.ids.map((originalId, side) => {
      if (!originalId) return null;
      const player = row.players[side];
      const id = linkedIdentities.get(originalId) || originalId;
      if (!people.has(id)) {
        const separate = !player.orgKey || conflictedAffiliations.has(playerAffiliationKey(player));
        people.set(id, {
          name: player.name, nameKey: player.nameKey, org: player.org, affiliations: new Map(), aliases: new Set(),
          entryLabel: separate ? `${row.category} ${player.entrant ? `選手番号${player.entrant}` : row.code}` : "",
        });
      }
      if (!identitiesPerName.has(player.nameKey)) identitiesPerName.set(player.nameKey, new Set());
      identitiesPerName.get(player.nameKey).add(id);
      const { nameKey, affiliations, aliases } = people.get(id);
      if (player.nameKey !== nameKey) aliases.add(searchText(player.name));
      if (!affiliations.has(row.event)) affiliations.set(row.event, new Set());
      if (player.org) affiliations.get(row.event).add(player.org);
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
        CREATE TABLE players (id TEXT PRIMARY KEY, name TEXT, search_name TEXT, org TEXT, affiliations TEXT, latest TEXT, entry_label TEXT);
        CREATE TABLE aliases (player_id TEXT, search_name TEXT, PRIMARY KEY(player_id, search_name)) WITHOUT ROWID;
        CREATE TABLE matches (id INTEGER PRIMARY KEY, event TEXT, code TEXT, category TEXT, round TEXT, line TEXT, winner TEXT, pair_a TEXT, pair_b TEXT);
        CREATE INDEX match_pair ON matches(pair_a, pair_b, id);
        CREATE TABLE entries (player_id TEXT, match_id INTEGER, PRIMARY KEY(player_id, match_id)) WITHOUT ROWID;
        BEGIN`);
      const insertPlayer = db.prepare("INSERT INTO players VALUES (?, ?, ?, ?, ?, ?, ?)");
      const insertAlias = db.prepare("INSERT INTO aliases VALUES (?, ?)");
      const insertMatch = db.prepare("INSERT INTO matches VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)");
      const insertEntry = db.prepare("INSERT INTO entries VALUES (?, ?)");
      for (const [id, { name, nameKey, org, affiliations, entryLabel, aliases }] of people) {
        const timeline = [...affiliations].map(([event, orgs]) => ({ event, orgs: [...orgs] }));
        const label = entryLabel || (identitiesPerName.get(nameKey).size > 1 ? "同名要確認" : "");
        insertPlayer.run(id, name, searchText(name), org, JSON.stringify(timeline), timeline[0].event, label);
        for (const alias of aliases) insertAlias.run(id, alias);
      }
      rows.forEach(({ event, code, category, round, line, match, winner, ids }, index) => {
        const pair = ids.every(Boolean) && ids[0] !== ids[1] ? [...ids].sort() : [null, null];
        const names = match && ids.map((id) => normalized.has(id) ? people.get(id).name : null);
        const displayLine = match
          ? formatJaIndividualMatchLine(withReviewedNames(match, names), translations, { omitSetCounts: true })
          : line;
        insertMatch.run(index + 1, event, code, category, round, displayLine, ids[winner] || null, ...pair);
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
  const affiliations = JSON.parse(row.affiliations).map(({ event, orgs }) => ({ event, orgs: orgs.map(halfwidthAffiliation) }));
  return {
    playerId: row.id, name: row.name, org: halfwidthAffiliation(row.org), years: affiliations.map(({ event }) => event), affiliations,
    ...(row.entry_label ? { entryLabel: row.entry_label } : {}),
  };
}

function groupMatches(rows, eventLimit, matchLimit, affiliations = []) {
  const events = new Map();
  const orgsByEvent = new Map(affiliations.map(({ event, orgs }) => [event, orgs]));
  let count = 0;
  for (const row of rows) {
    if (count >= matchLimit) break;
    let event = events.get(row.event);
    if (!event) {
      if (events.size >= eventLimit) break;
      event = {
        source: "zennihon", event: row.event, eventName: `全日本卓球選手権大会（${row.event}年度）`,
        eventUrl: `https://www.japantabletennis.com/AJ/result${encodeURIComponent(row.event)}/`,
        ...(orgsByEvent.has(row.event) ? { playerOrgs: orgsByEvent.get(row.event) } : {}),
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
          aliasNames: db.prepare("SELECT DISTINCT search_name FROM aliases").all().map((row) => row.search_name),
          candidates: db.prepare(`SELECT id, name, org, affiliations, entry_label FROM players WHERE instr(search_name, ?) > 0
            ORDER BY instr(search_name, ?), length(search_name), latest DESC, name, org, id LIMIT ?`),
          aliasCandidates: db.prepare(`WITH names AS (
            SELECT id, search_name FROM players WHERE instr(search_name, $q) > 0
            UNION ALL
            SELECT player_id, search_name FROM aliases WHERE instr(search_name, $q) > 0
          ), hits AS (
            SELECT id, instr(search_name, $q) AS position, length(search_name) AS size FROM names
          ), ranked AS (
            SELECT *, ROW_NUMBER() OVER (PARTITION BY id ORDER BY position, size) AS rank FROM hits
          )
          SELECT p.id, p.name, p.org, p.affiliations, p.entry_label
          FROM ranked r JOIN players p ON p.id = r.id WHERE r.rank = 1
          ORDER BY r.position, r.size, p.latest DESC, p.name, p.org, p.id LIMIT $max`),
          player: db.prepare("SELECT id, name, org, affiliations, entry_label FROM players WHERE id = ?"),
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
      const max = limit("limit", 20, 100);
      const rows = !q || q.length > 100 ? []
        : index.aliasNames.some((alias) => alias.includes(q)) ? index.aliasCandidates.all({ q, max })
        : index.candidates.all(q, q, max);
      const results = rows.map(publicPlayer);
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
      if (player) {
        const person = publicPlayer(player);
        return { status: 200, payload: {
          ...person, coverage, ...groupMatches(index.records.all(player.id), eventLimit, matchLimit, person.affiliations),
        } };
      }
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
