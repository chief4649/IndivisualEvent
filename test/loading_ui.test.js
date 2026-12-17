"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

function element() {
  const attributes = new Map();
  const listeners = new Map();
  const node = {
    children: [], value: "", disabled: false, textContent: "", className: "",
    appendChild(child) { this.children.push(child); return child; },
    prepend(child) { this.children.unshift(child); },
    replaceChildren(...children) { this.children = children; },
    setAttribute(key, value) { attributes.set(key, String(value)); },
    getAttribute(key) { return attributes.get(key) ?? null; },
    removeAttribute(key) { attributes.delete(key); },
    addEventListener(event, callback) { listeners.set(event, callback); },
    click() { return listeners.get("click")?.(); },
    dispatch(event, ...args) { return listeners.get(event)?.(...args); },
    get options() { return this.children; },
    querySelectorAll() { return []; },
  };
  node.classList = {
    add(name) { node.className += ` ${name}`; },
    remove(name) { node.className = node.className.split(/\s+/).filter(item => item !== name).join(" "); },
    toggle(name, enabled) { if (enabled) this.add(name); else this.remove(name); },
  };
  Object.defineProperty(node, "innerHTML", {
    get() { return ""; }, set() { this.children = []; this.textContent = ""; },
  });
  return node;
}

function setup() {
  const nodes = new Map();
  const get = id => {
    if (!nodes.has(id)) nodes.set(id, element());
    return nodes.get(id);
  };
  const form = get("query-form");
  form.querySelector = () => get("submit");
  form.elements = { namedItem: name => get(`field:${name}`) };
  const html = fs.readFileSync(path.join(__dirname, "../public/index.html"), "utf8");
  const script = html.match(/<script>([\s\S]*?)<\/script>/)[1].replace("      initializeFromUrl();", "");
  const context = vm.createContext({
    document: { getElementById: get, createElement: element },
    location: { search: "" }, history: { replaceState() {} },
    URLSearchParams, AbortController, setTimeout, clearTimeout,
    FormData: class extends Map { constructor() { super(); } }, console: {error() {}},
  });
  vm.runInContext(script, context);
  return {get, context, run: code => vm.runInContext(code, context)};
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return {promise, resolve, reject};
}

test("main output prevents duplicate requests and restores loading state after success/error", async () => {
  const {get, context, run} = setup();
  for (const fails of [false, true]) {
    const pending = deferred();
    let calls = 0;
    context.fetch = () => { calls += 1; return pending.promise; };
    context.readJsonResponse = async () => ({output: "result", meta: {returnedMatches: 1, fetchedMatches: 1, availableRounds: []}});
    const result = run("runQuery()");
    assert.equal(get("submit").disabled, true);
    await run("runQuery()");
    assert.equal(calls, 1);
    if (fails) pending.reject(new Error("network failure"));
    else pending.resolve({ok: true});
    await result;
    assert.equal(get("submit").disabled, false);
    assert.notEqual(get("output").getAttribute("aria-busy"), "true");
    assert.doesNotMatch(get("status").className, /is-loading/);
  }
});

test("switching events clears output and ignores the previous event response", async () => {
  const {get, context, run} = setup();
  const pending = deferred();
  context.fetch = () => pending.promise;
  context.readJsonResponse = async () => ({output: "previous event result", meta: {returnedMatches: 1, fetchedMatches: 1, availableRounds: []}});
  const old = run("runQuery()");
  run("resetEventChoices()");
  pending.resolve({ok: true});
  await old;
  assert.equal(get("output").textContent, "ここに整形結果が表示されます。");
  assert.equal(get("field:category").value, "");
  assert.equal(get("submit").disabled, false);
});

