#!/usr/bin/env node

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const readline = require("node:readline");
const { spawn } = require("node:child_process");
const { pipeline } = require("node:stream/promises");
const { DELTA_DIR, SHARD_KINDS, fileStamp, listArchiveFiles, listShardDirectories, listChangedShardFiles, isArchiveWorkerInputOnly } = require("./archive_worker_transport");

const BASE = path.resolve(process.env.DATA_DIR || "/var/data");
const WEB_BASE = path.join(BASE, ".record-worker", "current");
const TOKEN = process.env.ARCHIVE_WORKER_TOKEN || "";
const HOST = process.env.ARCHIVE_WORKER_HOST || "";
const PORT = Number(process.env.ARCHIVE_WORKER_PORT || 3101);
const COMMIT = process.env.RENDER_GIT_COMMIT || "";
const STATE_FILE = path.join(BASE, ".archive-worker-state.json");
const POLL_MS = 12_000;
const RETRY_MS = 5 * 60_000;
const VALID_KINDS = new Set(["events", "crawl", "h2h", "audit", "names", "zennihon"]);
const NEVER_UPLOAD = /(^|\/)(?:\.env[^/]*|secrets?[^/]*|.*\.pem)$/i;

function now() { return new Date(); }
function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }
function isoDayJst(date = now()) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Tokyo", year: "numeric", month: "2-digit", day: "2-digit" }).format(date);
}
function dueNightly(date = now()) {
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Tokyo", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(date);
  const hour = Number(process.env.WTT_NIGHTLY_CRAWL_HOUR_JST || 3);
  const minute = Number(process.env.WTT_NIGHTLY_CRAWL_MINUTE_JST || 30);
  return Number(parts.find((p) => p.type === "hour")?.value) * 60 + Number(parts.find((p) => p.type === "minute")?.value) >= hour * 60 + minute;
}
function nightlyDate(date = now()) {
  return isoDayJst(dueNightly(date) ? date : new Date(+date - 24 * 60 * 60_000));
}
function nightlyCrawlArgs(date = now()) {
  const month = (offset) => new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + offset, 1)).toISOString().slice(0, 7);
  return ["--newest-first", "--audit-coverage", "--include-para-backlog", "--keep-raw",
    "--from", process.env.WTT_NIGHTLY_CRAWL_FROM || month(-2),
    "--to", process.env.WTT_NIGHTLY_CRAWL_TO || month(1),
    "--limit", process.env.WTT_NIGHTLY_CRAWL_LIMIT || "20",
    "--delay-ms", process.env.WTT_NIGHTLY_CRAWL_DELAY_MS || "2000",
    "--take", process.env.WTT_NIGHTLY_CRAWL_TAKE || "1200"];
}
function safeName(name) {
  if (typeof name !== "string" || !name || name.includes("\\") || name.startsWith("/")
      || name.split("/").some((part) => !part || part === "." || part === "..") || NEVER_UPLOAD.test(name)) {
    throw new Error("Invalid archive path");
  }
  return name;
}
function localPath(name) {
  const safe = safeName(name);
  const target = path.resolve(WEB_BASE, safe);
  if (target !== WEB_BASE && !target.startsWith(`${WEB_BASE}${path.sep}`)) throw new Error("Invalid archive path");
  return target;
}
function loadState() {
  try { return { tokens: {}, ...JSON.parse(fs.readFileSync(STATE_FILE, "utf8")) }; }
  catch { return { tokens: {} }; }
}
function saveState(state) {
  fs.mkdirSync(BASE, { recursive: true });
  const tmp = `${STATE_FILE}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state));
  fs.renameSync(tmp, STATE_FILE);
}
function digestFile(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash("sha256");
    const input = fs.createReadStream(filePath);
    input.on("error", reject);
    input.on("data", (chunk) => hash.update(chunk));
    input.on("end", () => resolve(hash.digest("hex")));
  });
}
function requestUrl(route) {
  if (!HOST) throw new Error("ARCHIVE_WORKER_HOST is required");
  return `http://${HOST}:${PORT}${route}`;
}
async function rpc(route, options = {}) {
  if (!TOKEN) throw new Error("ARCHIVE_WORKER_TOKEN is required");
  const { timeoutMs = 60_000, ...request } = options;
  const response = await fetch(requestUrl(route), {
    ...request,
    redirect: "error",
    duplex: request.body?.pipe ? "half" : undefined,
    headers: { authorization: `Bearer ${TOKEN}`, "x-archive-worker-commit": COMMIT, ...request.headers },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok || response.status >= 300) {
    const body = await response.text().catch(() => "");
    await response.body?.cancel().catch(() => {});
    const reason = body.slice(0, 500);
    const error = new Error(`Archive RPC ${response.status}: ${reason || response.statusText}`);
    error.status = response.status;
    error.code = response.status === 409 ? (/busy/i.test(reason) ? "ARCHIVE_BUSY" : "ARCHIVE_STALE") : "ARCHIVE_RPC";
    throw error;
  }
  return response;
}
async function rpcJson(route, options) { return (await rpc(route, options)).json(); }
function postJson(route, body, timeoutMs) {
  return rpcJson(route, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), timeoutMs });
}

