// ==UserScript==
// @name         MAL Full History Dashboard (Anime + Manga)
// @namespace    mal-full-history
// @version      1.0.2
// @description  Dedicated multi-page watch/read history dashboard from MAL with exact durations, heatmap, timeline, stats, and missing episode/date trackers
// @icon        https://t3.gstatic.com/faviconV2?client=SOCIAL&type=FAVICON&fallback_opts=TYPE,SIZE,URL&url=http://myanimelist.net&size=64
// @match        https://myanimelist.net/*
// @exclude      https://myanimelist.net/ajaxtb.php*
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// @grant        GM_xmlhttpRequest
// @connect      malscraper.azurewebsites.net
// @run-at       document-idle
// @updateURL    https://raw.githubusercontent.com/AlexL534/MAL-Full-History/main/history.js
// @downloadURL  https://raw.githubusercontent.com/AlexL534/MAL-Full-History/main/history.js
// ==/UserScript==

(function () {
  "use strict";
  if (window.top !== window.self) return;

  /* ============================================================
     STORAGE & CONSTANTS
  ============================================================ */
  const KEY = "malhist_v3";
  const NOTES_KEY = "malhist_notes_v1";
  const DAY_MS = 864e5;
  const MIN_EST_TS = new Date(2018, 7, 1, 12).getTime(); // 2018-08-01
  const TWO_YEARS_MS = 2 * 365 * DAY_MS;
  const BINGE_GAP_MS = 2 * DAY_MS;
  const PAGE = 100;
  const LIST_PAGE_SIZE = 300;

  const MONTHS = {
    jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5,
    jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11
  };
  const MNAMES = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const WDAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
  const STATUS_NAMES = {
    1: "Watching",
    2: "Completed",
    3: "On-Hold",
    4: "Dropped",
    6: "Plan to Watch"
  };

  const INFO_TIPS = {
    backdated: {
      title: "Backdated / Unlogged",
      body: "Fills unlogged episodes/chapters between known log dates or MAL start/finish dates (from Aug 2018+). Marked as Est."
    },
    meanYear: {
      title: "Mean Score Per Year",
      body: "Averages scores of titles whose highest activity fell in that year."
    },
    gantt: {
      title: "Series Timeline",
      body: "Bars show start-to-finish spans. Ticks mark active days; bright taller ticks mark binge bursts (2 days or less apart)."
    },
    missing: {
      title: "Missing Episodes / Chapters",
      body: "Lists 1..watched numbers not found in MAL history logs (respecting manga exceptions and date bounds)."
    },
    dates: {
      title: "Missing Dates",
      body: "Flags watched/read titles missing a start date, or completed non-airing titles missing a finish date."
    }
  };

  const isPlainObject = (v) => Boolean(v) && typeof v === "object" && !Array.isArray(v);
  const emptyKind = () => ({ items: {}, recs: {}, lastSync: 0 });
  // mangaExceptions maps mangaId -> { title: string, startCh: number|null, extraRanges: string }
  const defaultCache = () => ({
    user: "",
    anime: emptyKind(),
    manga: emptyKind(),
    mangaExceptions: {},
    showPersonalNotes: false,
    notes: ""
  });

  function loadPersonalNotes(legacyNotes = "") {
    const stored = GM_getValue(NOTES_KEY, "");
    if (typeof stored === "string" && stored.length > 0) return stored;
    if (typeof legacyNotes === "string" && legacyNotes.length > 0) {
      GM_setValue(NOTES_KEY, legacyNotes);
      return legacyNotes;
    }
    return "";
  }

  function loadCache() {
    const base = defaultCache();
    let legacyNotes = "";
    try {
      const parsed = JSON.parse(GM_getValue(KEY, "") || "null");
      if (isPlainObject(parsed)) {
        base.user = String(parsed.user || "");
        for (const kind of ["anime", "manga"]) {
          const section = parsed[kind];
          if (isPlainObject(section)) {
            base[kind].items = isPlainObject(section.items) ? section.items : {};
            base[kind].recs = isPlainObject(section.recs) ? section.recs : {};
            base[kind].lastSync = Number(section.lastSync) || 0;
          }
        }
        if (isPlainObject(parsed.mangaExceptions)) {
          base.mangaExceptions = parsed.mangaExceptions;
        }
        if (typeof parsed.showPersonalNotes === "boolean") {
          base.showPersonalNotes = parsed.showPersonalNotes;
        }
        if (typeof parsed.notes === "string") {
          legacyNotes = parsed.notes;
        }
      }
    } catch (_) {}
    base.notes = loadPersonalNotes(legacyNotes);
    return base;
  }

  let cache = loadCache();

  function buildPublicCachePayload() {
    const { notes: _omitNotes, ...publicCache } = cache;
    return publicCache;
  }

  function save() {
    GM_setValue(NOTES_KEY, String(cache.notes || ""));
    GM_setValue(KEY, JSON.stringify(buildPublicCachePayload()));
  }

  /* ============================================================
     HELPERS, RANGES & DATE PARSING
  ============================================================ */
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  }[c]));
  const cmpStr = (a, b) => String(a ?? "").localeCompare(String(b ?? ""));
  const pad = (n) => String(n).padStart(2, "0");

  function dayKey(ts) {
    const d = new Date(ts);
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  }

  function fmtDT(ts, est = false) {
    if (!ts) return "unknown";
    if (est) return `${dayKey(ts)} (est.)`;
    const d = new Date(ts);
    return `${dayKey(ts)} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  function normalizeImgUrl(raw) {
    const s = String(raw || "").trim();
    if (!s) return "";
    if (s.startsWith("//")) return "https:" + s;
    if (s.startsWith("/")) return "https://cdn.myanimelist.net" + s;
    return s;
  }

  const SCRAPER_KEY = "malhist_scraper_covers_v1";
  const SCRAPER_TTL_MS = 7 * DAY_MS;
  let scraperMapPromise = null;

  function candidateImgUrls(kind, rawUrl) {
    const base = normalizeImgUrl(rawUrl);
    if (!base) return [];
    const out = [base];
    // MAL CDN thumbnails often use l.jpg / t.jpg / .webp; try stripping size suffix if present
    if (kind === "anime" || kind === "manga") {
      const upgraded = base.replace(/([a-z0-9_]+)(?:t|m|s)?(\.(?:jpe?g|webp|png))(\?.*)?$/i, "$1l$2$3");
      if (upgraded !== base && !out.includes(upgraded)) out.unshift(upgraded);
    }
    return out;
  }

  function parseChapterRanges(str) {
    const set = new Set();
    for (const part of String(str || "").split(/[,\s]+/)) {
      const token = part.trim();
      if (!token) continue;
      const rng = token.match(/^(\d+)\s*[-–]\s*(\d+)$/);
      if (rng) {
        const a = Math.min(+rng[1], +rng[2]);
        const b = Math.max(+rng[1], +rng[2]);
        for (let n = a; n <= b; n++) if (n > 0) set.add(n);
      } else if (/^\d+$/.test(token)) {
        const n = +token;
        if (n > 0) set.add(n);
      }
    }
    return set;
  }

  const getMangaException = (id) => cache.mangaExceptions?.[String(id)] || null;

  function isMangaChapterEligible(id, ch, loggedSet) {
    if (loggedSet.has(ch)) return true;
    const ex = getMangaException(id);
    if (!ex) return true;
    const startCh = Number(ex.startCh) || 0;
    const extraSet = parseChapterRanges(ex.extraRanges || "");
    if (extraSet.has(ch)) return true;
    return startCh > 0 ? ch >= startCh : true;
  }

  function fmtDuration(sec) {
    if (!sec || sec <= 0) return "0m";
    const s = Math.round(sec);
    if (s < 60) return `${s}s`;
    const m = Math.floor(s / 60);
    const rem = s % 60;
    if (m < 10 && rem > 0) return `${m}m ${rem}s`;
    const rm = Math.round(s / 60);
    const h = Math.floor(rm / 60);
    const hm = rm % 60;
    if (h === 0) return `${hm}m`;
    return h >= 100 ? `${h.toLocaleString()}h` : (hm ? `${h}h ${hm}m` : `${h}h`);
  }

  function itemDurationSec(it) {
    if (!it) return 0;
    if (typeof it.duration === "number" && it.duration > 0) return it.duration;
    const t = String(it.type || "").toLowerCase();
    if (t === "cm") return 60;
    if (t === "pv") return 120;
    if (t === "music") return 240;
    if (t === "movie") return 5400;
    if (["special", "tv special", "ona", "ova"].includes(t)) return 1200;
    return 1440;
  }

  function detectNumericOrder(texts) {
    let mdy = 0;
    let dmy = 0;
    for (const raw of texts) {
      const m = String(raw || "").match(/\b(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})\b/);
      if (!m) continue;
      if (+m[1] > 12 && +m[2] <= 12) dmy++;
      else if (+m[2] > 12 && +m[1] <= 12) mdy++;
    }
    return dmy > mdy ? "DMY" : "MDY";
  }

  function parseNumericDate(a, b, yrStr, order) {
    let mo;
    let d;
    if (a > 12) { d = a; mo = b - 1; }
    else if (b > 12) { mo = a - 1; d = b; }
    else if (order === "DMY") { d = a; mo = b - 1; }
    else { mo = a - 1; d = b; }
    const yr = +yrStr;
    if (!yr) return null;
    const y = yrStr.length === 2 ? (yr >= 50 ? 1900 + yr : 2000 + yr) : yr;
    return [y, mo, d];
  }

  function parseListDate(str, endOfDay = false, order = "MDY") {
    const s = String(str || "").trim();
    if (!s || /^00[-/.]00[-/.]00/.test(s)) return null;
    let parts = null;
    const iso = s.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/);
    if (iso) {
      parts = [+iso[1], (+iso[2] || 1) - 1, +iso[3] || 1];
    } else {
      const num = s.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})$/);
      if (num) parts = parseNumericDate(+num[1] || 1, +num[2] || 1, num[3], order);
    }
    if (!parts) return null;
    const [y, mo, d] = parts;
    if (!y || y > new Date().getFullYear() + 1 || mo < 0 || mo > 11 || d < 1 || d > 31) return null;
    const dt = endOfDay
      ? new Date(y, mo, d, 23, 59, 59, 999)
      : new Date(y, mo, d, 0, 0, 0, 0);
    return Number.isNaN(dt.getTime()) ? null : dt.getTime();
  }

  function parseTimeParts(clean) {
    const tm = clean.match(/(\d{1,2}):(\d{2})\s*([ap]m)?/i);
    if (!tm) return [0, 0];
    let h = +tm[1];
    const mi = +tm[2];
    if (tm[3]) {
      const pm = tm[3].toLowerCase() === "pm";
      if (pm && h < 12) h += 12;
      if (!pm && h === 12) h = 0;
    }
    return [h, mi];
  }

  function parseRecord(text, now = new Date(), order = "MDY") {
    const clean = String(text || "").replace(/\s+/g, " ").replace(/\bRemove\b/gi, "").trim();
    const em = clean.match(/(?:Ep|Episode|Ch|Chapter)\.?\s*(\d+)/i);
    const ep = em ? parseInt(em[1], 10) : null;

    let y;
    let mo;
    let d;
    let ok = false;

    const tryMonthWord = (w, dayNum, yrNum) => {
      const mIdx = MONTHS[String(w || "").slice(0, 3).toLowerCase()];
      const day = +dayNum;
      if (mIdx === undefined || !day || day < 1 || day > 31) return false;
      mo = mIdx;
      d = day;
      if (yrNum) {
        y = +yrNum;
      } else {
        y = now.getFullYear();
        if (new Date(y, mo, d).getTime() > now.getTime() + DAY_MS) y--;
      }
      return true;
    };

    const m1 = [...clean.matchAll(/(?:^|[^A-Za-z])([A-Za-z]{3,9})\.?[\s,]+(\d{1,2})(?:[\s,]+(\d{4}))?(?=$|[^A-Za-z0-9])/g)]
      .find((m) => MONTHS[m[1].slice(0, 3).toLowerCase()] !== undefined);
    const m2 = !m1 && [...clean.matchAll(/(?:^|[^0-9])(\d{1,2})[\s,]+([A-Za-z]{3,9})\.?(?:[\s,]+(\d{4}))?(?=$|[^A-Za-z])/g)]
      .find((m) => MONTHS[m[2].slice(0, 3).toLowerCase()] !== undefined);
    const mIso = !m1 && !m2 && clean.match(/(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/);
    const mNum = !m1 && !m2 && !mIso && clean.match(/(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})/);

    if (m1) ok = tryMonthWord(m1[1], m1[2], m1[3]);
    else if (m2) ok = tryMonthWord(m2[2], m2[1], m2[3]);
    else if (mIso) { [y, mo, d] = [+mIso[1], +mIso[2] - 1, +mIso[3]]; ok = true; }
    else if (mNum) {
      const p = parseNumericDate(+mNum[1], +mNum[2], mNum[3], order);
      if (p) { [y, mo, d] = p; ok = true; }
    } else if (/\btoday\b/i.test(clean)) {
      [y, mo, d, ok] = [now.getFullYear(), now.getMonth(), now.getDate(), true];
    } else if (/\byesterday\b/i.test(clean)) {
      const t = new Date(now.getTime() - DAY_MS);
      [y, mo, d, ok] = [t.getFullYear(), t.getMonth(), t.getDate(), true];
    }

    const [h, mi] = parseTimeParts(clean);
    let ts = null;
    if (ok) {
      const cand = new Date(y, mo, d, h, mi);
      if (!Number.isNaN(cand.getTime()) && cand.getMonth() === mo) ts = cand.getTime();
    }
    return [ep, ts, clean, now.getTime()];
  }

  /* ============================================================
     NETWORK & SYNC + HOVER IMAGE LOOKUP
  ============================================================ */
  const sync = { running: false, cancel: false, msg: "", done: 0, total: 0 };
  const imgFetchInFlight = new Map();

  async function fetchRetry(url, onStatus, tries = 5) {
    for (let i = 0; i < tries; i++) {
      if (sync.cancel) throw new Error("Cancelled");
      let res;
      try {
        res = await fetch(url, { credentials: "include" });
      } catch (_) {
        onStatus?.(`Network error, retrying (${i + 1}/${tries})…`);
        await sleep(1500 * (i + 1));
        continue;
      }
      if (res.status === 429 || res.status === 503) {
        const wait = 3 * (i + 1);
        onStatus?.(`Rate limited (HTTP ${res.status}), waiting ${wait}s…`);
        await sleep(wait * 1000);
        continue;
      }
      if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
      return res;
    }
    throw new Error(`Too many retries: ${url}`);
  }

  async function fetchList(kind, user, onProgress) {
    const all = [];
    for (let offset = 0; ; offset += LIST_PAGE_SIZE) {
      onProgress(`Requesting ${kind} list for "${user}" (offset ${offset})…`);
      const res = await fetchRetry(`/${kind}list/${encodeURIComponent(user)}/load.json?offset=${offset}&status=7`, onProgress);
      let j;
      try { j = await res.json(); } catch (_) { throw new Error("Could not read list (is it public / are you logged in?)"); }
      if (!Array.isArray(j)) throw new Error("Unexpected list response (private list or invalid username?)");
      all.push(...j);
      onProgress(`Reading ${kind} list… ${all.length} entries`);
      if (j.length < LIST_PAGE_SIZE) break;
    }
    return all;
  }

  const normalize = (kind, e, old = null) => {
    const isA = kind === "anime";
    const dur = isA ? (Number(e.anime_duration) || old?.duration || 0) : 0;
    const rawImg = isA ? e.anime_image_path : e.manga_image_path;
    return {
      id: isA ? e.anime_id : e.manga_id,
      title: String((isA ? e.anime_title : e.manga_title) ?? ""),
      type: String((isA ? e.anime_media_type_string : e.manga_media_type_string) || "?"),
      img: normalizeImgUrl(rawImg) || old?.img || "",
      watched: (isA ? e.num_watched_episodes : e.num_read_chapters) || 0,
      total: (isA ? e.anime_num_episodes : e.manga_num_chapters) || 0,
      duration: dur,
      durationFetched: !isA || Boolean(dur || old?.durationFetched),
      updated: e.updated_at || 0,
      score: e.score || 0,
      status: e.status || 0,
      airingStatus: isA ? (Number(e.anime_airing_status) || 0) : 0,
      publishingStatus: isA ? 0 : (Number(e.manga_publishing_status) || 0),
      startDate: e.start_date_string || "",
      endDate: e.finish_date_string || ""
    };
  };

  const scraperPromises = new Map();

  function scraperKey(kind) {
    return `malhist_scraper_covers_${kind}_v1`;
  }

  function fetchScraperCovers(kind, user) {
    if (!user || (kind !== "anime" && kind !== "manga")) return Promise.resolve({});
    const inflightKey = `${kind}:${user}`;
    if (scraperPromises.has(inflightKey)) return scraperPromises.get(inflightKey);

    const storageKey = scraperKey(kind);
    const cached = GM_getValue(storageKey, null);
    if (
      cached?.user === user &&
      cached?.ts &&
      (Date.now() - cached.ts) < SCRAPER_TTL_MS &&
      isPlainObject(cached.map)
    ) {
      return Promise.resolve(cached.map);
    }

    const url = `https://malscraper.azurewebsites.net/covers/${kind}/${encodeURIComponent(user)}/presets/dataimagelinkbefore`;
    const promise = new Promise((resolve) => {
      if (typeof GM_xmlhttpRequest !== "function") return resolve({});
      GM_xmlhttpRequest({
        method: "GET",
        url,
        timeout: 10000,
        headers: { Referer: "https://myanimelist.net/" },
        onload: (res) => {
          if (res.status < 200 || res.status >= 300) return resolve({});
          const map = {};
          const re = /\[data-id="(\d+)"\][^}]*?url\(["']?([^"')]+)["']?\)/gi;
          for (const m of String(res.responseText || "").matchAll(re)) {
            const normalized = normalizeImgUrl(m[2]);
            if (normalized) map[m[1]] = normalized;
          }
          if (Object.keys(map).length) {
            GM_setValue(storageKey, { user, ts: Date.now(), map });
          }
          resolve(map);
        },
        onerror: () => resolve({}),
        ontimeout: () => resolve({})
      });
    }).finally(() => {
      scraperPromises.delete(inflightKey);
    });

    scraperPromises.set(inflightKey, promise);
    return promise;
  }

  async function fetchEntryImage(kind, id) {
    const key = `${kind}:${id}`;
    const it = cache[kind]?.items?.[id];
    if (it?.img) return it.img;
    if (imgFetchInFlight.has(key)) return imgFetchInFlight.get(key);

    const promise = (async () => {
      try {
        let url = "";
        const res = await fetch(`/${kind}/${encodeURIComponent(id)}`, { credentials: "include" });
        if (res.ok) {
          const doc = new DOMParser().parseFromString(await res.text(), "text/html");
          const og = doc.querySelector('meta[property="og:image"]')?.getAttribute("content") || "";
          const poster = doc.querySelector("img.ac[data-src], img.ac[src]")?.getAttribute("data-src")
            || doc.querySelector("img.ac[src]")?.getAttribute("src") || "";
          url = normalizeImgUrl(og || poster);
        }

        if (!url && cache.user) {
          const map = await fetchScraperCovers(kind, cache.user);
          url = normalizeImgUrl(map[String(id)] || "");
        }

        if (url && cache[kind]?.items?.[id]) {
          cache[kind].items[id].img = url;
          save();
        }
        return url;
      } catch (_) {
        return "";
      } finally {
        imgFetchInFlight.delete(key);
      }
    })();

    imgFetchInFlight.set(key, promise);
    return promise;
  }

  async function fetchEntryHistory(kind, id) {
    const param = kind === "anime" ? "detailedaid" : "detailedmid";
    const res = await fetchRetry(`/ajaxtb.php?keepThis=true&${param}=${id}`);
    const doc = new DOMParser().parseFromString(await res.text(), "text/html");
    const rawItems = [...doc.querySelectorAll(".spaceit_pad")].map((el) => el.textContent);
    const order = detectNumericOrder(rawItems);
    const now = new Date();
    return rawItems
      .map((r) => parseRecord(r, now, order))
      .filter((r) => r[0] !== null || r[1] !== null)
      .reverse();
  }

  async function fetchAnimeDuration(id) {
    const res = await fetchRetry(`/anime/${encodeURIComponent(id)}`);
    const doc = new DOMParser().parseFromString(await res.text(), "text/html");
    for (const label of doc.querySelectorAll("span.dark_text")) {
      if (!/^Duration:/i.test(label.textContent.trim())) continue;
      const clean = (label.parentElement?.textContent || "").replace(label.textContent, "").replace(/\s+/g, " ");
      const h = +(clean.match(/(\d+)\s*hr\./i)?.[1] || 0);
      const m = +(clean.match(/(\d+)\s*min\./i)?.[1] || 0);
      const s = +(clean.match(/(\d+)\s*sec\./i)?.[1] || 0);
      return h * 3600 + m * 60 + s;
    }
    return 0;
  }

  async function runPool(items, workerFn, label, delayMs, refresh) {
    sync.total = items.length;
    let idx = 0;
    let sinceSave = 0;
    const worker = async () => {
      while (!sync.cancel) {
        const i = idx++;
        if (i >= items.length) return;
        const item = items[i];
        try { await workerFn(item); } catch (e) { console.warn("[MAL history]", e); }
        sync.done++;
        sync.msg = `${label}… ${sync.done}/${sync.total} — ${item.title || item.it?.title || ""}`;
        if (++sinceSave >= 15) { sinceSave = 0; save(); refresh(); }
        else if (sync.done % 3 === 0 || sync.done === sync.total) refresh();
        await sleep(delayMs);
      }
    };
    await Promise.all([worker(), worker()]);
  }

  function finishSync(refresh, message) {
    sync.msg = message;
    save();
    sync.running = false;
    refresh();
  }

  async function runSync(kind, user, full, refresh) {
    if (sync.running) return;
    if (!user) return alert("Please set your MAL username first.");
    Object.assign(sync, { running: true, cancel: false, msg: `Starting sync for "${user}"…`, done: 0, total: 0 });
    refresh();

    try {
      const store = cache[kind];
      const rawList = await fetchList(kind, user, (m) => { sync.msg = m; refresh(); });
      const list = rawList.map((e) => normalize(kind, e, store.items[kind === "anime" ? e.anime_id : e.manga_id]));
      const seen = new Set(list.map((e) => String(e.id)));

      for (const id of Object.keys(store.items)) {
        if (!seen.has(id)) { delete store.items[id]; delete store.recs[id]; }
      }

      const queue = [];
      for (const it of list) {
        const old = store.items[it.id];
        const changed = !old || old.watched !== it.watched || old.updated !== it.updated || !(it.id in store.recs);
        const needsHistory = it.watched > 0 && (full || changed);
        const needsDuration = kind === "anime" && it.watched > 0 && (full || !it.durationFetched);
        if (needsHistory || needsDuration) queue.push({ it, needsHistory, needsDuration });
        else { store.items[it.id] = it; if (it.watched === 0) delete store.recs[it.id]; }
      }

      await runPool(queue, async ({ it, needsHistory, needsDuration }) => {
        if (needsHistory) store.recs[it.id] = await fetchEntryHistory(kind, it.id);
        if (needsDuration) { it.duration = await fetchAnimeDuration(it.id); it.durationFetched = true; }
        store.items[it.id] = it;
      }, "Syncing", 350, refresh);

      if (!sync.cancel) store.lastSync = Date.now();
      const msg = sync.cancel
        ? "Cancelled (progress saved)"
        : `Done. ${sync.total} entr${sync.total === 1 ? "y" : "ies"} updated.`;
      finishSync(refresh, msg);
    } catch (e) {
      finishSync(refresh, "Error: " + e.message);
    }
  }

  async function runFetchMissingDurations(refresh) {
    if (sync.running) return;
    const store = cache.anime;
    const queue = Object.values(store.items).filter((it) => it && it.watched > 0 && !it.durationFetched);
    if (!queue.length) return alert("All watched anime already have cached durations!");
    Object.assign(sync, { running: true, cancel: false, msg: `Fetching durations for ${queue.length} anime…`, done: 0, total: 0 });
    refresh();
    await runPool(queue, async (it) => {
      it.duration = await fetchAnimeDuration(it.id);
      it.durationFetched = true;
      store.items[it.id] = it;
    }, "Fetching durations", 450, refresh);
    const msg = sync.cancel
      ? "Cancelled (progress saved)"
      : `Done. Fetched exact durations for ${sync.done} anime.`;
    finishSync(refresh, msg);
  }

  /* ============================================================
     DATA ANALYSIS (ROWS, MISSING EPISODES/DATES, STATS)
  ============================================================ */
  function getListDateOrder(store) {
    const dates = [];
    for (const id in store.items) {
      const it = store.items[id];
      if (it?.startDate) dates.push(it.startDate);
      if (it?.endDate) dates.push(it.endDate);
    }
    return detectNumericOrder(dates);
  }

  function getValidRecs(it, recs, endTs = null) {
    return (recs || []).filter(([ep, ts]) => {
      const n = Number(ep);
      if (!Number.isInteger(n) || n <= 0 || n > it.watched) return false;
      if (endTs && ts && ts > endTs) return false;
      return true;
    });
  }

  function parseClampedDates(it, order) {
    const rawStart = parseListDate(it.startDate, false, order);
    const rawEnd = parseListDate(it.endDate, true, order);
    return {
      startTs: rawStart ? Math.max(rawStart, MIN_EST_TS) : null,
      endTs: rawEnd ? Math.max(rawEnd, MIN_EST_TS) : null
    };
  }

  function analyzeEntry(it, recs, listDateOrder, kind = "anime") {
    const loggedSet = new Set();
    const epBounds = new Map();
    let maxLoggedEp = 0;

    const { startTs, endTs } = parseClampedDates(it, listDateOrder);
    const validRecs = getValidRecs(it, recs, endTs);

    for (const [rawEp, ts] of validRecs) {
      const ep = Number(rawEp);
      if (!Number.isInteger(ep) || ep <= 0) continue;
      loggedSet.add(ep);
      if (ep > maxLoggedEp) maxLoggedEp = ep;
      if (!ts) continue;
      const cur = epBounds.get(ep);
      if (!cur) epBounds.set(ep, [ts, ts]);
      else { cur[0] = Math.min(cur[0], ts); cur[1] = Math.max(cur[1], ts); }
    }

    const upper = Math.max(it.watched, maxLoggedEp);
    const anchors = [];
    const sortedBounds = [...epBounds.entries()].sort((a, b) => a[0] - b[0]);

    const firstExactTs = sortedBounds.length ? Math.max(sortedBounds[0][1][0], MIN_EST_TS) : null;
    if (startTs && (!firstExactTs || startTs <= firstExactTs)) anchors.push([0, startTs, startTs]);

    for (const [ep, [minT, maxT]] of sortedBounds) {
      anchors.push([ep, Math.max(minT, MIN_EST_TS), Math.max(maxT, MIN_EST_TS)]);
    }

    const lastExactTs = sortedBounds.length ? Math.max(sortedBounds[sortedBounds.length - 1][1][1], MIN_EST_TS) : null;
    if (endTs && (!lastExactTs || endTs >= lastExactTs)) anchors.push([upper + 1, endTs, endTs]);

    const unlogged = [];
    let aIdx = -1;
    for (let ep = 1; ep <= upper; ep++) {
      if (loggedSet.has(ep)) continue;
      if (kind === "manga" && !isMangaChapterEligible(it.id, ep, loggedSet)) continue;
      while (aIdx + 1 < anchors.length && anchors[aIdx + 1][0] <= ep) aIdx++;
      unlogged.push({
        ep,
        prev: aIdx >= 0 ? anchors[aIdx] : null,
        next: aIdx + 1 < anchors.length ? anchors[aIdx + 1] : null
      });
    }

    return { loggedSet, epBounds, startTs, endTs, unlogged };
  }

  function estimateBackdatedMap(unlogged, epBounds, maxTs) {
    const estMap = new Map();
    let ceilingTs = Infinity;
    for (let i = unlogged.length - 1; i >= 0; i--) {
      const { ep, prev, next } = unlogged[i];
      let estTs = null;
      if (prev && next) {
        const span = next[1] - prev[1];
        estTs = (span > TWO_YEARS_MS && epBounds.size === 0)
          ? next[1]
          : Math.round(prev[1] + span * ((ep - prev[0]) / Math.max(1, next[0] - prev[0])));
      } else if (next) {
        estTs = next[1];
      } else if (prev) {
        estTs = prev[1];
      }

      if (next && estTs !== null) {
        ceilingTs = Math.min(ceilingTs, next[1]);
        estTs = Math.min(estTs, ceilingTs);
      }
      if (estTs) estTs = estTs > maxTs ? null : Math.max(estTs, MIN_EST_TS);
      estMap.set(ep, estTs);
    }
    return estMap;
  }

  function buildRows(kind, includeBackdated = false) {
    const s = cache[kind];
    const rows = [];
    const order = includeBackdated ? getListDateOrder(s) : "MDY";
    const maxTs = Date.now() + DAY_MS;

    for (const id in s.items) {
      const it = s.items[id];
      if (!it) continue;
      const title = String(it.title ?? "");
      const type = String(it.type ?? "?");
      const dur = kind === "anime" ? itemDurationSec(it) : 0;
      const { endTs } = parseClampedDates(it, order);
      const recs = getValidRecs(it, s.recs[id], endTs);

      for (const [ep, ts] of recs) {
        rows.push({ id, title, type, score: it.score || 0, ep, ts, dur, estimated: false });
      }
      if (!includeBackdated || it.watched <= 0) continue;

      const { epBounds, startTs, unlogged } = analyzeEntry(it, recs, order, kind);
      if (!startTs && !endTs && epBounds.size === 0) continue;

      const estMap = estimateBackdatedMap(unlogged, epBounds, maxTs);
      for (const { ep } of unlogged) {
        rows.push({ id, title, type, score: it.score || 0, ep, ts: estMap.get(ep) ?? null, dur, estimated: true });
      }
    }
    return rows;
  }

  function formatRanges(nums) {
    if (!nums.length) return "None";
    const out = [];
    let s = nums[0];
    let p = nums[0];
    for (let i = 1; i < nums.length; i++) {
      if (nums[i] === p + 1) p = nums[i];
      else { out.push(s === p ? `${s}` : `${s}–${p}`); s = p = nums[i]; }
    }
    out.push(s === p ? `${s}` : `${s}–${p}`);
    return out.join(", ");
  }

  function activeDateRange() {
    let start = -Infinity;
    let end = Infinity;
    let active = false;
    if (F.year !== "all") {
      start = new Date(+F.year, 0, 1).getTime();
      end = new Date(+F.year, 11, 31, 23, 59, 59, 999).getTime();
      active = true;
    }
    if (F.from) { start = Math.max(start, new Date(`${F.from}T00:00:00`).getTime()); active = true; }
    if (F.to) { end = Math.min(end, new Date(`${F.to}T23:59:59.999`).getTime()); active = true; }
    return { rangeStart: start, rangeEnd: end, hasDateFilter: active };
  }

  function matchesTitleFilters(it, q) {
    const title = String(it.title ?? "");
    const type = String(it.type ?? "?");
    if (F.types && !F.types.has(type)) return null;
    if (q && !title.toLowerCase().includes(q)) return null;
    return { title, type };
  }

  function computeMissing(kind) {
    const store = cache[kind];
    const q = F.q.trim().toLowerCase();
    const { rangeStart, rangeEnd, hasDateFilter } = activeDateRange();
    const order = getListDateOrder(store);
    const results = [];
    let totalMissing = 0;
    let totalMissingSec = 0;

    for (const id in store.items) {
      const it = store.items[id];
      if (!it || it.watched <= 0) continue;
      const meta = matchesTitleFilters(it, q);
      if (!meta) continue;

      const dur = kind === "anime" ? itemDurationSec(it) : 0;
      const { endTs: endClamp } = parseClampedDates(it, order);
      const recs = getValidRecs(it, store.recs[id], endClamp);
      const { loggedSet, startTs, endTs, unlogged } = analyzeEntry(it, recs, order, kind);
      const missingList = [];

      for (const { ep, prev, next } of unlogged) {
        let wStart = prev ? prev[1] : null;
        let wEnd = next ? next[2] : null;
        if (wStart !== null && wEnd !== null && wStart > wEnd) [wStart, wEnd] = [wEnd, wStart];
        if (hasDateFilter) {
          if (wStart === null && wEnd === null) continue;
          if ((wEnd ?? wStart) < rangeStart || (wStart ?? wEnd) > rangeEnd) continue;
        }
        missingList.push(ep);
      }

      if (!missingList.length) continue;
      totalMissing += missingList.length;
      totalMissingSec += missingList.length * dur;
      results.push({
        id: it.id,
        title: meta.title,
        type: meta.type,
        watched: it.watched,
        total: it.total,
        loggedUnique: loggedSet.size,
        missingCount: missingList.length,
        missingList,
        ranges: formatRanges(missingList),
        dateSpan: (startTs || endTs)
          ? `${startTs ? dayKey(startTs) : "?"} → ${endTs ? dayKey(endTs) : "?"}`
          : ""
      });
    }
    return { results, totalMissing, totalMissingSec, hasDateFilter };
  }

  function computeMissingDates(kind) {
    const store = cache[kind];
    const q = F.q.trim().toLowerCase();
    const order = getListDateOrder(store);
    const items = [];
    let missingStartCount = 0;
    let missingEndCount = 0;

    for (const id in store.items) {
      const it = store.items[id];
      if (!it) continue;
      const status = Number(it.status) || 0;
      if (status === 6 || (Number(it.watched) || 0) <= 0) continue;
      const meta = matchesTitleFilters(it, q);
      if (!meta) continue;

      const hasStart = Boolean(parseListDate(it.startDate, false, order));
      const hasEnd = Boolean(parseListDate(it.endDate, true, order));
      const isOngoing = status === 1
        || (kind === "anime" && Number(it.airingStatus) === 1)
        || (kind === "manga" && Number(it.publishingStatus) === 1);
      const needsStart = !hasStart;
      const needsEnd = status === 2 && !isOngoing && !hasEnd;

      if (!needsStart && !needsEnd) continue;
      if (needsStart) missingStartCount++;
      if (needsEnd) missingEndCount++;

      items.push({
        id: it.id,
        title: meta.title,
        type: meta.type,
        statusLabel: STATUS_NAMES[status] || (status ? `Status ${status}` : "–"),
        watched: it.watched,
        total: it.total,
        needsStart,
        needsEnd
      });
    }

    return { items, missingStartCount, missingEndCount };
  }

  function incrementMap(map, key, delta = 1) {
    map.set(key, (map.get(key) || 0) + delta);
  }

  function computeMeanScoreByYear(titleScores, titleYearCounts, byYear) {
    const scoreDist = Array.from({ length: 10 }, (_, i) => [String(10 - i), 0]);
    const yearScoresRaw = new Map();
    let scored = 0;
    let scoreSum = 0;

    for (const [title, sc] of titleScores.entries()) {
      if (sc < 1 || sc > 10) continue;
      scoreDist[10 - sc][1]++;
      scored++;
      scoreSum += sc;

      const tyMap = titleYearCounts.get(title);
      if (!tyMap?.size) continue;
      let bestYr = null;
      let bestCnt = -1;
      for (const [yr, cnt] of tyMap.entries()) {
        if (cnt > bestCnt || (cnt === bestCnt && yr > bestYr)) {
          bestCnt = cnt;
          bestYr = yr;
        }
      }
      if (bestYr !== null) {
        if (!yearScoresRaw.has(bestYr)) yearScoresRaw.set(bestYr, []);
        yearScoresRaw.get(bestYr).push(sc);
      }
    }

    const curYear = new Date().getFullYear();
    const startChartYr = Math.min(2018, ...byYear.keys(), curYear);
    const meanScoreByYear = new Map();
    for (let y = startChartYr; y <= curYear; y++) {
      const list = yearScoresRaw.get(y) || [];
      const sum = list.reduce((acc, v) => acc + v, 0);
      meanScoreByYear.set(y, list.length ? +(sum / list.length).toFixed(2) : 0);
    }

    return {
      scoreDist,
      avgScore: scored ? (scoreSum / scored).toFixed(2) : "–",
      meanScoreByYear,
      startChartYr,
      curYear
    };
  }

  function computeStreakAndBusiest(days) {
    let streak = 0;
    let cur = 0;
    let prev = null;
    for (const k of [...days.keys()].sort()) {
      const t = new Date(`${k}T12:00:00`).getTime();
      cur = prev !== null && Math.round((t - prev) / DAY_MS) === 1 ? cur + 1 : 1;
      streak = Math.max(streak, cur);
      prev = t;
    }

    let busiest = ["–", 0];
    days.forEach((v, k) => { if (v > busiest[1]) busiest = [k, v]; });
    return { streak, busiest };
  }

  function computeStats(rows) {
    const days = new Map();
    const titles = new Map();
    const titleSec = new Map();
    const types = new Map();
    const titleScores = new Map();
    const titleYearCounts = new Map();
    const wd = Array(7).fill(0);
    const hr = Array(24).fill(0);
    const byMonth = new Map();
    const byYear = new Map();
    const secByYear = new Map();
    let totalSec = 0;
    let exactCount = 0;

    for (const r of rows) {
      const sec = r.dur || 0;
      totalSec += sec;
      if (!r.estimated) exactCount++;
      incrementMap(titles, r.title);
      incrementMap(titleSec, r.title, sec);
      if (!titleScores.has(r.title)) titleScores.set(r.title, r.score || 0);
      incrementMap(types, r.type);

      if (!r.ts) continue;
      const d = new Date(r.ts);
      const k = dayKey(r.ts);
      const yr = d.getFullYear();
      incrementMap(days, k);
      wd[(d.getDay() + 6) % 7]++;
      if (!r.estimated) hr[d.getHours()]++;
      incrementMap(byMonth, `${yr}-${pad(d.getMonth() + 1)}`);
      incrementMap(byYear, yr);
      incrementMap(secByYear, yr, sec);

      if (!titleYearCounts.has(r.title)) titleYearCounts.set(r.title, new Map());
      incrementMap(titleYearCounts.get(r.title), yr);
    }

    const scoreStats = computeMeanScoreByYear(titleScores, titleYearCounts, byYear);
    const { streak, busiest } = computeStreakAndBusiest(days);

    return {
      days, titles, titleSec, types,
      ...scoreStats,
      wd, hr, byMonth, byYear, secByYear,
      totalSec, exactCount, streak, busiest, activeDays: days.size
    };
  }

  /* ============================================================
     UI & RENDERING
  ============================================================ */
  const CSS = `
:host{all:initial}*{box-sizing:border-box}
.root{position:fixed;inset:0;z-index:2147483647;background:#111419;color:#d9dee5;font:14px/1.45 system-ui,Segoe UI,Roboto,sans-serif;overflow:auto}
header{position:sticky;top:0;z-index:10;background:#181c23;border-bottom:1px solid #282e38}
.hdr-top{display:flex;flex-wrap:wrap;gap:8px;align-items:center;padding:10px 20px}
.nav-tabs{display:flex;gap:4px;padding:0 20px;background:#14181e;border-top:1px solid #222730;overflow-x:auto}
.nav-tab{background:transparent;border:0;border-bottom:2px solid transparent;border-radius:0;padding:10px 14px;color:#8e99a8;font-weight:600;display:inline-flex;align-items:center;gap:6px;white-space:nowrap}
.nav-tab:hover{color:#fff;background:#1c212b}.nav-tab.on{color:#fff;border-bottom-color:#4a7bff;background:#181c23}
.nav-badge{font-size:11px;padding:1px 6px;border-radius:99px;background:#242a33;color:#b8c1cf}.nav-tab.on .nav-badge{background:#2e51a2;color:#fff}
h1{font-size:17px;margin:0 8px 0 0;color:#fff}main{max-width:1280px;margin:0 auto;padding:18px 20px 60px}
button,select,input{font:inherit;color:inherit;background:#242a33;border:1px solid #333b47;border-radius:6px;padding:6px 10px}
button{cursor:pointer}button:hover:not(:disabled){background:#2d3541}
button.primary,button.on{background:#2e51a2;border-color:#3d63bf;color:#fff}button.primary:hover:not(:disabled){background:#3860c0}
button:disabled{opacity:.5;cursor:default}button.mini{padding:2px 8px;font-size:12px}.sp{flex:1}
.card,.filter-bar,.stat{background:#181c23;border:1px solid #282e38;border-radius:10px}
.card{padding:16px;margin-bottom:16px}.card-hdr{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:12px}
.card h3{margin:0;font-size:12px;color:#8e99a8;text-transform:uppercase;letter-spacing:.06em;font-weight:700;display:inline-flex;align-items:center;gap:6px}
.filter-bar{padding:12px 16px;margin-bottom:16px}
.filter-row{display:flex;flex-wrap:wrap;gap:10px;align-items:center}.filter-row+.filter-row{margin-top:10px;padding-top:10px;border-top:1px solid #232933}
.filter-row label{display:inline-flex;align-items:center;gap:6px;color:#8e99a8;font-size:13px}.filter-row input[type="search"]{flex:1;min-width:200px}
.filter-group,.chips{display:inline-flex;flex-wrap:wrap;gap:8px;align-items:center}.vsep{width:1px;height:20px;background:#282e38;margin:0 4px}
.chip{display:inline-flex;align-items:center;gap:5px;padding:3px 10px;border-radius:99px;border:1px solid #333b47;background:#242a33;cursor:pointer;user-select:none;font-size:12px}
.chip.on{background:#2e51a2;border-color:#3d63bf;color:#fff}.chip input{display:none}
.info-btn{display:inline-flex;align-items:center;justify-content:center;width:18px;height:18px;padding:0;border-radius:99px;font-size:11px;font-weight:700;line-height:1;background:#242a33;border:1px solid #333b47;color:#9aa5b4;vertical-align:middle;text-transform:none}
.info-btn:hover{color:#fff;border-color:#4a7bff;background:#2b3546}
.info-popover{position:fixed;z-index:2147483647;max-width:320px;background:#181c23;border:1px solid #3d4757;border-radius:8px;padding:10px 12px;box-shadow:0 10px 26px #000b;font-size:12px;line-height:1.45;color:#d9dee5;display:none}
.info-popover.show{display:block}
.info-popover b{display:block;color:#fff;margin-bottom:4px;font-size:12px}
.stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:12px;margin-bottom:16px}
.stat{padding:12px 14px}.stat b{display:block;font-size:21px;color:#fff;margin-bottom:2px}.stat span{color:#8e99a8;font-size:12px}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(420px,1fr));gap:16px}
.vbars{display:flex;align-items:flex-end;gap:4px;height:155px;padding-top:14px}.vbars.wide{height:190px;gap:5px}
.vbars div.col{flex:1;display:flex;flex-direction:column;justify-content:flex-end;align-items:center;height:100%;min-width:0}
.vbars i{display:block;width:100%;max-width:34px;background:#4a7bff;border-radius:3px 3px 0 0;min-height:2px}.vbars div.col:hover i{background:#739aff}
.vbars small{font-size:10px;color:#8e99a8;margin-top:4px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:100%}
.vbars em{font-style:normal;font-size:10px;color:#b8c1cf;margin-bottom:2px;white-space:nowrap}
.hbars .row{display:grid;grid-template-columns:minmax(100px,42%) 1fr 64px;gap:10px;align-items:center;margin:6px 0}
.hbars .t{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.hbars .b{background:#242a33;border-radius:4px;height:12px;overflow:hidden}.hbars .b i{display:block;height:100%;background:#4a7bff;border-radius:4px}
.hbars .n{text-align:right;color:#8e99a8;font-variant-numeric:tabular-nums}
.heatmap-wrap{overflow-x:auto;padding-bottom:4px}.heatmap{display:grid;grid-template-rows:repeat(7,12px);grid-auto-flow:column;grid-auto-columns:12px;gap:3px;width:max-content}
.hm-cell{width:12px;height:12px;border-radius:2px;background:#222731}.hm-1{background:#1e3a6e}.hm-2{background:#29529e}.hm-3{background:#3b6fd4}.hm-4{background:#5c92ff}
.hm-legend{display:flex;align-items:center;gap:4px;font-size:11px;color:#8e99a8;margin-top:8px;justify-content:flex-end}
.tabbar{display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin-bottom:12px}.tabbar .hint{margin-left:auto;font-size:12px;color:#8e99a8}
table{width:100%;border-collapse:collapse}th,td{padding:8px 10px;text-align:left;border-bottom:1px solid #232933;vertical-align:top}
th{color:#8e99a8;font-weight:600;user-select:none;position:sticky;top:92px;background:#181c23;z-index:2}
th[data-sort]{cursor:pointer}th[data-sort]:hover{color:#fff}tr:hover td{background:#1d222b}
td a{color:#7da6ff;text-decoration:none}td a:hover{text-decoration:underline}
.sub-span{display:block;font-size:11px;color:#8e99a8;margin-top:2px}
.ep-list{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:12px;color:#b8c1cf;word-break:break-word;max-width:520px}
.badge-miss{color:#f59e0b;font-weight:600}.badge-ok{color:#34d399}
.badge-src{display:inline-block;padding:1px 6px;border-radius:4px;font-size:11px;font-weight:600}
.src-exact{background:#1b382c;color:#34d399}.src-est{background:#2a303c;color:#9aa5b4}.est-tag{color:#8e99a8;font-style:italic}
.pager{display:flex;gap:8px;align-items:center;justify-content:center;margin-top:14px}
.progress{height:8px;background:#242a33;border-radius:4px;overflow:hidden;margin-top:6px}.progress i{display:block;height:100%;background:#2db300;transition:width .2s}
.muted{color:#8e99a8}.empty{padding:40px;text-align:center;color:#8e99a8}
.modal-backdrop{position:fixed;inset:0;z-index:50;background:#0009;display:flex;align-items:center;justify-content:center;padding:20px}
.modal-box{background:#181c23;border:1px solid #333b47;border-radius:10px;max-width:780px;width:100%;max-height:85vh;overflow:auto;padding:18px}
.ex-form{display:grid;grid-template-columns:1.6fr 110px 1fr auto;gap:8px;align-items:end;margin-bottom:14px}
.ex-form label{display:flex;flex-direction:column;gap:4px;font-size:12px;color:#8e99a8}
.gantt-toolbar{display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin-bottom:10px}
.gantt-zoom-label{font-size:12px;color:#8e99a8;font-variant-numeric:tabular-nums}
.gantt-box{border:1px solid #232933;border-radius:8px;background:#13171d;overflow:auto;max-height:540px;scrollbar-width:none;-ms-overflow-style:none}.gantt-box::-webkit-scrollbar{display:none}
.gantt-grid{min-width:780px}
.gantt-hdr{position:sticky;top:0;z-index:3;display:grid;grid-template-columns:230px 1fr;background:#181c23;border-bottom:1px solid #282e38;font-size:11px;color:#8e99a8}
.gantt-hdr-title{padding:6px 10px;border-right:1px solid #282e38;font-weight:600}
.gantt-axis{position:relative;height:24px}
.gantt-tick{position:absolute;top:5px;transform:translateX(-50%);white-space:nowrap}
.gantt-row{display:grid;grid-template-columns:230px 1fr;align-items:center;border-bottom:1px solid #1c2129;min-height:32px}
.gantt-row:hover{background:#181d26}
.gantt-label{padding:4px 10px;border-right:1px solid #232933;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12px}
.gantt-label a{color:#d9dee5;text-decoration:none}.gantt-label a:hover{color:#7da6ff;text-decoration:underline}
.gantt-label small{display:block;font-size:10px;color:#8e99a8}
.gantt-track{position:relative;height:28px}
.gantt-span{position:absolute;top:12px;height:4px;border-radius:2px;opacity:.35;display:block;text-decoration:none}
.gantt-span:hover{opacity:.65}
.gantt-mark{position:absolute;top:8px;width:4px;height:12px;margin-left:-1px;border-radius:1px;background:#e5ecf6bb;cursor:pointer;z-index:1}
.gantt-mark:hover{background:#fff;transform:scaleY(1.2)}
.gantt-mark.binge{top:5px;width:6px;height:18px;margin-left:-2px;background:#fff;box-shadow:0 0 4px #fff8}
.gantt-s1{background:#3b6fd4;border:1px dashed #93b5ff}
.gantt-s2{background:#23865f}
.gantt-s3{background:#a86b19}
.gantt-s4{background:#992e40}
.gantt-s0{background:#4b5563}
.gantt-legend{display:flex;flex-wrap:wrap;gap:14px;font-size:12px;color:#8e99a8;margin-top:10px}
.gantt-legend i{display:inline-block;width:12px;height:12px;border-radius:3px;vertical-align:-2px;margin-right:5px}
.gantt-legend .leg-tick{width:3px;height:12px;background:#e5ecf6;border-radius:1px}
.gantt-legend .leg-binge{width:5px;height:15px;background:#fff;border-radius:1px;box-shadow:0 0 4px #fff8}
.hover-card{position:fixed;z-index:2147483647;pointer-events:none;width:210px;background:#181c23;border:1px solid #3a4352;border-radius:10px;padding:8px;box-shadow:0 10px 28px #000b;display:none}
.hover-card.show{display:block}
.hover-card.tick-tip{width:auto;min-width:170px;max-width:300px;padding:9px 11px}
.hover-card img{display:block;width:100%;height:270px;object-fit:cover;border-radius:6px;background:#13171d}
.hover-card .hc-ph{width:100%;height:270px;border-radius:6px;background:#13171d;display:flex;align-items:center;justify-content:center;color:#8e99a8;font-size:12px}
.hover-card .hc-title{margin-top:8px;font-size:12px;font-weight:600;color:#fff;line-height:1.35}
.hover-card.tick-tip .hc-title{margin-top:0}
.hover-card .hc-meta{margin-top:3px;font-size:11px;color:#8e99a8}
.hover-card .hc-eps{margin-top:6px;font-size:12px;color:#d9dee5;line-height:1.4;word-break:break-word}
`;

  const F = {
    pageTab: "overview", kind: "anime", year: "all", from: "", to: "", q: "",
    types: null, typesKind: "", view: "log", topMetric: "eps", yearMetric: "eps",
    monthYear: "", sort: "ts", dir: -1,
    page: 0, includeBackdated: true, dateFilter: "all", expandedIds: new Set(),
    showExceptions: false, showNotes: false, ganttStatus: "all", ganttSpan: "1y", ganttZoom: 1,
    infoKey: null
  };
  let host, sh, hoverEl, infoEl, rowsCache = [];
  let activeHoverKey = "";
  let ganttTickIndex = new Map();

  const infoBtn = (key) => (INFO_TIPS[key]
    ? `<button type="button" class="info-btn" data-info="${esc(key)}" title="How this works" aria-label="Info">i</button>`
    : "");

  function hideInfoPopover() {
    F.infoKey = null;
    if (!infoEl) return;
    infoEl.classList.remove("show");
    infoEl.innerHTML = "";
  }

  function toggleInfoPopover(key, anchorEl) {
    const tip = INFO_TIPS[key];
    if (!tip || !infoEl) return;
    if (F.infoKey === key && infoEl.classList.contains("show")) return hideInfoPopover();

    F.infoKey = key;
    infoEl.innerHTML = `<b>${esc(tip.title)}</b><div>${esc(tip.body)}</div>`;
    infoEl.classList.add("show");

    const rect = anchorEl.getBoundingClientRect();
    const w = infoEl.offsetWidth || 280;
    const h = infoEl.offsetHeight || 80;
    const left = Math.min(window.innerWidth - w - 10, Math.max(10, rect.left));
    const top = rect.bottom + 6 + h > window.innerHeight - 10
      ? Math.max(10, rect.top - h - 6)
      : rect.bottom + 6;
    infoEl.style.left = `${left}px`;
    infoEl.style.top = `${top}px`;
  }

  function positionHoverCard(clientX, clientY) {
    if (!hoverEl?.classList.contains("show")) return;
    const padPx = 14;
    const w = hoverEl.offsetWidth || 210;
    const h = hoverEl.offsetHeight || 330;
    const left = clientX + padPx + w > window.innerWidth - 8
      ? Math.max(8, clientX - w - padPx)
      : clientX + padPx;
    const top = clientY + padPx + h > window.innerHeight - 8
      ? Math.max(8, window.innerHeight - h - 8)
      : clientY + padPx;
    hoverEl.style.left = `${left}px`;
    hoverEl.style.top = `${top}px`;
  }

  function hideHoverCard() {
    activeHoverKey = "";
    if (!hoverEl) return;
    hoverEl.classList.remove("show", "tick-tip");
    hoverEl.innerHTML = "";
  }

  function showTickTooltip(target, clientX, clientY) {
    if (!hoverEl) return;
    const info = ganttTickIndex.get(target.dataset.tickKey);
    if (!info) return hideHoverCard();

    activeHoverKey = `tick:${target.dataset.tickKey}`;
    const unitNoun = F.kind === "anime" ? "Episode" : "Chapter";
    const epNums = [...info.eps].sort((a, b) => a - b);
    const epSummary = epNums.length
      ? `${epNums.length > 1 ? `${unitNoun}s` : unitNoun}: ${formatRanges(epNums)}`
      : `${unitNoun}s logged (unnumbered)`;

    hoverEl.className = "hover-card tick-tip show";
    hoverEl.innerHTML = `
      <div class="hc-title">${esc(info.day)}</div>
      <div class="hc-meta">${esc(info.seriesTitle)}</div>
      <div class="hc-eps">${esc(epSummary)}</div>`;
    positionHoverCard(clientX, clientY);
  }

  function buildHoverMeta(kind, id) {
    const it = cache[kind]?.items?.[id];
    if (!it) return { title: "", img: "", meta: "" };
    const bits = [it.type];
    if (it.score > 0) bits.push(`★ ${it.score}`);
    if (it.watched > 0) {
      const unit = kind === "anime" ? "ep" : "ch";
      bits.push(`${it.watched}${it.total ? `/${it.total}` : ""} ${unit}`);
    }
    return {
      title: String(it.title || ""),
      img: it.img || "",
      meta: bits.filter(Boolean).join(" · ")
    };
  }

  function hoverCardHtml(info, placeholder = "", kind = F.kind) {
    const urls = info.img ? candidateImgUrls(kind, info.img) : [];
    const media = urls.length
      ? `<img src="${esc(urls[0])}" data-fallbacks="${esc(JSON.stringify(urls.slice(1)))}" alt="${esc(info.title)}">`
      : `<div class="hc-ph">${esc(placeholder || "Loading cover…")}</div>`;
    const meta = info.meta ? `<div class="hc-meta">${esc(info.meta)}</div>` : "";
    return `${media}<div class="hc-title">${esc(info.title)}</div>${meta}`;
  }

  function onImgError(e) {
    const img = e.target;
    if (!(img instanceof HTMLImageElement) || !img.dataset.fallbacks) return;
    let list = [];
    try { list = JSON.parse(img.dataset.fallbacks); } catch (_) { return; }
    const next = list.shift();
    img.dataset.fallbacks = JSON.stringify(list);
    if (next) {
      img.src = next;
    } else {
      img.replaceWith(Object.assign(document.createElement("div"), {
        className: "hc-ph",
        textContent: "No cover available"
      }));
    }
  }

  async function showHoverCard(target, clientX, clientY) {
    if (!hoverEl) return;
    if (target.dataset.tickKey) return showTickTooltip(target, clientX, clientY);

    const kind = target.dataset.imgKind;
    const id = target.dataset.imgId;
    if (!kind || !id) return hideHoverCard();

    const key = `${kind}:${id}`;
    const info = buildHoverMeta(kind, id);
    if (!info.title && !info.img) return hideHoverCard();

    activeHoverKey = key;
    hoverEl.className = "hover-card show";
    hoverEl.innerHTML = hoverCardHtml(info);
    positionHoverCard(clientX, clientY);

    if (info.img) return;
    const fetched = await fetchEntryImage(kind, id);
    if (activeHoverKey !== key || !hoverEl) return;
    if (fetched) {
      hoverEl.innerHTML = hoverCardHtml({ ...info, img: fetched });
      positionHoverCard(clientX, clientY);
    } else {
      const ph = hoverEl.querySelector(".hc-ph");
      if (ph) ph.textContent = "No cover available";
    }
  }

  function open() {
    if (host) { host.style.display = ""; return render(); }
    const detectedUser = document.querySelector("a.header-profile-link, .header-profile-link")?.textContent.trim();
    const user = cache.user || detectedUser || (prompt("Your MAL username:") || "").trim();
    if (!user) return;
    cache.user = user;
    save();

    host = document.createElement("div");
    sh = host.attachShadow({ mode: "open" });
    sh.innerHTML = `
      <style>${CSS}</style>
      <div class="root">
        <header id="hdr"></header>
        <main><div id="sync-slot"></div><div id="filters-slot"></div><div id="content-slot"></div></main>
        <div id="modal-slot"></div>
        <div id="hover-card" class="hover-card"></div>
        <div id="info-popover" class="info-popover"></div>
      </div>`;
    hoverEl = sh.getElementById("hover-card");
    infoEl = sh.getElementById("info-popover");
    document.documentElement.appendChild(host);

    for (const [evt, fn] of [
      ["click", onClick], ["change", onChange], ["input", onInput],
      ["mouseover", onMouseOver], ["mousemove", onMouseMove], ["mouseout", onMouseOut]
    ]) {
      sh.addEventListener(evt, fn);
    }
    render(true);
  }

  function filteredRows() {
    const from = F.from ? new Date(`${F.from}T00:00:00`).getTime() : -Infinity;
    const to = F.to ? new Date(`${F.to}T23:59:59.999`).getTime() : Infinity;
    const q = F.q.trim().toLowerCase();
    return rowsCache.filter((r) => {
      const yr = r.ts ? new Date(r.ts).getFullYear() : null;
      return (!F.types || F.types.has(r.type))
        && (F.year === "all" || yr === +F.year)
        && ((!F.from && !F.to) || (r.ts && r.ts >= from && r.ts <= to))
        && (!q || String(r.title ?? "").toLowerCase().includes(q));
    });
  }

  function vbars(entries, { fmtVal = (v) => v || "", wide = false, showTop = true } = {}) {
    const max = Math.max(1, ...entries.map((e) => e[1]));
    const compact = entries.length > 18;
    return `<div class="vbars ${wide ? "wide" : ""}">${entries.map(([l, v, full]) => {
      const top = showTop && (!compact || v > max * 0.15) ? esc(fmtVal(v)) : "";
      return `<div class="col" title="${esc(`${full || l}: ${fmtVal(v) || 0}`)}"><em>${top}</em><i style="height:${(v / max) * 100}%"></i><small>${esc(l)}</small></div>`;
    }).join("")}</div>`;
  }

  function hbars(entries, fmtVal = (v) => v) {
    const max = Math.max(1, ...entries.map((e) => e[1]));
    return `<div class="hbars">${entries.map(([l, v]) => `
      <div class="row">
        <div class="t" title="${esc(l)}">${esc(l)}</div>
        <div class="b"><i style="width:${(v / max) * 100}%"></i></div>
        <div class="n">${esc(fmtVal(v))}</div>
      </div>`).join("")}</div>`;
  }

  function renderHeatmap(daysMap, yearFilter) {
    const end = yearFilter !== "all" ? new Date(+yearFilter, 11, 31, 12) : new Date();
    const start = new Date(end.getTime() - 364 * DAY_MS);
    start.setDate(start.getDate() - ((start.getDay() + 6) % 7));
    const unit = F.kind === "anime" ? "ep" : "ch";
    const cells = [];

    for (let d = new Date(start); d <= end; d.setDate(d.getDate() + 1)) {
      const k = dayKey(d.getTime());
      const c = daysMap.get(k) || 0;
      const lvl = c === 0 ? 0 : c <= 2 ? 1 : c <= 5 ? 2 : c <= 10 ? 3 : 4;
      cells.push(`<div class="hm-cell hm-${lvl}" title="${k}: ${c} ${unit}"></div>`);
    }
    const legend = [0, 1, 2, 3, 4].map((i) => `<div class="hm-cell ${i ? `hm-${i}` : ""}"></div>`).join("");
    return `<div class="heatmap-wrap"><div class="heatmap">${cells.join("")}</div></div><div class="hm-legend"><span>Less</span>${legend}<span>More</span></div>`;
  }

  function buildTickMarks(timestamps, seriesTitle) {
    if (!timestamps.length) return [];
    const byDay = new Map();
    for (const item of timestamps) {
      const k = dayKey(item.ts);
      let entry = byDay.get(k);
      if (!entry) {
        entry = { ts: item.ts, day: k, seriesTitle, eps: new Set() };
        byDay.set(k, entry);
      }
      if (Number.isInteger(item.ep) && item.ep > 0) entry.eps.add(item.ep);
    }

    const dayEntries = [...byDay.values()].sort((a, b) => a.ts - b.ts);
    const marks = [];
    for (let i = 0; i < dayEntries.length;) {
      let j = i;
      while (j + 1 < dayEntries.length && dayEntries[j + 1].ts - dayEntries[j].ts <= BINGE_GAP_MS) j++;
      const binge = j - i + 1 >= 2;
      for (let k = i; k <= j; k++) marks.push({ ...dayEntries[k], binge });
      i = j + 1;
    }
    return marks;
  }

  function collectGanttItems(kind, rows, winStart, winEnd, nowTs) {
    const store = cache[kind];
    const order = getListDateOrder(store);
    const q = F.q.trim().toLowerCase();
    const logSpan = new Map();
    const seriesLogs = new Map();

    for (const r of rows) {
      if (!r.ts) continue;
      const k = String(r.id);
      const cur = logSpan.get(k);
      if (!cur) logSpan.set(k, { min: r.ts, max: r.ts });
      else { cur.min = Math.min(cur.min, r.ts); cur.max = Math.max(cur.max, r.ts); }
      if (!seriesLogs.has(k)) seriesLogs.set(k, []);
      seriesLogs.get(k).push({ ts: r.ts, ep: r.ep });
    }

    const items = [];
    for (const id in store.items) {
      const it = store.items[id];
      if (!it || (Number(it.watched) || 0) <= 0) continue;
      const status = Number(it.status) || 0;
      if (status === 6) continue;
      if (F.types && !F.types.has(String(it.type ?? "?"))) continue;
      if (q && !String(it.title ?? "").toLowerCase().includes(q)) continue;
      if (F.ganttStatus !== "all" && String(status) !== F.ganttStatus) continue;

      const k = String(id);
      const title = String(it.title ?? "");
      const ls = logSpan.get(k);
      const listStart = parseListDate(it.startDate, false, order);
      const listEnd = parseListDate(it.endDate, true, order);

      let start = listStart || ls?.min || null;
      let end = listEnd || ls?.max || null;
      const ongoing = status === 1 && !listEnd;
      if (ongoing && start) end = Math.max(end || start, nowTs);
      if (!start && end) start = end;
      if (!start) continue;
      if (!end || end < start) end = start;

      if (Number.isFinite(winStart) && end < winStart) continue;
      if (Number.isFinite(winEnd) && start > winEnd) continue;

      const logs = (seriesLogs.get(k) || []).filter((x) => x.ts >= start && x.ts <= end);
      items.push({
        id: it.id,
        title,
        type: String(it.type ?? "?"),
        status,
        start,
        end,
        ongoing,
        marks: buildTickMarks(logs, title)
      });
    }
    return items.sort((a, b) => a.start - b.start || a.end - b.end || cmpStr(a.title, b.title));
  }

  function renderGanttToolbar(kind, itemCount, zoom) {
    const activeLabel = kind === "anime" ? "Watching" : "Reading";
    const statuses = [
      ["all", "All"], ["2", "Completed"], ["1", activeLabel], ["3", "On-Hold"], ["4", "Dropped"]
    ];
    const spans = [
      ["6m", "6M"], ["1y", "1Y"], ["3y", "3Y"], ["all", `All (${itemCount})`]
    ];
    return `
      <div class="gantt-toolbar">
        ${statuses.map(([v, l]) => `<button class="mini ${F.ganttStatus === v ? "on" : ""}" data-ganttstatus="${v}">${l}</button>`).join("")}
        <span class="vsep"></span>
        ${spans.map(([v, l]) => `<button class="mini ${F.ganttSpan === v ? "on" : ""}" data-ganttspan="${v}">${l}</button>`).join("")}
        <span class="vsep"></span>
        <button class="mini" data-ganttzoom="out" ${zoom <= 1 ? "disabled" : ""}>Zoom −</button>
        <span class="gantt-zoom-label">${zoom}x</span>
        <button class="mini" data-ganttzoom="in" ${zoom >= 8 ? "disabled" : ""}>Zoom +</button>
        <button class="mini" data-ganttzoom="reset" ${zoom === 1 ? "disabled" : ""}>Reset Zoom</button>
      </div>`;
  }

  function renderGanttTimeline(kind, rows) {
    ganttTickIndex = new Map();
    const nowTs = Date.now();
    const { rangeStart, rangeEnd, hasDateFilter } = activeDateRange();
    let winStart = rangeStart;
    let winEnd = rangeEnd;
    if (!hasDateFilter && F.ganttSpan !== "all") {
      const days = F.ganttSpan === "6m" ? 183 : F.ganttSpan === "1y" ? 365 : 1095;
      winEnd = nowTs;
      winStart = nowTs - days * DAY_MS;
    }

    const items = collectGanttItems(kind, rows, winStart, winEnd, nowTs);
    if (!items.length) {
      return `<div class="muted">No series in this time range. Try switching the range button (e.g. <b>All</b>) or clearing filters.</div>`;
    }

    const minTs = Number.isFinite(winStart) ? winStart : Math.min(...items.map((x) => x.start));
    const maxTs = Number.isFinite(winEnd) ? winEnd : Math.max(...items.map((x) => x.end));
    const spanMs = Math.max(DAY_MS, maxTs - minTs);
    const zoom = Math.max(1, Math.min(8, Number(F.ganttZoom) || 1));
    const tickCount = zoom >= 4 ? 12 : zoom >= 2 ? 9 : 6;

    const ticks = Array.from({ length: tickCount + 1 }, (_, i) => {
      const t = minTs + (spanMs * i) / tickCount;
      const d = new Date(t);
      const label = `${MNAMES[d.getMonth()]} ${d.getDate()}, '${String(d.getFullYear()).slice(-2)}`;
      return `<span class="gantt-tick" style="left:${((i / tickCount) * 100).toFixed(2)}%">${esc(label)}</span>`;
    });

    const rowsHtml = items.map((b) => {
      const s = Math.max(minTs, b.start);
      const e = Math.min(maxTs, b.end);
      const left = ((s - minTs) / spanMs) * 100;
      const width = b.start === b.end ? 0 : Math.max(0.25, ((e - s) / spanMs) * 100);
      const cls = [1, 2, 3, 4].includes(b.status) ? `gantt-s${b.status}` : "gantt-s0";
      const spanText = `${dayKey(b.start)} → ${b.ongoing ? "now" : dayKey(b.end)}`;

      const visibleMarks = b.marks.filter((m) => m.ts >= s && m.ts <= e && m.ts >= minTs && m.ts <= maxTs);
      const step = Math.max(1, Math.ceil(visibleMarks.length / Math.min(800, Math.round(300 * zoom))));
      const marksHtml = visibleMarks
        .filter((_, idx) => idx % step === 0)
        .map((m, idx) => {
          const pos = ((m.ts - minTs) / spanMs) * 100;
          const tickKey = `${b.id}:${m.day}:${idx}`;
          ganttTickIndex.set(tickKey, { day: m.day, seriesTitle: b.title, eps: m.eps });
          return `<span class="gantt-mark ${m.binge ? "binge" : ""}" data-tick-key="${esc(tickKey)}" style="left:${pos.toFixed(2)}%"></span>`;
        }).join("");

      return `
        <div class="gantt-row" data-img-kind="${esc(kind)}" data-img-id="${esc(b.id)}">
          <div class="gantt-label" title="${esc(`${b.title} (${spanText})`)}">
            <a href="/${kind}/${encodeURIComponent(b.id)}" target="_blank" rel="noopener">${esc(b.title)}</a>
            <small>${esc(spanText)}</small>
          </div>
          <div class="gantt-track">
            <a class="gantt-span ${cls}" href="/${kind}/${encodeURIComponent(b.id)}" target="_blank" rel="noopener"
               style="left:${left.toFixed(2)}%;width:${width.toFixed(2)}%" title="${esc(`${b.title}: ${spanText}`)}"></a>
            ${marksHtml}
          </div>
        </div>`;
    }).join("");

    const activeLabel = kind === "anime" ? "Watching" : "Reading";
    return `
      ${renderGanttToolbar(kind, items.length, zoom)}
      <div class="gantt-box">
        <div class="gantt-grid" style="min-width:${Math.round(780 * zoom)}px">
          <div class="gantt-hdr">
            <div class="gantt-hdr-title">Series &amp; Dates (Start → End)</div>
            <div class="gantt-axis">${ticks.join("")}</div>
          </div>
          ${rowsHtml}
        </div>
      </div>
      <div class="gantt-legend">
        <span><i class="gantt-s2"></i>Completed</span>
        <span><i class="gantt-s1"></i>${activeLabel} (ongoing)</span>
        <span><i class="gantt-s3"></i>On-Hold</span>
        <span><i class="gantt-s4"></i>Dropped</span>
        <span><i class="leg-tick"></i>Single day activity</span>
        <span><i class="leg-binge"></i>Binge burst (≤2d apart)</span>
      </div>`;
  }

  function renderTable(cols, rows, comparators) {
    const cmp = comparators[F.sort] || Object.values(comparators)[0];
    const data = rows.slice().sort((a, b) => cmp(a, b, F.dir));
    const pages = Math.max(1, Math.ceil(data.length / PAGE));
    F.page = Math.min(F.page, pages - 1);
    const slice = data.slice(F.page * PAGE, (F.page + 1) * PAGE);

    const head = `<thead><tr>${cols.map((c) => c.sort
      ? `<th data-sort="${c.sort}">${c.label}${F.sort === c.sort ? (F.dir === 1 ? " ▲" : " ▼") : ""}</th>`
      : `<th>${c.label}</th>`).join("")}</tr></thead>`;
    const body = `<tbody>${slice.map((r) => `<tr>${cols.map((c) => `<td>${c.render(r)}</td>`).join("")}</tr>`).join("")}</tbody>`;
    const pager = `
      <div class="pager">
        <button data-page="-1" ${F.page <= 0 ? "disabled" : ""}>‹ Prev</button>
        <span class="muted">Page <input type="number" id="f-page-input" min="1" max="${pages}" value="${F.page + 1}" style="width:72px;padding:3px 6px;text-align:center"> / ${pages} · ${data.length.toLocaleString()} rows</span>
        <button data-page="1" ${F.page >= pages - 1 ? "disabled" : ""}>Next ›</button>
      </div>`;
    return `<table>${head}${body}</table>${pager}`;
  }

  function renderExceptionsModal() {
    if (!F.showExceptions) return "";
    const mangaList = Object.values(cache.manga.items || {}).sort((a, b) => cmpStr(a.title, b.title));
    const exEntries = Object.entries(cache.mangaExceptions || {});
    return `
      <div class="modal-backdrop" data-act="close-ex">
        <div class="modal-box">
          <div class="card-hdr">
            <h3 style="font-size:14px;color:#fff;text-transform:none;letter-spacing:0">Manga Chapter Exceptions (Saved in Cache)</h3>
            <button class="mini" data-act="close-ex">✕</button>
          </div>
          <p class="muted" style="margin:0 0 12px;font-size:12px">
            Set the chapter you started from (skipping earlier chapters) and/or extra chapter ranges you read (e.g. <code>51-56</code>).
          </p>
          <div class="ex-form">
            <label>Manga Series
              ${mangaList.length
                ? `<select id="ex-manga">
                    <option value="">Select manga…</option>
                    ${mangaList.map((m) => `<option value="${esc(m.id)}">${esc(m.title)} (${m.watched || 0} ch)</option>`).join("")}
                  </select>`
                : `<input type="number" id="ex-manga" min="1" placeholder="MAL Manga ID (e.g. 13)">`}
            </label>
            <label>Start Chapter
              <input type="number" id="ex-start" min="1" placeholder="e.g. 957">
            </label>
            <label>Extra Chapters
              <input type="text" id="ex-extra" placeholder="e.g. 51-56, 80">
            </label>
            <button class="primary" data-act="save-ex">Save</button>
          </div>
          <table>
            <thead><tr><th>Manga</th><th>Start Ch</th><th>Extra Chapters</th><th></th></tr></thead>
            <tbody>
              ${exEntries.length ? exEntries.map(([id, ex]) => {
                const title = cache.manga.items?.[id]?.title || ex.title || `Manga #${id}`;
                return `<tr>
                  <td>${esc(title)}</td>
                  <td>${ex.startCh ? `Ch. ${esc(ex.startCh)}` : "–"}</td>
                  <td>${ex.extraRanges ? esc(ex.extraRanges) : "–"}</td>
                  <td><button class="mini" data-act="del-ex" data-id="${esc(id)}">Remove</button></td>
                </tr>`;
              }).join("") : `<tr><td colspan="4" class="muted">No manga exceptions saved yet.</td></tr>`}
            </tbody>
          </table>
        </div>
      </div>`;
  }

  function renderNotesModal() {
    if (!F.showNotes || !cache.showPersonalNotes) return "";
    return `
      <div class="modal-backdrop" data-act="close-notes">
        <div class="modal-box">
          <div class="card-hdr">
            <h3 style="font-size:14px;color:#fff;text-transform:none;letter-spacing:0">Changes, Fixes &amp; Feature Ideas (Personal)</h3>
            <button class="mini" data-act="close-notes">✕</button>
          </div>
          <p class="muted" style="margin:0 0 10px;font-size:12px">
            Stored separately under <code>${esc(NOTES_KEY)}</code> so personal notes stay out of public cache exports.
          </p>
          <textarea id="notes-area" rows="12" style="width:100%;background:#13171d;color:#d9dee5;border:1px solid #333b47;border-radius:8px;padding:10px;font:inherit;resize:vertical" placeholder="- Fix: ...