test("Enter on a single-category event submits once, even before the category response arrives", async () => {
  for (const alreadyLoading of [false, true]) {
    const { get, context, run } = setup();
    const categories = deferred();
    const urls = [];
    const eventField = get("field:event");
    const category = get("field:category");
    let prevented = 0;
    const key = { key: "Enter", preventDefault() { prevented += 1; } };
    context.loadEventName = async () => {};
    context.FormData = class extends Map { constructor() { super([["event", eventField.value], ["category", category.value]]); } };
    context.fetch = (url) => {
      urls.push(url);
      return url.startsWith("/api/categories?") ? categories.promise
        : Promise.resolve({ ok: true, data: { output: "team score", meta: { returnedMatches: 106, fetchedMatches: 106, availableRounds: [] } } });
    };
    context.readJsonResponse = async (response) => response.data;
    eventField.value = "3378";
    eventField.dispatch("input");
    if (alreadyLoading) void run("refreshEventDependentUi()");
    const enter = eventField.dispatch("keydown", key);
    await eventField.dispatch("keydown", key);
    assert.equal(prevented, 2);
    assert.deepEqual(urls, ["/api/categories?source=wtt&event=3378"]);

    categories.resolve({ ok: true, data: { categories: [{ value: "Mixed Teams", label: "Mixed Teams" }] } });
    await enter;
    assert.equal(category.value, "Mixed Teams");
    assert.deepEqual(urls, ["/api/categories?source=wtt&event=3378", "/api/individual-matches?event=3378&category=Mixed+Teams"]);
    assert.equal(get("output").textContent, "team score");
  }
});

test("Enter does not choose all categories or submit for an event that was replaced while loading", async () => {
  for (const switched of [false, true]) {
    const { get, context, run } = setup();
    const categories = deferred();
    const eventField = get("field:event");
    const category = get("field:category");
    let validationCalls = 0;
    category.reportValidity = () => { validationCalls += 1; };
    context.loadEventName = async () => {};
    context.fetch = (url) => {
      assert.match(url, /^\/api\/categories\?/);
      return categories.promise;
    };
    context.readJsonResponse = async (response) => response.data;
    eventField.value = "3216";
    eventField.dispatch("input");
    const enter = eventField.dispatch("keydown", { key: "Enter", preventDefault() {} });
    if (switched) {
      eventField.value = "other";
      run("resetEventChoices()");
    }
    categories.resolve({ ok: true, data: { categories: [
      { value: "Men Teams", label: "Men Teams" }, { value: "Women Teams", label: "Women Teams" },
    ] } });
    await enter;
    assert.equal(category.value, "");
    assert.equal(validationCalls, switched ? 0 : 1);
  }
});

test("outdated event search cannot clear a newer spinner or repopulate cleared input", async () => {
  const {get, context, run} = setup();
  const pending = [];
  context.fetch = (_url, {signal}) => { const item = deferred(); pending.push({...item, signal}); return item.promise; };
  context.readJsonResponse = async () => ({events: []});
  get("event-search-input").value = "old";
  const old = run("loadEventSearchResults()");
  get("event-search-input").value = "new";
  const newer = run("loadEventSearchResults()");
  assert.equal(pending[0].signal.aborted, true);
  pending[0].resolve({ok: true}); await old;
  assert.equal(get("event-search-results").getAttribute("aria-busy"), "true");
  get("event-search-input").value = "";
  await run("loadEventSearchResults()");
  pending[1].resolve({ok: true}); await newer;
  assert.notEqual(get("event-search-results").getAttribute("aria-busy"), "true");
  assert.equal(get("event-search-results").children.length, 0);
});

test("event search renders local candidates before delayed official lookup", async () => {
  const {get, context, run} = setup();
  const pending = deferred();
  const started = deferred();
  const urls = [];
  context.fetch = (url) => {
    urls.push(url);
    if (urls.length === 1) return Promise.resolve({ok: true, status: 200});
    started.resolve();
    return pending.promise;
  };
  context.readJsonResponse = async (response) => response.status === 200
    ? {events: [{event: "Local"}], needsLookup: true}
    : {events: [{event: "Official"}]};
  get("event-search-input").value = "1234";
  const request = run("loadEventSearchResults()");
  await started.promise;
  const firstCandidate = () => get("event-search-results").children[0].children[1].children[0].textContent;
  assert.match(firstCandidate(), /Local/);
  assert.equal(get("event-search-results").getAttribute("aria-busy"), "false");
  assert.equal(urls.length, 2);
  assert.match(urls[0], /q=1234&localOnly=1/);
  assert.match(urls[1], /q=1234$/);
  pending.resolve({ok: true, status: 201});
  await request;
  assert.match(firstCandidate(), /Official/);
});

