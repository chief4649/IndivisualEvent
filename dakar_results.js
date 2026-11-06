"use strict";

const BASE = "https://webresult.apps.dakar2026.org";
const EVENT_ID = "DAKAR2026";
const EVENT_URL = "https://www.olympics.com/en/dakar-2026/schedule-results#/en/Comp/DetailedScheduleByEvent?sportCode=TTE";

function text(html) {
  return String(html).replace(/<[^>]*>/g, " ").replace(/&#(x[\da-f]+|\d+);/gi,
    (_, n) => String.fromCodePoint(n[0].toLowerCase() === "x" ? parseInt(n.slice(1), 16) : Number(n)))
    .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&#39;|&apos;/g, "'")
    .replace(/&quot;/g, '"').replace(/\s+/g, " ").trim();
}

function parseSchedule(html) {
  const matches = new Map();
  for (const link of html.matchAll(/<a\b([^>]*href="\/hide\/en\/Info\/ResultList\/([^"?]+)"[^>]*)>([\s\S]*?)<\/a>/g)) {
    const label = text(link[1].match(/aria-label="([^"]+)"/)?.[1] || "").replace(/^Result list /, "");
    if (!/Finished/.test(text(link[3]))) continue;
    const timestamp = link[3].match(/data-time-ticks="(\d+)"/)?.[1];
    if (!timestamp || !label) throw new Error(`Dakar schedule metadata missing: ${link[2]}`);
    matches.set(link[2], { code: link[2], label, date: new Date(Number(timestamp)).toISOString() });
  }
  if (!matches.size) throw new Error("Dakar schedule has no completed matches");
  return [...matches.values()];
}

function parseResult(html, entry) {
  // Only participant rows contain athleteName; nested mobile detail rows are ignored.
  const sides = [];
  for (const row of html.split(/<tr\b/i).slice(1)) {
    const cells = [...row.split(/<tr\b/i)[0].matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/gi)].map(m => m[1]);
    const nameIndex = cells.findIndex(c => /class="athleteLink/.test(c));
    if (nameIndex < 0) continue;
    const org = cells[nameIndex - 1]?.match(/CountryInfo\/([A-Z]{3})/)?.[1];
    const names = [...cells[nameIndex].matchAll(/<span class="sortValue">([^<]+)<\/span>/g)].map(m => text(m[1]));
    const scores = cells.slice(nameIndex + 1).map(text).filter(Boolean);
    if (!org || !names.length || scores.some(s => !/^\d+$/.test(s))) throw new Error(`Dakar invalid participant/scores: ${entry.code}`);
    sides.push({ org, names, scores: scores.map(Number) });
  }
  if (sides.length !== 2) throw new Error(`Dakar expected two participant rows: ${entry.code}`);
  const [a, b] = sides;
  if (a.scores.length !== b.scores.length || a.scores.length < 2) throw new Error(`Dakar incomplete games: ${entry.code}`);
  const wins = [0, 0];
  const games = a.scores.slice(1).map((v, i) => {
    const other = b.scores[i + 1];
    if (v === other || Math.max(v, other) < 11 || Math.abs(v - other) < 2) throw new Error(`Dakar invalid game: ${entry.code}`);
    wins[v > other ? 0 : 1]++;
    return `${v}-${other}`;
  });
  if (wins[0] !== a.scores[0] || wins[1] !== b.scores[0]) throw new Error(`Dakar game totals mismatch: ${entry.code}`);
  const category = entry.code.startsWith("TTEM") ? ["Men Singles", "singles", "men"]
    : entry.code.startsWith("TTEW") ? ["Women Singles", "singles", "women"] : ["Mixed Doubles", "mixed", "mixed"];
  const round = entry.label.replace(/^(Men's Singles|Women's Singles|Mixed Doubles) /, "").replace(/ Match #\d+$/, "")
    .replace(/^Preliminary Stage - /, "")
    .replace("Finals Gold Medal", "Finals").replace("Finals Bronze Medal", "Bronze Medal Match");
  return {
    matchType: "individual", id: entry.code, eventId: EVENT_ID, documentCode: entry.code,
    categoryName: category[0], subEventType: category[0], discipline: category[1], gender: category[2],
    roundLabel: round, matchNumber: entry.label.match(/#(\d+)/)?.[1], description: entry.label,
    startDateLocal: entry.date, overallScore: `${wins[0]}-${wins[1]}`, resultStatus: "OFFICIAL",
    competitors: sides.map(s => ({ type: s.names.length > 1 ? "pair" : "player", name: s.names.join(" / "),
      org: s.org, orgCode: s.org, players: s.names.map((name, i) => ({ name, org: s.org, orgCode: s.org, position: i + 1 })) })),
    gameScores: games, teams: [], singles: [], source: "wtt", recordSource: "dakar2026",
    recordEventId: EVENT_ID, recordUrl: `${BASE}/hide/en/Info/ResultList/${entry.code}`,
  };
}

async function fetchDakarResults() {
  async function get(url) {
    const response = await fetch(url, { signal: AbortSignal.timeout(20000) });
    if (!response.ok) throw new Error(`Dakar HTTP ${response.status}: ${url}`);
    return response.text();
  }
  const entries = parseSchedule(await get(`${BASE}/hide/en/Comp/ScheduleEventPartial?sportCode=TTE-------------------------------`));
  const results = [];
  // Bound external requests and fail the whole refresh if any completed card is incomplete.
  for (let i = 0; i < entries.length; i += 4) {
    results.push(...await Promise.all(entries.slice(i, i + 4).map(async entry => parseResult(
      await get(`${BASE}/hide/en/Comp/ListPartial?pageType=ResultList&rsc=${entry.code}`), entry))));
  }
  return results;
}

module.exports = { EVENT_ID, EVENT_URL, parseSchedule, parseResult, fetchDakarResults };
