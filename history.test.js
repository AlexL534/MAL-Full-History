"use strict";
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const assert = require("assert");

const scriptPath = path.resolve(__dirname, "history.js");
const src = fs.readFileSync(scriptPath, "utf8");

function loadPureHelpers(overrideCache = {}) {
  const storage = new Map();
  const sandbox = {
    window: { top: null, self: null },
    document: {
      body: { appendChild() {} },
      createElement() { return { style: {} }; }
    },
    console,
    Date,
    Math,
    Number,
    String,
    Boolean,
    Array,
    Set,
    Map,
    RegExp,
    JSON,
    Promise,
    setTimeout,
    clearTimeout,
    fetch: async () => { throw new Error("fetch not expected in unit tests"); },
    alert: () => {},
    confirm: () => false,
    prompt: () => "",
    GM_getValue: (k, d = "") => (storage.has(k) ? storage.get(k) : d),
    GM_setValue: (k, v) => { storage.set(k, v); },
    GM_registerMenuCommand: () => {}
  };
  sandbox.window.top = sandbox.window;
  sandbox.window.self = sandbox.window;

  // Strip the trailing IIFE auto-mount and expose internals for testing.
  const marker = "  GM_registerMenuCommand(\"Open MAL Full History\", open);";
  const idx = src.indexOf(marker);
  if (idx === -1) throw new Error("Could not find menu registration marker");

  const body = src.slice(src.indexOf("(function () {") + "(function () {".length, idx);
  const wrapped = `
    (function () {
      ${body}
      return {
        parseListDate,
        detectNumericOrder,
        parseRecord,
        parseChapterRanges,
        formatRanges,
        analyzeEntry,
        estimateBackdatedMap,
        computeStats,
        buildPublicCachePayload,
        getCache: () => cache,
        setCache: (next) => { cache = next; },
        save
      };
    })();
  `;

  const api = vm.runInNewContext(wrapped, sandbox, { filename: "history.js" });
  if (overrideCache && Object.keys(overrideCache).length) {
    api.setCache(Object.assign(api.getCache(), overrideCache));
  }
  return { ...api, storage };
}

function testDateParsing() {
  const { parseListDate, detectNumericOrder, parseRecord } = loadPureHelpers();

  assert.strictEqual(parseListDate("00-00-0000"), null);
  assert.strictEqual(parseListDate("2024-03-15", false, "MDY"), new Date(2024, 2, 15, 0, 0, 0, 0).getTime());
  assert.strictEqual(parseListDate("03/04/2024", false, "MDY"), new Date(2024, 2, 4, 0, 0, 0, 0).getTime());
  assert.strictEqual(parseListDate("03/04/2024", false, "DMY"), new Date(2024, 3, 3, 0, 0, 0, 0).getTime());

  assert.strictEqual(detectNumericOrder(["Ep. 1 25/04/2024", "Ep. 2 18/05/2024"]), "DMY");
  assert.strictEqual(detectNumericOrder(["Ep. 1 04/25/2024", "Ep. 2 05/18/2024"]), "MDY");

  const now = new Date(2026, 11, 24, 1, 0, 0);
  const [ep, ts] = parseRecord("Ep. 12 Dec 20, 2026 9:30 PM Remove", now, "MDY");
  assert.strictEqual(ep, 12);
  assert.strictEqual(ts, new Date(2026, 11, 20, 21, 30).getTime());
}

function testRangesAndExceptions() {
  const { parseChapterRanges, formatRanges, analyzeEntry, setCache, getCache } = loadPureHelpers();

  assert.deepStrictEqual([...parseChapterRanges("1-3, 7, 10-12")], [1, 2, 3, 7, 10, 11, 12]);
  assert.strictEqual(formatRanges([1, 2, 3, 5, 7, 8]), "1–3, 5, 7–8");
  assert.strictEqual(formatRanges([]), "None");

  const base = getCache();
  base.mangaExceptions = {
    "13": { title: "Monster", startCh: 5, extraRanges: "2" }
  };
  setCache(base);

  const entry = { id: 13, watched: 7, startDate: "", endDate: "" };
  const recs = [[1, 1735689600000], [6, 1735776000000]];
  const res = analyzeEntry(entry, recs, "MDY", "manga");
  const unloggedEps = res.unlogged.map((u) => u.ep);
  // Ch 1 & 6 logged; Ch 2 in extraRanges; Ch 5..7 eligible -> missing 3, 4, 7
  assert.deepStrictEqual([...unloggedEps], [2, 5, 7]);
}

function testNotesIsolationAndBackup() {
  const api = loadPureHelpers();
  const c = api.getCache();
  c.user = "AlexL534";
  c.notes = "Personal bug note";
  c.showPersonalNotes = true;
  api.save();

  assert.strictEqual(api.storage.get("malhist_notes_v1"), "Personal bug note");
  const payload = api.buildPublicCachePayload();
  assert.strictEqual("notes" in payload, false);
  assert.strictEqual(JSON.stringify(payload).includes("Personal bug note"), false);
}

function testStats() {
  const { computeStats } = loadPureHelpers();
  const day1 = new Date(2025, 0, 1, 20, 0).getTime();
  const day2 = new Date(2025, 0, 2, 20, 0).getTime();
  const rows = [
    { id: 1, title: "Show A", type: "TV", score: 9, ep: 1, ts: day1, dur: 1440, estimated: false },
    { id: 1, title: "Show A", type: "TV", score: 9, ep: 2, ts: day2, dur: 1440, estimated: false }
  ];
  const st = computeStats(rows);
  assert.strictEqual(st.streak, 2);
  assert.strictEqual(st.activeDays, 2);
  assert.strictEqual(st.avgScore, "9.00");
  assert.strictEqual(st.totalSec, 2880);
}

const tests = [
  ["testDateParsing", testDateParsing],
  ["testRangesAndExceptions", testRangesAndExceptions],
  ["testNotesIsolationAndBackup", testNotesIsolationAndBackup],
  ["testStats", testStats]
];

let passed = 0;
for (const [name, fn] of tests) {
  fn();
  passed++;
  console.log("PASS", name);
}
console.log(`All ${passed} tests passed.`);