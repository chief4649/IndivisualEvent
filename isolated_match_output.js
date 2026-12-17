"use strict";

const { spawn } = require("node:child_process");
const os = require("node:os");
const path = require("node:path");

function outputError(code, message, details = {}) {
  const error = new Error(message);
  error.code = code;
  Object.assign(error, details);
  return error;
}

function createIsolatedMatchOutputRunner({
  entryPath, cwd, env = process.env, timeoutMs = 75000,
  maxResponseBytes = 8 * 1024 * 1024, heapMb = 112,
  preloadPath = path.join(cwd, "runtime_legacy_ittf_patch.js"),
}) {
  let active = false;
  return function run(requestTarget, { signal } = {}) {
    if (active) return Promise.reject(outputError("OUTPUT_BUSY", "Output runner is busy"));
    if (typeof requestTarget !== "string" || Buffer.byteLength(requestTarget, "utf8") > 16 * 1024) {
      return Promise.reject(outputError("OUTPUT_FAILED", "Invalid request target"));
    }
    if (signal?.aborted) return Promise.reject(outputError("OUTPUT_ABORTED", "Output aborted"));
    active = true;
    return new Promise((resolve, reject) => {
      let child;
      let settled = false;
      const stdoutChunks = [];
      let stdoutBytes = 0;
      let stderrTail = "";
      let oom = false;
      let timer;
      let abortHandler;
      let pendingError = null;
      const finish = (error, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (signal && abortHandler) signal.removeEventListener("abort", abortHandler);
        error ? reject(error) : resolve(value);
      };
      const kill = (code, message) => {
        if (settled || pendingError) return;
        pendingError = outputError(code, message);
        if (!child) {
          active = false;
          finish(pendingError);
        } else if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      };
      try {
        child = spawn(process.execPath, [
          `--max-old-space-size=${heapMb}`, "--max-semi-space-size=4", "-r", preloadPath,
          entryPath, "--isolated-match-output",
        ], { cwd, env: { ...env }, stdio: ["pipe", "ignore", "pipe", "pipe"] });
      } catch {
        active = false;
        finish(outputError("OUTPUT_FAILED", "Unable to start output process"));
        return;
      }
      if (env.RENDER === "true" && process.platform === "linux") {
        try { os.setPriority(child.pid, 5); } catch {}
      }
      timer = setTimeout(() => kill("OUTPUT_TIMEOUT", "Output timed out"), timeoutMs);
      if (signal) {
        abortHandler = () => kill("OUTPUT_ABORTED", "Output aborted");
        signal.addEventListener("abort", abortHandler, { once: true });
      }
      child.stdio[3].on("data", (chunk) => {
        if (settled || pendingError) return;
        if (stdoutBytes + chunk.length > maxResponseBytes) {
          kill("OUTPUT_TOO_LARGE", "Output response exceeded limit");
        } else {
          stdoutChunks.push(chunk);
          stdoutBytes += chunk.length;
        }
      });
      child.stderr.on("data", (chunk) => {
        stderrTail = (stderrTail + chunk.toString("utf8")).slice(-8192);
        oom ||= /(?:FATAL ERROR:\s*)?(?:JavaScript heap out of memory|Ineffective mark-compacts near heap limit|Reached heap limit|Allocation failed - JavaScript heap out of memory)/i.test(stderrTail);
      });
      child.stderr.on("error", () => {});
      child.stdio[3].on("error", () => {
        pendingError ??= outputError("OUTPUT_FAILED", "Unable to read output response");
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      });
      child.on("error", () => {
        pendingError ??= outputError("OUTPUT_FAILED", "Unable to start output process");
      });
      child.on("close", (exitCode, exitSignal) => {
        active = false;
        if (pendingError) return finish(pendingError);
        if (settled) return;
        if (exitCode !== 0) return finish(outputError("OUTPUT_FAILED", "Output process failed", { exitCode, signal: exitSignal, oom }));
        try {
          const envelope = JSON.parse(Buffer.concat(stdoutChunks, stdoutBytes).toString("utf8"));
          if (!envelope || typeof envelope !== "object" || Array.isArray(envelope) || !Number.isInteger(envelope.statusCode) || envelope.statusCode < 200 || envelope.statusCode > 599 || !Object.hasOwn(envelope, "payload") || typeof envelope.archiveKind !== "string") throw new Error();
          finish(null, envelope);
        } catch {
          finish(outputError("OUTPUT_FAILED", "Output process returned an invalid response", { exitCode, signal: exitSignal, oom }));
        }
      });
      child.stdin.on("error", () => {});
      child.stdin.end(requestTarget, "utf8");
    });
  };
}

module.exports = { createIsolatedMatchOutputRunner };
