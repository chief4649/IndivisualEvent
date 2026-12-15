const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

test("event candidates refresh from metadata and defer unknown IDs without reading match results", { timeout: 10000 }, async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "event-search-"));
  const searchPath = path.join(dir, "wtt-search-index.json");
  const writeIndex = async (file, data) => {
    await fs.writeFile(file, JSON.stringify(data));
    const newer = new Date(Date.now() + 60_000);
    await fs.utimes(file, newer, newer);
  };
  const numeric = { eventName: "Côte North Cup", startDate: "2024-03-03", endDate: "2024-03-04" };
  await writeIndex(searchPath, { 2784: numeric });
  await writeIndex(path.join(dir, "wtt-date-index.json"), {});
  await writeIndex(path.join(dir, "ittf-event-index.json"), {
    events: { TTE2784: { eventName: "Cote North Championships", startDate: "2017-04-03", endDate: "2017-04-04" } },
  });
  await fs.mkdir(path.join(dir, "wtt-records"));
  await fs.writeFile(path.join(dir, "wtt-records", "2784.json"), '[{"documentCode":"TTE-123"}]');

  const child = spawn(process.execPath, ["-e", `
    const fs = require("node:fs");
    const open = fs.openSync;
    fs.openSync = function (filename, ...args) {
      if (typeof filename === "string" && filename.endsWith("/wtt-records/2784.json")) process.send("match-read");
      return open.call(this, filename, ...args);
    };
    const { Server } = require("node:http");
    const listen = Server.prototype.listen;
    Server.prototype.listen = function (...args) {
      this.once("listening", () => process.send(this.address().port));
      return listen.apply(this, args);
    };
    let finish;
    const allowed = new Promise(resolve => { finish = resolve; });
    process.on("message", finish);
    global.fetch = async (url) => {
      const request = new URL(url);
      if (request.pathname.endsWith("/GetEventName/98989")) {
        process.send("official-lookup");
        await allowed;
        return Response.json({ eventName: "Official Invitational 2031" });
      }
      if (request.pathname.endsWith("/TTE98990/champ.json")) {
        return Response.json({ champDesc: "Historical ITTF Open", dates: [{ raw: "2023-04-01" }] });
      }
      if (request.pathname.includes("GetOfficialResult")) {
        process.send("match-read");
        throw new Error("a tournament suggestion does not need match results");
      }
      return new Response(null, { status: 404 });
    };
    require("./server");
  `], {
    cwd: path.resolve(__dirname, ".."),
    env: {
      ...process.env, DATA_DIR: dir, PORT: "0", HOST: "127.0.0.1", ADMIN_TOKEN: "", VIEWER_PASSWORD: "",
      SKIP_RUNTIME_ARCHIVE_SYNC: "1", AUTO_DERIVED_INDEX_DISABLED: "1", WTT_NIGHTLY_CRAWL_ENABLED: "0",
      HEAD_TO_HEAD_QUERY_WORKER_WARMUP: "0", TEAM_TRANSLATIONS_BASE_URL: "",
    },
    stdio: ["ignore", "ignore", "inherit", "ipc"],
  });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const stopped = once(child, "exit");
      child.kill();
      await stopped;
    }
    await fs.rm(dir, { recursive: true, force: true });
  });
  const [port] = await once(child, "message", { signal: AbortSignal.timeout(4000) });
  const messages = [];
  child.on("message", (message) => messages.push(message));
  const load = async (q, localOnly = true) => {
    const params = new URLSearchParams({ source: "wtt", q, ...(localOnly ? { localOnly: "1" } : {}) });
    const response = await fetch(`http://127.0.0.1:${port}/api/events/search?${params}`, { signal: AbortSignal.timeout(5000) });
    const data = await response.json();
    assert.equal(response.status, 200, data.error);
    return data;
  };

  const names = await load("north cote");
  assert.deepEqual(names.events.map((event) => event.event), ["2784", "TTE2784"]);
  assert.equal(names.events[0].archived, true);
  assert.equal(names.needsLookup, false);
  assert.deepEqual((await load("2024/3")).events.map((event) => event.event), ["2784"]);
  const exact = await load("2784");
  assert.equal(exact.events[0].event, "2784");
  assert.equal(exact.needsLookup, false);

  await writeIndex(searchPath, { 2784: { ...numeric, eventName: "Cote North Cup Renamed" } });
  assert.equal((await load("renamed")).events[0].eventName, "Cote North Cup Renamed");
  assert.deepEqual(await load("98989"), { source: "wtt", query: "98989", events: [], needsLookup: true });
  assert.deepEqual(messages, []);

  const started = once(child, "message", { signal: AbortSignal.timeout(3000) });
  const official = load("98989", false);
  const [message] = await started;
  assert.equal(message, "official-lookup");
  child.send("continue");
  assert.equal((await official).events[0].eventName, "Official Invitational 2031");
  const historical = (await load("98990", false)).events[0];
  assert.equal(historical.eventName, "Historical ITTF Open");
  assert.match(historical.eventUrl, /TTE98990\/results\.html/);
  assert.deepEqual(messages, ["official-lookup"]);
});
