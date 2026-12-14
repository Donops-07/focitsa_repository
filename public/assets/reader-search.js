/* ═══════════════════════════════════════════════════════════════════════════
   FOCITSA Knowledge Base — In-Document Search & Highlighting Engines
   - PdfSearchEngine: bandwidth-guarded progressive scanner (auto <=80p, ±15p + fullScan)
   - highlightPdfTextLayer: idempotent span-safe <mark> highlighting (zero innerHTML)
   - DomTextSearchEngine: instant TreeWalker <mark> highlighting for DOCX / TXT
   ═══════════════════════════════════════════════════════════════════════════ */

(function (root, factory) {
  'use strict';
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.FocitReaderSearch = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const AUTO_SCAN_PAGE_LIMIT = 80;
  const PARTIAL_SCAN_RADIUS = 15;
  const PAGE_YIELD_MS = 12;
  const PRIORITY_POLL_MS = 45;
  const PRIORITY_MAX_WAIT_MS = 4000;

  function normalizeQuery(raw) {
    return String(raw ?? '').trim().replace(/\s+/g, ' ');
  }

  function extractSnippet(text, startIdx, endIdx, radius = 35) {
    const start = Math.max(0, startIdx - radius);
    const end = Math.min(text.length, endIdx + radius);
    const prefix = start > 0 ? '…' : '';
    const suffix = end < text.length ? '…' : '';
    return `${prefix}${text.slice(start, end).trim()}${suffix}`;
  }

  function findOccurrences(text, query) {
    const normalized = normalizeQuery(query);
    if (!normalized || !text) return [];
    const haystack = String(text);
    const lowerHaystack = haystack.toLowerCase();
    const lowerNeedle = normalized.toLowerCase();
    const needleLen = lowerNeedle.length;
    const out = [];
    let pos = 0;

    while (pos <= lowerHaystack.length - needleLen) {
      const idx = lowerHaystack.indexOf(lowerNeedle, pos);
      if (idx === -1) break;
      out.push({
        start: idx,
        end: idx + needleLen,
        snippet: extractSnippet(haystack, idx, idx + needleLen),
      });
      pos = idx + Math.max(1, needleLen);
    }
    return out;
  }

  function delayWithSignal(ms, signal) {
    return new Promise((resolve) => {
      if (signal?.aborted) {
        resolve(false);
        return;
      }
      const timer = setTimeout(() => {
        if (signal && typeof signal.removeEventListener === 'function') {
          signal.removeEventListener('abort', onAbort);
        }
        resolve(!signal?.aborted);
      }, ms);

      function onAbort() {
        clearTimeout(timer);
        resolve(false);
      }

      if (signal && typeof signal.addEventListener === 'function') {
        signal.addEventListener('abort', onAbort, { once: true });
      }
    });
  }

  class PdfSearchEngine {
    constructor({
      pdfDoc,
      numPages,
      isOfflineCached = false,
      getCurrentPage = () => 1,
      isPriorityBusy = () => false,
      onUpdate = () => { },
    } = {}) {
      this.pdfDoc = pdfDoc;
      this.numPages = Math.max(0, Number(numPages) || 0);
      this.isOfflineCached = Boolean(isOfflineCached);
      this.getCurrentPage = typeof getCurrentPage === 'function' ? getCurrentPage : () => 1;
      this.isPriorityBusy = typeof isPriorityBusy === 'function' ? isPriorityBusy : () => false;
      this.onUpdate = typeof onUpdate === 'function' ? onUpdate : () => { };

      this.textCache = new Map();
      this.searchEpoch = 0;
      this.activeController = null;
      this.destroyed = false;
      this.lastState = this.createEmptyState();
    }

    createEmptyState() {
      return {
        status: 'idle',
        query: '',
        matches: [],
        scannedCount: 0,
        totalToScan: 0,
        currentPageScanning: 0,
        isPartialScope: false,
        canScanFull: false,
        nonEmptyTextPages: 0,
        errorMessage: '',
      };
    }

    emit(state) {
      this.lastState = state;
      if (!this.destroyed) {
        this.onUpdate(state);
      }
    }

    cancel() {
      this.searchEpoch += 1;
      if (this.activeController) {
        this.activeController.abort();
        this.activeController = null;
      }
    }

    destroy() {
      this.destroyed = true;
      this.cancel();
      this.textCache.clear();
    }

    buildScanOrder(fullScan) {
      if (this.numPages <= 0) {
        return { pages: [], isPartialScope: false, canScanFull: false };
      }

      const currentPage = Math.max(1, Math.min(this.numPages, Math.round(this.getCurrentPage() || 1)));
      const scanAll = Boolean(fullScan) || this.isOfflineCached || this.numPages <= AUTO_SCAN_PAGE_LIMIT;

      let startPage = 1;
      let endPage = this.numPages;
      if (!scanAll) {
        startPage = Math.max(1, currentPage - PARTIAL_SCAN_RADIUS);
        endPage = Math.min(this.numPages, currentPage + PARTIAL_SCAN_RADIUS);
      }

      const pages = [];
      // Scan from currentPage outward so nearby hits appear immediately
      const seen = new Set();
      pages.push(currentPage);
      seen.add(currentPage);
      for (let offset = 1; offset <= endPage - startPage; offset += 1) {
        const down = currentPage - offset;
        const up = currentPage + offset;
        if (up <= endPage && !seen.has(up)) {
          pages.push(up);
          seen.add(up);
        }
        if (down >= startPage && !seen.has(down)) {
          pages.push(down);
          seen.add(down);
        }
      }

      return {
        pages,
        isPartialScope: !scanAll,
        canScanFull: !scanAll && this.numPages > AUTO_SCAN_PAGE_LIMIT,
      };
    }

    async extractPageText(pageNum) {
      if (this.textCache.has(pageNum)) {
        return this.textCache.get(pageNum);
      }
      if (!this.pdfDoc) return '';
      const page = await this.pdfDoc.getPage(pageNum);
      const content = await page.getTextContent();
      const items = Array.isArray(content?.items) ? content.items : [];
      const parts = [];
      for (const item of items) {
        if (item && typeof item.str === 'string' && item.str.length > 0) {
          parts.push(item.str);
        }
      }
      const joined = parts.join(' ').replace(/\s+/g, ' ').trim();
      this.textCache.set(pageNum, joined);
      return joined;
    }

    async waitForVisibleRender(epoch, signal) {
      const deadline = Date.now() + PRIORITY_MAX_WAIT_MS;
      while (
        !this.destroyed &&
        epoch === this.searchEpoch &&
        !signal.aborted &&
        this.isPriorityBusy() &&
        Date.now() < deadline
      ) {
        const ok = await delayWithSignal(PRIORITY_POLL_MS, signal);
        if (!ok) return false;
      }
      return !this.destroyed && epoch === this.searchEpoch && !signal.aborted;
    }

    async search(rawQuery, { fullScan = false } = {}) {
      const query = normalizeQuery(rawQuery);
      this.cancel();

      if (!query) {
        this.emit(this.createEmptyState());
        return this.lastState;
      }

      if (this.destroyed || !this.pdfDoc || this.numPages <= 0) {
        return this.lastState;
      }

      const epoch = this.searchEpoch;
      const controller = new AbortController();
      this.activeController = controller;
      const { signal } = controller;

      const { pages, isPartialScope, canScanFull } = this.buildScanOrder(fullScan);
      const matchesByPage = new Map();
      let scannedCount = 0;
      let nonEmptyTextPages = 0;

      const buildSortedMatches = () => {
        const orderedPages = [...matchesByPage.keys()].sort((a, b) => a - b);
        const all = [];
        for (const p of orderedPages) {
          all.push(...matchesByPage.get(p));
        }
        return all;
      };

      this.emit({
        status: 'scanning',
        query,
        matches: [],
        scannedCount: 0,
        totalToScan: pages.length,
        currentPageScanning: pages[0] || 0,
        isPartialScope,
        canScanFull,
        nonEmptyTextPages: 0,
        errorMessage: '',
      });

      try {
        for (const pageNum of pages) {
          if (this.destroyed || epoch !== this.searchEpoch || signal.aborted) {
            return this.lastState;
          }

          const ready = await this.waitForVisibleRender(epoch, signal);
          if (!ready) return this.lastState;

          const text = await this.extractPageText(pageNum);
          if (this.destroyed || epoch !== this.searchEpoch || signal.aborted) {
            return this.lastState;
          }

          scannedCount += 1;
          if (text.length > 0) {
            nonEmptyTextPages += 1;
            const hits = findOccurrences(text, query);
            if (hits.length > 0) {
              matchesByPage.set(
                pageNum,
                hits.map((hit, idx) => ({
                  key: `p${pageNum}-o${idx}`,
                  pageNum,
                  occurrenceInPage: idx,
                  snippet: hit.snippet,
                }))
              );
            }
          }

          const matches = buildSortedMatches();
          const isLast = scannedCount >= pages.length;
          if (!isLast) {
            this.emit({
              status: 'scanning',
              query,
              matches,
              scannedCount,
              totalToScan: pages.length,
              currentPageScanning: pageNum,
              isPartialScope,
              canScanFull,
              nonEmptyTextPages,
              errorMessage: '',
            });
            const continued = await delayWithSignal(PAGE_YIELD_MS, signal);
            if (!continued) return this.lastState;
          }
        }

        if (this.destroyed || epoch !== this.searchEpoch || signal.aborted) {
          return this.lastState;
        }

        const finalMatches = buildSortedMatches();
        const status =
          finalMatches.length === 0 && scannedCount > 0 && nonEmptyTextPages === 0
            ? 'no-text-layer'
            : 'done';

        this.emit({
          status,
          query,
          matches: finalMatches,
          scannedCount,
          totalToScan: pages.length,
          currentPageScanning: 0,
          isPartialScope,
          canScanFull,
          nonEmptyTextPages,
          errorMessage: '',
        });
        return this.lastState;
      } catch (err) {
        if (this.destroyed || epoch !== this.searchEpoch || signal.aborted || err?.name === 'AbortError') {
          return this.lastState;
        }
        this.emit({
          status: 'error',
          query,
          matches: buildSortedMatches(),
          scannedCount,
          totalToScan: pages.length,
          currentPageScanning: 0,
          isPartialScope,
          canScanFull,
          nonEmptyTextPages,
          errorMessage: err?.message || 'Search interrupted while loading page text.',
        });
        return this.lastState;
      }
    }
  }

  function highlightPdfTextLayer(textLayerEl, rawQuery, activeOccurrenceInPage = -1) {
    if (!textLayerEl || typeof textLayerEl.querySelectorAll !== 'function') {
      return { count: 0, activeMark: null };
    }

    const query = normalizeQuery(rawQuery);
    const lowerNeedle = query.toLowerCase();
    const needleLen = lowerNeedle.length;
    const spans = textLayerEl.querySelectorAll('span');

    let occurrenceIndex = 0;
    let activeMark = null;

    spans.forEach((span) => {
      if (span.dataset.rawText === undefined) {
        span.dataset.rawText = span.textContent || '';
      }
      const rawText = span.dataset.rawText;

      if (!query || !rawText) {
        if (span.childElementCount > 0 || span.textContent !== rawText) {
          span.textContent = rawText;
        }
        return;
      }

      const lowerText = rawText.toLowerCase();
      let searchPos = 0;
      let firstIdx = lowerText.indexOf(lowerNeedle, searchPos);
      if (firstIdx === -1) {
        if (span.childElementCount > 0 || span.textContent !== rawText) {
          span.textContent = rawText;
        }
        return;
      }

      const frag = document.createDocumentFragment();
      while (firstIdx !== -1) {
        if (firstIdx > searchPos) {
          frag.appendChild(document.createTextNode(rawText.slice(searchPos, firstIdx)));
        }

        const mark = document.createElement('mark');
        mark.className = 'pdf-search-mark';
        if (occurrenceIndex === activeOccurrenceInPage) {
          mark.classList.add('is-active');
          activeMark = mark;
        }
        mark.textContent = rawText.slice(firstIdx, firstIdx + needleLen);
        frag.appendChild(mark);

        occurrenceIndex += 1;
        searchPos = firstIdx + needleLen;
        firstIdx = lowerText.indexOf(lowerNeedle, searchPos);
      }

      if (searchPos < rawText.length) {
        frag.appendChild(document.createTextNode(rawText.slice(searchPos)));
      }

      span.textContent = '';
      span.appendChild(frag);
    });

    return { count: occurrenceIndex, activeMark };
  }

  class DomTextSearchEngine {
    constructor() {
      this.matches = [];
      this.activeIndex = -1;
      this.query = '';
    }

    clear(rootEl) {
      this.matches = [];
      this.activeIndex = -1;
      this.query = '';
      if (!rootEl || typeof rootEl.querySelectorAll !== 'function') return;

      const marks = rootEl.querySelectorAll('mark.reader-search-mark');
      marks.forEach((mark) => {
        const parent = mark.parentNode;
        if (!parent) return;
        parent.replaceChild(document.createTextNode(mark.textContent || ''), mark);
      });
      if (typeof rootEl.normalize === 'function') {
        rootEl.normalize();
      }
    }

    search(rootEl, rawQuery) {
      this.clear(rootEl);
      const query = normalizeQuery(rawQuery);
      this.query = query;
      if (!query || !rootEl || typeof document === 'undefined') {
        return { query: '', count: 0, activeIndex: -1 };
      }

      const lowerNeedle = query.toLowerCase();
      const needleLen = lowerNeedle.length;
      const textNodes = [];
      const walker = document.createTreeWalker(
        rootEl,
        NodeFilter.SHOW_TEXT,
        {
          acceptNode(node) {
            const parentTag = node.parentElement?.tagName;
            if (parentTag === 'SCRIPT' || parentTag === 'STYLE' || parentTag === 'MARK') {
              return NodeFilter.FILTER_REJECT;
            }
            return node.nodeValue && node.nodeValue.trim().length > 0
              ? NodeFilter.FILTER_ACCEPT
              : NodeFilter.FILTER_SKIP;
          },
        }
      );

      let current;
      while ((current = walker.nextNode())) {
        textNodes.push(current);
      }

      const createdMarks = [];
      for (const textNode of textNodes) {
        const text = textNode.nodeValue || '';
        const lowerText = text.toLowerCase();
        let pos = 0;
        let idx = lowerText.indexOf(lowerNeedle, pos);
        if (idx === -1) continue;

        const frag = document.createDocumentFragment();
        while (idx !== -1) {
          if (idx > pos) {
            frag.appendChild(document.createTextNode(text.slice(pos, idx)));
          }
          const mark = document.createElement('mark');
          mark.className = 'reader-search-mark';
          mark.textContent = text.slice(idx, idx + needleLen);
          frag.appendChild(mark);
          createdMarks.push(mark);

          pos = idx + needleLen;
          idx = lowerText.indexOf(lowerNeedle, pos);
        }
        if (pos < text.length) {
          frag.appendChild(document.createTextNode(text.slice(pos)));
        }
        textNode.parentNode?.replaceChild(frag, textNode);
      }

      this.matches = createdMarks;
      if (createdMarks.length > 0) {
        this.focusMatch(0);
      }
      return {
        query,
        count: this.matches.length,
        activeIndex: this.activeIndex,
      };
    }

    focusMatch(index) {
      if (this.matches.length === 0) {
        this.activeIndex = -1;
        return -1;
      }
      const wrapped = ((index % this.matches.length) + this.matches.length) % this.matches.length;
      if (this.activeIndex >= 0 && this.matches[this.activeIndex]) {
        this.matches[this.activeIndex].classList.remove('is-active');
      }
      this.activeIndex = wrapped;
      const target = this.matches[wrapped];
      if (target) {
        target.classList.add('is-active');
        if (typeof target.scrollIntoView === 'function') {
          target.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }
      }
      return this.activeIndex;
    }
  }

  return {
    AUTO_SCAN_PAGE_LIMIT,
    PARTIAL_SCAN_RADIUS,
    normalizeQuery,
    findOccurrences,
    PdfSearchEngine,
    highlightPdfTextLayer,
    DomTextSearchEngine,
  };
});