test("event search waits for Japanese composition and sends only the final typed query", async () => {
  const {get, context} = setup();
  const timers = new Map();
  const urls = [];
  let next = 0;
  context.setTimeout = (callback) => { timers.set(++next, callback); return next; };
  context.clearTimeout = (id) => timers.delete(id);
  context.fetchWithTimeout = async (url) => { urls.push(url); return {ok: true}; };
  context.readJsonResponse = async () => ({events: []});
  const input = get("event-search-input");
  input.dispatch("compositionstart");
  input.value = "北";
  input.dispatch("input");
  assert.equal(timers.size, 0);
  input.dispatch("compositionend");
  input.value = "北米";
  input.dispatch("input");
  assert.equal(timers.size, 1);
  await Array.from(timers.values())[0]();
  assert.deepEqual(urls, [`/api/events/search?source=wtt&q=${encodeURIComponent("北米")}&localOnly=1`]);
});

test("main output shows saved AJ results with a clear live refresh warning", async () => {
  const {get, context, run} = setup();
  context.fetch = async () => ({ok: true});
  context.readJsonResponse = async () => ({
    output: "saved result", meta: {returnedMatches: 1, fetchedMatches: 1, availableRounds: [], zennihonLive: {status: "stale"}},
  });
  await run("runQuery()");
  assert.equal(get("output").textContent, "saved result");
  assert.match(get("status").textContent, /速報を取得できませんでした。前回取得分/);
  assert.equal(get("submit").disabled, false);
});

test("career loading clears on success and failure", async () => {
  const {get, context, run} = setup();
  for (const fails of [false, true]) {
    const pending = deferred();
    context.fetchWithTimeout = () => pending.promise;
    context.readJsonResponse = async () => ({events: []});
    const result = run('loadPlayerRecords({name: "TEST"})');
    assert.equal(get("player-records").getAttribute("aria-busy"), "true");
    assert.match(get("player-records").children[0].className, /is-loading/);
    if (fails) pending.reject(new Error("career failure"));
    else pending.resolve({ok: true});
    if (fails) await assert.rejects(result, /career failure/);
    else await result;
    assert.notEqual(get("player-records").getAttribute("aria-busy"), "true");
    assert.ok(get("player-records").children.every(child => !child.className.includes("is-loading")));
  }
});

test("candidate search failures remove their spinners", async () => {
  const {get, context, run} = setup();
  const fail = async () => { throw new Error("candidate failure"); };
  context.fetch = fail;
  context.fetchWithTimeout = fail;
  for (const [id, call] of [
    ["event-search-results", "loadEventSearchResults()"],
    ["player-search-results", "loadPlayerSearchResults()"],
    ["head-to-head-player-a-results", 'loadHeadToHeadPlayerCandidates("a")'],
    ["head-to-head-player-b-results", 'loadHeadToHeadPlayerCandidates("b")'],
  ]) {
    get("event-search-input").value = "test";
    get("player-search-input").value = "test";
    get("head-to-head-player-a").value = "test";
    get("head-to-head-player-b").value = "test";
    await assert.rejects(run(call), /candidate failure/);
    assert.notEqual(get(id).getAttribute("aria-busy"), "true");
    assert.ok(get(id).children.every(child => !child.className.includes("is-loading")));
  }
});

test("H2H starts without a health preflight, deduplicates and releases the button", async () => {
  const {get, context, run} = setup();
  get("head-to-head-player-a").value = "A";
  get("head-to-head-player-b").value = "B";
  for (const fails of [false, true]) {
    const pending = deferred();
    let starts = 0;
    context.fetch = () => assert.fail("no preflight request should be sent");
    context.requestHeadToHeadData = () => { starts += 1; return pending.promise; };
    const result = run("loadHeadToHead()");
    assert.equal(get("head-to-head-run").disabled, true);
    await run("loadHeadToHead()");
    assert.equal(starts, 1);
    if (fails) pending.reject(new Error("worker failure"));
    else pending.resolve({events: [], summary: {}});
    if (fails) await assert.rejects(result, /worker failure/);
    else await result;
    assert.equal(get("head-to-head-run").disabled, false);
    assert.notEqual(get("head-to-head-results").getAttribute("aria-busy"), "true");
    assert.ok(get("head-to-head-results").children.every(child => !child.className.includes("is-loading")));
  }
});

