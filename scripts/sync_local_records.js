"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { Transform, Readable } = require("node:stream");
const { pipeline } = require("node:stream/promises");
const { isAllowedRelativePath } = require("../local_mirror");

const DEFAULT_BASE_URL = "https://ttreport-individual.onrender.com";
const HASH_RE = /^[a-f0-9]{64}$/i;

function validateBaseUrl(value) {
  let url;
  try { url = new URL(value); } catch { throw new Error("Invalid sync base URL"); }
  if (url.username || url.password || url.search || url.hash) throw new Error("Sync base URL must not include credentials, query, or fragment");
  const loopback = url.hostname === "localhost" || url.hostname === "::1" || /^127(?:\.\d{1,3}){3}$/.test(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) throw new Error("Sync URL must use HTTPS, or HTTP on loopback");
  url.pathname = url.pathname.replace(/\/+$/, "");
  return url;
}

function validateManifest(value) {
  if (!value || value.version !== 1 || typeof value.snapshotId !== "string" || !value.snapshotId || !Array.isArray(value.entries)) throw new Error("Invalid sync manifest");
  const seen = new Set();
  const entries = value.entries.map((entry) => {
    if (!entry || !isAllowedRelativePath(entry.path) || seen.has(entry.path) || !Number.isSafeInteger(entry.size) || entry.size < 0 || typeof entry.sha256 !== "string" || !HASH_RE.test(entry.sha256)) throw new Error("Invalid sync manifest entry");
    seen.add(entry.path);
    return { path: entry.path, size: entry.size, sha256: entry.sha256.toLowerCase() };
  }).sort((a, b) => a.path.localeCompare(b.path));
  for (const required of ["translations.ja.json", "rules.json"]) {
    if (!seen.has(required)) throw new Error(`Required sync file is missing: ${required}`);
  }
  return { version: 1, snapshotId: value.snapshotId, generatedAt: typeof value.generatedAt === "string" ? value.generatedAt : null, entries };
}

function sameManifest(a, b) {
  return a.snapshotId === b.snapshotId && JSON.stringify(a.entries) === JSON.stringify(b.entries);
}

function wait(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

function retryAfterMs(response, attempt) {
  const header = response.headers?.get?.("retry-after");
  if (header && /^\d+(?:\.\d+)?$/.test(header)) return Math.min(30000, Number(header) * 1000);
  if (header) {
    const date = Date.parse(header);
    if (Number.isFinite(date)) return Math.max(0, Math.min(30000, date - Date.now()));
  }
  return Math.min(8000, 500 * (2 ** attempt));
}

function pathWithin(parent, child) {
  const relative = path.relative(parent, child);
  return relative && !relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative);
}

async function readCurrent(rootDir) {
  try {
    const raw = await fs.promises.readFile(path.join(rootDir, "current.json"), "utf8");
    const pointer = JSON.parse(raw);
    if (typeof pointer.snapshotDir !== "string" || !pointer.snapshotDir.startsWith("snapshots/")) return null;
    const base = path.resolve(rootDir, pointer.snapshotDir);
    if (!pathWithin(path.resolve(rootDir, "snapshots"), base)) return null;
    const stat = await fs.promises.lstat(base);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return null;
    return pointer;
  } catch { return null; }
}

function checksumTransform(hash, state) {
  return new Transform({
    transform(chunk, encoding, callback) {
      state.size += chunk.length;
      hash.update(chunk);
      callback(null, chunk);
    },
  });
}

async function verifySnapshotFile(file, entry) {
  const stat = await fs.promises.lstat(file);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size !== entry.size) return false;
  const hash = crypto.createHash("sha256");
  await new Promise((resolve, reject) => {
    const input = fs.createReadStream(file);
    input.on("data", (chunk) => hash.update(chunk));
    input.on("error", reject);
    input.on("end", resolve);
  });
  if (hash.digest("hex") !== entry.sha256) return false;
  JSON.parse(await fs.promises.readFile(file, "utf8"));
  return true;
}

function bodyStream(body) {
  if (!body) throw new Error("Sync response has no body");
  if (typeof body.getReader === "function") return Readable.fromWeb(body);
  if (typeof body.pipe === "function") return body;
  throw new Error("Unsupported sync response body");
}

