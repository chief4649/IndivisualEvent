"use strict";

const fs = require("node:fs");
const fsp = fs.promises;
const path = require("node:path");
const crypto = require("node:crypto");
const { execFile, spawn } = require("node:child_process");
const { pipeline } = require("node:stream/promises");
const { Transform } = require("node:stream");
const { promisify } = require("node:util");
const { normalizeZennihonEventId } = require("./zennihon_live_results");
const { ZENNIHON_INDEX_FILE } = require("./zennihon_search");

const execFileAsync = promisify(execFile);

const ROOT_FILES = new Set(["wtt-archive-index.json", "wtt-date-index.json", "wtt-search-index.json", "ittf-event-index.json", "event-names.json", "ittf-para-calendar.json", "wtt-crawl-status.json"]);
const ROOT_DIRS = new Set(["wtt-records", "wtt-records-slim", "ittf-records", "ittf-records-slim", "player-records-index"]);
const CACHE_DIRS = new Set([".cache/event-category-index", ".cache/wtt-output-archive-proofs"]);
const CACHE_FILES = new Set([".cache/match-coverage-status.json", ".cache/wtt-record-source-resolutions.json"]);
const CONFIG_FILES = new Set(["translations.ja.json", "rules.json"]);
const DELTA_DIR = "player-records-index/head-to-head-delta";
const SHARD_KINDS = ["pairs", "player-record-shards"];
const MAX_SHARD_DIRS = 8192;
const MAX_MANIFEST_BYTES = 8 * 1024 * 1024;
const MAX_FILES = 30000;
const MAX_FILE_BYTES = 256 * 1024 * 1024;
const MAX_TOTAL_BYTES = 1900 * 1024 * 1024;

function isZennihonInput(name, prefix) {
  if (typeof name !== "string" || !name.startsWith(prefix) || !name.endsWith(".json")) return false;
  const event = name.slice(prefix.length, -5);
  return Boolean(event) && !event.includes("/") && normalizeZennihonEventId(event) === event;
}

function isOutsideGenerationInput(name) {
  return CONFIG_FILES.has(name) || isZennihonInput(name, "zennihon-records/");
}

function isArchiveWorkerInputOnly(name) {
  return isOutsideGenerationInput(name) || isZennihonInput(name, ".cache/zennihon-live-");
}

function safeName(name) {
  if (typeof name !== "string" || !name || name.length > 512 || name.includes("\\") || name.startsWith("/")) return false;
  const parts = name.split("/");
  if (parts.some((part) => !part || part === "." || part === ".." || !/^[A-Za-z0-9._-]+$/.test(part))) return false;
  if (name === ZENNIHON_INDEX_FILE || isZennihonInput(name, ".cache/zennihon-live-")) return true;
  if (parts.length === 1) return ROOT_FILES.has(name);
  if (parts[0] === ".cache") return (CACHE_FILES.has(name) && parts.length === 2) || (CACHE_DIRS.has(parts.slice(0, 2).join("/")) && parts.length > 2);
  if (!ROOT_DIRS.has(parts[0]) || parts.length < 2) return false;
  return /\.(json|jsonl|ndjson)$/i.test(parts.at(-1));
}

function httpError(status, message) { const error = new Error(message); error.status = status; return error; }
function json(res, status, value) {
  const body = Buffer.from(JSON.stringify(value));
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": body.length, "cache-control": "no-store" });
  res.end(body);
}
function resolveRoot(dataDir) { return path.join(path.resolve(dataDir), ".record-worker", "current"); }

function initializeArchiveRoot(dataDir) {
  const base = path.resolve(dataDir);
  const workerDir = path.join(base, ".record-worker");
  fs.mkdirSync(workerDir, { recursive: true });
  const current = path.join(workerDir, "current");
  try { fs.lstatSync(current); }
  catch (error) {
    if (error.code !== "ENOENT") throw error;
    fs.symlinkSync("..", current, "dir");
  }
  if (!fs.lstatSync(current).isSymbolicLink()) throw new Error("archive current must be a symlink");
  const target = fs.readlinkSync(current);
  if (target !== ".." && !/^releases\/release-[a-f0-9]{36}$/.test(target)) {
    throw new Error("invalid archive publication target");
  }
  return current;
}

