const fs = require("fs");
const path = require("path");
const { isRecordEventId } = require("./record_archive_identity");

// Bump when archive normalization or formatter dependencies change the parity rules.
const PROOF_VERSION = 2;
const MAX_PROOF_BYTES = 1024 * 1024;

function proofPath(dir, eventId) {
  if (!isRecordEventId(eventId)) throw new TypeError("Invalid event ID");
  return path.join(dir, `${eventId}.json`);
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function validProof(proof) {
  const hasFormatted = Array.isArray(proof?.slim) && proof.slim.some((item) => item?.parity === "formatted");
  return isObject(proof) && typeof proof.originalSignature === "string" &&
    Array.isArray(proof.slim) && proof.slim.every((item) => isObject(item) &&
      typeof item.signature === "string" && ["full", "formatted", null].includes(item.parity)) &&
    ((proof.searchText === null && !hasFormatted) || (Array.isArray(proof.searchText) && proof.searchText.every((text) => typeof text === "string") &&
      (!hasFormatted || proof.searchText.length > 0))) &&
    isObject(proof.originalInfo) &&
    Number.isSafeInteger(proof.originalInfo.size) && proof.originalInfo.size > 0 &&
    Number.isSafeInteger(proof.originalInfo.count) && proof.originalInfo.count > 0;
}

function readWttOutputArchiveProof(dir, eventId, originalSignature) {
  if (!isRecordEventId(eventId) || typeof originalSignature !== "string") return null;
  try {
    const target = proofPath(dir, eventId);
    if (fs.statSync(target).size > MAX_PROOF_BYTES) return null;
    const value = JSON.parse(fs.readFileSync(target, "utf8"));
    if (!isObject(value) || value.version !== PROOF_VERSION || value.originalSignature !== originalSignature || !validProof(value)) return null;
    const { version, ...proof } = value;
    return proof;
  } catch { return null; }
}

function writeWttOutputArchiveProof(dir, eventId, proof) {
  if (!isRecordEventId(eventId) || !validProof(proof)) throw new TypeError("Invalid WTT output archive proof");
  fs.mkdirSync(dir, { recursive: true });
  const target = proofPath(dir, eventId);
  const temp = `${target}.${process.pid}.${Date.now()}.tmp`;
  try {
    const serialized = `${JSON.stringify({ version: PROOF_VERSION, ...proof })}\n`;
    if (Buffer.byteLength(serialized, "utf8") > MAX_PROOF_BYTES) throw new TypeError("WTT output archive proof exceeds size limit");
    fs.writeFileSync(temp, serialized, "utf8");
    fs.renameSync(temp, target);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

module.exports = { readWttOutputArchiveProof, writeWttOutputArchiveProof };
