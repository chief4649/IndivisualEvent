"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const {Readable, Writable} = require("node:stream");

function setup(token = "test-token") {
  const serverSource = fs.readFileSync(path.join(__dirname, "../server.js"), "utf8");
  const source = serverSource.slice(serverSource.indexOf("async function handleLocalMirrorRead("), serverSource.indexOf("\nfunction startServer()"));
  let reads = 0;
  const context = vm.createContext({
    ADMIN_TOKEN: token,
    localMirrorSource: {
      manifest: async () => {reads += 1; return {version: 1, entries: []};},
      openFile: async (file, hash) => {reads += 1; assert.equal(file, "rules.json"); assert.equal(hash, "abc"); return {stream: Readable.from(["{}"]), size: 2, sha256: "abc"};},
    },
    requireAuthorization(request, response) {
      if (request.headers.authorization === `Bearer ${token}`) return true;
      response.code = 401; response.end(); return false;
    },
    sendJson(response, code, data) { response.code = code; response.body = data; response.end(); },
  });
  vm.runInContext(source, context);
  const response = () => {
    const chunks = [];
    const output = new Writable({write(chunk, encoding, callback) {chunks.push(chunk); callback();}});
    output.writeHead = (code, headers) => {output.code = code; output.headers = headers;};
    output.chunks = chunks;
    return output;
  };
  return {context, response, reads: () => reads};
}

test("production mirror rejects unauthorized and unconfigured requests before reading files", async () => {
  for (const token of ["test-token", ""]) {
    const {context, response, reads} = setup(token);
    const res = response();
    await context.handleLocalMirrorRead({headers: {}}, res, new URL("http://test/api/admin/local-sync-manifest"));
    assert.equal(res.code, token ? 401 : 503); assert.equal(reads(), 0);
  }
});

test("production mirror streams an allowlisted source through the authenticated handler", async () => {
  const {context, response, reads} = setup();
  const request = {headers: {authorization: "Bearer test-token"}};
  const manifest = response();
  await context.handleLocalMirrorRead(request, manifest, new URL("http://test/api/admin/local-sync-manifest"));
  assert.equal(manifest.code, 200); assert.equal(reads(), 1);
  const file = response();
  const finished = new Promise(resolve => file.on("finish", resolve));
  await context.handleLocalMirrorRead(request, file, new URL("http://test/api/admin/local-sync-file?path=rules.json&sha256=abc"));
  await finished;
  assert.equal(file.headers["content-length"], 2);
  assert.equal(Buffer.concat(file.chunks).toString(), "{}");
});
