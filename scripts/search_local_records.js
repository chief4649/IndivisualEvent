#!/usr/bin/env node
"use strict";

const { DEFAULT_LOCAL_ROOT, readCurrentSnapshot } = require("../local_search_server");

function parseOptions(argv) {
  const options = {};
  let command = "query";
  const allowed = new Set(["player", "opponent", "event", "source", "from", "to", "discipline", "category", "limit", "root", "q"]);
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (index === 0 && ["query", "players", "events", "status"].includes(arg)) { command = arg; continue; }
    const key = arg.replace(/^--/, "");
    if (!arg.startsWith("--") || !allowed.has(key) || !argv[index + 1] || argv[index + 1].startsWith("--")) {
      throw new Error(`不正な引数です: ${arg}`);
    }
    options[key] = argv[++index];
  }
  return {command, options};
}

function main(argv = process.argv.slice(2)) {
  const { command, options } = parseOptions(argv);
  const snapshot = readCurrentSnapshot(options.root || process.env.LOCAL_SEARCH_DIR || DEFAULT_LOCAL_ROOT);
  if (!snapshot) throw new Error("ローカルの本番データが未同期です。npm run sync:local を先に実行してください。");
  const search = require("../local_search_engine").createLocalSearch(snapshot.snapshotPath);
  try {
    if (command === "status") {
      console.log(JSON.stringify({ environment: "local", ...snapshot, index: search.status() }, null, 2));
    } else if (command === "players") {
      console.log(JSON.stringify(search.searchPlayers(options.q || options.player || "", Number(options.limit) || 20, options.source || "wtt"), null, 2));
    } else if (command === "events") {
      console.log(JSON.stringify(search.searchEvents(options.q || options.event || "", Number(options.limit) || 30), null, 2));
    } else {
      const started = performance.now();
      const result = search.query(options);
      console.error(`[ローカル検索] 同期: ${snapshot.syncedAt} / ${Math.round(performance.now() - started)}ms`);
      for (const warning of result.warnings || []) console.error(`[注意] ${typeof warning === "string" ? warning : JSON.stringify(warning)}`);
      if (result.meta?.truncated) console.error("[注意] 表示上限のため、一部の試合は表示されていません。");
      if (result.meta?.candidates?.length) console.error(JSON.stringify(result.meta.candidates, null, 2));
      console.log(result.output || (result.meta?.ambiguous ? "選手を特定できません。候補から選択してください。" : result.meta?.coverageIncomplete || result.meta?.slimOnlyEventIds?.length || result.meta?.missingDetailEventIds?.length ? "この条件ではオリジナルJSONから出力できる記録がありません。" : "該当する記録はありません。"));
    }
  } finally {
    search.close();
  }
}

if (require.main === module) {
  try { main(); } catch (error) {
    console.error(error.message);
    if (error.candidates) console.error(JSON.stringify(error.candidates, null, 2));
    process.exitCode = 1;
  }
}

module.exports = { parseOptions, main };
