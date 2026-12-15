"use strict";

const fs = require("node:fs/promises");
const path = require("node:path");

const RESULTS_ROOT = "https://www.japantabletennis.com/AJ/";
const EVENT_ID = /^(20\d{2})(?:[-_]?[A-Za-z][A-Za-z0-9_-]{0,19})?$/;
const FIRST_LIVE_FISCAL_YEAR = 2026;
const REQUEST_TIMEOUT_MS = 10_000;
const MAX_HTML_BYTES = 2 * 1024 * 1024;
const MAX_TIMETABLES = 24;
const FETCH_CONCURRENCY = 3;
const RESULT_KINDS = "MS|WS|MD|WD|XD|JB|JG";
const RESULT_QUERY = new RegExp(`^(${RESULT_KINDS})(\\d{3,4})(?:-\\1(\\d{3,4}))?$`);
const inFlight = new Map();

function normalizeZennihonEventId(value) {
  const text = String(value || "").trim();
  if (EVENT_ID.test(text)) return text;
  try {
    const url = new URL(text);
    if (url.origin !== new URL(RESULTS_ROOT).origin || url.username || url.password) return "";
    const id = url.pathname.match(/^\/AJ\/result([^/]+)\/?$/)?.[1] || "";
    return EVENT_ID.test(id) ? id : "";
  } catch {
    return "";
  }
}

function isZennihonLiveEvent(value) {
  return Number(normalizeZennihonEventId(value).slice(0, 4)) >= FIRST_LIVE_FISCAL_YEAR;
}

function buildZennihonLiveQueries(tokens) {
  const ranges = new Map();
  for (const token of tokens) {
    const parts = RESULT_QUERY.exec(token);
    if (!parts) continue;
    const [, kind, first, last = first] = parts;
    const [low, high] = [first, last].sort((a, b) => Number(a) - Number(b));
    const prior = ranges.get(kind);
    ranges.set(kind, [
      prior && Number(prior[0]) < Number(low) ? prior[0] : low,
      prior && Number(prior[1]) > Number(high) ? prior[1] : high,
    ]);
  }
  // The CGI accepts an inclusive match-number range within one discipline.
  return [...ranges].map(([kind, [first, last]]) => ({
    kind,
    query: first === last ? `${kind}${first}` : `${kind}${first}-${kind}${last}`,
  }));
}