test("All Japan H2H uses selected entrants and does not render a response from a previous source", async () => {
  const { get, context, run } = setup();
  const scope = get("head-to-head-source");
  scope.value = "zennihon";
  const requests = [];
  const pending = deferred();
  context.fetchWithTimeout = (url, { signal }) => {
    const request = new URL(url, "http://local");
    requests.push({ request, signal });
    if (request.pathname === "/api/head-to-head") return pending.promise;
    const q = request.searchParams.get("q");
    return Promise.resolve({ status: 200, ok: true, data: { results: [
      { playerId: q, name: q, org: "所属A", years: ["2025"] },
    ] } });
  };
  context.readJsonResponse = async (response) => response.data;

  for (const [side, name] of [["a", "選手A"], ["b", "選手B"]]) {
    const input = get(`head-to-head-player-${side}`);
    input.value = name;
    await run(`loadHeadToHeadPlayerCandidates("${side}")`);
    const candidate = get(`head-to-head-player-${side}-results`).children[0];
    assert.match(candidate.children[1].textContent, /所属A.*2025年度/);
    candidate.click();
    input.dispatch("focus");
  }
  const result = run("loadHeadToHead()");
  assert.equal(requests.length, 3);
  assert.ok(requests.every(({ request }) => request.searchParams.get("source") === "zennihon"));
  const { request, signal } = requests.at(-1);
  assert.deepEqual([request.searchParams.get("playerAId"), request.searchParams.get("playerBId")], ["選手A", "選手B"]);
  assert.equal(request.searchParams.has("async"), false);
  scope.value = "wtt";
  scope.dispatch("change");
  assert.equal(signal.aborted, true);
  pending.resolve({ status: 200, ok: true, data: { events: [], summary: { totalMatches: 3 } } });
  await result;
  assert.equal(get("head-to-head-summary").children.length, 0);
  assert.equal(get("head-to-head-results").children.length, 0);
  assert.equal(get("head-to-head-run").disabled, false);
});

test("new career search cancels the previous request and renders only the new results", async () => {
  const {get, context, run} = setup();
  let previousSignal;
  context.fetchWithTimeout = (url, {signal}) => {
    if (!previousSignal) {
      previousSignal = signal;
      return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), {once: true}));
    }
    assert.equal(previousSignal.aborted, true);
    return Promise.resolve({ok: true, status: 200});
  };
  context.readJsonResponse = async () => ({events: [{eventName: "New Result", matches: []}]});
  const first = run('loadPlayerRecords({name: "Older Player"})');
  await run('loadPlayerRecords({name: "Newer Player"})');
  await first;
  assert.match(get("player-records").children[0].children[0].textContent, /New Result/);
  assert.notEqual(get("player-records").getAttribute("aria-busy"), "true");
});

test("career search shows recent events first and keeps them visible while fetching all", async () => {
  const {get, context, run} = setup();
  const full = deferred();
  const limits = [];
  context.fetchWithTimeout = async (url) => {
    const limit = new URL(url, "http://test").searchParams.get("eventLimit");
    limits.push(limit);
    if (limit === "200") await full.promise;
    return {ok: true, status: 200, limit};
  };
  context.readJsonResponse = async ({limit}) => ({
    meta: {truncated: limit === "20"},
    events: [{eventName: "Recent"}, ...(limit === "200" ? [{eventName: "Older"}] : [])],
  });
  await run('loadPlayerRecords({name: "Player"})');
  const panel = get("player-records");
  const button = panel.children[0].children[1];
  assert.equal(button.textContent, "全件を表示");
  const expanded = button.click();
  assert.equal(button.disabled, true);
  assert.match(panel.children.at(-1).children[0].textContent, /Recent/);
  full.resolve();
  await expanded;
  assert.deepEqual(limits, ["20", "200"]);
  assert.deepEqual(panel.children.map(event => event.children[0].textContent), ["▼Recent", "▼Older"]);
  assert.notEqual(panel.getAttribute("aria-busy"), "true");
});
