"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { isRecordArchiveFilename } = require("./record_archive_identity");

const TOP_LEVEL_FILES = new Set([
  "translations.ja.json", "rules.json", "event-names.json", "wtt-search-index.json",
  "wtt-date-index.json", "wtt-archive-index.json", "ittf-event-index.json",
  "ittf-para-calendar.json",
]);
const RECORD_DIRS = new Set([
  "wtt-records", "ittf-records", "zennihon-records",
  "wtt-records-slim", "ittf-records-slim", "zennihon-records-slim",
]);

function isAllowedRelativePath(value) {
  if (typeof value !== "string" || !value || value.includes("\\") || value.includes("\0") || value.startsWith("/")) return false;
  const parts = value.split("/");
  if (parts.some((part) => !part || part === "." || part === "..")) return false;
  return parts.length === 1
    ? TOP_LEVEL_FILES.has(value)
    : parts.length === 2 && RECORD_DIRS.has(parts[0]) && isRecordArchiveFilename(parts[1]);
}

function statSignature(stat) {
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
}

function changedError() {
  return Object.assign(new Error("local sync file changed"), { statusCode: 409 });
}

async function hashOpenFile(handle) {
  const before = await handle.stat();
  if (!before.isFile()) throw changedError();
  const hash = crypto.createHash("sha256");
  const buffer = Buffer.allocUnsafe(128 * 1024);
  let position = 0;
  while (true) {
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
    if (bytesRead === 0) break;
    hash.update(buffer.subarray(0, bytesRead));
    position += bytesRead;
  }
  const sha256 = hash.digest("hex");
  const after = await handle.stat();
  if (statSignature(before) !== statSignature(after)) throw changedError();
  return { sha256, stat: after };
}

function createMirrorSource({ dataDir, settingsDir = dataDir, bundledDir, readdirImpl = fs.promises.readdir.bind(fs.promises) } = {}) {
  if (!dataDir && !bundledDir) throw new TypeError("dataDir or bundledDir is required");
  const roots = [dataDir, bundledDir].filter(Boolean).map((value) => path.resolve(value));
  const metadataCache = new Map();
  const settingsRoots = [settingsDir, bundledDir].filter(Boolean).map((value) => path.resolve(value));
  const usesSettingsRoot = (name) => name === "translations.ja.json" || name === "rules.json" || name.startsWith("zennihon-records");

  async function safeFile(root, relativePath) {
    let rootReal;
    let candidate;
    try {
      rootReal = await fs.promises.realpath(root);
      candidate = path.join(root, ...relativePath.split("/"));
      const firstComponent = path.join(root, relativePath.split("/")[0]);
      const parentStat = await fs.promises.lstat(firstComponent);
      if (parentStat.isSymbolicLink()) return null;
      const linkStat = await fs.promises.lstat(candidate);
      if (!linkStat.isFile() || linkStat.isSymbolicLink()) return null;
      const real = await fs.promises.realpath(candidate);
      if (real !== rootReal && !real.startsWith(`${rootReal}${path.sep}`)) return null;
      const stat = await fs.promises.stat(real);
      if (!stat.isFile()) return null;
      return { real, stat };
    } catch (error) {
      if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
      throw error;
    }
  }

  async function candidatePaths() {
    const paths = new Set(TOP_LEVEL_FILES);
    for (const dir of RECORD_DIRS) {
      for (const root of usesSettingsRoot(dir) ? settingsRoots : roots) {
        const dirPath = path.join(root, dir);
        let dirStat;
        try { dirStat = await fs.promises.lstat(dirPath); } catch (error) {
          if (error.code === "ENOENT" || error.code === "ENOTDIR") continue;
          throw error;
        }
        if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) continue;
        let names;
        try { names = await readdirImpl(dirPath, { withFileTypes: true }); } catch (error) {
          if (error.code === "ENOENT" || error.code === "ENOTDIR") continue;
          throw error;
        }
        for (const entry of names) if (entry.isFile() && !entry.isSymbolicLink() && isRecordArchiveFilename(entry.name)) paths.add(`${dir}/${entry.name}`);
      }
    }
    return [...paths].sort();
  }

  async function inspect(relativePath) {
    for (const root of usesSettingsRoot(relativePath) ? settingsRoots : roots) {
      const file = await safeFile(root, relativePath);
      if (!file) continue;
      const { stat, real } = file;
      const signature = statSignature(stat);
      const cached = metadataCache.get(relativePath);
      if (cached?.signature === signature) return { ...cached.entry, real };
      const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
      const handle = await fs.promises.open(real, flags);
      let sha256;
      try {
        const opened = await hashOpenFile(handle);
        if (statSignature(stat) !== statSignature(opened.stat)) throw changedError();
        sha256 = opened.sha256;
      } finally {
        await handle.close().catch(() => {});
      }
      const after = await safeFile(root, relativePath);
      if (!after || after.real !== real || statSignature(after.stat) !== signature) {
        metadataCache.delete(relativePath);
        throw Object.assign(new Error("local sync file changed while hashing"), { statusCode: 409 });
      }
      const entry = { path: relativePath, size: stat.size, sha256 };
      metadataCache.set(relativePath, { signature, entry });
      return { ...entry, real };
    }
    metadataCache.delete(relativePath);
    return null;
  }

  return {
    async manifest() {
      const entries = [];
      for (const relativePath of await candidatePaths()) {
        const entry = await inspect(relativePath);
        if (entry) entries.push({ path: entry.path, size: entry.size, sha256: entry.sha256 });
      }
      const identity = entries.map(({ path: name, size, sha256 }) => `${name}\0${size}\0${sha256}`).join("\n");
      return {
        version: 1,
        snapshotId: crypto.createHash("sha256").update(identity).digest("hex"),
        generatedAt: new Date().toISOString(),
        entries,
      };
    },
    async openFile(relativePath, expectedSha256) {
      if (!isAllowedRelativePath(relativePath)) throw Object.assign(new Error("invalid local sync path"), { statusCode: 400 });
      if (typeof expectedSha256 !== "string" || !/^[a-f0-9]{64}$/i.test(expectedSha256)) throw Object.assign(new Error("invalid local sync checksum"), { statusCode: 400 });
      for (const root of roots) {
        const file = await safeFile(root, relativePath);
        if (!file) continue;
        const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
        let handle;
        try {
          handle = await fs.promises.open(file.real, flags);
          const opened = await hashOpenFile(handle);
          if (statSignature(file.stat) !== statSignature(opened.stat) || opened.sha256.toLowerCase() !== expectedSha256.toLowerCase()) throw changedError();
          const stream = handle.createReadStream({ start: 0, autoClose: true });
          return { stream, size: opened.stat.size, sha256: opened.sha256 };
        } catch (error) {
          if (handle) await handle.close().catch(() => {});
          if (error.code === "ELOOP" || error.code === "ENOENT") throw changedError();
          throw error;
        }
      }
      throw Object.assign(new Error("local sync file not found"), { statusCode: 404 });
    },
  };
}

module.exports = { createMirrorSource, isAllowedRelativePath };