- Change: ...
- Feature: ...">${esc(cache.notes || "")}</textarea>
          <div style="display:flex;flex-wrap:wrap;gap:8px;margin-top:12px;align-items:center">
            <button class="primary" data-act="save-notes">Save Notes</button>
            <button data-act="copy-notes">Copy Text</button>
            <button data-act="dl-notes">Download .md</button>
            <span class="sp"></span>
            <span class="muted" id="notes-status" style="font-size:12px"></span>
          </div>
        </div>
      </div>`;
  }

  function render(rebuildFilters = false) {
    if (!host) return;
    hideHoverCard();
    hideInfoPopover();
    const kind = F.kind, store = cache[kind], isAnime = kind === "anime";
    rowsCache = buildRows(kind, F.includeBackdated);

    const allTypes = [...new Set(Object.values(store.items).map((i) => String(i.type ?? "?")))].sort();
    if (!F.types || F.typesKind !== kind) { F.types = new Set(allTypes); F.typesKind = kind; rebuildFilters = true; }

    const rows = filteredRows();
    const missingData = computeMissing(kind);
    const missingDates = computeMissingDates(kind);
    const unit = isAnime ? "Episodes" : "Chapters";
    const missingDur = isAnime ? Object.values(store.items).filter((it) => it && it.watched > 0 && !it.durationFetched).length : 0;
    const exCount = Object.keys(cache.mangaExceptions || {}).length;
    const notesBtn = cache.showPersonalNotes
      ? `<button data-act="open-notes">Notes / Ideas</button>`
      : "";

    sh.getElementById("hdr").innerHTML = `
      <div class="hdr-top">
        <h1>MAL Full History</h1>
        <button data-kind="anime" class="${isAnime ? "on" : ""}">Anime</button>
        <button data-kind="manga" class="${!isAnime ? "on" : ""}">Manga</button>
        <button data-act="user">User: ${esc(cache.user)}</button>
        <button data-act="open-ex">Manga Exceptions (${exCount})</button>
        ${notesBtn}
        <span class="sp"></span>
        <span class="muted">${store.lastSync ? "Last sync: " + fmtDT(store.lastSync) : "Never synced"}</span>
        <button class="primary" data-act="sync" ${sync.running ? "disabled" : ""}>Sync new</button>
        ${isAnime && missingDur > 0 ? `<button data-act="durations" ${sync.running ? "disabled" : ""}>Fetch durations (${missingDur})</button>` : ""}
        <button data-act="full" ${sync.running ? "disabled" : ""}>Full re-sync</button>
        <button data-act="csv">Export CSV</button>
        <button data-act="json">Backup</button>
        <button data-act="import">Restore</button>
        <button data-act="close">✕</button>
      </div>
      <nav class="nav-tabs">
        <button class="nav-tab ${F.pageTab === "overview" ? "on" : ""}" data-pagetab="overview">Overview</button>
        <button class="nav-tab ${F.pageTab === "timeline" ? "on" : ""}" data-pagetab="timeline">Timeline &amp; Years</button>
        <button class="nav-tab ${F.pageTab === "log" ? "on" : ""}" data-pagetab="log">History Log <span class="nav-badge">${rows.length.toLocaleString()}</span></button>
        <button class="nav-tab ${F.pageTab === "missing" ? "on" : ""}" data-pagetab="missing">Missing ${unit} <span class="nav-badge">${missingData.totalMissing.toLocaleString()}</span></button>
        <button class="nav-tab ${F.pageTab === "dates" ? "on" : ""}" data-pagetab="dates">Missing Dates <span class="nav-badge">${missingDates.items.length.toLocaleString()}</span></button>
      </nav>`;

    sh.getElementById("modal-slot").innerHTML = renderExceptionsModal() + renderNotesModal();

    sh.getElementById("sync-slot").innerHTML = (sync.running || sync.msg)
      ? `<div class="card"><div>${esc(sync.msg)}</div>${sync.running ? `<div class="progress"><i style="width:${sync.total ? (sync.done / sync.total) * 100 : 5}%"></i></div><p style="margin:8px 0 0"><button data-act="cancel">Cancel</button></p>` : ""}</div>`
      : "";

    const filtersSlot = sh.getElementById("filters-slot");
    if (rebuildFilters || !filtersSlot.innerHTML) {
      const years = [...new Set(rowsCache.filter((r) => r.ts).map((r) => new Date(r.ts).getFullYear()))].sort((a, b) => b - a);
      filtersSlot.innerHTML = `
        <div class="filter-bar">
          <div class="filter-row">
            <input type="search" id="f-q" placeholder="Search title…" value="${esc(F.q)}">
            <label class="chip ${F.includeBackdated ? "on" : ""}"><input type="checkbox" id="f-backdated" ${F.includeBackdated ? "checked" : ""}> Include backdated / unlogged</label>${infoBtn("backdated")}
            <div class="filter-group"><button data-act="thisyear">This year</button><button data-act="last30">Last 30 days</button><button data-act="reset">Reset</button></div>
          </div>
          <div class="filter-row">
            <div class="filter-group">
              <label>Year <select id="f-year"><option value="all">All</option>${years.map((y) => `<option value="${y}" ${String(y) === String(F.year) ? "selected" : ""}>${y}</option>`).join("")}</select></label>
              <label>From <input type="date" id="f-from" value="${F.from}"></label>
              <label>To <input type="date" id="f-to" value="${F.to}"></label>
            </div>
            <span class="vsep"></span>
            <div class="chips"><span class="muted" style="font-size:13px">Types:</span>${allTypes.map((t) => `<label class="chip ${F.types.has(t) ? "on" : ""}"><input type="checkbox" data-type="${esc(t)}" ${F.types.has(t) ? "checked" : ""}>${esc(t)}</label>`).join("")}</div>
          </div>
        </div>`;
    }

    const content = sh.getElementById("content-slot");
    if (rowsCache.length === 0 && Object.keys(store.items).length === 0) {
      content.innerHTML = `<div class="card empty">No history cached yet. Press <b>Sync new</b> to begin.</div>`;
      return;
    }

    const st = computeStats(rows);
    const totalHours = st.totalSec / 3600;
    const entryLink = (id, title) => `<a href="/${kind}/${encodeURIComponent(id)}" target="_blank" rel="noopener" data-img-kind="${esc(kind)}" data-img-id="${esc(id)}">${esc(title)}</a>`;

    if (F.pageTab === "overview") {
      const useHrs = F.topMetric === "hours" && isAnime;
      const topTitles = [...(useHrs ? st.titleSec : st.titles).entries()]
        .sort((a, b) => b[1] - a[1]).slice(0, 12)
        .map(([t, v]) => [t, useHrs ? +(v / 3600).toFixed(1) : v]);

      content.innerHTML = `
        <div class="stats">
          ${isAnime ? `<div class="stat"><b>${totalHours >= 100 ? Math.round(totalHours).toLocaleString() : totalHours.toFixed(1)}h</b><span>Watched time (${(totalHours / 24).toFixed(1)} days)</span></div>` : ""}
          ${isAnime ? `<div class="stat"><b>${st.activeDays ? fmtDuration(st.totalSec / st.activeDays) : "0m"}</b><span>Avg time / active day</span></div>` : ""}
          <div class="stat"><b>${st.titles.size.toLocaleString()}</b><span>Different titles</span></div>
          <div class="stat"><b>${st.activeDays.toLocaleString()}</b><span>Active days</span></div>
          <div class="stat"><b>${st.streak}</b><span>Longest streak (days)</span></div>
          <div class="stat"><b>${st.avgScore}</b><span>Mean score</span></div>
          <div class="stat"><b>${st.busiest[1]}</b><span>Busiest day (${esc(st.busiest[0])})</span></div>
        </div>
        <div class="card"><div class="card-hdr"><h3>Activity Heatmap (${F.year === "all" ? "Last 12 Months" : esc(F.year)})</h3><span class="muted" style="font-size:12px">${st.activeDays} active days</span></div>${renderHeatmap(st.days, F.year)}</div>
        <div class="grid">
          <div class="card"><div class="card-hdr"><h3>By Format / Type</h3></div>${hbars([...st.types.entries()].sort((a, b) => b[1] - a[1]))}</div>
          <div class="card"><div class="card-hdr"><h3>Score Distribution</h3></div>${vbars(st.scoreDist)}</div>
        </div>
        <div class="card">
          <div class="card-hdr"><h3>Most Watched Titles (Top 12)</h3>${isAnime ? `<div class="filter-group"><button class="mini ${!useHrs ? "on" : ""}" data-topmetric="eps">By Episodes</button><button class="mini ${useHrs ? "on" : ""}" data-topmetric="hours">By Hours</button></div>` : ""}</div>
          ${hbars(topTitles, (v) => useHrs ? `${v}h` : v)}
        </div>`;
      return;
    }

    if (F.pageTab === "timeline") {
      const ys = [...st.byYear.keys()].sort();
      const shortY = (y) => ys.length > 14 ? `'${String(y).slice(-2)}` : String(y);
      const topMonths = [...st.byMonth.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10);

      const useYearHrs = F.yearMetric === "hours" && isAnime;
      const yearEntries = ys.map((y) => {
        const val = useYearHrs ? ((st.secByYear.get(y) || 0) / 3600) : (st.byYear.get(y) || 0);
        return [shortY(y), val, String(y)];
      });

      const availableMonthYears = ys.length ? [...ys].reverse() : [new Date().getFullYear()];
      const activeY = (F.year !== "all" ? F.year : (F.monthYear || String(availableMonthYears[0])));

      const scoreYears = [];
      for (let y = st.startChartYr; y <= st.curYear; y++) scoreYears.push(y);
      const shortScoreY = (y) => scoreYears.length > 14 ? `'${String(y).slice(-2)}` : String(y);

      content.innerHTML = `
        <div class="card"><div class="card-hdr"><h3>Series Start → Finish Timeline ${infoBtn("gantt")}</h3></div>${renderGanttTimeline(kind, rows)}</div>
        <div class="card">
          <div class="card-hdr">
            <h3>${useYearHrs ? "Hours Watched Per Year" : `${unit} Per Year`}</h3>
            ${isAnime && ys.length ? `<div class="filter-group"><button class="mini ${!useYearHrs ? "on" : ""}" data-yearmetric="eps">By ${unit}</button><button class="mini ${useYearHrs ? "on" : ""}" data-yearmetric="hours">By Hours</button></div>` : ""}
          </div>
          ${ys.length
            ? vbars(yearEntries, {
                wide: true,
                fmtVal: useYearHrs
                  ? (h) => h > 0 ? (h >= 10 ? Math.round(h) : h.toFixed(1)) : ""
                  : (v) => v || ""
              })
            : `<div class="muted">No dated records</div>`}
        </div>
        <div class="grid">
          <div class="card">
            <div class="card-hdr">
              <h3>Monthly Breakdown — ${esc(activeY)}</h3>
              ${F.year === "all" && ys.length
                ? `<select id="f-month-year" style="padding:3px 8px;font-size:12px">${availableMonthYears.map((y) => `<option value="${y}" ${String(y) === String(activeY) ? "selected" : ""}>${y}</option>`).join("")}</select>`
                : ""}
            </div>
            ${vbars(MNAMES.map((m, i) => [m, st.byMonth.get(`${activeY}-${pad(i + 1)}`) || 0]), { wide: true })}
          </div>
          <div class="card">
            <div class="card-hdr">
              <h3>Mean Score Per Year ${infoBtn("meanYear")}</h3>
              <span class="muted" style="font-size:12px">${st.startChartYr}–${st.curYear}</span>
            </div>
            ${vbars(scoreYears.map((y) => [shortScoreY(y), st.meanScoreByYear.get(y) || 0, String(y)]), { fmtVal: (v) => v > 0 ? String(v) : "", wide: true })}
          </div>
          <div class="card"><div class="card-hdr"><h3>Day of Week</h3></div>${vbars(WDAYS.map((d, i) => [d, st.wd[i]]))}</div>
          <div class="card"><div class="card-hdr"><h3>Hour of Day (Exact Logs)</h3></div>${vbars(st.hr.map((v, h) => [String(h), v]), { showTop: false })}</div>
        </div>
        <div class="card"><div class="card-hdr"><h3>Top 10 Most Active Months</h3></div>${topMonths.length ? hbars(topMonths) : `<div class="muted">No data</div>`}</div>`;
      return;
    }

    if (F.pageTab === "log") {
      let tableHtml;
      if (F.view === "log") {
        tableHtml = renderTable([
          { label: "Title", sort: "title", render: (r) => entryLink(r.id, r.title) },
          { label: "Type", sort: "type", render: (r) => esc(r.type) },
          { label: isAnime ? "Ep" : "Ch", sort: "ep", render: (r) => r.ep ?? "–" },
          { label: "Source", render: (r) => `<span class="badge-src ${r.estimated ? "src-est" : "src-exact"}">${r.estimated ? "Est." : "Exact"}</span>` },
          { label: "Date", sort: "ts", render: (r) => `<span class="${r.estimated ? "est-tag" : ""}">${fmtDT(r.ts, r.estimated)}</span>` }
        ], rows, {
          ts: (a, b, d) => d * ((a.ts || 0) - (b.ts || 0)) || cmpStr(a.title, b.title) || d * ((a.ep || 0) - (b.ep || 0)),
          title: (a, b, d) => d * cmpStr(a.title, b.title),
          type: (a, b, d) => d * cmpStr(a.type, b.type),
          ep: (a, b, d) => d * ((a.ep || 0) - (b.ep || 0))
        });
      } else {
        const grouped = new Map();
        for (const r of rows) {
          const g = grouped.get(r.id) || { id: r.id, title: r.title, type: r.type, n: 0, sec: 0, first: Infinity, last: 0 };
          g.n++; g.sec += r.dur || 0;
          if (r.ts) { g.first = Math.min(g.first, r.ts); g.last = Math.max(g.last, r.ts); }
          grouped.set(r.id, g);
        }
        const cols = [
          { label: "Title", sort: "title", render: (g) => entryLink(g.id, g.title) },
          { label: "Type", render: (g) => esc(g.type) },
          { label: unit, sort: "n", render: (g) => g.n }
        ];
        if (isAnime) cols.push({ label: "Time", sort: "sec", render: (g) => fmtDuration(g.sec) });
        cols.push(
          { label: "First", sort: "first", render: (g) => g.first === Infinity ? "–" : fmtDT(g.first) },
          { label: "Last", sort: "last", render: (g) => g.last ? fmtDT(g.last) : "–" }
        );
        tableHtml = renderTable(cols, [...grouped.values()], {
          last: (a, b, d) => d * (a.last - b.last),
          first: (a, b, d) => d * (a.first - b.first),
          title: (a, b, d) => d * cmpStr(a.title, b.title),
          n: (a, b, d) => d * (a.n - b.n),
          sec: (a, b, d) => d * (a.sec - b.sec)
        });
      }
      content.innerHTML = `<div class="card"><div class="tabbar"><button data-view="log" class="${F.view === "log" ? "on" : ""}">Episode-by-Episode Log</button><button data-view="title" class="${F.view === "title" ? "on" : ""}">Grouped by Title</button><span class="hint">${rows.length.toLocaleString()} ${unit.toLowerCase()} across ${st.titles.size.toLocaleString()} titles</span></div>${tableHtml}</div>`;
      return;
    }

    if (F.pageTab === "dates") {
      const visibleDates = missingDates.items.filter((x) =>
        F.dateFilter === "start" ? x.needsStart : F.dateFilter === "end" ? x.needsEnd : true
      );

      content.innerHTML = `
        <div class="stats">
          <div class="stat"><b>${missingDates.missingStartCount.toLocaleString()}</b><span>Missing start date</span></div>
          <div class="stat"><b>${missingDates.missingEndCount.toLocaleString()}</b><span>Missing finish date (completed, non-airing)</span></div>
          <div class="stat"><b>${missingDates.items.length.toLocaleString()}</b><span>Total titles flagged</span></div>
        </div>
        <div class="card">
          <div class="tabbar">
            <button data-datefilter="all" class="${F.dateFilter === "all" ? "on" : ""}">All (${missingDates.items.length})</button>
            <button data-datefilter="start" class="${F.dateFilter === "start" ? "on" : ""}">Missing Start (${missingDates.missingStartCount})</button>
            <button data-datefilter="end" class="${F.dateFilter === "end" ? "on" : ""}">Missing Finish (${missingDates.missingEndCount})</button>
            ${infoBtn("dates")}
            <span class="hint">Requires &gt;0 ${unit.toLowerCase()}; excludes ongoing &amp; airing shows from finish dates</span>
          </div>
          ${renderTable([
            { label: "Title", sort: "title", render: (g) => entryLink(g.id, g.title) },
            { label: "Type", sort: "type", render: (g) => esc(g.type) },
            { label: "List Status", sort: "status", render: (g) => esc(g.statusLabel) },
            { label: isAnime ? "Watched" : "Read", sort: "watched", render: (g) => `${g.watched}${g.total ? ` / ${g.total}` : ""}` },
            { label: "Missing Dates", render: (g) => [
              g.needsStart ? `<span class="badge-miss">Start</span>` : "",
              g.needsEnd ? `<span class="badge-miss">Finish</span>` : ""
            ].filter(Boolean).join(" · ") }
          ], visibleDates, {
            title: (a, b, d) => d * cmpStr(a.title, b.title),
            type: (a, b, d) => d * cmpStr(a.type, b.type),
            status: (a, b, d) => d * cmpStr(a.statusLabel, b.statusLabel),
            watched: (a, b, d) => d * (a.watched - b.watched)
          })}
        </div>`;
      return;
    }

    content.innerHTML = `
      <div class="stats">
        <div class="stat"><b>${missingData.totalMissing.toLocaleString()}</b><span>Unlogged ${unit.toLowerCase()}</span></div>
        ${isAnime ? `<div class="stat"><b>${fmtDuration(missingData.totalMissingSec)}</b><span>Unlogged watch time</span></div>` : ""}
        <div class="stat"><b>${missingData.results.length}</b><span>Titles with missing logs</span></div>
      </div>
      <div class="card">
        <div class="card-hdr"><h3>Unlogged ${unit} ${infoBtn("missing")}</h3>${missingData.hasDateFilter ? `<span class="hint">Filtered using surrounding logs &amp; MAL start/finish dates</span>` : ""}</div>
        ${renderTable([
          { label: "Title", sort: "title", render: (g) => `${entryLink(g.id, g.title)}${g.dateSpan ? `<span class="sub-span">${esc(g.dateSpan)}</span>` : ""}` },
          { label: "Type", sort: "type", render: (g) => esc(g.type) },
          { label: isAnime ? "Watched" : "Read", sort: "watched", render: (g) => `${g.watched}${g.total ? ` / ${g.total}` : ""}` },
          { label: "Unique Logged", sort: "logged", render: (g) => g.loggedUnique },
          { label: missingData.hasDateFilter ? "Missing (in range)" : "Missing", sort: "missing", render: (g) => `<span class="badge-miss">${g.missingCount}</span>` },
          { label: `Unlogged ${unit}`, render: (g) => {
            const exp = F.expandedIds.has(String(g.id));
            const btn = g.ranges.includes("–") ? ` <button class="mini" data-expand="${esc(g.id)}">${exp ? "Ranges" : "All #s"}</button>` : "";
            return `<span class="ep-list">${esc(exp ? g.missingList.join(", ") : g.ranges)}</span>${btn}`;
          }}
        ], missingData.results, {
          missing: (a, b, d) => d * (a.missingCount - b.missingCount) || cmpStr(a.title, b.title),
          title: (a, b, d) => d * cmpStr(a.title, b.title),
          type: (a, b, d) => d * cmpStr(a.type, b.type),
          watched: (a, b, d) => d * (a.watched - b.watched),
          logged: (a, b, d) => d * (a.loggedUnique - b.loggedUnique)
        })}
      </div>`;
  }

  /* ============================================================
     EVENTS & LAUNCHERS
  ============================================================ */
  function download(name, text, mime) {
    const url = URL.createObjectURL(new Blob([text], { type: mime }));
    const a = Object.assign(document.createElement("a"), { href: url, download: name });
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function onMouseOver(e) {
    const target = e.target.closest("[data-tick-key], [data-img-kind][data-img-id]");
    if (!target) return;
    showHoverCard(target, e.clientX, e.clientY);
  }

  function onMouseMove(e) {
    if (!hoverEl || !hoverEl.classList.contains("show")) return;
    const target = e.target.closest("[data-tick-key], [data-img-kind][data-img-id]");
    if (!target) return hideHoverCard();
    positionHoverCard(e.clientX, e.clientY);
  }

  function onMouseOut(e) {
    if (!hoverEl || !hoverEl.classList.contains("show")) return;
    const fromTarget = e.target.closest("[data-tick-key], [data-img-kind][data-img-id]");
    if (!fromTarget) return;
    const toTarget = e.relatedTarget?.closest?.("[data-tick-key], [data-img-kind][data-img-id]");
    if (toTarget === fromTarget) return;
    if (toTarget) showHoverCard(toTarget, e.clientX, e.clientY);
    else hideHoverCard();
  }

  function syncNotesFromEditor() {
    const area = sh?.getElementById("notes-area");
    if (!area) return cache.notes || "";
    cache.notes = area.value;
    save();
    return cache.notes;
  }

  function onClick(e) {
    hideHoverCard();

    const infoTrigger = e.target.closest("[data-info]");
    if (infoTrigger) {
      e.stopPropagation();
      return toggleInfoPopover(infoTrigger.dataset.info, infoTrigger);
    }
    if (F.infoKey && !e.target.closest(".info-popover")) {
      hideInfoPopover();
    }

    const t = e.target.closest("button, th, .modal-backdrop");
    if (!t) return;
    if (t.dataset.pagetab) {
      F.pageTab = t.dataset.pagetab; F.page = 0;
      if (F.pageTab === "log") { F.sort = F.view === "log" ? "ts" : "last"; F.dir = -1; }
      else if (F.pageTab === "missing") { F.sort = "missing"; F.dir = -1; }
      else if (F.pageTab === "dates") { F.sort = "title"; F.dir = 1; }
      return render();
    }
    if (t.dataset.datefilter) { F.dateFilter = t.dataset.datefilter; F.page = 0; return render(); }
    if (t.dataset.ganttstatus) { F.ganttStatus = t.dataset.ganttstatus; return render(); }
    if (t.dataset.ganttspan) { F.ganttSpan = t.dataset.ganttspan; return render(); }
    if (t.dataset.ganttzoom) {
      const cur = Number(F.ganttZoom) || 1;
      if (t.dataset.ganttzoom === "in") F.ganttZoom = Math.min(8, cur * 2);
      else if (t.dataset.ganttzoom === "out") F.ganttZoom = Math.max(1, cur / 2);
      else F.ganttZoom = 1;
      return render();
    }
    if (t.dataset.topmetric) { F.topMetric = t.dataset.topmetric; return render(); }
    if (t.dataset.yearmetric) { F.yearMetric = t.dataset.yearmetric; return render(); }
    if (t.dataset.kind) { F.kind = t.dataset.kind; F.types = null; F.page = 0; F.expandedIds.clear(); return render(true); }
    if (t.dataset.view) { F.view = t.dataset.view; F.sort = F.view === "log" ? "ts" : "last"; F.dir = -1; F.page = 0; return render(); }
    if (t.dataset.expand) {
      const id = String(t.dataset.expand);
      F.expandedIds.has(id) ? F.expandedIds.delete(id) : F.expandedIds.add(id);
      return render();
    }
    if (t.dataset.page) { F.page += +t.dataset.page; return render(); }
    if (t.tagName === "TH" && t.dataset.sort) {
      if (F.sort === t.dataset.sort) F.dir *= -1;
      else { F.sort = t.dataset.sort; F.dir = t.dataset.sort === "title" ? 1 : -1; }
      return render();
    }

    switch (t.dataset.act) {
      case "close": host.style.display = "none"; break;
      case "open-ex": F.showExceptions = true; render(); break;
      case "close-ex":
        if (t.classList.contains("modal-backdrop") && e.target !== t) return;
        F.showExceptions = false;
        render();
        break;
      case "open-notes":
        if (!cache.showPersonalNotes) break;
        F.showNotes = true;
        render();
        break;
      case "close-notes":
        if (t.classList.contains("modal-backdrop") && e.target !== t) return;
        syncNotesFromEditor();
        F.showNotes = false;
        render();
        break;
      case "save-notes": {
        syncNotesFromEditor();
        const stEl = sh.getElementById("notes-status");
        if (stEl) stEl.textContent = "Saved!";
        break;
      }
      case "copy-notes": {
        const txt = syncNotesFromEditor();
        navigator.clipboard?.writeText(txt).catch(() => {});
        const stEl = sh.getElementById("notes-status");
        if (stEl) stEl.textContent = "Copied to clipboard!";
        break;
      }
      case "dl-notes": {
        const txt = syncNotesFromEditor();
        download("mal-history-notes.md", txt, "text/markdown");
        break;
      }
      case "save-ex": {
        const id = String(sh.getElementById("ex-manga")?.value || "").trim();
        if (!id) return alert("Please select or enter a manga.");
        const startCh = Math.max(0, parseInt(sh.getElementById("ex-start")?.value || "0", 10) || 0) || null;
        const extraRanges = (sh.getElementById("ex-extra")?.value || "").trim();
        if (!startCh && !extraRanges) return alert("Enter a Start Chapter or Extra Chapters.");
        const title = cache.manga.items?.[id]?.title || `Manga #${id}`;
        cache.mangaExceptions[id] = { title, startCh, extraRanges };
        save();
        render(true);
        break;
      }
      case "del-ex": {
        const id = String(t.dataset.id || "");
        delete cache.mangaExceptions[id];
        save();
        render(true);
        break;
      }
      case "sync": runSync(F.kind, cache.user, false, () => render(true)); break;
      case "durations": runFetchMissingDurations(() => render(true)); break;
      case "full": if (confirm("Re-download every entry?")) runSync(F.kind, cache.user, true, () => render(true)); break;
      case "cancel": sync.cancel = true; break;
      case "thisyear": Object.assign(F, { year: String(new Date().getFullYear()), from: "", to: "", page: 0 }); render(true); break;
      case "last30": {
        const d = Date.now();
        Object.assign(F, { to: dayKey(d), from: dayKey(d - 30 * DAY_MS), year: "all", page: 0 });
        render(true); break;
      }
      case "reset": Object.assign(F, { year: "all", from: "", to: "", q: "", types: null, page: 0 }); render(true); break;
      case "user": {
        const u = prompt("Enter MAL username:", cache.user)?.trim();
        if (u && u !== cache.user && confirm(`Switch user to "${u}" and clear cached data?`)) {
          const prevNotes = cache.notes;
          const prevShowNotes = cache.showPersonalNotes;
          cache = Object.assign(defaultCache(), { user: u, showPersonalNotes: prevShowNotes, notes: prevNotes });
          F.types = null; F.page = 0; F.expandedIds.clear(); save(); render(true);
        }
        break;
      }
      case "csv": {
        const q = (s) => `"${String(s).replace(/"/g, '""')}"`;
        const rows = filteredRows().sort((a, b) => (a.ts || 0) - (b.ts || 0));
        download(
          `mal-${F.kind}-history.csv`,
          [
            "Title,Type,Ep/Ch,Date,Estimated",
            ...rows.map((r) => [q(r.title), q(r.type), r.ep ?? "", q(fmtDT(r.ts)), r.estimated ? "yes" : "no"].join(","))
          ].join("\n")
        );
        break;
      }
      case "json": download("mal-history-backup.json", JSON.stringify(buildPublicCachePayload()), "application/json"); break;
      case "import": {
        const inp = Object.assign(document.createElement("input"), { type: "file", accept: ".json" });
        inp.onchange = async () => {
          try {
            const j = JSON.parse(await inp.files[0].text());
            if (!j || (!j.anime && !j.manga)) throw 0;
            const importedNotes = typeof j.notes === "string" && j.notes.length > 0 ? j.notes : cache.notes;
            const next = Object.assign(defaultCache(), {
              user: String(j.user || cache.user || ""),
              mangaExceptions: isPlainObject(j.mangaExceptions) ? j.mangaExceptions : {},
              showPersonalNotes: typeof j.showPersonalNotes === "boolean" ? j.showPersonalNotes : cache.showPersonalNotes,
              notes: importedNotes
            });
            for (const k of ["anime", "manga"]) if (j[k]) Object.assign(next[k], { items: j[k].items || {}, recs: j[k].recs || {}, lastSync: Number(j[k].lastSync) || 0 });
            cache = next; F.types = null; F.page = 0; F.expandedIds.clear(); save(); render(true);
          } catch (_) { alert("Invalid backup file."); }
        };
        inp.click(); break;
      }
    }
  }

  function onChange(e) {
    const t = e.target;
    if (t.id === "ex-manga") {
      const ex = getMangaException(t.value);
      const sEl = sh.getElementById("ex-start"), xEl = sh.getElementById("ex-extra");
      if (sEl) sEl.value = ex?.startCh || "";
      if (xEl) xEl.value = ex?.extraRanges || "";
      return;
    }
    if (t.id === "f-month-year") {
      F.monthYear = t.value;
      render();
      return;
    }
    if (t.id === "f-page-input") {
      const p = parseInt(t.value, 10);
      if (!Number.isNaN(p)) {
        F.page = Math.max(0, p - 1);
        render();
      }
      return;
    }
    if (t.id === "f-year") {
      F.year = t.value; F.page = 0;
      if (F.year !== "all") { F.from = F.to = ""; sh.getElementById("f-from").value = ""; sh.getElementById("f-to").value = ""; }
      render();
    } else if (t.id === "f-from" || t.id === "f-to") {
      F[t.id === "f-from" ? "from" : "to"] = t.value; F.page = 0;
      if (t.value) { F.year = "all"; sh.getElementById("f-year").value = "all"; }
      render();
    } else if (t.id === "f-backdated") {
      F.includeBackdated = t.checked; t.closest(".chip")?.classList.toggle("on", t.checked); F.page = 0; render(true);
    } else if (t.dataset.type !== undefined) {
      t.checked ? F.types.add(t.dataset.type) : F.types.delete(t.dataset.type);
      t.closest(".chip")?.classList.toggle("on", t.checked); F.page = 0; render();
    }
  }

  let qTimer;
  function onInput(e) {
    if (e.target.id === "notes-area") {
      cache.notes = e.target.value;
      save();
      return;
    }
    if (e.target.id !== "f-q") return;
    F.q = e.target.value; F.page = 0;
    clearTimeout(qTimer);
    qTimer = setTimeout(() => render(), 200);
  }

  function togglePersonalNotesMenu() {
    cache.showPersonalNotes = !cache.showPersonalNotes;
    if (!cache.showPersonalNotes) F.showNotes = false;
    save();
    if (host) render();
    alert(cache.showPersonalNotes ? "Personal Notes UI enabled." : "Personal Notes UI hidden.");
  }

  GM_registerMenuCommand("Open MAL Full History", open);
  GM_registerMenuCommand("Toggle Personal Notes", togglePersonalNotesMenu);
  const btn = Object.assign(document.createElement("button"), { textContent: "📊 History", onclick: open });
  btn.style.cssText = "position:fixed;right:16px;bottom:16px;z-index:99999;padding:8px 14px;border-radius:99px;border:0;background:#2e51a2;color:#fff;font:600 13px system-ui;cursor:pointer;box-shadow:0 2px 8px #0006";
  document.body.appendChild(btn);
})();