async function syncLocalSnapshot({
  baseUrl,
  rootDir,
  token,
  onProgress = () => {},
  fetchImpl = globalThis.fetch,
  buildIndex,
  seedDir,
} = {}) {
  if (typeof fetchImpl !== "function") throw new Error("Fetch is unavailable");
  if (!token) throw new Error("Local sync token is required");
  const source = validateBaseUrl(baseUrl);
  const root = path.resolve(rootDir || process.env.LOCAL_SEARCH_DIR || path.join(__dirname, "..", "data", "local-search"));
  await fs.promises.mkdir(root, { recursive: true, mode: 0o700 });
  const lockPath = path.join(root, ".sync.lock");
  let lock;
  try { lock = await fs.promises.open(lockPath, "wx", 0o600); } catch (error) {
    if (error.code === "EEXIST") throw new Error("A local sync is already running");
    throw error;
  }
  let snapshotDir;
  try {
    const downloadsDir = path.join(root, "downloads");
    await fs.promises.mkdir(downloadsDir, {recursive: true, mode: 0o700});
    const downloadsStat = await fs.promises.lstat(downloadsDir);
    if (!downloadsStat.isDirectory() || downloadsStat.isSymbolicLink()) throw new Error("Unsafe local download cache directory");
    const previous = await readCurrent(root);
    const previousDir = previous ? path.resolve(root, previous.snapshotDir) : null;
    const currentManifest = previous?.manifest ? validateManifest(previous.manifest) : null;
    const headers = { authorization: `Bearer ${token}`, accept: "application/json" };

    async function request(url, accept) {
      let current = new URL(url);
      for (let redirect = 0; redirect <= 5; redirect += 1) {
        let response;
        for (let attempt = 0; attempt < 5; attempt += 1) {
          response = await fetchImpl(current, { headers: { ...headers, accept }, redirect: "manual", signal: AbortSignal.timeout(30000) });
          if (response.status !== 429) break;
          if (attempt === 4) throw new Error("Local sync server is rate limiting requests");
          await wait(retryAfterMs(response, attempt));
        }
        if (response.status >= 300 && response.status < 400) {
          const location = response.headers?.get?.("location");
          if (!location || redirect === 5) throw new Error("Invalid local sync redirect");
          const next = new URL(location, current);
          if (next.origin !== source.origin) throw new Error("Cross-origin local sync redirect refused");
          current = next;
          continue;
        }
        if (response.status === 409) throw Object.assign(new Error("Remote manifest changed during sync"), { code: "REMOTE_CHANGED" });
        if (!response.ok) throw new Error(`Local sync request failed (HTTP ${response.status})`);
        return response;
      }
      throw new Error("Too many local sync redirects");
    }

    for (let syncAttempt = 0; syncAttempt < 2; syncAttempt += 1) {
      const manifestUrl = new URL("/api/admin/local-sync-manifest", source);
      let response;
      try { response = await request(manifestUrl, "application/json"); } catch (error) {
        if (error.code === "REMOTE_CHANGED" && syncAttempt === 0) continue;
        throw error;
      }
      let manifest;
      try { manifest = validateManifest(await response.json()); } catch (error) { throw new Error(`Invalid sync manifest: ${error.message}`); }
      snapshotDir = path.join(root, "snapshots", `${Date.now()}-${crypto.randomBytes(6).toString("hex")}`);
      await fs.promises.mkdir(snapshotDir, { recursive: true, mode: 0o700 });
      try {
      let downloadedFiles = 0;
      let reusedFiles = 0;
      let seedMissingFiles = 0;
      let seedMissingBytes = 0;
      for (let index = 0; index < manifest.entries.length; index += 1) {
        const entry = manifest.entries[index];
        const destination = path.join(snapshotDir, ...entry.path.split("/"));
        await fs.promises.mkdir(path.dirname(destination), { recursive: true, mode: 0o700 });
        let reused = false;
        const cachedFile = path.join(downloadsDir, `${entry.sha256}.json`);
        if (await verifySnapshotFile(cachedFile, entry).catch(() => false)) {
          await fs.promises.link(cachedFile, destination);
          reused = true;
        }
        const previousEntry = currentManifest?.entries.find((item) => item.path === entry.path && item.size === entry.size && item.sha256 === entry.sha256);
        if (!reused && previousEntry && previousDir) {
          const previousFile = path.join(previousDir, ...entry.path.split("/"));
          try {
            const stat = await fs.promises.lstat(previousFile);
            if (stat.isFile() && !stat.isSymbolicLink()) {
              await fs.promises.link(previousFile, destination);
              reused = await verifySnapshotFile(destination, entry).catch(() => false);
              if (!reused) await fs.promises.rm(destination, { force: true });
            }
          } catch (error) {
            if (error.code !== "ENOENT" && error.code !== "EXDEV" && error.code !== "EPERM" && error.code !== "EACCES") throw error;
          }
        }
        let seeded = false;
        if (!reused && !currentManifest && seedDir) {
          const seedRoot = path.resolve(seedDir);
          const seedFile = path.join(seedRoot, ...entry.path.split("/"));
          const seedRootReal = await fs.promises.realpath(seedRoot).catch(() => null);
          const seedReal = await fs.promises.realpath(seedFile).catch(() => null);
          if (seedRootReal && seedReal && pathWithin(seedRootReal, seedReal)) {
            const stat = await fs.promises.lstat(seedFile);
            if (stat.isFile() && !stat.isSymbolicLink() && stat.size === entry.size) {
              const hash = crypto.createHash("sha256");
              const input = fs.createReadStream(seedFile);
              const actual = await new Promise((resolve, reject) => {
                input.on("data", (chunk) => hash.update(chunk));
                input.on("error", reject);
                input.on("end", () => resolve(hash.digest("hex")));
              });
              if (actual === entry.sha256) {
                await fs.promises.copyFile(seedFile, destination, fs.constants.COPYFILE_EXCL);
                reused = await verifySnapshotFile(destination, entry).catch(() => false);
                if (!reused) await fs.promises.rm(destination, { force: true });
                seeded = reused;
              }
            }
          }
        }
        if (!currentManifest && seedDir && !seeded) {
          seedMissingFiles += 1;
          seedMissingBytes += entry.size;
        }
        if (reused) {
          reusedFiles += 1;
        } else {
          const fileUrl = new URL("/api/admin/local-sync-file", source);
          fileUrl.searchParams.set("path", entry.path);
          fileUrl.searchParams.set("sha256", entry.sha256);
          const fileResponse = await request(fileUrl, "application/octet-stream");
          const temporary = `${destination}.part-${crypto.randomBytes(4).toString("hex")}`;
          const state = { size: 0 };
          const hash = crypto.createHash("sha256");
          try {
            await pipeline(bodyStream(fileResponse.body), checksumTransform(hash, state), fs.createWriteStream(temporary, { flags: "wx", mode: 0o600 }));
            const actualHash = hash.digest("hex");
            if (actualHash !== entry.sha256 || state.size !== entry.size) throw new Error(`Downloaded file failed integrity check: ${entry.path}`);
            JSON.parse(await fs.promises.readFile(temporary, "utf8"));
            await fs.promises.rename(temporary, destination);
          } catch (error) {
            await fs.promises.rm(temporary, { force: true });
            throw error;
          }
          downloadedFiles += 1;
        }
        if (!(await verifySnapshotFile(cachedFile, entry).catch(() => false))) {
          await fs.promises.rm(cachedFile, {force: true});
          await fs.promises.link(destination, cachedFile);
        }
        onProgress({ path: entry.path, index: index + 1, total: manifest.entries.length, reused, downloadedFiles, reusedFiles });
      }

      for (const entry of manifest.entries) {
        await fs.promises.chmod(path.join(snapshotDir, ...entry.path.split("/")), 0o444);
      }
      if (typeof buildIndex === "function") await buildIndex(snapshotDir, manifest);
      else {
        const enginePath = path.join(__dirname, "..", "local_search_engine.js");
        if (!fs.existsSync(enginePath)) throw new Error("Local search index builder is unavailable; supply buildIndex");
        const engine = require(enginePath);
        if (typeof engine.buildLocalIndex !== "function") throw new Error("Local search index builder is unavailable");
        await engine.buildLocalIndex(snapshotDir, manifest);
      }

      const confirmResponse = await request(manifestUrl, "application/json");
      let confirmed;
      try { confirmed = validateManifest(await confirmResponse.json()); } catch { throw new Error("Invalid sync confirmation manifest"); }
      if (!sameManifest(manifest, confirmed)) {
        await fs.promises.rm(snapshotDir, { recursive: true, force: true });
        snapshotDir = null;
        if (syncAttempt === 0) continue;
        throw new Error("Remote data changed repeatedly during sync");
      }

      const pointer = {
        version: 1,
        snapshotId: manifest.snapshotId,
        snapshotDir: path.relative(root, snapshotDir).split(path.sep).join("/"),
        syncedAt: new Date().toISOString(),
        sourceUrl: source.origin,
        fileCount: manifest.entries.length,
        downloadedFiles,
        reusedFiles,
        seedMissingFiles,
        seedMissingBytes,
        manifest,
      };
      const pointerTemp = path.join(root, `.current-${crypto.randomBytes(6).toString("hex")}.tmp`);
      await fs.promises.writeFile(pointerTemp, `${JSON.stringify(pointer, null, 2)}\n`, { flag: "wx", mode: 0o600 });
      await fs.promises.rename(pointerTemp, path.join(root, "current.json"));
      snapshotDir = null;
      return pointer;
      } catch (error) {
        if (snapshotDir) await fs.promises.rm(snapshotDir, { recursive: true, force: true });
        snapshotDir = null;
        if (error.code === "REMOTE_CHANGED" && syncAttempt === 0) continue;
        throw error;
      }
    }
    throw new Error("Local sync failed");
  } finally {
    if (snapshotDir) await fs.promises.rm(snapshotDir, { recursive: true, force: true }).catch(() => {});
    await lock.close().catch(() => {});
    await fs.promises.unlink(lockPath).catch(() => {});
  }
}