async function restoreShards(state, manifest) {
  const local = await listShardDirectories(WEB_BASE);
  if (state.shardsVersion === manifest.shardsVersion && state.shardsLocalVersion === local.version) return local;
  const response = await rpc(`/shards?version=${encodeURIComponent(manifest.shardsVersion)}`, { timeoutMs: 300_000 });
  const deltaDir = localPath(DELTA_DIR);
  const staging = `${deltaDir}.download`;
  await fs.promises.rm(staging, { recursive: true, force: true });
  await Promise.all(SHARD_KINDS.map((kind) => fs.promises.rm(path.join(deltaDir, kind), { recursive: true, force: true })));
  if (response.status !== 204) {
    console.info(`[archive-worker] syncing ${manifest.shardDirectories} H2H shard directories`);
    await fs.promises.mkdir(staging, { recursive: true });
    const tar = spawn("tar", ["-xf", "-", "-C", staging], { stdio: ["pipe", "ignore", "ignore"] });
    const done = new Promise((resolve, reject) => {
      tar.once("error", reject);
      tar.once("close", (code) => code === 0 ? resolve() : reject(new Error("shard extraction failed")));
    });
    try {
      await Promise.all([done, pipeline(response.body, tar.stdin)]);
      const imported = await listShardDirectories(WEB_BASE, staging);
      if (imported.dirs.size !== manifest.shardDirectories) throw new Error("Incomplete H2H shard snapshot");
      fs.mkdirSync(deltaDir, { recursive: true });
      for (const kind of SHARD_KINDS) {
        await fs.promises.rename(path.join(staging, kind), path.join(deltaDir, kind)).catch((error) => {
          if (error.code !== "ENOENT") throw error;
        });
      }
    } finally {
      if (tar.exitCode === null) tar.kill();
      await fs.promises.rm(staging, { recursive: true, force: true });
    }
  }
  const synced = await listShardDirectories(WEB_BASE);
  state.shardsVersion = manifest.shardsVersion;
  state.shardsLocalVersion = synced.version;
  return synced;
}

