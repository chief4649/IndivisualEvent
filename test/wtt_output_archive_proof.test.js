const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { readWttOutputArchiveProof, writeWttOutputArchiveProof } = require("../wtt_output_archive_proof");

const proof = {
  originalSignature: "source-signature",
  slim: [
    { signature: "a", parity: "full" },
    { signature: "b", parity: "formatted" },
    { signature: "c", parity: null },
  ],
  searchText: ["search a", "search b", "search c"],
  originalInfo: { size: 123, count: 4 },
};

function withDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wtt-proof-"));
  try { fn(dir); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

test("round trips proof including null parity", () => withDir((dir) => {
  writeWttOutputArchiveProof(dir, "1234", proof);
  assert.deepEqual(readWttOutputArchiveProof(dir, "1234", proof.originalSignature), proof);
  assert.equal(readWttOutputArchiveProof(dir, "1234", "stale"), null);
}));

test("missing and corrupt proofs return null", () => withDir((dir) => {
  assert.equal(readWttOutputArchiveProof(dir, "1234", proof.originalSignature), null);
  fs.writeFileSync(path.join(dir, "1234.json"), "{");
  assert.equal(readWttOutputArchiveProof(dir, "1234", proof.originalSignature), null);
}));

test("rejects old versions and malformed formatted search text", () => withDir((dir) => {
  const file = path.join(dir, "1234.json");
  fs.writeFileSync(file, JSON.stringify({ version: 1, ...proof }));
  assert.equal(readWttOutputArchiveProof(dir, "1234", proof.originalSignature), null);
  for (const searchText of [undefined, null, [], ["ok", 3]]) {
    const invalid = { ...proof, searchText };
    if (searchText === undefined) delete invalid.searchText;
    fs.writeFileSync(file, JSON.stringify({ version: 2, ...invalid }));
    assert.equal(readWttOutputArchiveProof(dir, "1234", proof.originalSignature), null);
  }
}));

test("invalid shapes and event IDs are rejected", () => withDir((dir) => {
  for (const invalid of [
    { ...proof, slim: [{ signature: "x", parity: "other" }] },
    { ...proof, originalInfo: { size: 0, count: 1 } },
    { ...proof, originalInfo: { size: 1, count: Number.MAX_SAFE_INTEGER + 1 } },
    { ...proof, searchText: ["valid", false] },
  ]) assert.throws(() => writeWttOutputArchiveProof(dir, "1234", invalid), TypeError);
  assert.throws(() => writeWttOutputArchiveProof(dir, "../escape", proof), TypeError);
  assert.equal(readWttOutputArchiveProof(dir, "../escape", proof.originalSignature), null);
}));

test("rejects oversized proof reads and writes", () => withDir((dir) => {
  const file = path.join(dir, "1234.json");
  fs.writeFileSync(file, " ".repeat(1024 * 1024 + 1));
  assert.equal(readWttOutputArchiveProof(dir, "1234", proof.originalSignature), null);
  assert.throws(() => writeWttOutputArchiveProof(dir, "1234", {
    ...proof,
    searchText: ["x".repeat(1024 * 1024)],
  }), /size limit/);
}));

test("atomically replaces an existing proof", () => withDir((dir) => {
  writeWttOutputArchiveProof(dir, "1234", proof);
  const replacement = { ...proof, originalInfo: { size: 456, count: 8 } };
  writeWttOutputArchiveProof(dir, "1234", replacement);
  assert.deepEqual(readWttOutputArchiveProof(dir, "1234", proof.originalSignature), replacement);
  assert.deepEqual(fs.readdirSync(dir), ["1234.json"]);
}));