function parseArgs(args) {
  const hasCommand = Boolean(args[0] && !args[0].startsWith("--"));
  const options = { command: hasCommand ? args[0] : "sync" };
  if (!["sync", "status"].includes(options.command)) throw new Error("Usage: sync_local_records.js [sync|status] [--root DIR] [--url URL]");
  for (let i = hasCommand ? 1 : 0; i < args.length; i += 1) {
    if (!["--root", "--url"].includes(args[i]) || !args[i + 1]) throw new Error("Usage: sync_local_records.js [sync|status] [--root DIR] [--url URL]");
    options[args[i] === "--root" ? "rootDir" : "baseUrl"] = args[++i];
  }
  return options;
}

async function main(args = process.argv.slice(2)) {
  const options = parseArgs(args);
  const root = path.resolve(options.rootDir || process.env.LOCAL_SEARCH_DIR || path.join(__dirname, "..", "data", "local-search"));
  if (options.command === "status") {
    const pointer = await readCurrent(root);
    if (!pointer) throw new Error("No local snapshot is published");
    process.stdout.write(`${JSON.stringify({ snapshotId: pointer.snapshotId, snapshotDir: pointer.snapshotDir, syncedAt: pointer.syncedAt, sourceUrl: pointer.sourceUrl, fileCount: pointer.fileCount, downloadedFiles: pointer.downloadedFiles, reusedFiles: pointer.reusedFiles, seedMissingFiles: pointer.seedMissingFiles, seedMissingBytes: pointer.seedMissingBytes }, null, 2)}\n`);
    return pointer;
  }
  const token = process.env.LOCAL_SYNC_ADMIN_TOKEN || process.env.ADMIN_TOKEN;
  const baseUrl = options.baseUrl || process.env.LOCAL_SYNC_BASE_URL || DEFAULT_BASE_URL;
  const pointer = await syncLocalSnapshot({
    baseUrl, rootDir: root, token,
    seedDir: path.resolve(__dirname, ".."),
    buildIndex: async (snapshotDir, manifest) => {
      const engine = require("../local_search_engine");
      if (typeof engine.buildLocalIndex !== "function") throw new Error("Local search index builder is unavailable");
      await engine.buildLocalIndex(snapshotDir, manifest);
    },
    onProgress: ({ index, total }) => { if (index === 1 || index % 50 === 0 || index === total) process.stderr.write(`Synced ${index}/${total} files\n`); },
  });
  process.stdout.write(`${JSON.stringify({ snapshotId: pointer.snapshotId, snapshotDir: pointer.snapshotDir, fileCount: pointer.fileCount, downloadedFiles: pointer.downloadedFiles, reusedFiles: pointer.reusedFiles, seedMissingFiles: pointer.seedMissingFiles, seedMissingBytes: pointer.seedMissingBytes }, null, 2)}\n`);
  if (pointer.seedMissingFiles > 0) {
    process.stderr.write(`Warning: ${pointer.seedMissingFiles} files (${pointer.seedMissingBytes} bytes) were not reusable from the repository seed and were downloaded.\n`);
  }
  return pointer;
}

if (require.main === module) main().catch((error) => {
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 1;
});

module.exports = { syncLocalSnapshot, validateBaseUrl, validateManifest, main };
