/* ═══════════════════════════════════════════════════════════════════════════
   FOCITSA Knowledge Base — Search Worker
   Runs entirely in a DedicatedWorkerGlobalScope.
   Uses vendored Fuse.js (no external CDN dependency) + IndexedDB hash cache.
   ═══════════════════════════════════════════════════════════════════════════ */

'use strict';

// Load vendored Fuse.js locally (eliminates jsDelivr CDN SPOF)
try {
  importScripts('/assets/fuse.min.js?v=2026.5');
} catch (_) {
  importScripts('fuse.min.js?v=2026.5');
}

// ── IndexedDB Configuration ───────────────────────────────────────────────────

const IDB_DB_NAME = 'focit_kb_v1';
const IDB_STORE_NAME = 'manifest_cache';
const IDB_VERSION = 1;

// ── Fuse.js Configuration ─────────────────────────────────────────────────────

const FUSE_OPTIONS = {
  keys: [
    { name: 'courseCode', weight: 0.35 },
    { name: 'aliases', weight: 0.20 },
    { name: 'courseTitle', weight: 0.20 },
    { name: 'fileName', weight: 0.15 },
    { name: 'tags', weight: 0.05 },
    { name: 'year', weight: 0.03 },
    { name: 'type', weight: 0.02 },
  ],
  threshold: 0.25,
  includeScore: true,
  useExtendedSearch: false,
  ignoreLocation: true,
  minMatchCharLength: 2,
};

// ── Shared Worker State ───────────────────────────────────────────────────────

/** @type {Fuse|null} */
let fuseIndex = null;

/** @type {Array} */
let manifestData = [];

/** @type {Promise<void>|null} Guard against duplicate concurrent INIT calls */
let initPromise = null;

// ── IndexedDB Helpers ─────────────────────────────────────────────────────────

/**
 * Open the IndexedDB database, creating the object store on first run.
 * @returns {Promise<IDBDatabase>}
 */
function openDatabase() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(IDB_DB_NAME, IDB_VERSION);

    request.onupgradeneeded = (event) => {
      const db = event.target.result;
      if (!db.objectStoreNames.contains(IDB_STORE_NAME)) {
        db.createObjectStore(IDB_STORE_NAME);
      }
    };

    request.onsuccess = (event) => resolve(event.target.result);
    request.onerror = (event) => reject(event.target.error);
  });
}

/**
 * Read a value from the object store by key.
 * @param {IDBDatabase} db
 * @param {string} key
 * @returns {Promise<any|null>}
 */
function dbGet(db, key) {
  return new Promise((resolve, reject) => {
    const request = db
      .transaction(IDB_STORE_NAME, 'readonly')
      .objectStore(IDB_STORE_NAME)
      .get(key);

    request.onsuccess = () => resolve(request.result ?? null);
    request.onerror = () => reject(request.error);
  });
}

/**
 * Write a value to the object store under the given key.
 * @param {IDBDatabase} db
 * @param {string} key
 * @param {any} value
 * @returns {Promise<void>}
 */
function dbPut(db, key, value) {
  return new Promise((resolve, reject) => {
    const request = db
      .transaction(IDB_STORE_NAME, 'readwrite')
      .objectStore(IDB_STORE_NAME)
      .put(value, key);

    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error);
  });
}

/**
 * Delete all keys from the store except the current one.
 * @param {IDBDatabase} db
 * @param {string} currentKey
 * @returns {Promise<void>}
 */
function dbPurgeStale(db, currentKey) {
  return new Promise((resolve) => {
    try {
      const store = db.transaction(IDB_STORE_NAME, 'readwrite').objectStore(IDB_STORE_NAME);
      const request = store.openCursor();

      request.onsuccess = (event) => {
        const cursor = event.target.result;
        if (!cursor) { resolve(); return; }
        if (cursor.key !== currentKey) cursor.delete();
        cursor.continue();
      };

      request.onerror = () => resolve();
    } catch (_) {
      resolve();
    }
  });
}

// ── Core Initialisation ───────────────────────────────────────────────────────

/**
 * Main init sequence with IDB lifecycle & quota resilience.
 */
