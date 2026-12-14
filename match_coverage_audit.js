"use strict";

function normalizeDocumentCode(value) {
  return String(value || "").trim().replace(/-+$/, "").toUpperCase();
}

function numericPair(value) {
  const match = String(value ?? "").trim().match(/^(\d+)\s*[-:]\s*(\d+)$/);
  return match ? [Number(match[1]), Number(match[2])] : null;
}

function realGameScores(match) {
  if (match?.scoreDetailMissing === true) return [];
  const scores = Array.isArray(match?.gameScores) ? match.gameScores : [];
  return scores.filter((score) => numericPair(score)?.some((points) => points > 0));
}

function hasPlayedResult(match) {
  if (match?.resultOutcomeMissing === true) return false;
  const status = [match?.resultStatus, match?.status, match?.matchStatus].filter(Boolean).join(" ");
  if (/\b(?:wo|w\/o|walkover|scheduled|live|in[-_ ]progress|unfinished|pending|provisional|cancelled|not[-_ ]played)\b/i.test(status)) return false;
  const overall = numericPair(match?.overallScore);
  if (overall && (overall[0] !== 0 || overall[1] !== 0)) return true;
  return realGameScores(match).length > 0;
}

function participantRoster(match) {
  const participants = Array.isArray(match?.teams) && match.teams.length
    ? match.teams
    : Array.isArray(match?.competitors) ? match.competitors : [];
  const nameKey = (name) => String(name || "").normalize("NFKD").toLowerCase()
    .replace(/\p{M}/gu, "").split(/[^\p{L}\p{N}]+/u).filter(Boolean).sort().join(" ");
  return participants.map((participant) => {
    const members = Array.isArray(participant?.players) ? participant.players : [];
    const names = members.map((player) => nameKey(player?.name || player?.fullName)).filter(Boolean).sort();
    return names.length ? names.join("+") : nameKey(participant?.name || participant?.fullName);
  }).filter(Boolean).sort();
}

function makeMatchCoverageEntry(match, parentMatch = null) {
  const isRubber = Boolean(parentMatch);
  const kind = isRubber ? "rubber" : String(match?.matchType || "individual").toLowerCase() === "team" ? "team" : "individual";
  const ownCode = match?.documentCode ?? match?.match_card?.documentCode;
  const parentDocumentCode = isRubber ? normalizeDocumentCode(parentMatch?.documentCode ?? parentMatch?.match_card?.documentCode) : undefined;
  const documentCode = normalizeDocumentCode(ownCode) || (isRubber ? parentDocumentCode : "");
  return {
    kind,
    documentCode,
    ...(isRubber ? { parentDocumentCode } : {}),
    ...(kind !== "team" ? { participantRoster: participantRoster(match) } : {}),
    categoryName: String(match?.categoryName || match?.subEventType || parentMatch?.categoryName || "").trim(),
    roundLabel: String(match?.roundLabel || parentMatch?.roundLabel || "").trim(),
    gameCount: realGameScores(match).length,
    hasResult: hasPlayedResult(match),
  };
}

function buildMatchCoverageEntries(matches) {
  const entries = [];
  function visit(match, parentMatch = null) {
    if (!match || typeof match !== "object") return;
    const entry = makeMatchCoverageEntry(match, parentMatch);
    if (entry.documentCode && entry.hasResult) entries.push(entry);
    const children = Array.isArray(match.singles) ? match.singles : Array.isArray(match.children) ? match.children : [];
    for (const child of children) visit(child, match);
  }
  for (const match of Array.isArray(matches) ? matches : []) visit(match);
  return entries;
}

function entryKey(entry) {
  const code = normalizeDocumentCode(entry?.documentCode);
  if (entry?.kind === "rubber") {
    const roster = Array.isArray(entry.participantRoster) ? entry.participantRoster.map(String).sort().join("|") : "";
    return `rubber:${normalizeDocumentCode(entry.parentDocumentCode)}:${code}:${roster}`;
  }
  return `${entry?.kind === "team" ? "team" : "individual"}:${code}`;
}

function findMatchCoverageGaps(expectedEntries, actualEntries) {
  const actualByCode = new Map();
  for (const entry of Array.isArray(actualEntries) ? actualEntries : []) {
    if (!entry.hasResult || !entry.documentCode) continue;
    for (const code of new Set([entry.documentCode, entry.parentDocumentCode].filter(Boolean))) {
      if (!actualByCode.has(code)) actualByCode.set(code, []);
      actualByCode.get(code).push(entry);
    }
  }
  const expectedByKey = new Map();
  for (const entry of Array.isArray(expectedEntries) ? expectedEntries : []) {
    if (!entry.hasResult || !entry.documentCode) continue;
    const key = entryKey(entry);
    if (!expectedByKey.has(key) || expectedByKey.get(key).gameCount < entry.gameCount) expectedByKey.set(key, entry);
  }
  const gaps = [];
  for (const expected of expectedByKey.values()) {
    const candidates = [...(actualByCode.get(expected.documentCode) || [])];
    if (expected.parentDocumentCode && expected.parentDocumentCode !== expected.documentCode) {
      candidates.push(...(actualByCode.get(expected.parentDocumentCode) || []));
    }
    const found = candidates.reduce((best, entry) => {
      const same = expected.kind !== "rubber"
        ? entry.kind === expected.kind && entry.documentCode === expected.documentCode
        : entry.kind !== "team" && (expected.participantRoster.length === 2
          ? expected.participantRoster.join("|") === entry.participantRoster?.join("|")
          : expected.documentCode !== expected.parentDocumentCode && entry.documentCode === expected.documentCode);
      return same && (!best || best.gameCount < entry.gameCount) ? entry : best;
    }, null);
    if (expected.kind === "rubber" && expected.documentCode === expected.parentDocumentCode && expected.participantRoster.length !== 2) continue;
    if (!found) {
      gaps.push({
        documentCode: expected.documentCode,
        ...(expected.kind === "rubber" ? { parentDocumentCode: expected.parentDocumentCode } : {}),
        categoryName: expected.categoryName || "",
        roundLabel: expected.roundLabel || "",
        reason: "missing_match",
        ...(Number.isFinite(expected.gameCount) ? { expectedGameCount: expected.gameCount } : {}),
      });
    } else if (Number.isFinite(expected.gameCount) && Number.isFinite(found.gameCount) && expected.gameCount > found.gameCount) {
      gaps.push({
        documentCode: expected.documentCode,
        ...(expected.kind === "rubber" ? { parentDocumentCode: expected.parentDocumentCode } : {}),
        categoryName: expected.categoryName || "",
        roundLabel: expected.roundLabel || "",
        reason: "missing_game_scores",
        expectedGameCount: expected.gameCount,
        actualGameCount: found.gameCount,
      });
    }
  }
  return gaps;
}

module.exports = { buildMatchCoverageEntries, makeMatchCoverageEntry, findMatchCoverageGaps };
