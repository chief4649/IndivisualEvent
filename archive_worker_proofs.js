"use strict";

const fs = require("node:fs/promises");
const path = require("node:path");
const { isDeepStrictEqual } = require("node:util");
const { getWttOutputArchiveSignature, getWttCategoryArchiveSignature, getWttOutputFileVersion } = require("./extract_individual_matches");
const { readWttOutputArchiveProof, writeWttOutputArchiveProof } = require("./wtt_output_archive_proof");
const { readStoredEventCategories, writeStoredEventCategories } = require("./event_category_index");

const MAX_PROOF_BYTES = 1024 * 1024;

function signatureParts(value) {
  const result = JSON.parse(value);
  if (!Array.isArray(result) || !Array.isArray(result[0])) throw new TypeError("Invalid archive signature");
  return result;
}

function compact([files, ...identity]) {
  return [files.map(([name, size, mtime]) => [name, size, Math.trunc(mtime)]), ...identity];
}

function rehome(value, stageDir, liveDir) {
  if (!value) return null;
  const [files, ...identity] = signatureParts(value);
  return JSON.stringify([
    files.map(([file, ...version]) => [
      file.startsWith(`${stageDir}${path.sep}`) ? path.join(liveDir, path.relative(stageDir, file)) : file,
      ...version,
    ]),
    ...identity,
  ]);
}

async function bindSlimFiles(entries, { stageDir, liveDir, bundledDir }) {
  const result = [];
  for (const entry of entries) {
    const [file, size, mtime] = JSON.parse(entry.signature);
    const relative = path.relative(liveDir, file);
    const alias = /^(?:ittf|wtt)-records-slim\/(?:TTE)?\d+\.json$/i;
    const bundled = alias.test(path.relative(bundledDir, file));
    if (!alias.test(relative) && !bundled) continue;
    const version = getWttOutputFileVersion(bundled ? file : path.join(stageDir, relative))?.exact;
    if (!version || version[1] !== size || Math.trunc(version[2]) !== Math.trunc(mtime)) continue;
    result.push({ ...entry, signature: JSON.stringify([file, ...version.slice(1)]) });
  }
  return result;
}

async function rebindArchiveWorkerProofs({ stageDir, liveDir, bundledDir, files }) {
  const options = {
    wttArchiveDir: path.join(stageDir, "wtt-records"),
    ittfArchiveDir: path.join(stageDir, "ittf-records"),
    bundledWttArchiveDir: path.join(bundledDir, "wtt-records"),
    bundledIttfArchiveDir: path.join(bundledDir, "ittf-records"),
    wttArchiveIndexPath: path.join(stageDir, "wtt-archive-index.json"),
    wttDateIndexPath: path.join(stageDir, "wtt-date-index.json"),
  };
  for (const name of files) {
    const match = /^\.cache\/(wtt-output-archive-proofs|event-category-index)\/((?:TTE)?\d+)\.json$/i.exec(name);
    if (!match) continue;
    const [, kind, eventId] = match;
    const target = path.join(stageDir, name);
    const directory = path.dirname(target);
    if ((await fs.stat(target)).size > MAX_PROOF_BYTES) throw new Error("Archive proof exceeds the size limit");
    const shipped = JSON.parse(await fs.readFile(target, "utf8"));
    if (kind === "wtt-output-archive-proofs") {
      const proof = readWttOutputArchiveProof(directory, eventId, shipped.originalSignature);
      const signature = rehome(getWttOutputArchiveSignature(eventId, options), stageDir, liveDir);
      if (proof && signature && isDeepStrictEqual(compact(signatureParts(proof.originalSignature)), compact(signatureParts(signature)))) {
        const slim = await bindSlimFiles(proof.slim, { stageDir, liveDir, bundledDir });
        if (slim.some((entry) => entry.parity)) {
          writeWttOutputArchiveProof(directory, eventId, { ...proof, originalSignature: signature, slim });
          continue;
        }
      }
    } else {
      const rows = readStoredEventCategories(directory, eventId, shipped.signature);
      const signature = rehome(getWttCategoryArchiveSignature(eventId, options), stageDir, liveDir);
      if (rows && signature && isDeepStrictEqual(compact(signatureParts(shipped.signature)), compact(signatureParts(signature)))) {
        writeStoredEventCategories(directory, eventId, { rows, signature });
        continue;
      }
    }
    // A proof is only a fast path. Missing or outdated bindings must use the original.
    await fs.rm(target, { force: true });
  }
}

module.exports = { rebindArchiveWorkerProofs };