async function runInit() {
  // Step 1 — Fetch version sidecar (tiny, always fresh)
  let currentHash = null;
  try {
    const versionRes = await fetch('/manifest.version.json', { cache: 'no-cache' });
    if (!versionRes.ok) throw new Error(`Version fetch failed: ${versionRes.status}`);
    const version = await versionRes.json();
    currentHash = version && version.hash ? String(version.hash) : null;
  } catch (err) {
    console.warn('[Worker] Could not fetch version file, falling back to direct fetch:', err.message);
    await fetchAndIndexManifest();
    return;
  }

  if (!currentHash) {
    await fetchAndIndexManifest();
    return;
  }

  const cacheKey = `manifest_${currentHash}`;

  // Step 2 — Open IndexedDB (if available)
  let db = null;
  try {
    db = await openDatabase();
  } catch (err) {
    console.warn('[Worker] IndexedDB unavailable, falling back to direct fetch:', err.message);
    await fetchAndIndexManifest();
    return;
  }

  try {
    // Step 3 — Check cache
    let data = null;
    try {
      data = await dbGet(db, cacheKey);
    } catch (err) {
      console.warn('[Worker] IDB read failed, falling back to network:', err.message);
      data = null;
    }

    if (Array.isArray(data)) {
      buildIndex(data);
      return;
    }

    // Step 4 — Cache miss: fetch full manifest from root-relative path
    const res = await fetch('/manifest.json', { cache: 'no-cache' });
    if (!res.ok) throw new Error(`Manifest fetch failed: ${res.status}`);
    data = await res.json();
    if (!Array.isArray(data)) {
      throw new Error('Manifest payload is not an array');
    }

    // Persist in IDB without aborting render on QuotaExceededError / private mode
    try {
      await dbPut(db, cacheKey, data);
      await dbPurgeStale(db, cacheKey);
    } catch (idbWriteErr) {
      console.warn('[Worker] IDB cache write skipped (serving live manifest):', idbWriteErr.message);
    }

    buildIndex(data);
  } catch (err) {
    postError(`Failed to load manifest: ${err.message}`);
  } finally {
    if (db) {
      try { db.close(); } catch (_) { }
    }
  }
}

function init() {
  if (fuseIndex && manifestData.length > 0) {
    self.postMessage({
      type: 'READY',
      resources: manifestData,
      count: manifestData.length,
    });
    return Promise.resolve();
  }

  if (!initPromise) {
    initPromise = runInit().finally(() => {
      initPromise = null;
    });
  }
  return initPromise;
}

/**
 * Fallback: fetch manifest directly from root-relative /manifest.json without IDB caching.
 */
async function fetchAndIndexManifest() {
  try {
    const res = await fetch('/manifest.json', { cache: 'no-cache' });
    if (!res.ok) throw new Error(`Manifest fetch failed: ${res.status}`);
    const data = await res.json();
    if (!Array.isArray(data)) {
      throw new Error('Manifest payload is not an array');
    }
    buildIndex(data);
  } catch (err) {
    postError(`Manifest unavailable: ${err.message}`);
  }
}

/**
 * Construct the Fuse.js in-memory search index off the main thread.
 * Applies a defensive client-side duplicate/malformed entry filter.
 * @param {Array} data
 */
function buildIndex(data) {
  const seenFileIds = new Set();
  const safeData = [];
  for (const item of Array.isArray(data) ? data : []) {
    if (!item || typeof item !== 'object' || item.isDuplicate === true) continue;
    if (item.fileId) {
      if (seenFileIds.has(item.fileId)) continue;
      seenFileIds.add(item.fileId);
    }
    safeData.push(item);
  }

  manifestData = safeData;
  fuseIndex = new Fuse(safeData, FUSE_OPTIONS);

  self.postMessage({
    type: 'READY',
    resources: safeData,
    count: safeData.length,
  });
}

// ── Search ────────────────────────────────────────────────────────────────────

const FULL_COURSE_CODE_RE = /^([a-z]{2,4})\s*[-]?\s*(\d{3})([a-z])?$/i;
const PREFIX_COURSE_CODE_RE = /^[a-z]{2,4}\s*[-]?\s*\d{0,2}$/i;

function normalizeCompactCode(str) {
  return String(str || '').toUpperCase().replace(/[\s-]+/g, '');
}