async function fetchHtml(url, signal) {
  const response = await fetch(url, {
    signal,
    redirect: "error",
    headers: {
      accept: "text/html,application/xhtml+xml",
      "cache-control": "no-cache",
      "user-agent": "Mozilla/5.0 (compatible; MatchFormatter/1.0)",
    },
  });
  if (!response.ok) throw Object.assign(new Error(`AJ results returned HTTP ${response.status}`), { status: response.status });
  if (Number(response.headers.get("content-length")) > MAX_HTML_BYTES) throw new Error("AJ response too large");

  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > MAX_HTML_BYTES) throw new Error("AJ response too large");
    chunks.push(chunk);
  }
  const bytes = Buffer.concat(chunks, size);
  const charset = [response.headers.get("content-type") || "", bytes.subarray(0, 2048).toString("ascii")]
    .map((value) => value.match(/charset\s*=\s*["']?(utf-8|shift[_-]jis|euc-jp)/i)?.[1]).find(Boolean);
  return new TextDecoder(charset || "euc-jp").decode(bytes);
}

async function settlePages(items, read) {
  const results = [];
  for (let start = 0; start < items.length; start += FETCH_CONCURRENCY) {
    results.push(...await Promise.allSettled(items.slice(start, start + FETCH_CONCURRENCY).map(read)));
  }
  return results;
}

async function readSnapshot(file) {
  try {
    const parsed = JSON.parse(await fs.readFile(file, "utf8"));
    if (Array.isArray(parsed.matches)) return parsed;
  } catch { /* A missing or unreadable snapshot cannot replace live results. */ }
  return { matches: [], lastCompleteAt: null };
}

async function writeSnapshot(file, snapshot) {
  const temp = `${file}.${process.pid}.tmp`;
  try {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(temp, JSON.stringify(snapshot), "utf8");
    await fs.rename(temp, file);
  } catch (error) {
    await fs.unlink(temp).catch(() => {});
    console.warn("[zennihon-live] Could not save latest results:", error.code || error.name);
  }
}

function withStatus(snapshot, status, checkedAt = new Date().toISOString()) {
  return { ...snapshot, status, checkedAt };
}

async function refreshSnapshot(eventId, file, options) {
  const previous = await readSnapshot(file);
  const onFailure = (status) => withStatus(previous, previous.matches.length ? "stale" : status);
  const signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  const baseUrl = `${RESULTS_ROOT}result${eventId}/`;
  let plan;
  try {
    const index = await fetchHtml(baseUrl, signal);
    plan = [...new Set(options.extractTimetablePaths(index))];
    if (plan.length > MAX_TIMETABLES) return onFailure("unavailable");
    if (!plan.length) return onFailure("unavailable");
  } catch (error) {
    return onFailure(error.status === 404 ? "unpublished" : "unavailable");
  }

  const schedules = await settlePages(plan, async (page) => {
    if (!/^timetable[0-9A-Z]+\.shtml$/i.test(page)) throw new Error("Unrecognized AJ timetable");
    return options.parseTimetableQueries(await fetchHtml(new URL(page, baseUrl), signal));
  });
  const queries = buildZennihonLiveQueries(schedules.flatMap((p) => p.status === "fulfilled" ? p.value : []));
  if (!queries.length) return onFailure("unavailable");

  const pages = await settlePages(queries, async ({ kind, query }) => {
    // The official CGI expects a bare query, not URLSearchParams' trailing '='.
    const html = await fetchHtml(`${baseUrl}show.cgi?${query}`, signal);
    if (!/<form\b[^>]*\baction=["']show\.cgi["']/i.test(html) && !/<table\b[^>]*\bclass=["']game["']/i.test(html)) {
      throw new Error("Unrecognized AJ result page");
    }
    const { matches, partial } = options.parseResultPage(html, eventId);
    return { partial, matches: matches.filter((match) => match.documentCode.startsWith(`${kind}+`)) };
  });
  const loaded = pages.filter((p) => p.status === "fulfilled");
  if (!loaded.length) return onFailure("unavailable");

  const fresh = new Map(loaded.flatMap(({ value }) => value.matches.map((match) => [match.documentCode, match])));
  const incomplete = schedules.some((p) => p.status === "rejected") || loaded.length !== pages.length ||
    loaded.some(({ value }) => value.partial) || previous.matches.some((match) => !fresh.has(match.documentCode));
  if (!fresh.size && incomplete) return onFailure("unavailable");

  // Replace official corrections by match number and retain earlier results
  // from a temporarily empty or incomplete response.
  const matches = new Map(previous.matches.map((match) => [match.documentCode, match]));
  fresh.forEach((match, code) => matches.set(code, match));
  const checkedAt = new Date().toISOString();
  const snapshot = {
    matches: options.finalizeMatches([...matches.values()]),
    lastCompleteAt: incomplete ? previous.lastCompleteAt : checkedAt,
  };
  await writeSnapshot(file, snapshot);
  return withStatus(snapshot, incomplete ? "partial" : "updated", checkedAt);
}

async function getZennihonLiveResults(value, options) {
  const eventId = normalizeZennihonEventId(value);
  if (!eventId) throw new Error("Invalid AJ event ID");
  const file = path.resolve(options.cacheDir, `zennihon-live-${eventId}.json`);
  if (!options.refresh) return readSnapshot(file);
  if (!inFlight.has(file)) {
    const pending = refreshSnapshot(eventId, file, options).finally(() => inFlight.delete(file));
    inFlight.set(file, pending);
  }
  return inFlight.get(file);
}

module.exports = { buildZennihonLiveQueries, getZennihonLiveResults, isZennihonLiveEvent, normalizeZennihonEventId };
