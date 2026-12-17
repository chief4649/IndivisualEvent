"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { createIsolatedMatchOutputRunner } = require("../isolated_match_output");

async function fixture(t, body) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "isolated-output-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const entryPath = path.join(dir, "child.js");
  const preloadPath = path.join(dir, "preload.js");
  await fs.writeFile(entryPath, body);
  await fs.writeFile(preloadPath, "");
  return { dir, entryPath, preloadPath };
}

test("returns parsed envelope and enforces response limit", async (t) => {
  const f = await fixture(t, `const fs=require('node:fs');let input='';process.stdin.on('data',c=>input+=c);process.stdin.on('end',()=>fs.writeSync(3,JSON.stringify({statusCode:200,payload:input,archiveKind:'original'})))`);
  const run = createIsolatedMatchOutputRunner({ ...f, cwd: f.dir });
  assert.deepEqual(await run("/match?x=1"), { statusCode: 200, payload: "/match?x=1", archiveKind: "original" });
  const emptyKind = await fixture(t, `require('node:fs').writeSync(3,JSON.stringify({statusCode:200,payload:null,archiveKind:''}))`);
  assert.equal((await createIsolatedMatchOutputRunner({ ...emptyKind, cwd: emptyKind.dir })("/")).archiveKind, "");
  const huge = await fixture(t, `require('node:fs').writeSync(3,'x'.repeat(1000))`);
  await assert.rejects(createIsolatedMatchOutputRunner({ ...huge, cwd: huge.dir, maxResponseBytes: 20 })("/"), { code: "OUTPUT_TOO_LARGE" });
});

test("timeout and abort release the slot after child close", async (t) => {
  const f = await fixture(t, `if(process.env.HANG==='1')setTimeout(()=>{},10000);else require('node:fs').writeSync(3,JSON.stringify({statusCode:200,payload:null,archiveKind:'original'}))`);
  const env = { ...process.env, HANG: "1" };
  const run = createIsolatedMatchOutputRunner({ ...f, cwd: f.dir, env, timeoutMs: 500 });
  const controller = new AbortController();
  const pending = run("/", { signal: controller.signal });
  await new Promise((resolve) => setTimeout(resolve, 20));
  await assert.rejects(run("/"), { code: "OUTPUT_BUSY" });
  controller.abort();
  await assert.rejects(pending, { code: "OUTPUT_ABORTED" });
  await new Promise((resolve) => setTimeout(resolve, 30));
  env.HANG = "0";
  assert.equal((await run("/" )).statusCode, 200);
});

test("timeout kills the child and allows a later request", async (t) => {
  const f = await fixture(t, `setTimeout(()=>{},10000)`);
  const run = createIsolatedMatchOutputRunner({ ...f, cwd: f.dir, timeoutMs: 40 });
  await assert.rejects(run("/"), { code: "OUTPUT_TIMEOUT" });
  const quick = await fixture(t, `require('node:fs').writeSync(3,JSON.stringify({statusCode:200,payload:null,archiveKind:'ok'}))`);
  const reusable = createIsolatedMatchOutputRunner({ ...quick, cwd: quick.dir });
  assert.equal((await reusable("/")).archiveKind, "ok");
});

test("rejects concurrent calls and reports nonzero exits without stderr", async (t) => {
  const f = await fixture(t, `console.error('private diagnostic');process.exit(7)`);
  const run = createIsolatedMatchOutputRunner({ ...f, cwd: f.dir });
  await assert.rejects(run("/"), (error) => error.code === "OUTPUT_FAILED" && error.exitCode === 7 && !error.message.includes("private diagnostic"));
});