// A hardlink changes ctime without changing the published file contents.
function fileStamp(stat) {
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}`;
}

function shardDirectory(name) {
  const match = /^(pairs|player-record-shards)\/(?:TTE)?\d+$/.exec(name);
  return match ? match[1] : null;
}

async function listShardDirectories(root, deltaDir = path.join(root, DELTA_DIR)) {
  const dirs = new Map();
  for (const kind of SHARD_KINDS) {
    const parent = path.join(deltaDir, kind);
    const entries = await fsp.readdir(parent, { withFileTypes: true }).catch((error) => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    const names = entries.map((entry) => `${kind}/${entry.name}`).filter(shardDirectory).sort();
    if (dirs.size + names.length > MAX_SHARD_DIRS) throw httpError(413, "too many shard directories");
    for (let offset = 0; offset < names.length; offset += 32) {
      const batch = await Promise.all(names.slice(offset, offset + 32).map(async (name) => {
        const stat = await fsp.lstat(path.join(deltaDir, name)).catch((error) => {
          if (error.code !== "ENOENT") throw error;
          return null;
        });
        return stat?.isDirectory() ? [name, fileStamp(stat)] : null;
      }));
      for (const entry of batch) if (entry) dirs.set(...entry);
    }
  }
  const version = crypto.createHash("sha256").update(JSON.stringify([...dirs])).digest("hex");
  return { dirs, version };
}

async function listChangedShardFiles(root, directories) {
  const files = [];
  for (const dir of directories) {
    const name = `${DELTA_DIR}/${dir}`;
    const entries = await fsp.readdir(path.join(root, name), { withFileTypes: true });
    for (const entry of entries) {
      const fileName = `${name}/${entry.name}`;
      if (!entry.isFile() || !safeName(fileName)) continue;
      const stat = await fsp.stat(path.join(root, fileName));
      files.push({ name: fileName, size: stat.size, mtimeMs: stat.mtimeMs });
    }
  }
  return files;
}

async function walk(root) {
  const found = [];
  async function visit(dir, rel) {
    let entries;
    try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch (e) { if (e.code === "ENOENT") return; throw e; }
    for (const entry of entries) {
      const name = rel ? `${rel}/${entry.name}` : entry.name;
      const full = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (rel === DELTA_DIR && SHARD_KINDS.includes(entry.name)) continue;
        if (rel === "player-records-index" && entry.name.includes(".tmp-")) continue;
        if ((!rel.length && (ROOT_DIRS.has(name) || name === ".cache")) ||
            ROOT_DIRS.has(name.split("/")[0]) || CACHE_DIRS.has(name) ||
            [...CACHE_DIRS].some((dir) => name.startsWith(`${dir}/`))) {
          await visit(full, name);
        }
        continue;
      }
      if (entry.isFile() && safeName(name)) found.push({ name, full });
    }
  }
  await visit(root, "");
  return found;
}

async function listArchiveFiles(root, configRoot = root) {
  const current = await fsp.realpath(root);
  const entries = await walk(current);
  const shards = await listShardDirectories(current);
  for (const config of CONFIG_FILES) {
    const full = path.join(configRoot, config);
    try { const st = await fsp.lstat(full); if (st.isFile() && !st.isSymbolicLink()) entries.push({ name: config, full }); } catch (e) { if (e.code !== "ENOENT") throw e; }
  }
  const zennihonDir = path.join(configRoot, "zennihon-records");
  const zennihonStat = await fsp.lstat(zennihonDir).catch((error) => { if (error.code !== "ENOENT") throw error; });
  if (zennihonStat?.isDirectory()) {
    for (const entry of await fsp.readdir(zennihonDir, { withFileTypes: true })) {
      const name = `zennihon-records/${entry.name}`;
      if (entry.isFile() && isOutsideGenerationInput(name)) entries.push({ name, full: path.join(zennihonDir, entry.name) });
    }
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  const files = [];
  const tokens = [];
  if (entries.length > MAX_FILES) throw httpError(413, "too many archive files");
  for (let offset = 0; offset < entries.length; offset += 32) {
    const batch = await Promise.all(entries.slice(offset, offset + 32).map(async ({ name, full }) => {
      const stat = await fsp.lstat(full).catch((e) => { if (e.code !== "ENOENT") throw e; });
      return stat?.isFile() ? { name, size: stat.size, mtimeMs: stat.mtimeMs, stamp: fileStamp(stat) } : null;
    }));
    for (const file of batch) {
      if (!file) continue;
      files.push(file);
      tokens.push(`${file.name}\0${file.stamp}`);
    }
  }
  return {
    revision: crypto.createHash("sha256").update(shards.version).update(tokens.join("\n")).digest("hex"),
    files, shardsVersion: shards.version, shardDirectories: shards.dirs.size,
  };
}

async function cloneShardDirectories(source, target, directories, replaced) {
  for (const kind of SHARD_KINDS) {
    const names = [...directories.keys()].filter((name) => shardDirectory(name) === kind && !replaced.has(name));
    if (!names.length) continue;
    const targetDir = path.join(target, DELTA_DIR, kind);
    await fsp.mkdir(targetDir, { recursive: true });
    if (process.platform === "linux") {
      for (let offset = 0; offset < names.length; offset += 200) {
        await execFileAsync("nice", ["-n", "10", "cp", "-al", ...names.slice(offset, offset + 200)
          .map((name) => path.join(source, DELTA_DIR, name)), targetDir], { timeout: 90_000 });
      }
    } else {
      for (const name of names) {
        const from = path.join(source, DELTA_DIR, name);
        const to = path.join(target, DELTA_DIR, name);
        await fsp.mkdir(to);
        for (const entry of await fsp.readdir(from, { withFileTypes: true })) {
          if (entry.isFile()) await fsp.link(path.join(from, entry.name), path.join(to, entry.name));
        }
      }
    }
  }
}

async function streamShards(root, res, version) {
  const { dirs, version: current } = await listShardDirectories(root);
  if (current !== version) throw httpError(409, "shards changed");
  if (dirs.size === 0) { res.writeHead(204); res.end(); return; }
  const tar = spawn("nice", ["-n", "10", "tar", "-cf", "-", "-C", path.join(root, DELTA_DIR), ...dirs.keys()], {
    stdio: ["ignore", "pipe", "ignore"],
  });
  const done = new Promise((resolve, reject) => {
    tar.once("error", reject);
    tar.once("close", (code) => code === 0 ? resolve() : reject(new Error("shard export failed")));
  });
  res.writeHead(200, { "content-type": "application/x-tar", "cache-control": "no-store" });
  try {
    await Promise.all([done, pipeline(tar.stdout, res, { end: false })]);
    res.end();
  } finally {
    if (tar.exitCode === null) tar.kill();
  }
}

function createArchiveWorkerTransport(options) {
  const { dataDir, root, token, commit, getState, report, isBusy, getEpoch = () => 0, prepare, onPublish } = options;
  if (typeof token !== "string" || token.length < 32) throw new Error("archive worker token must be at least 32 characters");
  const base = path.resolve(dataDir);
  const current = root ? path.resolve(root) : resolveRoot(base);
  const releases = path.join(base, ".record-worker", "releases");
  const stages = new Map();
  let staging = false;
  const maxFileBytes = options.maxFileBytes ?? MAX_FILE_BYTES;
  const maxTotalBytes = options.maxTotalBytes ?? MAX_TOTAL_BYTES;
  const maxFiles = options.maxFiles ?? MAX_FILES;

  async function readJson(req, limit = MAX_MANIFEST_BYTES) {
    const chunks = []; let size = 0;
    for await (const chunk of req) { size += chunk.length; if (size > limit) throw httpError(413, "request too large"); chunks.push(chunk); }
    try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { throw httpError(400, "invalid JSON"); }
  }
  function targetFor(rootPath, name) { if (!safeName(name)) throw httpError(400, "invalid archive name"); return path.join(rootPath, ...name.split("/")); }
  async function checkedFile(rootPath, name) {
    const parts = name.split("/"); let dir = rootPath;
    for (const part of parts.slice(0, -1)) {
      dir = path.join(dir, part);
      let st; try { st = await fsp.lstat(dir); } catch (e) { if (e.code === "ENOENT") throw httpError(404, "file unavailable"); throw e; }
      if (!st.isDirectory() || st.isSymbolicLink()) throw httpError(400, "unsafe directory");
    }
    const file = path.join(dir, parts.at(-1));
    let st; try { st = await fsp.lstat(file); } catch (e) { if (e.code === "ENOENT") throw httpError(404, "file unavailable"); throw e; }
    if (!st.isFile() || st.isSymbolicLink()) throw httpError(400, "unsafe file");
    return { file, stat: st };
  }
  async function ensureParents(rootPath, name) {
    const parts = name.split("/"); let dir = rootPath;
    for (const part of parts.slice(0, -1)) {
      dir = path.join(dir, part);
      try { const st = await fsp.lstat(dir); if (!st.isDirectory() || st.isSymbolicLink()) throw httpError(400, "unsafe directory"); }
      catch (e) {
        if (e.code !== "ENOENT") throw e;
        await fsp.mkdir(dir).catch((error) => { if (error.code !== "EEXIST") throw error; });
      }
    }
  }
  async function handler(req, res) {
    try {
      const supplied = req.headers.authorization?.startsWith("Bearer ") ? req.headers.authorization.slice(7) : "";
      const a = Buffer.from(supplied); const b = Buffer.from(token);
      if (a.length !== b.length || !crypto.timingSafeEqual(a, b) || (commit && req.headers["x-archive-worker-commit"] !== commit)) throw httpError(401, "unauthorized");
      const url = new URL(req.url, "http://archive-worker.invalid");
      if (req.method === "GET" && url.pathname === "/state") return json(res, 200, await getState());
      if (req.method === "POST" && url.pathname === "/report") return json(res, 200, await report(await readJson(req)));
      if (req.method === "GET" && url.pathname === "/manifest") return json(res, 200, await listArchiveFiles(current, base));
      if (req.method === "GET" && url.pathname === "/shards") {
        return await streamShards(await fsp.realpath(current), res, url.searchParams.get("version"));
      }
      if (req.method === "GET" && url.pathname === "/file") {
        const name = url.searchParams.get("name"); const stamp = url.searchParams.get("stamp");
        if (!safeName(name) && !isOutsideGenerationInput(name)) throw httpError(400, "invalid archive name");
        const source = isOutsideGenerationInput(name) ? base : await fsp.realpath(current);
        const { file } = await checkedFile(source, name);
        const handle = await fsp.open(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
        try {
          const st = await handle.stat();
          if (!st.isFile() || st.size > maxFileBytes || fileStamp(st) !== stamp) throw httpError(409, "file changed");
          res.writeHead(200, { "content-length": st.size, "content-type": "application/octet-stream", "cache-control": "no-store" });
          return await pipeline(handle.createReadStream({ autoClose: false }), res);
        } finally { await handle.close(); }
      }
      if (req.method === "POST" && url.pathname === "/stage") {
        for (const [id, stage] of stages) {
          if (!stage.committing && !stage.uploading.size && Date.now() - stage.touchedAt > 15 * 60_000) {
            stages.delete(id);
            await fsp.rm(stage.dir, { recursive: true, force: true });
          }
        }
        if (staging || stages.size) throw httpError(409, "publication already staged");
        staging = true;
        try {
          const epoch = getEpoch();
          const body = await readJson(req); const manifest = await listArchiveFiles(current, base);
          if (!body || body.revision !== manifest.revision) throw httpError(409, "stale revision");
          if (!Array.isArray(body.files) || body.files.length > maxFiles || !Array.isArray(body.remove) || body.remove.length > maxFiles) throw httpError(400, "invalid manifest");
          const replacementList = body.replaceShards || [];
          if (!Array.isArray(replacementList) || replacementList.length > MAX_SHARD_DIRS ||
              !replacementList.every((name) => typeof name === "string" && shardDirectory(name))) throw httpError(400, "invalid shard directories");
          const replaceShards = new Set(replacementList);
          const desired = new Map(); let total = 0;
          for (const f of body.files) {
            if (!f || !safeName(f.name) || isArchiveWorkerInputOnly(f.name) || desired.has(f.name) || !Number.isSafeInteger(f.size) || f.size < 0 || f.size > maxFileBytes || !Number.isFinite(f.mtimeMs) || !/^[a-f0-9]{64}$/.test(f.sha256)) throw httpError(400, "invalid file entry");
            const relative = path.relative(DELTA_DIR, f.name);
            if (SHARD_KINDS.includes(relative.split(path.sep)[0]) && !replaceShards.has(path.dirname(relative))) {
              throw httpError(400, "a shard upload must replace its event directory");
            }
            total += f.size;
            if (total > maxTotalBytes) throw httpError(413, "archive exceeds disk bound");
            desired.set(f.name, f);
          }
          const removed = new Set(body.remove);
          if ([...removed].some((n) => !safeName(n) || isArchiveWorkerInputOnly(n) || /^(?:wtt|ittf)-records\//.test(n)) ||
              removed.size !== body.remove.length || [...removed].some((n) => desired.has(n))) throw httpError(400, "invalid removals");
          const unchanged = manifest.files.filter((f) => !isOutsideGenerationInput(f.name) && !desired.has(f.name) && !removed.has(f.name));
          if (unchanged.length + desired.size > maxFiles || total + unchanged.reduce((sum, f) => sum + f.size, 0) > maxTotalBytes) {
            throw httpError(413, "generation exceeds disk bound");
          }
          const disk = await fsp.statfs(base);
          if (disk.bavail * disk.bsize < total + 32 * 1024 * 1024) throw httpError(507, "insufficient space to publish");
          const id = crypto.randomBytes(18).toString("hex"); await fsp.mkdir(releases, { recursive: true });
          for (const entry of await fsp.readdir(releases, { withFileTypes: true })) {
            if (/^stage-[a-f0-9]{36}$/.test(entry.name) && !stages.has(entry.name.slice(6))) {
              await fsp.rm(path.join(releases, entry.name), { recursive: true, force: true });
            }
          }
          const dir = path.join(releases, `stage-${id}`); await fsp.mkdir(dir);
          try {
            const source = await fsp.realpath(current);
            const { dirs } = await listShardDirectories(source);
            await cloneShardDirectories(source, dir, dirs, replaceShards);
            for (let offset = 0; offset < unchanged.length; offset += 16) {
              const linked = await Promise.allSettled(unchanged.slice(offset, offset + 16).map(async ({ name }) => {
                await ensureParents(dir, name);
                const { file } = await checkedFile(source, name);
                await fsp.link(file, targetFor(dir, name));
              }));
              const failure = linked.find((result) => result.status === "rejected");
              if (failure) throw failure.reason;
            }
          } catch (error) { await fsp.rm(dir, { recursive: true, force: true }); throw error; }
          stages.set(id, {
            dir, revision: body.revision, epoch, files: desired, received: new Set(), uploading: new Set(),
            retiredNames: [...removed, ...[...replaceShards].map((name) => `${DELTA_DIR}/${name}`)],
            touchedAt: Date.now(),
          });
          return json(res, 200, { id });
        } finally { staging = false; }
      }
      if (req.method === "PUT" && url.pathname === "/stage/file") {
        const id = url.searchParams.get("id"); const name = url.searchParams.get("name"); const stage = stages.get(id); const expected = stage?.files.get(name);
        if (!stage || !expected) throw httpError(404, "unknown staged file");
        if (stage.committing || stage.uploading.has(name) || stage.received.has(name)) throw httpError(409, "upload already started");
        if (Number(req.headers["content-length"]) !== expected.size) throw httpError(400, "upload length mismatch");
        stage.uploading.add(name);
        const target = targetFor(stage.dir, name);
        const temp = `${target}.upload-${crypto.randomBytes(8).toString("hex")}`;
        let size = 0; const hash = crypto.createHash("sha256");
        const meter = new Transform({ transform(chunk, enc, cb) { size += chunk.length; hash.update(chunk); if (size > expected.size || size > maxFileBytes) return cb(httpError(413, "upload too large")); cb(null, chunk); } });
        try {
          await ensureParents(stage.dir, name);
          await pipeline(req, meter, fs.createWriteStream(temp, { flags: "wx", mode: 0o600 }));
          if (size !== expected.size || hash.digest("hex") !== expected.sha256) throw httpError(400, "upload size or hash mismatch");
          const mtime = Math.trunc(expected.mtimeMs) / 1000 + 0.0005;
          await fsp.utimes(temp, mtime, mtime);
          await fsp.rename(temp, target);
          stage.received.add(name);
          return json(res, 200, { ok: true });
        } finally {
          stage.uploading.delete(name);
          stage.touchedAt = Date.now();
          await fsp.rm(temp, { force: true });
        }
      }
      if (req.method === "POST" && url.pathname === "/commit") {
        const { id } = await readJson(req); const stage = stages.get(id); if (!stage) throw httpError(404, "unknown stage");
        if (stage.committing || isBusy()) throw httpError(409, "archive is busy");
        if (stage.received.size !== stage.files.size || stage.uploading.size) throw httpError(409, "staged file missing");
        stage.committing = true;
        try {
          const changed = [...stage.files.keys()];
          if (prepare && !stage.prepared) await prepare(stage.dir, changed);
          stage.prepared = true;
          const publishedShards = await listShardDirectories(stage.dir);
          const oldReleases = await fsp.readdir(releases);
          const latest = await listArchiveFiles(current, base);
          if (latest.revision !== stage.revision || getEpoch() !== stage.epoch) throw httpError(409, "stale generation");
          if (isBusy()) throw httpError(409, "archive is busy");
          const previous = fs.realpathSync(current);
          const release = path.join(releases, `release-${id}`);
          const next = path.join(path.dirname(current), `current-${id}`);
          // No awaits between the idle check and publication.
          fs.symlinkSync(path.relative(path.dirname(next), release), next, "dir");
          try {
            fs.renameSync(stage.dir, release);
            fs.renameSync(next, current);
          } finally {
            fs.rmSync(next, { force: true });
          }
          stages.delete(id);
          if (onPublish) onPublish(release, [...changed, ...stage.retiredNames]);
          // Keep the previous generation and the original, non-versioned archives.
          void Promise.all(oldReleases
            .filter((name) => /^release-[a-f0-9]{36}$/.test(name))
            .map((name) => path.join(releases, name))
            .filter((dir) => dir !== previous)
            .map((dir) => fsp.rm(dir, { recursive: true, force: true }))).catch(() => {});
          return json(res, 200, { ok: true, shardsVersion: publishedShards.version });
        } finally { stage.committing = false; }
      }
      if (req.method === "POST" && url.pathname === "/cancel") {
        const { id } = await readJson(req); const stage = stages.get(id);
        if (stage?.committing || stage?.uploading.size) throw httpError(409, "archive is busy");
        if (stage) { stages.delete(id); await fsp.rm(stage.dir, { recursive: true, force: true }); }
        return json(res, 200, { ok: true });
      }
      throw httpError(404, "not found");
    } catch (error) {
      if (!res.headersSent) json(res, error.status || 500, { error: error.status ? error.message : "internal error" });
      else res.destroy(error);
    }
  }
  return handler;
}

module.exports = {
  DELTA_DIR, SHARD_KINDS, fileStamp, initializeArchiveRoot, listArchiveFiles, listShardDirectories,
  listChangedShardFiles, createArchiveWorkerTransport, isArchiveWorkerInputOnly,
};