function escapeRegExp(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildSearchableText(item) {
  const compactCode = normalizeCompactCode(item.courseCode);
  const parts = [
    item.courseCode,
    compactCode,
    Array.isArray(item.aliases) ? item.aliases.join(' ') : '',
    item.courseTitle,
    item.fileName,
    item.type,
    item.year != null ? String(item.year) : '',
    Array.isArray(item.tags) ? item.tags.join(' ') : '',
  ];
  return parts.filter(Boolean).join(' ').toLowerCase();
}

function matchesCompactCode(candidate, targetCompact, allowTrailingLetter) {
  const c = normalizeCompactCode(candidate);
  if (!c) return false;
  if (c === targetCompact) return true;
  if (allowTrailingLetter && c.length === targetCompact.length + 1 && c.startsWith(targetCompact)) {
    return /[A-Z]$/.test(c);
  }
  return false;
}

function searchFullCourseCode(trimmed) {
  const match = FULL_COURSE_CODE_RE.exec(trimmed);
  if (!match) return null;

  const dept = match[1].toUpperCase();
  const digits = match[2];
  const suffix = (match[3] || '').toUpperCase();
  const targetCompact = `${dept}${digits}${suffix}`;
  const allowTrailingLetter = !suffix;

  const boundaryTail = suffix ? '(?=$|[^a-z0-9])' : '(?=$|[^0-9])';
  const codePattern = new RegExp(
    `(?:^|[^a-z0-9])${escapeRegExp(dept)}[\\s-]*${digits}${suffix ? escapeRegExp(suffix) : ''}${boundaryTail}`,
    'i'
  );

  const results = [];
  for (const item of manifestData) {
    if (matchesCompactCode(item.courseCode, targetCompact, allowTrailingLetter)) {
      const exact = normalizeCompactCode(item.courseCode) === targetCompact;
      results.push({ item, score: exact ? 0.001 : 0.002 });
      continue;
    }

    if (Array.isArray(item.aliases) && item.aliases.some((a) => matchesCompactCode(a, targetCompact, allowTrailingLetter))) {
      results.push({ item, score: 0.015 });
      continue;
    }

    const secondaryText = [
      item.courseTitle,
      item.fileName,
      Array.isArray(item.tags) ? item.tags.join(' ') : '',
    ]
      .filter(Boolean)
      .join(' ');

    if (codePattern.test(secondaryText)) {
      results.push({ item, score: 0.04 });
    }
  }

  results.sort((a, b) => a.score - b.score);
  return results;
}

const EMBEDDED_COURSE_CODE_RE = /(?:^|[^a-z0-9])([a-z]{2,4})\s*[-]?\s*(\d{3})([a-z])?(?=$|[^0-9])/i;

function getTokenMatches(tok) {
  const matches = new Map();
  const lowerTok = tok.toLowerCase();

  if (/^\d{3,4}$/.test(tok)) {
    for (const item of manifestData) {
      if (buildSearchableText(item).includes(tok)) {
        matches.set(item, 0.05);
      }
    }
    return matches;
  }

  if (tok.length === 1) {
    for (const item of manifestData) {
      if (buildSearchableText(item).includes(lowerTok)) {
        matches.set(item, 0.15);
      }
    }
    return matches;
  }

  const rawHits = fuseIndex.search(tok);
  for (const hit of rawHits) {
    const score = typeof hit.score === 'number' ? hit.score : 1;
    if (score <= 0.55) {
      matches.set(hit.item, score);
    }
  }

  for (const item of manifestData) {
    if (buildSearchableText(item).includes(lowerTok)) {
      const existing = matches.get(item);
      if (existing === undefined || 0.22 < existing) {
        matches.set(item, 0.22);
      }
    }
  }

  return matches;
}

function searchGeneralQuery(trimmed) {
  const tokens = trimmed.split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return [];

  const embeddedMatch = EMBEDDED_COURSE_CODE_RE.exec(trimmed);
  let embeddedCompact = null;
  let embeddedAllowTrailingLetter = false;
  let embeddedPattern = null;

  if (embeddedMatch) {
    const dept = embeddedMatch[1].toUpperCase();
    const digits = embeddedMatch[2];
    const suffix = (embeddedMatch[3] || '').toUpperCase();
    embeddedCompact = `${dept}${digits}${suffix}`;
    embeddedAllowTrailingLetter = !suffix;
    const boundaryTail = suffix ? '(?=$|[^a-z0-9])' : '(?=$|[^0-9])';
    embeddedPattern = new RegExp(
      `(?:^|[^a-z0-9])${escapeRegExp(dept)}[\\s-]*${digits}${suffix ? escapeRegExp(suffix) : ''}${boundaryTail}`,
      'i'
    );
  }

  const tokenMaps = tokens.map(getTokenMatches);
  const firstMap = tokenMaps[0];
  const bestByItem = new Map();

  for (const [item, firstScore] of firstMap.entries()) {
    let totalScore = firstScore;
    let matchedAll = true;
    for (let i = 1; i < tokenMaps.length; i += 1) {
      const nextScore = tokenMaps[i].get(item);
      if (nextScore === undefined) {
        matchedAll = false;
        break;
      }
      totalScore += nextScore;
    }
    if (!matchedAll) continue;

    let avgScore = totalScore / tokenMaps.length;

    if (embeddedPattern) {
      const matchesPrimary = matchesCompactCode(item.courseCode, embeddedCompact, embeddedAllowTrailingLetter);
      const matchesAlias = Array.isArray(item.aliases) &&
        item.aliases.some((a) => matchesCompactCode(a, embeddedCompact, embeddedAllowTrailingLetter));
      const secondaryText = [
        item.courseTitle,
        item.fileName,
        Array.isArray(item.tags) ? item.tags.join(' ') : '',
      ].filter(Boolean).join(' ');
      const matchesSecondary = embeddedPattern.test(secondaryText);

      if (!matchesPrimary && !matchesAlias && !matchesSecondary) continue;
      if (matchesPrimary) {
        avgScore = Math.min(avgScore, 0.001);
      } else if (matchesAlias) {
        avgScore = Math.min(avgScore, 0.015);
      }
    }

    bestByItem.set(item, { item, score: avgScore });
  }

  const compactQuery = normalizeCompactCode(trimmed);
  const isPurePrefix = PREFIX_COURSE_CODE_RE.test(trimmed) && compactQuery.length >= 2;

  if (compactQuery.length >= 2) {
    for (const [item, entry] of bestByItem.entries()) {
      const codeCompact = normalizeCompactCode(item.courseCode);
      const aliasesCompact = Array.isArray(item.aliases)
        ? item.aliases.map(normalizeCompactCode)
        : [];
      if (codeCompact === compactQuery || aliasesCompact.includes(compactQuery)) {
        entry.score = Math.min(entry.score, 0.001);
      } else if (
        codeCompact.startsWith(compactQuery) ||
        aliasesCompact.some((a) => a.startsWith(compactQuery))
      ) {
        entry.score = Math.min(entry.score, 0.02);
      }
    }
  }

  if (isPurePrefix) {
    for (const item of manifestData) {
      const codeCompact = normalizeCompactCode(item.courseCode);
      const aliasesCompact = Array.isArray(item.aliases)
        ? item.aliases.map(normalizeCompactCode)
        : [];

      let prefixScore = null;
      if (codeCompact === compactQuery) {
        prefixScore = 0.001;
      } else if (codeCompact.startsWith(compactQuery)) {
        prefixScore = 0.015;
      } else if (aliasesCompact.includes(compactQuery)) {
        prefixScore = 0.015;
      } else if (aliasesCompact.some((a) => a.startsWith(compactQuery))) {
        prefixScore = 0.02;
      }

      if (prefixScore !== null) {
        const existing = bestByItem.get(item);
        if (!existing || prefixScore < existing.score) {
          bestByItem.set(item, { item, score: prefixScore });
        }
      }
    }
  }

  const lowerPhrase = trimmed.toLowerCase();
  const results = Array.from(bestByItem.values());
  for (const entry of results) {
    if (buildSearchableText(entry.item).includes(lowerPhrase)) {
      entry.score *= 0.7;
    }
  }

  results.sort((a, b) => a.score - b.score);
  return results;
}

/**
 * Execute search and post all ranked results tagged with monotonic requestId.
 * @param {string} query
 * @param {number} requestId
 */
function search(query, requestId) {
  if (!fuseIndex) return;

  const trimmed = String(query || '').trim();
  let results = [];
  if (trimmed) {
    const exactCodeResults = searchFullCourseCode(trimmed);
    results = exactCodeResults !== null ? exactCodeResults : searchGeneralQuery(trimmed);
  }

  self.postMessage({
    type: 'RESULTS',
    results,
    query: trimmed,
    requestId,
  });
}

// ── Error Helper ──────────────────────────────────────────────────────────────

function postError(message) {
  self.postMessage({ type: 'ERROR', message });
}

// ── Message Router ────────────────────────────────────────────────────────────

self.onmessage = function (event) {
  const payload = event.data || {};

  switch (payload.type) {
    case 'INIT':
      init().catch((err) => postError(err.message));
      break;

    case 'SEARCH':
      search(payload.query, payload.requestId);
      break;

    default:
      console.warn('[Worker] Unknown message type:', payload.type);
  }
};
