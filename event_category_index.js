#!/usr/bin/env node

const fs = require("fs");
const path = require("path");
const { isRecordArchiveFilename, isRecordEventId, normalizeRecordEventId } = require("./record_archive_identity");
const { getWttCategoryArchiveSignature, readWttOriginalCategories } = require("./extract_individual_matches");

// Rebuild when category normalization or verified category supplements change.
const INDEX_VERSION = 1;
const INDEX_DIR = path.join(__dirname, "event-category-index");

function indexPath(dir, eventId) {
  if (!isRecordEventId(eventId)) throw new TypeError("Invalid event ID");
  return path.join(dir, `${eventId}.json`);
}

function validRows(rows) {
  return Array.isArray(rows) && rows.every((row) => row && typeof row === "object" && !Array.isArray(row) &&
    typeof row.categoryName === "string" && typeof row.gender === "string" && typeof row.discipline === "string");
}

function readStoredEventCategories(dir, eventId, signature) {
  try {
    const value = JSON.parse(fs.readFileSync(indexPath(dir, eventId), "utf8"));
    return value && value.version === INDEX_VERSION && value.signature === signature && validRows(value.rows) ? value.rows : null;
  } catch { return null; }
}

function writeStoredEventCategories(dir, eventId, { signature, rows }) {
  if (!isRecordEventId(eventId) || typeof signature !== "string" || !validRows(rows)) throw new TypeError("Invalid event category index");
  fs.mkdirSync(dir, { recursive: true });
  const target = indexPath(dir, eventId);
  const temp = `${target}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(temp, JSON.stringify({ version: INDEX_VERSION, signature, rows }));
    fs.renameSync(temp, target);
  } finally { fs.rmSync(temp, { force: true }); }
}

async function buildEventCategoryIndex(eventId, options = {}) {
  if (!isRecordEventId(eventId)) return null;
  const signature = getWttCategoryArchiveSignature(eventId, options);
  if (typeof signature !== "string") return null;
  const rows = await readWttOriginalCategories(eventId, options);
  if (!validRows(rows) || getWttCategoryArchiveSignature(eventId, options) !== signature) return null;
  return { signature, rows };
}

async function buildBundledIndex() {
  const options = {
    wttArchiveDir: path.join(__dirname, "wtt-records"),
    wttSlimArchiveDir: path.join(__dirname, "wtt-records-slim"),
    ittfArchiveDir: path.join(__dirname, "ittf-records"),
    ittfSlimArchiveDir: path.join(__dirname, "ittf-records-slim"),
    buildBundledOutputProof: true,
    wttArchiveIndexPath: path.join(__dirname, "wtt-archive-index.json"),
    wttDateIndexPath: path.join(__dirname, "wtt-date-index.json"),
  };
  const ids = new Set();
  for (const dir of [options.wttArchiveDir, options.ittfArchiveDir]) {
    if (!fs.existsSync(dir)) continue;
    for (const file of fs.readdirSync(dir)) if (isRecordArchiveFilename(file)) ids.add(normalizeRecordEventId(file.replace(/\.json$/i, "")));
  }
  for (const eventId of [...ids].sort()) {
    try {
      const result = await buildEventCategoryIndex(eventId, options);
      if (result) writeStoredEventCategories(INDEX_DIR, eventId, result);
    } catch (error) { process.stderr.write(`${eventId}: ${error.message}\n`); }
  }
}

module.exports = { readStoredEventCategories, writeStoredEventCategories, buildEventCategoryIndex };
if (require.main === module) buildBundledIndex().catch((error) => { process.stderr.write(`${error.stack || error}\n`); process.exitCode = 1; });
