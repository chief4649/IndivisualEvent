const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { getWttCategoryArchiveSignature } = require("../extract_individual_matches");
const { buildEventCategoryIndex, readStoredEventCategories, writeStoredEventCategories } = require("../event_category_index");

const EVENT_ID = "98989";
const men = { categoryName: "Men Singles", gender: "men", discipline: "singles" };
const women = { categoryName: "Women Singles", gender: "women", discipline: "singles" };

async function setup(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "event-category-index-test-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const options = {
    wttArchiveDir: path.join(dir, "wtt-records"),
    wttDateIndexPath: path.join(dir, "wtt-date-index.json"),
    wttArchiveIndexPath: path.join(dir, "wtt-archive-index.json"),
  };
  await fs.mkdir(options.wttArchiveDir);
  await fs.writeFile(options.wttDateIndexPath, JSON.stringify({ [EVENT_ID]: { startDate: "2024-02-01", endDate: "2024-02-04" } }));
  const archive = path.join(options.wttArchiveDir, `${EVENT_ID}.json`);
  const writeOriginal = (rows) => fs.writeFile(archive, JSON.stringify(rows.map((category, index) => ({
    ...category, matchType: "individual", id: index, eventId: EVENT_ID, competitors: [], startDateLocal: "2024-02-03",
  }))));
  await writeOriginal([men]);
  return { dir, options, writeOriginal };
}

test("a saved category index stays valid until the original changes", async (t) => {
  const { dir, options, writeOriginal } = await setup(t);
  const indexDir = path.join(dir, "index");
  const initial = await buildEventCategoryIndex(EVENT_ID, options);
  assert.deepEqual(initial.rows, [men]);
  writeStoredEventCategories(indexDir, EVENT_ID, initial);
  assert.deepEqual(readStoredEventCategories(indexDir, EVENT_ID, getWttCategoryArchiveSignature(EVENT_ID, options)), [men]);

  await writeOriginal([men, women, women]);
  const updated = await buildEventCategoryIndex(EVENT_ID, options);
  assert.notEqual(updated.signature, initial.signature);
  assert.equal(readStoredEventCategories(indexDir, EVENT_ID, updated.signature), null);
  assert.deepEqual(updated.rows, [men, women]);
  writeStoredEventCategories(indexDir, EVENT_ID, updated);
  assert.deepEqual(readStoredEventCategories(indexDir, EVENT_ID, updated.signature), [men, women]);

  await fs.writeFile(path.join(indexDir, `${EVENT_ID}.json`), "{");
  assert.equal(readStoredEventCategories(indexDir, EVENT_ID, updated.signature), null);
  await fs.writeFile(options.wttDateIndexPath, JSON.stringify({ [EVENT_ID]: { endDate: "2099-02-04" } }));
  assert.equal(await buildEventCategoryIndex(EVENT_ID, options), null, "live events must keep using live data");
});

test("the categories endpoint serves its persisted index while the heavy API is occupied", { timeout: 12000 }, async (t) => {
  const { dir, options, writeOriginal } = await setup(t);
  await writeOriginal([men, women]);
  const newer = new Date(Date.now() + 60_000);
  await fs.utimes(options.wttDateIndexPath, newer, newer);
  const child = spawn(process.execPath, ["-e", `
    const {Server} = require("node:http");
    const listen = Server.prototype.listen;
    Server.prototype.listen = function (...args) {
      this.once("listening", () => process.send(this.address().port));
      return listen.apply(this, args);
    };
    global.fetch = async () => {
      process.send("upstream-started");
      await new Promise(() => {});
    };
    require("./server");
  `], {
    cwd: path.join(__dirname, ".."),
    env: {
      ...process.env, DATA_DIR: dir, PORT: "0", HOST: "127.0.0.1", ADMIN_TOKEN: "", VIEWER_PASSWORD: "",
      SKIP_RUNTIME_ARCHIVE_SYNC: "1", AUTO_DERIVED_INDEX_DISABLED: "1", WTT_NIGHTLY_CRAWL_ENABLED: "0",
      HEAVY_API_MAX_CONCURRENT: "1", HEAD_TO_HEAD_QUERY_WORKER_WARMUP: "0", TEAM_TRANSLATIONS_BASE_URL: "",
    },
    stdio: ["ignore", "ignore", "inherit", "ipc"],
  });
  t.after(async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const stopped = once(child, "exit");
    child.kill();
    await stopped;
  });
  const [port] = await once(child, "message", { signal: AbortSignal.timeout(5000) });
  const base = `http://127.0.0.1:${port}/api`;
  const url = `${base}/categories?source=wtt&event=${EVENT_ID}`;
  const first = await fetch(url, { signal: AbortSignal.timeout(3000) });
  assert.equal(first.status, 200);
  assert.equal(first.headers.get("x-event-category-index"), "rebuilt");
  assert.deepEqual((await first.json()).categories.map((item) => item.value), ["Men Singles", "Women Singles"]);

  const upstream = once(child, "message", { signal: AbortSignal.timeout(3500) });
  const abort = new AbortController();
  const busy = fetch(`${base}/individual-matches?event=98990`, { signal: abort.signal }).catch((error) => error);
  try {
    const [started] = await upstream;
    assert.equal(started, "upstream-started");
    const fast = await fetch(`${url}&gender=women`, { signal: AbortSignal.timeout(2500) });
    assert.equal(fast.status, 200);
    assert.equal(fast.headers.get("x-event-category-index"), "hit");
    assert.deepEqual((await fast.json()).categories.map((item) => item.value), ["Women Singles"]);
  } finally {
    abort.abort();
    await busy;
  }
});