async function restoreSnapshot(state) {
  const manifest = await rpcJson("/manifest", { timeoutMs: 120_000 });
  if (!manifest || typeof manifest.revision !== "string" || typeof manifest.shardsVersion !== "string" || !Array.isArray(manifest.files)) throw new Error("Invalid Web manifest");
  const shards = await restoreShards(state, manifest);
  const desired = new Map(manifest.files.map((f) => [safeName(f.name), f]));
  const local = new Map((await listArchiveFiles(WEB_BASE)).files.map((file) => [file.name, file]));
  for (const name of local.keys()) if (!desired.has(name)) fs.rmSync(localPath(name), { force: true });
  let downloaded = 0;
  for (const [name, source] of desired) {
    const current = local.get(name);
    const saved = state.tokens[name];
    if (current && saved?.source === source.stamp && saved?.local === current.stamp) continue;
    const target = localPath(name);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const response = await rpc(`/file?name=${encodeURIComponent(name)}&stamp=${encodeURIComponent(source.stamp)}`);
    const temp = `${target}.archive-worker.part`;
    try {
      await pipeline(response.body, fs.createWriteStream(temp, { mode: 0o600 }));
      const stat = fs.statSync(temp);
      if (stat.size !== source.size) throw new Error(`Snapshot length mismatch: ${name}`);
      const mtime = Math.trunc(source.mtimeMs) / 1000 + 0.0005;
      fs.utimesSync(temp, mtime, mtime);
      fs.renameSync(temp, target);
    } catch (error) { fs.rmSync(temp, { force: true }); throw error; }
    state.tokens[name] = { source: source.stamp, local: fileStamp(fs.statSync(target)) };
    if (++downloaded % 200 === 0) saveState(state);
  }
  for (const key of Object.keys(state.tokens)) if (!desired.has(key)) delete state.tokens[key];
  saveState(state);
  return { revision: manifest.revision, localFiles: (await listArchiveFiles(WEB_BASE)).files, shards, downloaded };
}
function validateJob(job) {
  if (!job || typeof job.id !== "string" || !VALID_KINDS.has(job.kind)) return false;
  if (job.kind === "events" && (!Array.isArray(job.eventIds) || !job.eventIds.length || !job.eventIds.every((id) => /^(?:\d{1,8}|TTE\d+)$/i.test(String(id))))) return false;
  return !job.args || (Array.isArray(job.args) && job.args.every((arg) => typeof arg === "string" && !/[\0\r\n]/.test(arg)));
}
function commandFor(job) {
  if (job.kind === "crawl") {
    const allowed = new Set(["--newest-first", "--audit-coverage", "--keep-raw", "--event", "--limit", "--take", "--from", "--to", "--delay-ms", "--force", "--skip-h2h-index", "--include-active", "--include-para-backlog", "--para-only"]);
    const valueFlags = new Set(["--event", "--limit", "--take", "--from", "--to", "--delay-ms"]);
    const args = [];
    for (let i = 0; i < (job.args || []).length; i += 1) {
      const flag = job.args[i];
      if (!allowed.has(flag)) continue;
      if (valueFlags.has(flag)) {
        const value = job.args[i + 1];
        const valid = flag === "--event" ? /^(?:(?:\d{1,8}|TTE\d+)(?:,(?:\d{1,8}|TTE\d+))*)$/i.test(value || "")
          : ["--limit", "--take", "--delay-ms"].includes(flag) ? /^\d{1,7}$/.test(value || "")
            : /^\d{4}-\d{2}$/.test(value || "");
        if (!valid) throw new Error(`Invalid crawl option: ${flag}`);
        args.push(flag, job.args[++i]);
      } else args.push(flag);
    }
    if (!args.includes("--keep-raw")) args.push("--keep-raw");
    return ["crawl_wtt_archives.js", args];
  }
  if (job.kind === "h2h") return ["server.js", ["--build-head-to-head-index"]];
  if (job.kind === "audit") return ["server.js", ["--archive-worker-audit"]];
  if (job.kind === "names") return ["server.js", ["--archive-worker-names"]];
  if (job.kind === "zennihon") return ["zennihon_search.js", []];
  return ["server.js", ["--archive-worker-events", "--event", job.eventIds.join(",")]];
}
async function runChild(job) {
  const [script, args] = commandFor(job);
  const logs = [];
  let logBytes = 0;
  let summary = "";
  const maxLogBytes = 48 * 1024;
  const child = spawn(process.execPath, ["-r", "./runtime_legacy_ittf_patch.js", script, ...args], {
    cwd: __dirname,
    env: {
      ...process.env,
      NODE_OPTIONS: `${process.env.NODE_OPTIONS || ""} --max-old-space-size=160 --max-semi-space-size=4`,
      DATA_DIR: WEB_BASE,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const readers = [child.stdout, child.stderr].map((stream) => {
    const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
    rl.on("line", (raw) => {
      const line = raw.slice(0, 2000);
      if (/done: archived=\d+ repaired=\d+ skipped=\d+ failed=\d+ derivedFailed=\d+/i.test(line)) summary = line;
      if (logBytes + line.length <= maxLogBytes) { logs.push(line); logBytes += line.length; }
      process.stdout.write(`[${job.kind}] ${line.slice(0, 1000)}\n`);
    });
    return new Promise((resolve) => rl.once("close", resolve));
  });
  const outcome = await new Promise((resolve, reject) => { child.once("error", reject); child.once("close", (code, signal) => resolve({ code, signal })); });
  await Promise.all(readers);
  if (summary && !logs.includes(summary)) logs.push(summary);
  const journal = path.join(BASE, ".archive-worker-last-result.json");
  const temp = `${journal}.${process.pid}.tmp`;
  fs.writeFileSync(temp, JSON.stringify({ jobId: job.id, kind: job.kind, ...outcome, summary, finishedAt: now().toISOString() }));
  fs.renameSync(temp, journal);
  return { ...outcome, logs, summary };
}
function validateDerivedOutput(job, result) {
  if (job.kind !== "crawl") return result.code === 0;
  const partial = job.reportKind === "nightly" && /^done: archived=\d+ repaired=\d+ skipped=\d+ failed=[1-9]\d* derivedFailed=0$/i.test(result.summary || "");
  if (result.code !== 0 && !(result.code === 1 && partial)) return false;
  if (result.signal || result.logs.some((line) => /derivedFailed=[1-9]|out of memory|heap out of memory/i.test(line))) return false;
  const candidates = ["wtt-archive-index.json", "wtt-date-index.json", "wtt-search-index.json"];
  for (const name of candidates) {
    const file = localPath(name);
    if (!fs.existsSync(file)) continue;
    try { JSON.parse(fs.readFileSync(file, "utf8")); } catch { return false; }
  }
  return fs.existsSync(localPath("wtt-archive-index.json"));
}
async function publishChanges(baseline, state = {}) {
  const { files } = await listArchiveFiles(WEB_BASE);
  const before = new Map(baseline.localFiles.map((f) => [f.name, f]));
  const changed = [];
  for (const file of files) {
    if (NEVER_UPLOAD.test(file.name) || isArchiveWorkerInputOnly(file.name)) continue;
    if (before.get(file.name)?.stamp === file.stamp) continue;
    changed.push({ name: file.name, size: file.size, mtimeMs: file.mtimeMs, sha256: await digestFile(localPath(file.name)) });
  }
  const remaining = new Set(files.map((file) => file.name));
  const remove = [...before.keys()].filter((name) => !remaining.has(name) && !isArchiveWorkerInputOnly(name) &&
    !/^(?:wtt|ittf)-records\//.test(name));
  const shards = await listShardDirectories(WEB_BASE);
  const replaceShards = new Set([...shards.dirs].filter(([name, stamp]) => baseline.shards.dirs.get(name) !== stamp).map(([name]) => name));
  for (const name of baseline.shards.dirs.keys()) if (!shards.dirs.has(name)) replaceShards.add(name);
  const shardFiles = await listChangedShardFiles(WEB_BASE, [...replaceShards].filter((name) => shards.dirs.has(name)));
  for (const file of shardFiles) changed.push({ ...file, sha256: await digestFile(localPath(file.name)) });
  if (!changed.length && !remove.length && !replaceShards.size) return 0;
  // Recompute on a stale revision; a delta built against it must not be rebased.
  let stage;
  try {
    stage = await postJson("/stage", { revision: baseline.revision, files: changed, remove, replaceShards: [...replaceShards] }, 120_000);
    for (const file of changed) {
      const body = fs.createReadStream(localPath(file.name));
      const response = await rpc(`/stage/file?id=${encodeURIComponent(stage.id)}&name=${encodeURIComponent(file.name)}`, {
        method: "PUT", headers: { "content-type": "application/octet-stream", "content-length": String(file.size) }, body,
      });
      await response.body.cancel();
    }
    for (let attempt = 0; ; attempt += 1) {
      try {
        const committed = await postJson("/commit", { id: stage.id }, 120_000);
        state.shardsVersion = committed.shardsVersion;
        state.shardsLocalVersion = shards.version;
        saveState(state);
        return changed.length + remove.length;
      } catch (error) {
        if (error.code !== "ARCHIVE_BUSY" || attempt >= 19) throw error;
        await sleep(3000);
      }
    }
  } catch (error) {
    if (stage?.id) await postJson("/cancel", { id: stage.id }).catch(() => {});
    throw error;
  }
}
async function processJob(job, state) {
  const startedAt = now().toISOString();
  const meta = { kind: job.reportKind || job.kind, jobIds: [job.id], startedAt };
  const progress = (phase) => postJson("/report", { ...meta, status: "running", phase });
  try {
    await progress("syncing");
    const baseline = await restoreSnapshot(state);
    console.info(`[archive-worker] ${meta.kind}: synced ${baseline.downloaded} files; processing`);
    await progress("processing");
    const result = await runChild(job);
    if (!validateDerivedOutput(job, result)) throw new Error(`Job ${job.id} exited ${result.code} or produced invalid derived output`);
    await progress("publishing");
    const published = await publishChanges(baseline, state);
    const message = `Published ${published} file(s)${result.summary ? `; ${result.summary}` : ""}`;
    await postJson("/report", { ...meta, status: "complete", message });
    console.info(`[archive-worker] ${meta.kind}: ${message}`);
    return true;
  } catch (error) {
    const message = String(error.message || error).slice(0, 240);
    console.error(`[archive-worker] ${meta.kind}: ${message}`);
    await postJson("/report", { ...meta, status: "failed", message }).catch(() => {});
    return false;
  }
}
async function runOnce(state, api = {}) {
  const getState = api.getState || (() => rpcJson("/state"));
  const executeJob = api.executeJob || ((job) => processJob(job, state));
  const persist = api.persistState || saveState;
  const date = api.date || now();
  const day = nightlyDate(date);
  const payload = await getState();
  const jobs = Array.isArray(payload.jobs) ? payload.jobs.filter(validateJob) : [];
  const lastNightlyAt = new Date(payload.lastNightly?.finishedAt || 0);
  if (payload.lastNightly?.status === "complete" && Number.isFinite(+lastNightlyAt) && nightlyDate(lastNightlyAt) === day && state.lastNightlyDate !== day) {
    state.lastNightlyDate = day;
    persist(state);
  }
  state.jobRetries ||= {};
  const ids = new Set(jobs.map((job) => job.id));
  for (const id of Object.keys(state.jobRetries)) if (!ids.has(id)) delete state.jobRetries[id];
  if (process.env.WTT_NIGHTLY_CRAWL_ENABLED !== "0" && state.lastNightlyDate !== day &&
      (state.nightlyRetry?.day !== day || +date >= state.nightlyRetry.at)) {
    const complete = await executeJob({ id: `nightly-${day}`, kind: "crawl", reportKind: "nightly", args: nightlyCrawlArgs(date) });
    if (complete) {
      state.lastNightlyDate = day;
      delete state.nightlyRetry;
    } else {
      state.nightlyRetry = { day, at: Date.now() + 30 * 60_000 };
    }
    persist(state);
    return;
  }
  const eligible = ({ id }) => !state.jobRetries[id] || +date >= state.jobRetries[id].at;
  const job = jobs.find((entry) => entry.kind !== "names" && eligible(entry)) || jobs.find(eligible);
  if (job) {
    if (await executeJob(job)) delete state.jobRetries[job.id];
    else state.jobRetries[job.id] = { at: Date.now() + RETRY_MS };
    persist(state);
  }
}
async function main() {
  fs.mkdirSync(BASE, { recursive: true });
  fs.mkdirSync(WEB_BASE, { recursive: true });
  const state = loadState();
  if (state.deployment !== COMMIT) {
    state.deployment = COMMIT;
    delete state.nightlyRetry;
    state.jobRetries = {};
  }
  console.info("[archive-worker] watching production archive queue");
  while (true) {
    try { await runOnce(state); }
    catch (error) { process.stderr.write(`[archive-worker] ${String(error.message || error).slice(0, 1000)}\n`); }
    await sleep(POLL_MS);
  }
}

module.exports = { dueNightly, isoDayJst, nightlyDate, safeName, validateJob, commandFor, restoreSnapshot, publishChanges, runOnce };
if (require.main === module) main().catch((error) => { process.stderr.write(`[archive-worker] ${error.message}\n`); process.exitCode = 1; });
