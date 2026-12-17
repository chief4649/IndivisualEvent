"use strict";

const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

test("a failed original-output process returns a retryable error without taking down the web server",
  { timeout: 15_000 }, async (t) => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "isolated-output-http-"));
    t.after(() => fs.rm(dataDir, { recursive: true, force: true }));
    const crashChild = path.join(dataDir, "crash-worker.js");
    await fs.writeFile(crashChild, 'if (process.argv.includes("--isolated-match-output")) process.exit(134);\n');
    const child = spawn(process.execPath, ["--max-old-space-size=160", "-e", `
      const http = require("node:http");
      const listen = http.Server.prototype.listen;
      http.Server.prototype.listen = function (...args) {
        this.once("listening", () => process.send(this.address().port));
        return listen.apply(this, args);
      };
      require("./server");
    `], {
      cwd: path.join(__dirname, ".."),
      env: {
        ...process.env, DATA_DIR: dataDir, HOST: "127.0.0.1", PORT: "0",
        NODE_OPTIONS: `--require="${crashChild}"`, ADMIN_TOKEN: "", VIEWER_PASSWORD: "",
        SKIP_RUNTIME_ARCHIVE_SYNC: "1", AUTO_DERIVED_INDEX_DISABLED: "1", WTT_NIGHTLY_CRAWL_ENABLED: "0",
        TEAM_TRANSLATIONS_BASE_URL: "", HEAD_TO_HEAD_QUERY_WORKER_WARMUP: "0",
      },
      stdio: ["ignore", "ignore", "ignore", "ipc"],
    });
    t.after(async () => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const exited = once(child, "exit");
      child.kill();
      await exited;
    });

    const [port] = await once(child, "message", { signal: AbortSignal.timeout(5000) });
    const baseUrl = `http://127.0.0.1:${port}`;
    const output = await fetch(`${baseUrl}/api/individual-matches?source=wtt&event=3216&refreshCache=1`, {
      signal: AbortSignal.timeout(5000),
    });
    assert.equal(output.status, 503);
    assert.match((await output.json()).error, /別プロセス/);
    const live = await fetch(`${baseUrl}/api/health/live`, { signal: AbortSignal.timeout(5000) });
    assert.equal(live.status, 200);
    assert.deepEqual(await live.json(), { ok: true });
    assert.equal(child.exitCode, null);
  });
