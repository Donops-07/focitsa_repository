/* ═══════════════════════════════════════════════════════════════════════════
   FOCITSA Knowledge Base — Format-Aware Mobile Document Reader Engine
   - AlignedBucketFetcher + PDFDataRangeTransport (128 KB immutable chunks)
   - Windowed PDF.js virtualized canvas renderer (current +- 1, GPU cleanup)
   - Reflowable DOCX renderer (Mammoth.js + DOMPurify + link/image hardening)
   - UTF-8 Text/Code renderer & Clean Degraded Slide Card (Option 2B)
   ═══════════════════════════════════════════════════════════════════════════ */

(function (root, factory) {
  'use strict';
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(
      root.FocitStorage || require('./storage.js'),
      root.FocitReaderSearch || require('./reader-search.js')
    );
  } else {
    root.FocitReader = factory(root.FocitStorage, root.FocitReaderSearch);
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function (FocitStorage, FocitReaderSearch) {
  'use strict';

  const CHUNK_SIZE = 131072; // 128 KB aligned CDN slices
  const FULL_PDF_FAST_OPEN_BYTES = 1 * 1024 * 1024; // Single-shot fast open <= 1 MB (safe < 8s proxy timeout)
  const MAX_DOCX_BYTES = 5 * 1024 * 1024;
  const MAX_TEXT_BYTES = 2 * 1024 * 1024;
  const VENDOR_LOAD_TIMEOUT_MS = 15000;
  const VENDOR_CACHE_BUST = '2026.5';
  const SAFE_DRIVE_ID_RE = /^[a-zA-Z0-9_-]{10,64}$/;
  const SAFE_DRIVE_URL_RE = /^https:\/\/(drive|docs)\.google\.com\//i;

  const VENDOR_PATHS = {
    pdf: `assets/vendor/pdf.min.js?v=${VENDOR_CACHE_BUST}`,
    pdfWorker: `assets/vendor/pdf.worker.min.js?v=${VENDOR_CACHE_BUST}`,
    mammoth: `assets/vendor/mammoth.browser.min.js?v=${VENDOR_CACHE_BUST}`,
    dompurify: `assets/vendor/purify.min.js?v=${VENDOR_CACHE_BUST}`,
  };

  const DOC_SANITIZE_CONFIG = {
    USE_PROFILES: { html: true },
    FORBID_TAGS: ['script', 'style', 'iframe', 'object', 'embed', 'form', 'input', 'textarea', 'button'],
    FORBID_ATTR: ['style', 'onerror', 'onload', 'onclick', 'onmouseover', 'onfocus'],
  };

  // ── Vendor Script Single-Flight Loader (Captive-Portal & Timeout Safe) ──────

  const scriptLoadCache = new Map();

  function invalidateVendorScript(src) {
    scriptLoadCache.delete(src);
    if (typeof document !== 'undefined') {
      document.querySelectorAll(`script[data-vendor-src="${src}"]`).forEach((el) => el.remove());
    }
  }

  function loadVendorScript(src, timeoutMs = VENDOR_LOAD_TIMEOUT_MS) {
    if (scriptLoadCache.has(src)) {
      return scriptLoadCache.get(src);
    }
    const promise = new Promise((resolve, reject) => {
      if (typeof document === 'undefined') {
        scriptLoadCache.delete(src);
        reject(new Error('Document unavailable for vendor script loading.'));
        return;
      }

      const script = document.createElement('script');
      script.src = src;
      script.async = true;
      script.dataset.vendorSrc = src;

      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        invalidateVendorScript(src);
        reject(new Error(`Timed out loading reader module: ${src}`));
      }, timeoutMs);

      script.onload = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };

      script.onerror = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        invalidateVendorScript(src);
        reject(new Error(`Failed to load reader module: ${src}`));
      };

      document.head.appendChild(script);
    });

    scriptLoadCache.set(src, promise);
    return promise;
  }

  async function ensurePdfJs() {
    if (!globalThis.pdfjsLib) {
      await loadVendorScript(VENDOR_PATHS.pdf);
    }
    if (!globalThis.pdfjsLib) {
      invalidateVendorScript(VENDOR_PATHS.pdf);
      throw new Error('PDF reader failed to initialize. Check your connection and retry.');
    }
    globalThis.pdfjsLib.GlobalWorkerOptions.workerSrc = VENDOR_PATHS.pdfWorker;
    return globalThis.pdfjsLib;
  }

  async function ensureDocxLibs() {
    const tasks = [];
    if (!globalThis.mammoth) tasks.push(loadVendorScript(VENDOR_PATHS.mammoth));
    if (!globalThis.DOMPurify) tasks.push(loadVendorScript(VENDOR_PATHS.dompurify));
    if (tasks.length > 0) await Promise.all(tasks);

    if (!globalThis.mammoth) invalidateVendorScript(VENDOR_PATHS.mammoth);
    if (!globalThis.DOMPurify) invalidateVendorScript(VENDOR_PATHS.dompurify);

    if (!globalThis.mammoth || !globalThis.DOMPurify) {
      throw new Error('DOCX reader failed to initialize. Check your connection and retry.');
    }
    return { mammoth: globalThis.mammoth, DOMPurify: globalThis.DOMPurify };
  }

  // ── Security & Formatting Helpers ───────────────────────────────────────────

  function escHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#039;');
  }

  function formatBytes(bytes) {
    const n = Number(bytes);
    if (!Number.isFinite(n) || n <= 0) return '';
    if (n < 1024) return `${n} B`;
    if (n < 1048576) return `${(n / 1024).toFixed(n < 10240 ? 1 : 0)} KB`;
    return `${(n / 1048576).toFixed(1)} MB`;
  }

  function getSafeDownloadUrl(resource) {
    const candidate = String(resource?.downloadUrl || '').trim();
    if (SAFE_DRIVE_URL_RE.test(candidate)) {
      return candidate;
    }
    const fileId = String(resource?.fileId || '').trim();
    if (SAFE_DRIVE_ID_RE.test(fileId)) {
      return `https://drive.google.com/uc?export=download&id=${encodeURIComponent(fileId)}`;
    }
    return '#';
  }

  function getSafeDriveViewUrl(resource) {
    const candidate = String(resource?.driveViewUrl || '').trim();
    if (SAFE_DRIVE_URL_RE.test(candidate)) {
      return candidate;
    }
    const fileId = String(resource?.fileId || '').trim();
    if (SAFE_DRIVE_ID_RE.test(fileId)) {
      return `https://drive.google.com/file/d/${encodeURIComponent(fileId)}/view`;
    }
    return null;
  }

  function getSafePreviewUrl(resource) {
    const candidate = String(resource?.previewUrl || '').trim();
    if (SAFE_DRIVE_URL_RE.test(candidate)) {
      return candidate;
    }
    const fileId = String(resource?.fileId || '').trim();
    if (SAFE_DRIVE_ID_RE.test(fileId)) {
      return `https://drive.google.com/file/d/${encodeURIComponent(fileId)}/preview`;
    }
    return '#';
  }

  function getReadableResource(resource) {
    if (!resource || typeof resource !== 'object') return resource;
    const ext = String(resource.fileExt || '').toUpperCase();
    const conv = resource.convertedPdf;
    if (
      (ext === 'PPT' || ext === 'PPTX') &&
      conv &&
      typeof conv.id === 'string' &&
      typeof conv.url === 'string' &&
      Number.isSafeInteger(conv.fileSize) &&
      conv.fileSize > 0
    ) {
      return {
        ...resource,
        fileId: conv.id,
        fileSize: conv.fileSize,
        mimeType: 'application/pdf',
        fileExt: 'PDF',
      };
    }
    return resource;
  }

  function sanitizeDocxHtml(rawHtml, purifier = globalThis.DOMPurify) {
    if (!purifier || typeof purifier.sanitize !== 'function') {
      throw new Error('DOMPurify sanitizer is unavailable.');
    }
    return purifier.sanitize(String(rawHtml || ''), DOC_SANITIZE_CONFIG);
  }

  function hardenDocxArticleDom(articleEl) {
    if (!articleEl || typeof articleEl.querySelectorAll !== 'function') return;

    articleEl.querySelectorAll('a').forEach((a) => {
      const href = String(a.getAttribute('href') || '').trim();
      if (/^(https?:\/\/|mailto:|#)/i.test(href)) {
        a.setAttribute('target', '_blank');
        a.setAttribute('rel', 'noopener noreferrer');
      } else {
        a.removeAttribute('href');
      }
    });

    articleEl.querySelectorAll('img').forEach((img) => {
      const src = String(img.getAttribute('src') || '').trim();
      if (!/^data:image\/(png|jpeg|jpg|gif|webp);base64,/i.test(src)) {
        img.remove();
      }
    });
  }

  class ReaderHttpError extends Error {
    constructor(message, { status = 500, code = 'READER_HTTP_ERROR', retryable = true } = {}) {
      super(message);
      this.name = 'ReaderHttpError';
      this.status = status;
      this.code = code;
      this.retryable = retryable;
    }
  }

  async function parseProxyError(res) {
    let payload = null;
    try {
      const ct = res.headers?.get?.('content-type') || '';
      if (ct.includes('application/json')) {
        payload = await res.json();
      }
    } catch (_) { }

    if (res.status === 409 || payload?.error === 'FILE_SIZE_DRIFT') {
      return new ReaderHttpError(
        'This document was recently updated in Google Drive. Refresh the page or use Download File below while the index syncs.',
        {
          status: 409,
          code: 'FILE_SIZE_DRIFT',
          retryable: false,
        }
      );
    }

    return new ReaderHttpError(
      payload?.message || `Unable to load document (HTTP ${res.status}).`,
      {
        status: res.status,
        code: payload?.error || `HTTP_${res.status}`,
        retryable: typeof payload?.retryable === 'boolean'
          ? payload.retryable
          : (res.status >= 500 || res.status === 429),
      }
    );
  }

  // ── Contract #1: Aligned 128 KB Range Transport + Single-Flight Coalescing ──

  class AlignedBucketFetcher {
    constructor({
      fileId,
      fileSize,
      versionTag = '1',
      chunkSize = CHUNK_SIZE,
      maxConcurrency = 4,
      maxCachedBuckets = 16,
      retryDelayMs = 700,
      maxTransientRetries = 3,
      attemptTimeoutMs = 12000,
      fetchImpl = typeof fetch === 'function' ? (url, opts) => globalThis.fetch(url, opts) : null,
      signal,
      canDeferError = () => false,
      onError,
      onRecoverableError,
      onChunkLoaded,
    }) {
      this.fileId = fileId;
      this.fileSize = Number(fileSize);
      this.versionTag = String(versionTag || '1');
      this.chunkSize = chunkSize;
      this.maxConcurrency = Math.max(1, Number(maxConcurrency) || 4);
      this.maxCachedBuckets = Math.max(0, Number(maxCachedBuckets) || 0);
      this.retryDelayMs = retryDelayMs;
      this.maxTransientRetries = maxTransientRetries;
      this.attemptTimeoutMs = Math.max(100, Number(attemptTimeoutMs) || 12000);
      this.fetchImpl = fetchImpl;
      this.signal = signal;
      this.canDeferError = typeof canDeferError === 'function' ? canDeferError : () => false;
      this.onError = onError;
      this.onRecoverableError = onRecoverableError;
      this.onChunkLoaded = onChunkLoaded;
      /** @type {Map<number, Promise<Uint8Array>>} */
      this.inFlight = new Map();
      /** @type {Map<number, Uint8Array>} */
      this.bucketCache = new Map();
      /** @type {Map<number, { begin: number, end: number, deliverRange: Function }>} */
      this.pendingRetries = new Map();
      this.activeRequests = 0;
      this.waitQueue = [];
      this.aborted = false;
    }

    abort() {
      this.aborted = true;
      this.inFlight.clear();
      this.bucketCache.clear();
      this.pendingRetries.clear();
      const pending = this.waitQueue.splice(0);
      for (const waiter of pending) {
        waiter.reject(new DOMException('Aborted', 'AbortError'));
      }
    }

    hasPendingRetries() {
      return this.pendingRetries.size > 0;
    }

    retryPendingRanges() {
      if (this.aborted || this.signal?.aborted || this.pendingRetries.size === 0) {
        return Promise.resolve([]);
      }
      const stalled = [...this.pendingRetries.values()];
      this.pendingRetries.clear();
      return Promise.all(
        stalled.map((item) =>
          this.requestRange(item.begin, item.end, item.deliverRange).catch(() => null)
        )
      );
    }

    acquireSlot() {
      if (this.aborted || this.signal?.aborted) {
        return Promise.reject(new DOMException('Aborted', 'AbortError'));
      }
      if (this.activeRequests < this.maxConcurrency) {
        this.activeRequests += 1;
        return Promise.resolve();
      }
      return new Promise((resolve, reject) => {
        this.waitQueue.push({ resolve, reject });
      });
    }

    releaseSlot() {
      this.activeRequests = Math.max(0, this.activeRequests - 1);
      while (this.waitQueue.length > 0 && this.activeRequests < this.maxConcurrency) {
        const next = this.waitQueue.shift();
        if (this.aborted || this.signal?.aborted) {
          next.reject(new DOMException('Aborted', 'AbortError'));
        } else {
          this.activeRequests += 1;
          next.resolve();
        }
      }
    }

    getBucketBounds(bucketIdx) {
      const start = bucketIdx * this.chunkSize;
      const end = Math.min(start + this.chunkSize - 1, this.fileSize - 1);
      return { start, end };
    }

    isTransientRetryable(err) {
      if (this.aborted || this.signal?.aborted) return false;
      if (!err || err.name === 'AbortError') return false;
      if (err.retryable === false) return false;
      if (typeof err.status === 'number' && err.status >= 400 && err.status < 500 && err.status !== 429) {
        return false;
      }
      return true;
    }

    cacheBucket(bucketIdx, bytes) {
      if (this.maxCachedBuckets <= 0 || this.aborted || this.signal?.aborted) return;
      if (this.bucketCache.has(bucketIdx)) {
        this.bucketCache.delete(bucketIdx);
      }
      this.bucketCache.set(bucketIdx, bytes);
      while (this.bucketCache.size > this.maxCachedBuckets) {
        const oldestKey = this.bucketCache.keys().next().value;
        this.bucketCache.delete(oldestKey);
      }
    }

    fetchBucket(bucketIdx) {
      if (this.aborted || this.signal?.aborted) {
        return Promise.reject(new DOMException('Aborted', 'AbortError'));
      }

      if (this.bucketCache.has(bucketIdx)) {
        const cached = this.bucketCache.get(bucketIdx);
        this.bucketCache.delete(bucketIdx);
        this.bucketCache.set(bucketIdx, cached);
        return Promise.resolve(cached);
      }

      if (this.inFlight.has(bucketIdx)) {
        return this.inFlight.get(bucketIdx);
      }

      const { start, end } = this.getBucketBounds(bucketIdx);
      const url = `/api/chunk?id=${encodeURIComponent(this.fileId)}&start=${start}&end=${end}&v=${encodeURIComponent(this.versionTag)}`;

      const promise = (async () => {
        if (!this.fetchImpl) {
          throw new Error('Fetch API is unavailable.');
        }

        await this.acquireSlot();
        try {
          let attempt = 0;
          const doFetch = this.fetchImpl;
          while (true) {
            if (this.aborted || this.signal?.aborted) {
              throw new DOMException('Aborted', 'AbortError');
            }
            if (typeof navigator !== 'undefined' && navigator.onLine === false) {
              throw new ReaderHttpError('You are offline.', {
                status: 0,
                code: 'OFFLINE',
                retryable: true,
              });
            }

            const attemptController = new AbortController();
            let timedOut = false;
            const onSessionAbort = () => attemptController.abort();
            if (this.signal && typeof this.signal.addEventListener === 'function') {
              if (this.signal.aborted) {
                attemptController.abort();
              } else {
                this.signal.addEventListener('abort', onSessionAbort, { once: true });
              }
            }
            const timer = setTimeout(() => {
              timedOut = true;
              attemptController.abort();
            }, this.attemptTimeoutMs);

            try {
              const res = await doFetch(url, { signal: attemptController.signal });
              if (!res.ok) {
                throw await parseProxyError(res);
              }
              const ab = await res.arrayBuffer();
              const bytes = new Uint8Array(ab);
              if (this.aborted || this.signal?.aborted) {
                throw new DOMException('Aborted', 'AbortError');
              }
              this.cacheBucket(bucketIdx, bytes);
              if (typeof this.onChunkLoaded === 'function') {
                this.onChunkLoaded({ bucketIdx, start, end, byteLength: bytes.byteLength });
              }
              return bytes;
            } catch (err) {
              let effectiveErr = err;
              if (timedOut && !this.aborted && !this.signal?.aborted) {
                effectiveErr = new ReaderHttpError('Chunk request timed out.', {
                  status: 504,
                  code: 'CLIENT_CHUNK_TIMEOUT',
                  retryable: true,
                });
              }
              if (
                attempt < this.maxTransientRetries &&
                effectiveErr?.code !== 'OFFLINE' &&
                this.isTransientRetryable(effectiveErr)
              ) {
                const jitter = Math.floor(Math.random() * 250);
                const backoff = Math.round(this.retryDelayMs * Math.pow(2, attempt) + jitter);
                attempt += 1;
                await new Promise((r) => setTimeout(r, backoff));
                if (this.aborted || this.signal?.aborted) {
                  throw new DOMException('Aborted', 'AbortError');
                }
                continue;
              }
              throw effectiveErr;
            } finally {
              clearTimeout(timer);
              if (this.signal && typeof this.signal.removeEventListener === 'function') {
                this.signal.removeEventListener('abort', onSessionAbort);
              }
            }
          }
        } finally {
          this.releaseSlot();
        }
      })().finally(() => {
        this.inFlight.delete(bucketIdx);
      });

      this.inFlight.set(bucketIdx, promise);
      return promise;
    }

    /**
     * Handle PDF.js requestDataRange(begin, end) where `end` is exclusive [begin, end).
     * Awaits all overlapping 128 KB buckets, assembles a freshly allocated contiguous
     * Uint8Array (safe for Transferable posting), and invokes deliverRange(begin, assembled) once.
     */
    async requestRange(begin, end, deliverRange) {
      if (this.aborted || this.signal?.aborted || !Number.isFinite(this.fileSize) || this.fileSize <= 0) {
        return new Uint8Array(0);
      }

      const clampedBegin = Math.max(0, Math.floor(begin));
      const clampedEnd = Math.min(this.fileSize, Math.ceil(end));
      if (clampedEnd <= clampedBegin) {
        return new Uint8Array(0);
      }

      const firstBucket = Math.floor(clampedBegin / this.chunkSize);
      const lastBucket = Math.floor((clampedEnd - 1) / this.chunkSize);
      const bucketIndices = [];
      for (let bucketIdx = firstBucket; bucketIdx <= lastBucket; bucketIdx += 1) {
        bucketIndices.push(bucketIdx);
      }

      try {
        const bucketResults = await Promise.all(bucketIndices.map((idx) => this.fetchBucket(idx)));
        if (this.aborted || this.signal?.aborted) {
          return new Uint8Array(0);
        }

        const totalLen = clampedEnd - clampedBegin;
        const assembled = new Uint8Array(totalLen);

        for (let i = 0; i < bucketIndices.length; i += 1) {
          const bucketIdx = bucketIndices[i];
          const bucketBytes = bucketResults[i];
          bucketResults[i] = null;

          const bucketStart = bucketIdx * this.chunkSize;
          const bucketEnd = bucketStart + bucketBytes.byteLength;
          const copyStart = Math.max(clampedBegin, bucketStart);
          const copyEnd = Math.min(clampedEnd, bucketEnd);
          if (copyEnd <= copyStart) continue;

          const slice = bucketBytes.subarray(copyStart - bucketStart, copyEnd - bucketStart);
          assembled.set(slice, copyStart - clampedBegin);
        }

        if (this.aborted || this.signal?.aborted) {
          return new Uint8Array(0);
        }

        if (typeof deliverRange === 'function') {
          deliverRange(begin, assembled);
        }
        return assembled;
      } catch (err) {
        if (this.aborted || this.signal?.aborted || err?.name === 'AbortError') {
          return new Uint8Array(0);
        }
        if (this.canDeferError() && this.isTransientRetryable(err)) {
          if (typeof deliverRange === 'function') {
            this.pendingRetries.set(begin, { begin, end, deliverRange });
          }
          if (typeof this.onRecoverableError === 'function') {
            this.onRecoverableError(err, { pendingCount: this.pendingRetries.size });
          }
          return new Uint8Array(0);
        }
        this.abort();
        if (typeof this.onError === 'function') {
          this.onError(err);
        }
        throw err;
      }
    }
  }

  function createAlignedChunkRangeTransport(pdfjsLib, opts) {
    let transport = null;
    const fetcher = new AlignedBucketFetcher({
      ...opts,
      onError: (err) => {
        if (transport) {
          try {
            transport.abort();
          } catch (_) { }
        }
        if (typeof opts?.onError === 'function') {
          opts.onError(err);
        }
      },
    });
    transport = new pdfjsLib.PDFDataRangeTransport(opts.fileSize, null);
    transport.requestDataRange = function (begin, end) {
      fetcher.requestRange(begin, end, (offset, chunk) => {
        transport.onDataRange(offset, chunk);
      }).catch(() => { });
    };
    transport.abort = function () {
      fetcher.abort();
      if (pdfjsLib.PDFDataRangeTransport.prototype.abort) {
        try {
          pdfjsLib.PDFDataRangeTransport.prototype.abort.call(transport);
        } catch (_) { }
      }
    };
    return { transport, fetcher };
  }

  // ── Contract #2: Canvas RenderTask Cancellation & GPU Bitmap Release ────────

  function evictRenderedPage(activeRenderTasks, renderedCanvases, pageNum, renderedTextLayers = null) {
    const task = activeRenderTasks.get(pageNum);
    if (task && typeof task.cancel === 'function') {
      try {
        task.cancel();
      } catch (_) { }
    }
    activeRenderTasks.delete(pageNum);

    const canvas = renderedCanvases.get(pageNum);
    if (canvas) {
      canvas.width = 0;
      canvas.height = 0;
      if (typeof canvas.remove === 'function') {
        canvas.remove();
      } else if (canvas.parentNode) {
        canvas.parentNode.removeChild(canvas);
      }
      renderedCanvases.delete(pageNum);
    }

    if (renderedTextLayers && renderedTextLayers.has(pageNum)) {
      const layer = renderedTextLayers.get(pageNum);
      if (layer) {
        if (typeof layer.remove === 'function') {
          layer.remove();
        } else if (layer.parentNode) {
          layer.parentNode.removeChild(layer);
        }
      }
      renderedTextLayers.delete(pageNum);
    }
  }

  // ── Virtualized PDF Session ─────────────────────────────────────────────────

  class PdfSession {
    constructor({
      resource,
      viewportEl,
      offlineRecord,
      prefs,
      savedProgress,
      versionTag,
      signal,
      onReady,
      onPageChange,
      onProgress,
      onError,
      onRecoverableError,
      onToast,
    }) {
      const netProfile = FocitStorage?.getNetworkProfile
        ? FocitStorage.getNetworkProfile()
        : { pdfConcurrency: 4, pdfPrefetchRadius: 1, pdfMaxDpr: 2, isConstrained: false };

      this.resource = resource;
      this.viewportEl = viewportEl;
      this.offlineRecord = offlineRecord;
      this.prefs = prefs;
      this.savedProgress = savedProgress;
      this.versionTag = versionTag;
      this.signal = signal;
      this.onReady = onReady;
      this.onPageChange = onPageChange;
      this.onProgress = onProgress;
      this.onError = onError;
      this.onRecoverableError = onRecoverableError;
      this.onToast = onToast;

      this.destroyed = false;
      this.isReady = false;
      this.pdfConcurrency = netProfile.pdfConcurrency;
      this.prefetchRadius = netProfile.pdfPrefetchRadius;
      this.maxDpr = netProfile.pdfMaxDpr;
      this.loadedBytes = 0;
      this.loadedChunks = 0;
      this.onlineHandler = null;
      this.resizeHandler = null;
      this.resizeTimer = null;
      this.pdfDoc = null;
      this.loadingTask = null;
      this.transport = null;
      this.fetcher = null;
      this.observer = null;
      this.scrollHandler = null;
      this.scrollRafId = null;
      this.slots = [];
      this.activeRenderTasks = new Map();
      this.renderedCanvases = new Map();
      this.renderedTextLayers = new Map();
      this.pageStates = new Map();
      this.desiredWindow = new Set();
      this.renderEpoch = 0;
      this.reconciling = false;
      this.reconcilePromise = null;
      this.scrollLockUntil = 0;
      this.activeSearchQuery = '';
      this.activeSearchPage = 0;
      this.activeSearchOccurrence = -1;
      this.numPages = 0;
      this.currentPage = 1;
      this.pageAspect = 1.4142;
      this.objectUrl = null;
      this.isFullBufferLoaded = false;
    }

    isRenderingVisiblePage() {
      return (
        this.pageStates.get(this.currentPage) === 'rendering' ||
        this.activeRenderTasks.has(this.currentPage)
      );
    }

    async retryPendingRanges() {
      if (this.destroyed || this.signal.aborted) return [];
      const result = this.fetcher ? await this.fetcher.retryPendingRanges() : [];
      if (this.destroyed || this.signal.aborted) return result;
      let hasRetryableError = false;
      for (const pageNum of this.desiredWindow) {
        if (this.pageStates.get(pageNum) === 'error') {
          this.pageStates.set(pageNum, 'idle');
          const slot = this.slots[pageNum - 1];
          slot?.querySelector('.pdf-slot-error')?.remove();
          hasRetryableError = true;
        }
      }
      if (hasRetryableError) {
        this.scheduleRenderReconcile().catch(() => { });
      }
      return result;
    }

    async loadFullPdfBuffer(fileSizeHint = 0) {
      const url = `/api/chunk?id=${encodeURIComponent(this.resource.fileId)}&mode=full&v=${encodeURIComponent(this.versionTag)}`;
      const res = await fetch(url, { signal: this.signal });
      if (!res.ok) throw await parseProxyError(res);

      const total = Number(res.headers?.get?.('content-length')) || (Number.isFinite(fileSizeHint) ? fileSizeHint : 0);
      if (!res.body || typeof res.body.getReader !== 'function') {
        const ab = await res.arrayBuffer();
        if (ab.byteLength > FULL_PDF_FAST_OPEN_BYTES) {
          throw new ReaderHttpError('Document exceeds 1 MB fast-open limit.', { status: 413, code: 'FULL_MODE_SIZE_EXCEEDED', retryable: false });
        }
        this.onProgress?.({
          stage: 'download',
          loaded: ab.byteLength,
          total: total || ab.byteLength,
          percent: 90,
        });
        return ab;
      }

      const reader = res.body.getReader();
      const chunks = [];
      let loaded = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value || value.byteLength === 0) continue;
          loaded += value.byteLength;
          if (loaded > FULL_PDF_FAST_OPEN_BYTES) {
            await reader.cancel().catch(() => { });
            throw new ReaderHttpError('Document exceeds 1 MB fast-open limit.', { status: 413, code: 'FULL_MODE_SIZE_EXCEEDED', retryable: false });
          }
          chunks.push(value);
          const pct = total > 0 ? Math.min(92, Math.round((loaded / total) * 92)) : null;
          this.onProgress?.({
            stage: 'download',
            loaded,
            total: total || loaded,
            percent: pct,
          });
        }
      } finally {
        try { reader.releaseLock(); } catch (_) { }
      }

      const out = new Uint8Array(loaded);
      let offset = 0;
      for (const chunk of chunks) {
        out.set(chunk, offset);
        offset += chunk.byteLength;
      }
      return out.buffer;
    }

    initChunkedPdfLoadingTask(pdfjsLib, fileSize) {
      let fatalNotified = false;
      const { transport, fetcher } = createAlignedChunkRangeTransport(pdfjsLib, {
        fileId: this.resource.fileId,
        fileSize,
        versionTag: this.versionTag,
        maxConcurrency: this.pdfConcurrency,
        signal: this.signal,
        canDeferError: () => this.isReady,
        onChunkLoaded: ({ byteLength }) => {
          this.loadedBytes += byteLength;
          this.loadedChunks += 1;
          if (!this.isReady && !this.destroyed) {
            this.onProgress?.({
              stage: 'index',
              loaded: this.loadedBytes,
              total: fileSize,
              percent: null,
              chunks: this.loadedChunks,
            });
          }
        },
        onRecoverableError: (err) => {
          if (!this.destroyed) {
            this.onRecoverableError?.(err, () => this.retryPendingRanges());
          }
        },
        onError: (err) => {
          if (!fatalNotified && !this.destroyed) {
            fatalNotified = true;
            const cb = this.onError;
            this.destroy();
            cb?.(err);
          }
        },
      });
      this.transport = transport;
      this.fetcher = fetcher;
      this.loadingTask = pdfjsLib.getDocument({
        length: fileSize,
        range: transport,
        rangeChunkSize: CHUNK_SIZE,
        disableAutoFetch: true,
        disableStream: true,
        isEvalSupported: false,
      });
    }

    async start() {
      const pdfjsLib = await ensurePdfJs();
      if (this.destroyed || this.signal.aborted) return;

      const isWorkspaceDoc = String(this.resource.mimeType || '').startsWith('application/vnd.google-apps.');
      const fileSize = Number(this.resource.fileSize);

      if (this.offlineRecord?.blob) {
        const ab = await this.offlineRecord.blob.arrayBuffer();
        if (this.destroyed || this.signal.aborted) return;
        this.isFullBufferLoaded = true;
        this.loadingTask = pdfjsLib.getDocument({ data: ab, isEvalSupported: false });
      } else if (!isWorkspaceDoc && Number.isSafeInteger(fileSize) && fileSize > FULL_PDF_FAST_OPEN_BYTES) {
        this.initChunkedPdfLoadingTask(pdfjsLib, fileSize);
      } else {
        try {
          const ab = await this.loadFullPdfBuffer(fileSize);
          if (this.destroyed || this.signal.aborted) return;
          this.isFullBufferLoaded = true;
          this.loadingTask = pdfjsLib.getDocument({ data: ab, isEvalSupported: false });
        } catch (err) {
          const isHardClientError =
            err?.name === 'AbortError' ||
            err?.status === 403 ||
            err?.status === 404 ||
            err?.status === 409;
          const canFallbackToChunks =
            !isHardClientError &&
            (err?.status === 413 ||
              err?.status === 502 ||
              err?.status === 504 ||
              err?.code === 'UPSTREAM_TIMEOUT' ||
              err?.retryable !== false);
          if (
            canFallbackToChunks &&
            !isWorkspaceDoc &&
            Number.isSafeInteger(fileSize) &&
            fileSize > 0 &&
            !this.destroyed &&
            !this.signal.aborted
          ) {
            this.isFullBufferLoaded = false;
            this.onProgress?.({ stage: 'index', loaded: 0, total: fileSize, percent: null, chunks: 0 });
            this.initChunkedPdfLoadingTask(pdfjsLib, fileSize);
          } else {
            throw err;
          }
        }
      }

      this.pdfDoc = await this.loadingTask.promise;
      if (this.destroyed || this.signal.aborted) return;

      this.numPages = this.pdfDoc.numPages;

      const initialPage = this.savedProgress?.unit === 'page'
        ? Math.max(1, Math.min(this.numPages, Math.round(this.savedProgress.current || 1)))
        : 1;
      this.currentPage = initialPage;

      this.onProgress?.({
        stage: 'render',
        title: `Rendering Page ${initialPage}…`,
        detail: `${this.numPages} ${this.numPages === 1 ? 'page' : 'pages'}`,
        percent: 95,
      });

      try {
        const samplePage = await this.pdfDoc.getPage(initialPage);
        const vp = samplePage.getViewport({ scale: 1 });
        if (vp.width > 0 && vp.height > 0) {
          this.pageAspect = vp.height / vp.width;
        }
      } catch (_) { }

      if (this.destroyed || this.signal.aborted) return;

      this.buildPageSlots();
      this.applyTheme(this.prefs.theme);

      if (initialPage > 1) {
        this.scrollLockUntil = (typeof performance !== 'undefined' ? performance.now() : Date.now()) + 450;
        this.scrollToSlot(initialPage, 'auto');
        this.onToast?.(`Resumed at Page ${initialPage} of ${this.numPages}`);
      }

      this.attachObserver();
      this.desiredWindow = new Set([initialPage]);
      await this.renderSinglePage(initialPage, this.renderEpoch);

      if (this.destroyed || this.signal.aborted) return;

      this.isReady = true;
      if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
        this.onlineHandler = () => {
          if (this.destroyed) return;
          const hasStalledChunks = Boolean(this.fetcher?.hasPendingRetries?.());
          const hasErrorPages = [...this.desiredWindow].some((p) => this.pageStates.get(p) === 'error');
          if (!hasStalledChunks && !hasErrorPages) return;
          this.onToast?.('Back online — resuming page…');
          this.retryPendingRanges().catch(() => { });
        };
        window.addEventListener('online', this.onlineHandler);

        this.resizeHandler = () => {
          if (this.destroyed) return;
          clearTimeout(this.resizeTimer);
          this.resizeTimer = setTimeout(() => {
            this.handleViewportResize();
          }, 180);
        };
        window.addEventListener('resize', this.resizeHandler);
      }

      this.onReady?.({
        kind: 'pdf',
        numPages: this.numPages,
        currentPage: this.currentPage,
        supportsPages: true,
        supportsSearch: true,
      });
      this.onPageChange?.(this.currentPage, this.numPages);

      // Prefetch adjacent pages strictly in background after Page 1 is visible
      this.setDesiredWindow(initialPage).catch(() => { });
    }

    handleViewportResize() {
      if (this.destroyed || !this.pdfDoc || this.slots.length === 0) return;
      this.setZoom(this.prefs.zoomMode);
    }

    getTargetPageWidth() {
      const containerWidth = Math.max(260, (this.viewportEl.clientWidth || 360) - 24);
      const baseWidth = Math.min(containerWidth, 880);
      if (this.prefs.zoomMode === 'fit-page') {
        const containerHeight = Math.max(280, (this.viewportEl.clientHeight || 520) - 28);
        const widthForHeight = Math.floor(containerHeight / Math.max(0.2, this.pageAspect));
        return Math.max(240, Math.min(containerWidth, widthForHeight));
      }
      if (this.prefs.zoomMode === 'fit-width') {
        return baseWidth;
      }
      const zoom = Number(this.prefs.zoomMode) || 1;
      return Math.round(baseWidth * zoom);
    }

    buildPageSlots() {
      this.viewportEl.innerHTML = '';
      const stack = document.createElement('div');
      stack.className = 'pdf-page-stack';

      const width = this.getTargetPageWidth();
      const height = Math.round(width * this.pageAspect);
      this.slots = [];
      this.pageStates.clear();

      const frag = document.createDocumentFragment();
      for (let p = 1; p <= this.numPages; p += 1) {
        const slot = document.createElement('div');
        slot.className = 'pdf-page-slot';
        slot.dataset.page = String(p);
        slot.style.width = `${width}px`;
        slot.style.height = `${height}px`;

        const label = document.createElement('span');
        label.className = 'pdf-slot-placeholder';
        label.textContent = `Page ${p} / ${this.numPages}`;
        slot.appendChild(label);

        this.pageStates.set(p, 'idle');
        this.slots.push(slot);
        frag.appendChild(slot);
      }

      stack.appendChild(frag);
      this.viewportEl.appendChild(stack);
    }

    resizeSlots() {
      const width = this.getTargetPageWidth();
      const height = Math.round(width * this.pageAspect);
      for (const slot of this.slots) {
        slot.style.width = `${width}px`;
        slot.style.height = `${height}px`;
      }
    }

    scrollToSlot(pageNum, behavior = 'auto') {
      const slot = this.slots[pageNum - 1];
      if (!slot) return;
      const vpRect = typeof this.viewportEl.getBoundingClientRect === 'function'
        ? this.viewportEl.getBoundingClientRect()
        : null;
      const slotRect = typeof slot.getBoundingClientRect === 'function'
        ? slot.getBoundingClientRect()
        : null;
      const targetTop = (vpRect && slotRect)
        ? (slotRect.top - vpRect.top + this.viewportEl.scrollTop - 12)
        : Math.max(0, slot.offsetTop - 12);
      this.viewportEl.scrollTo({
        top: Math.max(0, targetTop),
        behavior,
      });
    }

    detectVisiblePageFromLayout() {
      if (this.destroyed || this.slots.length === 0) return this.currentPage;
      if (typeof this.viewportEl.getBoundingClientRect !== 'function') return this.currentPage;

      const vpRect = this.viewportEl.getBoundingClientRect();
      const anchorY = vpRect.top + vpRect.height * 0.4;
      let bestPage = this.currentPage;
      let bestDist = Infinity;

      for (let i = 0; i < this.slots.length; i += 1) {
        const slot = this.slots[i];
        if (typeof slot.getBoundingClientRect !== 'function') continue;
        const r = slot.getBoundingClientRect();
        if (r.bottom < vpRect.top - 60 || r.top > vpRect.bottom + 60) continue;
        const dist = (anchorY >= r.top && anchorY <= r.bottom)
          ? 0
          : Math.abs(((r.top + r.bottom) / 2) - anchorY);
        if (dist < bestDist) {
          bestDist = dist;
          bestPage = i + 1;
        }
      }
      return bestPage;
    }

    syncVisiblePageFromViewport() {
      if (this.destroyed || this.slots.length === 0) return;
      const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
      if (now < this.scrollLockUntil) {
        this.ensureDesiredWindowRendered();
        return;
      }

      const detected = this.detectVisiblePageFromLayout();
      if (detected !== this.currentPage) {
        this.currentPage = detected;
        this.onPageChange?.(this.currentPage, this.numPages);
        this.setDesiredWindow(this.currentPage);
      } else {
        this.ensureDesiredWindowRendered();
      }
    }

    ensureDesiredWindowRendered() {
      for (const pageNum of this.desiredWindow) {
        if (this.pageStates.get(pageNum) === 'idle') {
          this.scheduleRenderReconcile().catch(() => { });
          break;
        }
      }
    }

    attachObserver() {
      if (this.observer) {
        this.observer.disconnect();
      }
      if (this.scrollHandler && this.viewportEl) {
        this.viewportEl.removeEventListener('scroll', this.scrollHandler);
        this.scrollHandler = null;
      }

      this.scrollHandler = () => {
        if (this.destroyed || this.scrollRafId !== null) return;
        const raf = typeof requestAnimationFrame === 'function'
          ? requestAnimationFrame
          : (cb) => setTimeout(cb, 16);
        this.scrollRafId = raf(() => {
          this.scrollRafId = null;
          this.syncVisiblePageFromViewport();
        });
      };
      this.viewportEl?.addEventListener('scroll', this.scrollHandler, { passive: true });

      if (typeof IntersectionObserver === 'undefined') return;

      this.observer = new IntersectionObserver(
        () => {
          this.syncVisiblePageFromViewport();
        },
        {
          root: this.viewportEl,
          threshold: [0, 0.05, 0.15, 0.35, 0.65, 0.9],
        }
      );

      for (const slot of this.slots) {
        this.observer.observe(slot);
      }
    }

    setDesiredWindow(centerPage) {
      if (this.destroyed || !this.pdfDoc) return Promise.resolve();
      const radius = Math.max(0, Number(this.prefetchRadius) || 0);
      const keepSet = new Set();
      for (let p = Math.max(1, centerPage - radius); p <= Math.min(this.numPages, centerPage + radius); p += 1) {
        keepSet.add(p);
      }
      this.desiredWindow = keepSet;

      const evictSet = new Set([
        ...this.renderedCanvases.keys(),
        ...this.activeRenderTasks.keys(),
        ...this.renderedTextLayers.keys(),
      ]);
      for (const pageNum of evictSet) {
        if (!keepSet.has(pageNum)) {
          evictRenderedPage(this.activeRenderTasks, this.renderedCanvases, pageNum, this.renderedTextLayers);
          this.pageStates.set(pageNum, 'idle');
          this.slots[pageNum - 1]?.querySelector('.pdf-slot-error')?.remove();
        }
      }

      return this.scheduleRenderReconcile();
    }

    getNextIdlePageInWindow() {
      const center = this.currentPage;
      const radius = Math.max(0, Number(this.prefetchRadius) || 0);
      const ordered = [center];
      for (let offset = 1; offset <= radius + 1; offset += 1) {
        ordered.push(center - offset, center + offset);
      }
      for (const p of ordered) {
        if (p >= 1 && p <= this.numPages && this.desiredWindow.has(p) && this.pageStates.get(p) === 'idle') {
          return p;
        }
      }
      for (const p of this.desiredWindow) {
        if (this.pageStates.get(p) === 'idle') return p;
      }
      return null;
    }

    scheduleRenderReconcile() {
      if (this.destroyed || !this.pdfDoc) return Promise.resolve();
      if (this.reconciling && this.reconcilePromise) {
        return this.reconcilePromise;
      }

      this.reconciling = true;
      this.reconcilePromise = (async () => {
        try {
          while (!this.destroyed && this.pdfDoc) {
            const nextPage = this.getNextIdlePageInWindow();
            if (nextPage === null) break;
            const epoch = this.renderEpoch;
            await this.renderSinglePage(nextPage, epoch);
          }
        } finally {
          this.reconciling = false;
          this.reconcilePromise = null;
        }
      })();

      return this.reconcilePromise;
    }

    renderWindowAround(centerPage) {
      return this.setDesiredWindow(centerPage);
    }

    renderSlotError(slot, pageNum, err) {
      if (!slot) return;
      slot.querySelector('.pdf-slot-error')?.remove();

      const errBox = document.createElement('div');
      errBox.className = 'pdf-slot-error';
      errBox.setAttribute('role', 'alert');

      const msg = document.createElement('p');
      msg.className = 'pdf-slot-error-msg';
      msg.textContent = err?.message || `Page ${pageNum} failed to render.`;

      const retryBtn = document.createElement('button');
      retryBtn.type = 'button';
      retryBtn.className = 'btn-slide-secondary pdf-slot-retry-btn';
      retryBtn.textContent = `Retry Page ${pageNum}`;
      retryBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        if (this.destroyed || retryBtn.disabled) return;
        retryBtn.disabled = true;
        retryBtn.setAttribute('aria-busy', 'true');
        retryBtn.textContent = 'Retrying…';
        errBox.remove();
        this.pageStates.set(pageNum, 'idle');
        if (this.fetcher?.hasPendingRetries?.()) {
          this.retryPendingRanges().catch(() => { });
        }
        this.scheduleRenderReconcile().catch(() => { });
      });

      errBox.appendChild(msg);
      errBox.appendChild(retryBtn);
      slot.appendChild(errBox);
    }

    applySearchHighlightToLayer(pageNum, layerEl) {
      if (!layerEl || !FocitReaderSearch?.highlightPdfTextLayer) return null;
      const activeOcc = pageNum === this.activeSearchPage ? this.activeSearchOccurrence : -1;
      return FocitReaderSearch.highlightPdfTextLayer(layerEl, this.activeSearchQuery, activeOcc);
    }

    setSearchHighlight({ query = '', pageNum = 0, occurrenceInPage = -1 } = {}) {
      this.activeSearchQuery = String(query || '');
      this.activeSearchPage = Number(pageNum) || 0;
      this.activeSearchOccurrence = Number.isFinite(occurrenceInPage) ? occurrenceInPage : -1;

      let activeMark = null;
      for (const [p, layerEl] of this.renderedTextLayers.entries()) {
        const res = this.applySearchHighlightToLayer(p, layerEl);
        if (p === this.activeSearchPage && res?.activeMark) {
          activeMark = res.activeMark;
        }
      }

      if (activeMark && typeof activeMark.scrollIntoView === 'function') {
        activeMark.scrollIntoView({ behavior: 'smooth', block: 'center', inline: 'nearest' });
      }
    }

    async renderTextLayerForPage(page, pageNum, vp, slot, epoch) {
      const pdfjsLib = globalThis.pdfjsLib;
      if (!pdfjsLib || typeof pdfjsLib.renderTextLayer !== 'function') return;

      const textLayerDiv = document.createElement('div');
      textLayerDiv.className = 'pdf-text-layer';
      textLayerDiv.style.width = `${Math.round(vp.width)}px`;
      textLayerDiv.style.height = `${Math.round(vp.height)}px`;
      textLayerDiv.style.setProperty('--scale-factor', String(vp.scale));

      let textTask = null;
      try {
        const textContentSource = typeof page.streamTextContent === 'function'
          ? page.streamTextContent()
          : await page.getTextContent();
        if (this.destroyed || epoch !== this.renderEpoch || !this.desiredWindow.has(pageNum)) {
          return;
        }

        textTask = pdfjsLib.renderTextLayer({
          textContentSource,
          container: textLayerDiv,
          viewport: vp,
          textDivs: [],
        });

        await textTask.promise;

        if (this.destroyed || epoch !== this.renderEpoch || !this.desiredWindow.has(pageNum)) {
          return;
        }

        slot.querySelectorAll('.pdf-text-layer').forEach((old) => old.remove());
        this.renderedTextLayers.set(pageNum, textLayerDiv);
        slot.appendChild(textLayerDiv);

        if (this.activeSearchQuery) {
          const res = this.applySearchHighlightToLayer(pageNum, textLayerDiv);
          if (pageNum === this.activeSearchPage && res?.activeMark && typeof res.activeMark.scrollIntoView === 'function') {
            res.activeMark.scrollIntoView({ behavior: 'smooth', block: 'center', inline: 'nearest' });
          }
        }
      } catch (_) {
        try {
          textTask?.cancel?.();
        } catch (__) { }
        textLayerDiv.remove();
      }
    }

    async renderSinglePage(pageNum, epoch = this.renderEpoch) {
      if (this.destroyed || !this.pdfDoc) return;
      const slot = this.slots[pageNum - 1];
      if (!slot) return;

      this.pageStates.set(pageNum, 'rendering');
      slot.querySelector('.pdf-slot-error')?.remove();

      try {
        const page = await this.pdfDoc.getPage(pageNum);
        if (this.destroyed || this.signal.aborted || epoch !== this.renderEpoch || !this.desiredWindow.has(pageNum)) {
          if (!this.destroyed && epoch === this.renderEpoch && this.pageStates.get(pageNum) === 'rendering') {
            this.pageStates.set(pageNum, 'idle');
          }
          return;
        }

        const baseVp = page.getViewport({ scale: 1 });
        const targetCssWidth = this.getTargetPageWidth();
        const scale = targetCssWidth / Math.max(1, baseVp.width);
        const vp = page.getViewport({ scale });
        const rawDpr = Math.min(globalThis.devicePixelRatio || 1, this.maxDpr || 2);
        const dpr = Math.min(rawDpr, 2400 / Math.max(1, vp.width));

        slot.style.width = `${Math.round(vp.width)}px`;
        slot.style.height = `${Math.round(vp.height)}px`;

        const canvas = document.createElement('canvas');
        canvas.className = 'pdf-page-canvas';
        canvas.width = Math.max(1, Math.floor(vp.width * dpr));
        canvas.height = Math.max(1, Math.floor(vp.height * dpr));
        canvas.style.width = `${Math.round(vp.width)}px`;
        canvas.style.height = `${Math.round(vp.height)}px`;

        const ctx = canvas.getContext('2d', { alpha: false });
        if (!ctx) {
          throw new Error(`Canvas 2D context unavailable for page ${pageNum}.`);
        }
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, canvas.width, canvas.height);

        const renderTask = page.render({
          canvasContext: ctx,
          viewport: vp,
          transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : null,
        });

        this.activeRenderTasks.set(pageNum, renderTask);
        await renderTask.promise;

        if (
          this.destroyed ||
          epoch !== this.renderEpoch ||
          !this.desiredWindow.has(pageNum) ||
          this.activeRenderTasks.get(pageNum) !== renderTask
        ) {
          if (this.activeRenderTasks.get(pageNum) === renderTask) {
            this.activeRenderTasks.delete(pageNum);
          }
          canvas.width = 0;
          canvas.height = 0;
          if (!this.destroyed && epoch === this.renderEpoch && this.pageStates.get(pageNum) === 'rendering') {
            this.pageStates.set(pageNum, 'idle');
          }
          return;
        }

        this.activeRenderTasks.delete(pageNum);
        slot.querySelectorAll('.pdf-page-canvas').forEach((old) => {
          old.width = 0;
          old.height = 0;
          old.remove();
        });
        this.renderedCanvases.set(pageNum, canvas);
        slot.appendChild(canvas);
        this.pageStates.set(pageNum, 'rendered');

        // Render selectable text layer asynchronously so canvas stays snappy
        this.renderTextLayerForPage(page, pageNum, vp, slot, epoch).catch(() => { });
      } catch (err) {
        this.activeRenderTasks.delete(pageNum);
        if (
          err?.name === 'RenderingCancelledException' ||
          err?.name === 'AbortError' ||
          this.destroyed ||
          epoch !== this.renderEpoch
        ) {
          if (!this.destroyed && epoch === this.renderEpoch && this.pageStates.get(pageNum) === 'rendering') {
            this.pageStates.set(pageNum, 'idle');
          }
          return;
        }
        this.pageStates.set(pageNum, 'error');
        this.renderSlotError(slot, pageNum, err);
      }
    }

    jumpToPage(pageNum) {
      if (!this.numPages) return;
      const target = Math.max(1, Math.min(this.numPages, Math.round(Number(pageNum) || 1)));
      this.scrollLockUntil = (typeof performance !== 'undefined' ? performance.now() : Date.now()) + 450;
      this.currentPage = target;
      this.scrollToSlot(target, 'auto');
      this.onPageChange?.(this.currentPage, this.numPages);
      this.setDesiredWindow(target).catch(() => { });
    }

    setZoom(zoomMode) {
      this.prefs.zoomMode = zoomMode;
      const anchorPage = this.currentPage;
      this.renderEpoch += 1;
      this.scrollLockUntil = (typeof performance !== 'undefined' ? performance.now() : Date.now()) + 450;
      const toEvict = new Set([
        ...this.renderedCanvases.keys(),
        ...this.activeRenderTasks.keys(),
        ...this.renderedTextLayers.keys(),
      ]);
      for (const pageNum of toEvict) {
        evictRenderedPage(this.activeRenderTasks, this.renderedCanvases, pageNum, this.renderedTextLayers);
      }
      for (let p = 1; p <= this.numPages; p += 1) {
        this.pageStates.set(p, 'idle');
      }
      this.resizeSlots();
      this.scrollToSlot(anchorPage, 'auto');
      this.setDesiredWindow(anchorPage).catch(() => { });
    }

    applyTheme(theme) {
      this.prefs.theme = theme;
      this.viewportEl.dataset.readerTheme = theme;
    }

    destroy() {
      this.destroyed = true;
      this.isReady = false;
      this.renderEpoch += 1;
      this.desiredWindow.clear();
      this.pageStates.clear();
      if (this.scrollRafId !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(this.scrollRafId);
        this.scrollRafId = null;
      }
      if (this.scrollHandler && this.viewportEl) {
        this.viewportEl.removeEventListener('scroll', this.scrollHandler);
        this.scrollHandler = null;
      }
      if (this.onlineHandler && typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
        window.removeEventListener('online', this.onlineHandler);
        this.onlineHandler = null;
      }
      clearTimeout(this.resizeTimer);
      this.resizeTimer = null;
      if (this.resizeHandler && typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
        window.removeEventListener('resize', this.resizeHandler);
        this.resizeHandler = null;
      }
      if (this.observer) {
        this.observer.disconnect();
        this.observer = null;
      }
      if (this.transport) {
        try {
          this.transport.abort();
        } catch (_) { }
        this.transport = null;
      }
      if (this.fetcher) {
        this.fetcher.abort();
        this.fetcher = null;
      }
      const toEvict = new Set([
        ...this.renderedCanvases.keys(),
        ...this.activeRenderTasks.keys(),
        ...this.renderedTextLayers.keys(),
      ]);
      for (const pageNum of toEvict) {
        evictRenderedPage(this.activeRenderTasks, this.renderedCanvases, pageNum, this.renderedTextLayers);
      }
      if (this.loadingTask && typeof this.loadingTask.destroy === 'function') {
        this.loadingTask.destroy().catch(() => { });
      }
      if (this.pdfDoc && typeof this.pdfDoc.destroy === 'function') {
        this.pdfDoc.destroy().catch(() => { });
      }
      if (this.objectUrl) {
        URL.revokeObjectURL(this.objectUrl);
        this.objectUrl = null;
      }
      this.slots = [];
      this.viewportEl.innerHTML = '';
    }
  }

  // ── Reflowable DOCX Session (Mammoth + DOMPurify) ───────────────────────────

  class DocxSession {
    constructor({
      resource,
      viewportEl,
      offlineRecord,
      prefs,
      savedProgress,
      versionTag,
      signal,
      onReady,
      onScrollProgress,
      onProgress,
      onToast,
    }) {
      this.resource = resource;
      this.viewportEl = viewportEl;
      this.offlineRecord = offlineRecord;
      this.prefs = prefs;
      this.savedProgress = savedProgress;
      this.versionTag = versionTag;
      this.signal = signal;
      this.onReady = onReady;
      this.onScrollProgress = onScrollProgress;
      this.onProgress = onProgress;
      this.onToast = onToast;

      this.destroyed = false;
      this.scrollHandler = null;
    }

    async start() {
      const size = Number(this.resource.fileSize);
      if (Number.isFinite(size) && size > MAX_DOCX_BYTES) {
        throw new ReaderHttpError(
          `Word document (${formatBytes(size)}) exceeds the ${formatBytes(MAX_DOCX_BYTES)} inline reader limit. Please download it directly.`,
          { status: 413, code: 'DOCX_SIZE_LIMIT', retryable: false }
        );
      }

      const [{ mammoth, DOMPurify }, arrayBuffer] = await Promise.all([
        ensureDocxLibs(),
        this.loadArrayBuffer(),
      ]);
      if (this.destroyed || this.signal.aborted) return;

      const result = await mammoth.convertToHtml({ arrayBuffer });
      if (this.destroyed || this.signal.aborted) return;

      const cleanHtml = sanitizeDocxHtml(result.value, DOMPurify);

      const article = document.createElement('article');
      article.className = 'reader-prose-doc';
      article.innerHTML = cleanHtml || '<p>This document appears to be empty.</p>';
      hardenDocxArticleDom(article);

      this.viewportEl.innerHTML = '';
      this.viewportEl.appendChild(article);
      this.applyTypography();

      if (this.savedProgress?.unit === 'percent' && this.savedProgress.current > 0) {
        requestAnimationFrame(() => {
          if (this.destroyed) return;
          const maxScroll = Math.max(0, this.viewportEl.scrollHeight - this.viewportEl.clientHeight);
          if (maxScroll > 0) {
            this.viewportEl.scrollTop = Math.round((this.savedProgress.current / 100) * maxScroll);
            this.onToast?.(`Resumed at ${Math.round(this.savedProgress.current)}%`);
          }
        });
      }

      this.scrollHandler = () => {
        if (this.destroyed) return;
        const maxScroll = Math.max(1, this.viewportEl.scrollHeight - this.viewportEl.clientHeight);
        const pct = Math.min(100, Math.max(0, Math.round((this.viewportEl.scrollTop / maxScroll) * 100)));
        this.onScrollProgress?.(pct);
      };
      this.viewportEl.addEventListener('scroll', this.scrollHandler, { passive: true });

      this.onReady?.({ kind: 'docx', supportsTypography: true, supportsSearch: true });
    }

    getSearchRoot() {
      return this.viewportEl?.querySelector('.reader-prose-doc') || null;
    }

    async loadArrayBuffer() {
      if (this.offlineRecord?.blob) {
        return this.offlineRecord.blob.arrayBuffer();
      }
      const url = `/api/chunk?id=${encodeURIComponent(this.resource.fileId)}&mode=full&v=${encodeURIComponent(this.versionTag)}`;
      const res = await fetch(url, { signal: this.signal });
      if (!res.ok) throw await parseProxyError(res);

      const total = Number(res.headers.get('content-length')) || Number(this.resource.fileSize) || 0;
      if (!res.body || typeof res.body.getReader !== 'function') {
        const ab = await res.arrayBuffer();
        if (ab.byteLength > MAX_DOCX_BYTES) {
          throw new ReaderHttpError('Document exceeds inline reader limit.', { status: 413, retryable: false });
        }
        return ab;
      }

      const reader = res.body.getReader();
      const chunks = [];
      let loaded = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value || value.byteLength === 0) continue;
          loaded += value.byteLength;
          if (loaded > MAX_DOCX_BYTES) {
            await reader.cancel().catch(() => { });
            throw new ReaderHttpError('Document exceeds inline reader limit.', { status: 413, retryable: false });
          }
          chunks.push(value);
          this.onProgress?.({
            loaded,
            total: total || loaded,
            percent: total ? Math.min(100, Math.round((loaded / total) * 100)) : null,
          });
        }
      } finally {
        try { reader.releaseLock(); } catch (_) { }
      }

      const out = new Uint8Array(loaded);
      let offset = 0;
      for (const chunk of chunks) {
        out.set(chunk, offset);
        offset += chunk.byteLength;
      }
      return out.buffer;
    }

    applyTypography() {
      this.viewportEl.dataset.readerTheme = this.prefs.theme;
      const article = this.viewportEl.querySelector('.reader-prose-doc');
      if (article) {
        article.style.fontSize = `${this.prefs.fontSize}px`;
        article.style.lineHeight = String(this.prefs.lineHeight || 1.7);
        article.dataset.fontFamily = this.prefs.fontFamily;
      }
    }

    setPrefs(prefs) {
      this.prefs = prefs;
      this.applyTypography();
    }

    destroy() {
      this.destroyed = true;
      if (this.scrollHandler) {
        this.viewportEl.removeEventListener('scroll', this.scrollHandler);
        this.scrollHandler = null;
      }
      this.viewportEl.innerHTML = '';
    }
  }

  // ── Plain Text / Code / Markdown Session ────────────────────────────────────

  class TextSession {
    constructor({
      resource,
      viewportEl,
      offlineRecord,
      prefs,
      savedProgress,
      versionTag,
      signal,
      onReady,
      onScrollProgress,
      onToast,
    }) {
      this.resource = resource;
      this.viewportEl = viewportEl;
      this.offlineRecord = offlineRecord;
      this.prefs = prefs;
      this.savedProgress = savedProgress;
      this.versionTag = versionTag;
      this.signal = signal;
      this.onReady = onReady;
      this.onScrollProgress = onScrollProgress;
      this.onToast = onToast;

      this.destroyed = false;
      this.scrollHandler = null;
      this.rawText = '';
    }

    async start() {
      const size = Number(this.resource.fileSize);
      if (Number.isFinite(size) && size > MAX_TEXT_BYTES) {
        throw new ReaderHttpError(
          `Text file (${formatBytes(size)}) exceeds the ${formatBytes(MAX_TEXT_BYTES)} inline limit.`,
          { status: 413, code: 'TEXT_SIZE_LIMIT', retryable: false }
        );
      }

      if (this.offlineRecord?.blob) {
        this.rawText = await this.offlineRecord.blob.text();
      } else {
        const url = `/api/chunk?id=${encodeURIComponent(this.resource.fileId)}&mode=full&v=${encodeURIComponent(this.versionTag)}`;
        const res = await fetch(url, { signal: this.signal });
        if (!res.ok) throw await parseProxyError(res);
        const ab = await res.arrayBuffer();
        if (ab.byteLength > MAX_TEXT_BYTES) {
          throw new ReaderHttpError('Text file exceeds inline limit.', { status: 413, retryable: false });
        }
        this.rawText = new TextDecoder('utf-8').decode(ab);
      }
      if (this.destroyed || this.signal.aborted) return;

      const wrap = document.createElement('div');
      wrap.className = 'reader-text-container';

      const toolbar = document.createElement('div');
      toolbar.className = 'reader-text-subbar';
      toolbar.innerHTML = `
        <button type="button" class="btn-reader-chip" data-text-action="wrap">Wrap: ${this.prefs.wordWrap ? 'On' : 'Off'}</button>
        <button type="button" class="btn-reader-chip" data-text-action="copy">Copy Text</button>
      `;

      const pre = document.createElement('pre');
      pre.className = `reader-code-pre${this.prefs.wordWrap ? ' is-wrapped' : ''}`;
      pre.textContent = this.rawText;

      wrap.appendChild(toolbar);
      wrap.appendChild(pre);
      this.viewportEl.innerHTML = '';
      this.viewportEl.appendChild(wrap);
      this.applyTypography();

      toolbar.addEventListener('click', async (e) => {
        const btn = e.target.closest('[data-text-action]');
        if (!btn) return;
        const action = btn.dataset.textAction;
        if (action === 'wrap') {
          this.prefs = FocitStorage.ReaderPrefsStore.update({ wordWrap: !this.prefs.wordWrap });
          pre.classList.toggle('is-wrapped', this.prefs.wordWrap);
          btn.textContent = `Wrap: ${this.prefs.wordWrap ? 'On' : 'Off'}`;
        } else if (action === 'copy') {
          try {
            await navigator.clipboard.writeText(this.rawText);
            this.onToast?.('Copied text to clipboard');
          } catch (_) {
            this.onToast?.('Clipboard unavailable');
          }
        }
      });

      if (this.savedProgress?.unit === 'percent' && this.savedProgress.current > 0) {
        requestAnimationFrame(() => {
          if (this.destroyed) return;
          const maxScroll = Math.max(0, this.viewportEl.scrollHeight - this.viewportEl.clientHeight);
          if (maxScroll > 0) {
            this.viewportEl.scrollTop = Math.round((this.savedProgress.current / 100) * maxScroll);
          }
        });
      }

      this.scrollHandler = () => {
        if (this.destroyed) return;
        const maxScroll = Math.max(1, this.viewportEl.scrollHeight - this.viewportEl.clientHeight);
        const pct = Math.min(100, Math.max(0, Math.round((this.viewportEl.scrollTop / maxScroll) * 100)));
        this.onScrollProgress?.(pct);
      };
      this.viewportEl.addEventListener('scroll', this.scrollHandler, { passive: true });

      this.onReady?.({ kind: 'text', supportsTypography: true, supportsSearch: true });
    }

    getSearchRoot() {
      return this.viewportEl?.querySelector('.reader-code-pre') || null;
    }

    applyTypography() {
      this.viewportEl.dataset.readerTheme = this.prefs.theme;
      const pre = this.viewportEl.querySelector('.reader-code-pre');
      if (pre) {
        pre.style.fontSize = `${Math.max(12, this.prefs.fontSize - 1)}px`;
      }
    }

    setPrefs(prefs) {
      this.prefs = prefs;
      this.applyTypography();
    }

    destroy() {
      this.destroyed = true;
      if (this.scrollHandler) {
        this.viewportEl.removeEventListener('scroll', this.scrollHandler);
        this.scrollHandler = null;
      }
      this.rawText = '';
      this.viewportEl.innerHTML = '';
    }
  }

  // ── Clean Degraded Slide / Office Card (Option 2B) ──────────────────────────

  class SlideCardSession {
    constructor({ resource, viewportEl, savedProgress, onReady, onToggleDone, onDownload }) {
      this.resource = resource;
      this.viewportEl = viewportEl;
      this.savedProgress = savedProgress;
      this.onReady = onReady;
      this.onToggleDone = onToggleDone;
      this.onDownload = onDownload;
      this.destroyed = false;
    }

    async start() {
      const ext = String(this.resource.fileExt || 'FILE').toUpperCase();
      const sizeStr = formatBytes(this.resource.fileSize) || 'Unknown size';
      const isCompleted = Boolean(this.savedProgress?.completed);
      const previewUrl = getSafePreviewUrl(this.resource);
      const driveViewUrl = getSafeDriveViewUrl(this.resource);
      const canLocalDownload = FocitStorage?.DownloadManager?.canAssembleInBrowser
        ? FocitStorage.DownloadManager.canAssembleInBrowser(this.resource)
        : true;

      const card = document.createElement('section');
      card.className = 'reader-slide-card';
      card.innerHTML = `
        <div class="slide-card-badge">${escHtml(ext)}</div>
        <h3 class="slide-card-title">${escHtml(this.resource.fileName || this.resource.courseTitle)}</h3>
        <p class="slide-card-sub">
          ${escHtml(this.resource.courseCode || 'GENERAL')} · ${escHtml(sizeStr)}
        </p>
        <p class="slide-card-note">
          PowerPoint &amp; Office binary decks open best in your device's native slide viewer or Google Drive.
        </p>
        <div class="slide-card-actions">
          <button type="button" id="btn-slide-download" class="btn-slide-primary"${canLocalDownload ? '' : ' disabled'}>
            ${canLocalDownload ? `Download ${escHtml(ext)} (${escHtml(sizeStr)})` : 'Exceeds 50 MB — Open in Drive'}
          </button>
          ${driveViewUrl ? `<a href="${escHtml(driveViewUrl)}" target="_blank" rel="noopener noreferrer" class="btn-slide-secondary">Open in Google Drive</a>` : ''}
          <button type="button" id="btn-slide-mark-done" class="btn-slide-secondary${isCompleted ? ' is-done' : ''}">
            ${isCompleted ? '✓ Marked as Studied' : 'Mark as Studied'}
          </button>
          <button type="button" id="btn-slide-fallback" class="btn-slide-ghost">
            Try Embedded Preview
          </button>
        </div>
        <div id="slide-fallback-slot" class="slide-fallback-slot hidden"></div>
      `;

      this.viewportEl.innerHTML = '';
      this.viewportEl.appendChild(card);

      const downloadBtn = card.querySelector('#btn-slide-download');
      downloadBtn?.addEventListener('click', () => {
        this.onDownload?.(this.resource, downloadBtn);
      });

      const markBtn = card.querySelector('#btn-slide-mark-done');
      markBtn?.addEventListener('click', () => {
        const nextDone = !markBtn.classList.contains('is-done');
        markBtn.classList.toggle('is-done', nextDone);
        markBtn.textContent = nextDone ? '✓ Marked as Studied' : 'Mark as Studied';
        this.onToggleDone?.(nextDone);
      });

      const fallbackBtn = card.querySelector('#btn-slide-fallback');
      const fallbackSlot = card.querySelector('#slide-fallback-slot');
      fallbackBtn?.addEventListener('click', () => {
        if (!SAFE_DRIVE_URL_RE.test(previewUrl)) return;
        fallbackBtn.disabled = true;
        fallbackBtn.textContent = 'Loaded Embedded Preview';
        fallbackSlot.classList.remove('hidden');
        const iframe = document.createElement('iframe');
        iframe.src = previewUrl;
        iframe.title = `${this.resource.fileName || 'Document'} fallback preview`;
        iframe.className = 'slide-fallback-iframe';
        fallbackSlot.appendChild(iframe);
      });

      this.onReady?.({ kind: 'slide-card' });
    }

    destroy() {
      this.destroyed = true;
      this.viewportEl.innerHTML = '';
    }
  }

  // ── DocumentReaderController ────────────────────────────────────────────────

  class DocumentReaderController {
    constructor(opts = {}) {
      this.dom = opts.dom || {};
      this.getVersionTag = typeof opts.getVersionTag === 'function' ? opts.getVersionTag : () => '1';
      this.onProgressUpdated = typeof opts.onProgressUpdated === 'function' ? opts.onProgressUpdated : () => { };
      this.onOfflineUpdated = typeof opts.onOfflineUpdated === 'function' ? opts.onOfflineUpdated : () => { };
      this.onCloseSyncUrl = typeof opts.onCloseSyncUrl === 'function' ? opts.onCloseSyncUrl : () => { };
      this.onDownloadRequested = typeof opts.onDownloadRequested === 'function' ? opts.onDownloadRequested : null;

      this.activeSessionId = 0;
      this.activeController = null;
      this.offlineController = null;
      this.currentSession = null;
      this.currentResource = null;
      this.lastTrigger = null;
      this.toastTimer = null;
      this.slowLoadTimer = null;
      this.activeToastBlobUrl = null;
      this.offlineBusy = false;
      this.isFullscreen = false;
      this.focusMode = false;
      this.currentOfflineCached = false;
      this.capabilities = {};
      this.pdfSearchEngine = null;
      this.domSearchEngine = null;
      this.searchState = this.createEmptySearchState();
    }

    createEmptySearchState() {
      return {
        status: 'idle',
        query: '',
        matches: [],
        activeIndex: -1,
        scannedCount: 0,
        totalToScan: 0,
        isPartialScope: false,
        canScanFull: false,
        errorMessage: '',
      };
    }

    isFindBarOpen() {
      return Boolean(this.dom.findBar && !this.dom.findBar.classList.contains('hidden'));
    }

    isFocusMode() {
      return this.focusMode;
    }

    isOpen() {
      return Boolean(this.dom.dialog?.open);
    }

    revokeActiveToastBlob() {
      if (this.activeToastBlobUrl) {
        FocitStorage?.DownloadManager?.revokeBlobUrl?.(this.activeToastBlobUrl);
        this.activeToastBlobUrl = null;
      }
    }

    showInteractiveToast({
      message = '',
      actionLabel = '',
      actionHref = '',
      actionDownload = '',
      actionTarget = '',
      onAction = null,
      dismissible = false,
      durationMs = 2600,
    } = {}) {
      if (!this.dom.toast) return;
      clearTimeout(this.toastTimer);
      if (this.activeToastBlobUrl && this.activeToastBlobUrl !== actionHref) {
        this.revokeActiveToastBlob();
      }
      this.activeToastBlobUrl = actionHref && String(actionHref).startsWith('blob:') ? actionHref : null;
      this.dom.toast.innerHTML = '';

      const inner = document.createElement('div');
      inner.className = 'toast-inner';

      const msgSpan = document.createElement('span');
      msgSpan.className = 'toast-message';
      msgSpan.textContent = String(message || '');
      inner.appendChild(msgSpan);

      if (actionLabel || dismissible) {
        const actions = document.createElement('div');
        actions.className = 'toast-actions';

        if (actionLabel) {
          if (actionHref) {
            const link = document.createElement('a');
            link.className = 'toast-action-btn';
            link.href = actionHref;
            if (actionDownload) link.download = actionDownload;
            if (actionTarget === '_blank') {
              link.target = '_blank';
              link.rel = 'noopener noreferrer';
            } else {
              link.rel = 'noopener';
            }
            link.textContent = actionLabel;
            actions.appendChild(link);
          } else {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'toast-action-btn';
            btn.textContent = actionLabel;
            btn.addEventListener('click', () => {
              onAction?.();
            });
            actions.appendChild(btn);
          }
        }

        if (dismissible) {
          const dismissBtn = document.createElement('button');
          dismissBtn.type = 'button';
          dismissBtn.className = 'toast-dismiss-btn';
          dismissBtn.setAttribute('aria-label', 'Dismiss notification');
          dismissBtn.textContent = '×';
          dismissBtn.addEventListener('click', () => {
            clearTimeout(this.toastTimer);
            this.revokeActiveToastBlob();
            this.dom.toast?.classList.add('hidden');
          });
          actions.appendChild(dismissBtn);
        }

        inner.appendChild(actions);
      }

      this.dom.toast.appendChild(inner);
      this.dom.toast.classList.remove('hidden');

      if (durationMs > 0) {
        this.toastTimer = setTimeout(() => {
          this.dom.toast?.classList.add('hidden');
        }, durationMs);
      }
    }

    showToast(message) {
      this.showInteractiveToast({ message, durationMs: 2600 });
    }

    triggerDownload(resource = this.currentResource, triggerEl = null) {
      if (!resource) return;
      if (this.onDownloadRequested) {
        this.onDownloadRequested(resource, triggerEl);
        return;
      }
      FocitStorage?.DownloadManager?.startDownload({
        resource,
        versionTag: this.getVersionTag(),
      }).catch(() => { });
    }

    setLoadingState({ title = 'Loading document…', detail = '', percent = null } = {}) {
      if (!this.dom.loadingOverlay) return;
      this.dom.loadingOverlay.classList.remove('hidden');
      if (this.dom.loadingTitle) this.dom.loadingTitle.textContent = title;
      if (this.dom.loadingDetail) this.dom.loadingDetail.textContent = detail;
      if (this.dom.loadingBar) {
        if (percent === null) {
          this.dom.loadingBar.classList.add('is-indeterminate');
          this.dom.loadingBar.style.width = '40%';
        } else {
          this.dom.loadingBar.classList.remove('is-indeterminate');
          this.dom.loadingBar.style.width = `${Math.min(100, Math.max(0, percent))}%`;
        }
      }
    }

    armSlowLoadEscape(resource, delayMs = 8000) {
      clearTimeout(this.slowLoadTimer);
      this.slowLoadTimer = null;
      this.dom.loadingEscape?.classList.add('hidden');
      const driveViewUrl = getSafeDriveViewUrl(resource);
      if (!driveViewUrl || !this.dom.loadingEscape || !this.dom.loadingDriveLink) return;
      this.dom.loadingDriveLink.href = driveViewUrl;
      this.slowLoadTimer = setTimeout(() => {
        if (!this.dom.loadingOverlay?.classList.contains('hidden')) {
          this.dom.loadingEscape?.classList.remove('hidden');
        }
      }, delayMs);
    }

    hideLoadingState() {
      clearTimeout(this.slowLoadTimer);
      this.slowLoadTimer = null;
      this.dom.loadingEscape?.classList.add('hidden');
      this.dom.loadingOverlay?.classList.add('hidden');
    }

    renderErrorState(err) {
      this.hideLoadingState();
      if (!this.dom.viewport) return;

      const resource = this.currentResource;
      const driveViewUrl = getSafeDriveViewUrl(resource);
      const DownloadManager = FocitStorage?.DownloadManager;
      const canLocalDownload = DownloadManager?.canAssembleInBrowser
        ? DownloadManager.canAssembleInBrowser(resource)
        : Boolean(resource?.fileId);
      const isDownloading = Boolean(DownloadManager?.isDownloading?.(resource?.fileId));
      const sizeStr = formatBytes(resource?.fileSize);
      const localLabel = !canLocalDownload
        ? 'Exceeds 50 MB — Open in Drive'
        : isDownloading
          ? 'Downloading…'
          : (sizeStr ? `Download to Device (${sizeStr})` : 'Download to Device');

      const msg = err?.message || 'Unable to load this document.';
      const retryable = err?.retryable !== false;

      this.dom.viewport.innerHTML = `
        <div class="reader-error-card" role="alert">
          <p class="reader-error-title">Could not open document</p>
          <p class="reader-error-msg">${escHtml(msg)}</p>
          <div class="reader-error-actions">
            ${retryable ? '<button type="button" id="btn-reader-retry" class="btn-slide-primary">Retry</button>' : ''}
            <button type="button" id="btn-reader-error-download" class="btn-slide-secondary"${(!canLocalDownload || isDownloading) ? ' disabled' : ''}>${escHtml(localLabel)}</button>
            ${driveViewUrl ? `<a href="${escHtml(driveViewUrl)}" target="_blank" rel="noopener noreferrer" class="btn-slide-ghost">Open in Google Drive</a>` : ''}
          </div>
        </div>
      `;

      const retryBtn = this.dom.viewport.querySelector('#btn-reader-retry');
      retryBtn?.addEventListener('click', () => {
        if (!this.currentResource) return;
        retryBtn.disabled = true;
        retryBtn.setAttribute('aria-busy', 'true');
        this.open(this.currentResource, { triggerBtn: this.lastTrigger, skipHistoryPush: true });
      });

      const downloadBtn = this.dom.viewport.querySelector('#btn-reader-error-download');
      downloadBtn?.addEventListener('click', () => {
        if (!this.currentResource || !canLocalDownload) return;
        this.triggerDownload(this.currentResource, downloadBtn);
      });
    }

    configureControls(capabilities = {}) {
      this.capabilities = capabilities || {};
      if (this.dom.scrubberBar) {
        this.dom.scrubberBar.classList.toggle('hidden', !capabilities.supportsPages);
      }
      if (this.dom.typoControls) {
        this.dom.typoControls.classList.toggle('hidden', !capabilities.supportsTypography);
      }
      if (this.dom.zoomControls) {
        this.dom.zoomControls.classList.toggle('hidden', !capabilities.supportsPages);
      }
      const supportsDisplay = Boolean(capabilities.supportsPages || capabilities.supportsTypography);
      if (this.dom.btnDisplay) {
        this.dom.btnDisplay.classList.toggle('hidden', !supportsDisplay);
        if (!supportsDisplay) {
          this.dom.btnDisplay.setAttribute('aria-expanded', 'false');
        }
      }
      if (!supportsDisplay && this.dom.displayBar) {
        this.dom.displayBar.classList.add('hidden');
      }
      const supportsSearch = Boolean(capabilities.supportsSearch);
      if (this.dom.btnSearch) {
        this.dom.btnSearch.classList.toggle('hidden', !supportsSearch);
        if (!supportsSearch) {
          this.dom.btnSearch.setAttribute('aria-expanded', 'false');
          this.dom.btnSearch.classList.remove('is-active');
        }
      }
      if (!supportsSearch) {
        this.closeFindBar({ clear: true, restoreFocus: false });
      }
      if (this.dom.btnFocus) {
        this.dom.btnFocus.classList.toggle('hidden', !supportsDisplay);
      }
      if (!supportsDisplay && this.focusMode) {
        this.toggleFocusMode(false);
      }
    }

    async refreshOfflineButtonState() {
      const btn = this.dom.btnSaveOffline;
      const res = getReadableResource(this.currentResource);
      if (!btn || !res) return;

      const ext = String(res.fileExt || '').toUpperCase();
      const supported = ['PDF', 'GDOC', 'GSLIDES', 'DOCX', 'TXT', 'MD', 'CSV'].includes(ext);
      btn.classList.toggle('hidden', !supported);
      if (!supported) return;

      const cached = await FocitStorage.OfflineBlobCache.has(res.fileId);
      btn.dataset.cached = cached ? '1' : '0';
      btn.disabled = false;
      btn.removeAttribute('aria-busy');
      if (this.dom.saveOfflineLabel) {
        this.dom.saveOfflineLabel.textContent = cached ? 'Saved Offline' : 'Save Offline';
      }
      btn.classList.toggle('is-saved', cached);
    }

    async toggleSaveOffline() {
      const btn = this.dom.btnSaveOffline;
      const res = getReadableResource(this.currentResource);
      if (!btn || !res || this.offlineBusy) return;

      if (btn.dataset.cached === '1') {
        this.offlineBusy = true;
        btn.disabled = true;
        btn.setAttribute('aria-busy', 'true');
        try {
          await FocitStorage.OfflineBlobCache.remove(res.fileId);
          this.showToast('Removed from offline storage');
          await this.refreshOfflineButtonState();
          this.onOfflineUpdated();
        } finally {
          this.offlineBusy = false;
        }
        return;
      }

      const size = Number(res.fileSize) || 0;
      if (size > 10 * 1024 * 1024) {
        const mb = (size / 1048576).toFixed(1);
        const ok = globalThis.confirm?.(`Save ${mb} MB offline on this device?`);
        if (!ok) return;
      }

      this.offlineBusy = true;
      btn.disabled = true;
      btn.setAttribute('aria-busy', 'true');
      this.offlineController = new AbortController();

      try {
        await FocitStorage.OfflineBlobCache.downloadAndSave({
          resource: res,
          versionTag: this.getVersionTag(),
          signal: this.offlineController.signal,
          onProgress: ({ percent }) => {
            if (this.dom.saveOfflineLabel && percent !== null) {
              this.dom.saveOfflineLabel.textContent = `Saving ${percent}%`;
            }
          },
        });
        this.showToast('Saved for offline reading');
        await this.refreshOfflineButtonState();
        this.onOfflineUpdated();
      } catch (err) {
        this.offlineController?.abort();
        if (err?.name !== 'AbortError') {
          this.showToast(err?.message || 'Failed to save offline');
        }
        await this.refreshOfflineButtonState();
      } finally {
        this.offlineBusy = false;
        this.offlineController = null;
      }
    }

    async open(resource, { triggerBtn = null, skipHistoryPush = false } = {}) {
      if (!resource || !this.dom.dialog) return;

      FocitStorage.ProgressStore.flushPending();
      this.teardownSession();

      this.activeSessionId += 1;
      const sessionId = this.activeSessionId;
      this.activeController = new AbortController();
      this.currentResource = resource;
      this.lastTrigger = triggerBtn || this.lastTrigger;

      const ext = String(resource.fileExt || 'PDF').toUpperCase();
      if (this.dom.courseCode) this.dom.courseCode.textContent = resource.courseCode || 'GENERAL';
      if (this.dom.fileExt) {
        this.dom.fileExt.textContent = ext;
        this.dom.fileExt.className = `ext-badge ext-${ext.toLowerCase()}`;
      }
      if (this.dom.title) {
        this.dom.title.textContent = resource.fileName || resource.courseTitle || 'Document Reader';
        this.dom.title.title = resource.fileName || '';
      }
      if (this.dom.btnDownload) {
        const isDlBusy = Boolean(FocitStorage?.DownloadManager?.isDownloading?.(resource.fileId));
        this.dom.btnDownload.disabled = isDlBusy;
        this.dom.btnDownload.setAttribute('aria-busy', isDlBusy ? 'true' : 'false');
      }

      this.configureControls({});
      this.toggleFocusMode(false);
      this.closeFindBar({ clear: true, restoreFocus: false });
      if (this.dom.displayBar) this.dom.displayBar.classList.add('hidden');
      if (this.dom.btnDisplay) this.dom.btnDisplay.setAttribute('aria-expanded', 'false');
      this.refreshOfflineButtonState().catch(() => { });

      const savedProgress = FocitStorage.ProgressStore.get(resource.id);
      this.syncCompletedToggleUI(Boolean(savedProgress?.completed));

      const prefs = FocitStorage.ReaderPrefsStore.get();
      if (this.dom.dialog) {
        this.dom.dialog.dataset.readerTheme = prefs.theme;
      }
      if (this.dom.viewport) {
        this.dom.viewport.dataset.readerTheme = prefs.theme;
      }

      if (!skipHistoryPush && typeof history !== 'undefined' && typeof history.pushState === 'function') {
        const params = new URLSearchParams(window.location.search);
        if (params.get('doc') !== resource.id) {
          params.set('doc', resource.id);
          const nextUrl = `${window.location.pathname}?${params.toString()}`;
          try {
            history.pushState({ readerOpened: true, doc: resource.id }, '', nextUrl);
          } catch (_) { }
        }
      }

      if (typeof document !== 'undefined') {
        document.documentElement?.classList?.add('dialog-open-lock');
        if (document.body) {
          document.body.style.overflow = 'hidden';
        }
      }
      if (!this.dom.dialog.open) {
        this.dom.dialog.showModal();
      }
      this.dom.btnClose?.focus?.();

      this.setLoadingState({
        title: savedProgress?.unit === 'page'
          ? `Resuming at Page ${savedProgress.current}…`
          : `Opening ${resource.fileName || 'document'}…`,
        detail: formatBytes(resource.fileSize),
        percent: null,
      });

      const readableResource = getReadableResource(resource);
      const readableExt = String(readableResource.fileExt || 'PDF').toUpperCase();

      const offlineRecord = await FocitStorage.OfflineBlobCache.get(readableResource.fileId);
      if (sessionId !== this.activeSessionId || this.activeController.signal.aborted) return;
      this.currentOfflineCached = Boolean(offlineRecord?.blob);

      if (!offlineRecord?.blob) {
        this.armSlowLoadEscape(resource, 8000);
      }

      const commonArgs = {
        resource: readableResource,
        viewportEl: this.dom.viewport,
        offlineRecord,
        prefs,
        savedProgress,
        versionTag: this.getVersionTag(),
        signal: this.activeController.signal,
        onProgress: ({ stage, title, detail: customDetail, loaded, total, percent, chunks }) => {
          if (sessionId !== this.activeSessionId) return;
          if (stage === 'render') {
            this.setLoadingState({
              title: title || 'Rendering page…',
              detail: customDetail || '',
              percent: percent ?? 95,
            });
            return;
          }
          if (stage === 'download') {
            const pctSuffix = percent !== null && percent !== undefined ? ` (${percent}%)` : '';
            const detail = total
              ? `${formatBytes(loaded)} / ${formatBytes(total)}${pctSuffix}`
              : `${formatBytes(loaded)}${pctSuffix}`;
            this.setLoadingState({
              title: `Downloading ${ext}…`,
              detail,
              percent,
            });
            return;
          }
          const detail = chunks
            ? (total
              ? `Loaded ${formatBytes(loaded)} (${chunks} ${chunks === 1 ? 'slice' : 'slices'}) · ${formatBytes(total)} total`
              : `Loaded ${formatBytes(loaded)} (${chunks} ${chunks === 1 ? 'slice' : 'slices'})`)
            : (total ? `${formatBytes(loaded)} / ${formatBytes(total)}` : formatBytes(loaded));
          this.setLoadingState({
            title: stage === 'index' ? `Reading ${ext} index…` : `Loading ${ext}…`,
            detail,
            percent,
          });
        },
        onToast: (msg) => {
          if (sessionId === this.activeSessionId) this.showToast(msg);
        },
      };

      try {
        if (readableExt === 'PDF' || readableExt === 'GDOC' || readableExt === 'GSLIDES') {
          this.currentSession = new PdfSession({
            ...commonArgs,
            onReady: (caps) => {
              if (sessionId !== this.activeSessionId) return;
              this.hideLoadingState();
              this.configureControls(caps);
              if (this.dom.pageRange) {
                this.dom.pageRange.min = '1';
                this.dom.pageRange.max = String(caps.numPages);
                this.dom.pageRange.value = String(caps.currentPage);
              }
            },
            onPageChange: (page, total) => {
              if (sessionId !== this.activeSessionId) return;
              if (this.dom.pageLabel) this.dom.pageLabel.textContent = `Page ${page} / ${total}`;
              if (this.dom.pageRange) this.dom.pageRange.value = String(page);
              if (this.dom.pageInput) this.dom.pageInput.value = String(page);
              FocitStorage.ProgressStore.scheduleSave({
                resourceId: resource.id,
                fileId: resource.fileId,
                courseCode: resource.courseCode,
                title: resource.fileName || resource.courseTitle,
                fileExt: ext,
                unit: 'page',
                current: page,
                total,
              });
              this.syncCompletedToggleUI(page / Math.max(1, total) >= 0.95);
              this.onProgressUpdated();
            },
            onRecoverableError: (err, retryFn) => {
              if (sessionId !== this.activeSessionId) return;
              const isOffline = typeof navigator !== 'undefined' && navigator.onLine === false;
              this.showInteractiveToast({
                message: isOffline
                  ? 'You are offline — page paused'
                  : 'Slow connection — page chunk timed out',
                actionLabel: 'Retry',
                onAction: () => {
                  this.showToast('Retrying page…');
                  retryFn();
                },
                dismissible: true,
                durationMs: 0,
              });
            },
            onError: (err) => {
              if (sessionId !== this.activeSessionId) return;
              this.teardownSession();
              this.configureControls({});
              this.renderErrorState(err);
            },
          });
        } else if (ext === 'DOCX') {
          this.currentSession = new DocxSession({
            ...commonArgs,
            onReady: (caps) => {
              if (sessionId !== this.activeSessionId) return;
              this.hideLoadingState();
              this.configureControls(caps);
            },
            onScrollProgress: (pct) => {
              if (sessionId !== this.activeSessionId) return;
              FocitStorage.ProgressStore.scheduleSave({
                resourceId: resource.id,
                fileId: resource.fileId,
                courseCode: resource.courseCode,
                title: resource.fileName || resource.courseTitle,
                fileExt: ext,
                unit: 'percent',
                current: pct,
                total: 100,
                percent: pct,
              });
              this.syncCompletedToggleUI(pct >= 95);
              this.onProgressUpdated();
            },
          });
        } else if (ext === 'TXT' || ext === 'MD' || ext === 'CSV') {
          this.currentSession = new TextSession({
            ...commonArgs,
            onReady: (caps) => {
              if (sessionId !== this.activeSessionId) return;
              this.hideLoadingState();
              this.configureControls(caps);
            },
            onScrollProgress: (pct) => {
              if (sessionId !== this.activeSessionId) return;
              FocitStorage.ProgressStore.scheduleSave({
                resourceId: resource.id,
                fileId: resource.fileId,
                courseCode: resource.courseCode,
                title: resource.fileName || resource.courseTitle,
                fileExt: ext,
                unit: 'percent',
                current: pct,
                total: 100,
                percent: pct,
              });
              this.syncCompletedToggleUI(pct >= 95);
              this.onProgressUpdated();
            },
          });
        } else {
          this.currentSession = new SlideCardSession({
            resource,
            viewportEl: this.dom.viewport,
            savedProgress,
            onReady: (caps) => {
              if (sessionId !== this.activeSessionId) return;
              this.hideLoadingState();
              this.configureControls(caps);
            },
            onToggleDone: (done) => {
              FocitStorage.ProgressStore.markCompleted(resource.id, done, {
                fileId: resource.fileId,
                courseCode: resource.courseCode,
                title: resource.fileName || resource.courseTitle,
                fileExt: ext,
              });
              this.syncCompletedToggleUI(done);
              this.onProgressUpdated();
            },
            onDownload: (res, btn) => {
              this.triggerDownload(res, btn);
            },
          });
        }

        await this.currentSession.start();
      } catch (err) {
        if (sessionId !== this.activeSessionId || err?.name === 'AbortError') return;
        this.teardownSession();
        this.configureControls({});
        this.renderErrorState(err);
      }
    }

    syncCompletedToggleUI(completed) {
      if (!this.dom.btnMarkDone) return;
      this.dom.btnMarkDone.classList.toggle('is-done', Boolean(completed));
      this.dom.btnMarkDone.setAttribute('aria-pressed', completed ? 'true' : 'false');
    }

    toggleMarkCompleted() {
      const res = this.currentResource;
      if (!res) return;
      const nextDone = !this.dom.btnMarkDone?.classList.contains('is-done');
      FocitStorage.ProgressStore.markCompleted(res.id, nextDone, {
        fileId: res.fileId,
        courseCode: res.courseCode,
        title: res.fileName || res.courseTitle,
        fileExt: res.fileExt,
      });
      this.syncCompletedToggleUI(nextDone);
      this.showToast(nextDone ? 'Marked as completed' : 'Marked as in progress');
      this.onProgressUpdated();
    }

    setTheme(theme) {
      const prefs = FocitStorage.ReaderPrefsStore.update({ theme });
      if (this.dom.dialog) this.dom.dialog.dataset.readerTheme = prefs.theme;
      if (this.dom.viewport) this.dom.viewport.dataset.readerTheme = prefs.theme;
      if (this.currentSession?.applyTheme) this.currentSession.applyTheme(prefs.theme);
      if (this.currentSession?.setPrefs) this.currentSession.setPrefs(prefs);
    }

    adjustFontSize(delta) {
      const curr = FocitStorage.ReaderPrefsStore.get();
      const prefs = FocitStorage.ReaderPrefsStore.update({ fontSize: curr.fontSize + delta });
      if (this.currentSession?.setPrefs) this.currentSession.setPrefs(prefs);
    }

    toggleFontFamily() {
      const curr = FocitStorage.ReaderPrefsStore.get();
      const next = curr.fontFamily === 'sans' ? 'serif' : 'sans';
      const prefs = FocitStorage.ReaderPrefsStore.update({ fontFamily: next });
      if (this.currentSession?.setPrefs) this.currentSession.setPrefs(prefs);
      return prefs.fontFamily;
    }

    cycleLineHeight() {
      const steps = [1.5, 1.7, 1.9];
      const curr = FocitStorage.ReaderPrefsStore.get().lineHeight || 1.7;
      const idx = steps.findIndex((v) => Math.abs(v - curr) < 0.05);
      const next = steps[(idx + 1) % steps.length];
      const prefs = FocitStorage.ReaderPrefsStore.update({ lineHeight: next });
      if (this.currentSession?.setPrefs) this.currentSession.setPrefs(prefs);
      return prefs.lineHeight;
    }

    setZoom(zoomMode) {
      const prefs = FocitStorage.ReaderPrefsStore.update({ zoomMode });
      if (this.currentSession?.setZoom) this.currentSession.setZoom(prefs.zoomMode);
      return prefs.zoomMode;
    }

    stepZoom(delta) {
      const steps = [0.75, 0.9, 1.0, 1.15, 1.25, 1.5, 1.75, 2.0];
      const curr = FocitStorage.ReaderPrefsStore.get().zoomMode;
      const numeric = typeof curr === 'number' ? curr : 1.0;
      let nextIdx = 2;
      if (delta > 0) {
        nextIdx = steps.findIndex((s) => s > numeric + 0.01);
        if (nextIdx === -1) nextIdx = steps.length - 1;
      } else {
        for (let i = steps.length - 1; i >= 0; i -= 1) {
          if (steps[i] < numeric - 0.01) {
            nextIdx = i;
            break;
          }
          if (i === 0) nextIdx = 0;
        }
      }
      return this.setZoom(steps[nextIdx]);
    }

    toggleFocusMode(forceState = null) {
      const next = forceState === null ? !this.focusMode : Boolean(forceState);
      this.focusMode = next;
      if (this.dom.dialog) {
        this.dom.dialog.classList.toggle('is-focus-mode', next);
      }
      if (this.dom.btnFocus) {
        this.dom.btnFocus.classList.toggle('is-active', next);
        this.dom.btnFocus.setAttribute('aria-pressed', next ? 'true' : 'false');
      }
      if (this.dom.exitFocusBtn) {
        this.dom.exitFocusBtn.classList.toggle('hidden', !next);
      }
      if (next && this.dom.displayBar) {
        this.dom.displayBar.classList.add('hidden');
        this.dom.btnDisplay?.setAttribute('aria-expanded', 'false');
      }
      if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(() => this.currentSession?.handleViewportResize?.());
      }
      return this.focusMode;
    }

    openFindBar() {
      if (!this.capabilities?.supportsSearch || !this.dom.findBar) return;
      if (this.focusMode) {
        this.toggleFocusMode(false);
      }
      this.dom.findBar.classList.remove('hidden');
      this.dom.btnSearch?.classList.add('is-active');
      this.dom.btnSearch?.setAttribute('aria-expanded', 'true');
      this.syncFindBarUI();
      this.dom.findInput?.focus?.();
      this.dom.findInput?.select?.();
    }

    closeFindBar({ clear = true, restoreFocus = true } = {}) {
      if (this.dom.findBar) {
        this.dom.findBar.classList.add('hidden');
      }
      this.dom.btnSearch?.classList.remove('is-active');
      this.dom.btnSearch?.setAttribute('aria-expanded', 'false');
      if (clear) {
        this.clearSearch();
        if (this.dom.findInput) {
          this.dom.findInput.value = '';
        }
      }
      if (restoreFocus && this.dom.btnSearch && !this.dom.btnSearch.classList.contains('hidden')) {
        this.dom.btnSearch.focus?.();
      }
    }

    clearSearch() {
      this.pdfSearchEngine?.cancel?.();
      if (this.currentSession instanceof PdfSession) {
        this.currentSession.setSearchHighlight({ query: '', pageNum: 0, occurrenceInPage: -1 });
      }
      if (this.domSearchEngine && this.currentSession?.getSearchRoot) {
        const root = this.currentSession.getSearchRoot();
        if (root) this.domSearchEngine.clear(root);
      }
      this.searchState = this.createEmptySearchState();
      this.syncFindBarUI();
    }

    teardownSearch() {
      this.pdfSearchEngine?.destroy?.();
      this.pdfSearchEngine = null;
      if (this.domSearchEngine && this.currentSession?.getSearchRoot) {
        const root = this.currentSession.getSearchRoot();
        if (root) this.domSearchEngine.clear(root);
      }
      this.domSearchEngine = null;
      this.searchState = this.createEmptySearchState();
      this.syncFindBarUI();
    }

    cancelSearch() {
      this.pdfSearchEngine?.cancel?.();
      if (this.searchState.status === 'scanning') {
        this.searchState = { ...this.searchState, status: 'done' };
        this.syncFindBarUI();
      }
    }

    runSearch(rawQuery, { fullScan = false } = {}) {
      const query = FocitReaderSearch?.normalizeQuery
        ? FocitReaderSearch.normalizeQuery(rawQuery)
        : String(rawQuery || '').trim();

      if (!query) {
        this.clearSearch();
        return;
      }

      if (this.currentSession instanceof PdfSession && this.currentSession.pdfDoc && FocitReaderSearch?.PdfSearchEngine) {
        if (!this.pdfSearchEngine || this.pdfSearchEngine.pdfDoc !== this.currentSession.pdfDoc) {
          this.pdfSearchEngine?.destroy?.();
          this.pdfSearchEngine = new FocitReaderSearch.PdfSearchEngine({
            pdfDoc: this.currentSession.pdfDoc,
            numPages: this.currentSession.numPages,
            isOfflineCached: Boolean(this.currentOfflineCached || this.currentSession.isFullBufferLoaded),
            getCurrentPage: () => this.currentSession?.currentPage || 1,
            isPriorityBusy: () => Boolean(this.currentSession?.isRenderingVisiblePage?.()),
            onUpdate: (scanState) => {
              const prevActiveMatch = this.searchState.matches?.[this.searchState.activeIndex];
              let nextActiveIndex = -1;
              if (scanState.matches.length > 0) {
                if (prevActiveMatch) {
                  nextActiveIndex = scanState.matches.findIndex((m) => m.key === prevActiveMatch.key);
                }
                if (nextActiveIndex === -1) {
                  nextActiveIndex = 0;
                }
              }

              const shouldAutoJump = this.searchState.activeIndex === -1 && nextActiveIndex === 0;
              this.searchState = {
                ...scanState,
                activeIndex: nextActiveIndex,
              };

              if (shouldAutoJump && nextActiveIndex >= 0) {
                this.goToMatch(0);
              } else if (nextActiveIndex >= 0 && scanState.matches[nextActiveIndex]) {
                const activeMatch = scanState.matches[nextActiveIndex];
                this.currentSession?.setSearchHighlight?.({
                  query: scanState.query,
                  pageNum: activeMatch.pageNum,
                  occurrenceInPage: activeMatch.occurrenceInPage,
                });
              } else {
                this.currentSession?.setSearchHighlight?.({
                  query: scanState.query,
                  pageNum: 0,
                  occurrenceInPage: -1,
                });
              }
              this.syncFindBarUI();
            },
          });
        }
        this.searchState = { ...this.createEmptySearchState(), query, status: 'scanning', activeIndex: -1 };
        this.pdfSearchEngine.search(query, { fullScan });
        return;
      }

      if (this.currentSession?.getSearchRoot && FocitReaderSearch?.DomTextSearchEngine) {
        const rootEl = this.currentSession.getSearchRoot();
        if (!rootEl) return;
        if (!this.domSearchEngine) {
          this.domSearchEngine = new FocitReaderSearch.DomTextSearchEngine();
        }
        const res = this.domSearchEngine.search(rootEl, query);
        this.searchState = {
          ...this.createEmptySearchState(),
          status: 'done',
          query: res.query,
          matches: this.domSearchEngine.matches,
          activeIndex: res.activeIndex,
        };
        this.syncFindBarUI();
      }
    }

    goToMatch(index) {
      const total = this.searchState.matches?.length || 0;
      if (total === 0) return;
      const wrapped = ((index % total) + total) % total;
      this.searchState.activeIndex = wrapped;

      if (this.currentSession instanceof PdfSession) {
        const match = this.searchState.matches[wrapped];
        if (!match) return;
        if (this.currentSession.currentPage !== match.pageNum) {
          this.currentSession.jumpToPage(match.pageNum);
        }
        this.currentSession.setSearchHighlight({
          query: this.searchState.query,
          pageNum: match.pageNum,
          occurrenceInPage: match.occurrenceInPage,
        });
      } else if (this.domSearchEngine) {
        this.domSearchEngine.focusMatch(wrapped);
      }
      this.syncFindBarUI();
    }

    nextMatch() {
      const total = this.searchState.matches?.length || 0;
      if (total === 0) return;
      const next = this.searchState.activeIndex < 0 ? 0 : this.searchState.activeIndex + 1;
      this.goToMatch(next);
    }

    prevMatch() {
      const total = this.searchState.matches?.length || 0;
      if (total === 0) return;
      const prev = this.searchState.activeIndex < 0 ? total - 1 : this.searchState.activeIndex - 1;
      this.goToMatch(prev);
    }

    syncFindBarUI() {
      const st = this.searchState || this.createEmptySearchState();
      const total = st.matches?.length || 0;
      const hasQuery = Boolean(st.query);

      if (this.dom.findStatus) {
        let label = '';
        if (hasQuery) {
          if (st.status === 'scanning') {
            const scopeNote = st.isPartialScope ? ' (nearby)' : '';
            label = total > 0
              ? `${st.activeIndex + 1} / ${total} · p.${st.scannedCount}/${st.totalToScan}${scopeNote}`
              : `Scanning ${st.scannedCount}/${st.totalToScan}${scopeNote}…`;
          } else if (st.status === 'no-text-layer') {
            label = 'No searchable text (scanned PDF)';
          } else if (st.status === 'error') {
            label = total > 0 ? `${st.activeIndex + 1} / ${total} (partial)` : 'Scan interrupted';
          } else if (total === 0) {
            label = st.isPartialScope ? '0 nearby matches' : 'No matches';
          } else {
            const activeMatch = st.matches[st.activeIndex];
            const pageTag = activeMatch?.pageNum ? ` · Pg ${activeMatch.pageNum}` : '';
            label = `${st.activeIndex + 1} / ${total}${pageTag}`;
          }
        }
        this.dom.findStatus.textContent = label;
      }

      if (this.dom.findPrevBtn) this.dom.findPrevBtn.disabled = total === 0;
      if (this.dom.findNextBtn) this.dom.findNextBtn.disabled = total === 0;
      if (this.dom.findCancelBtn) {
        this.dom.findCancelBtn.classList.toggle('hidden', st.status !== 'scanning');
      }
      if (this.dom.findScanFullBtn) {
        const showFullBtn = Boolean(
          hasQuery &&
          st.canScanFull &&
          st.status !== 'scanning' &&
          st.status !== 'no-text-layer'
        );
        this.dom.findScanFullBtn.classList.toggle('hidden', !showFullBtn);
      }
    }

    jumpToPage(pageNum) {
      if (this.currentSession?.jumpToPage) {
        this.currentSession.jumpToPage(pageNum);
      }
    }

    syncFullscreenUI() {
      const active =
        typeof document !== 'undefined' &&
        Boolean(this.dom.dialog) &&
        document.fullscreenElement === this.dom.dialog;
      this.isFullscreen = active;
      if (this.dom.btnFullscreen) {
        this.dom.btnFullscreen.classList.toggle('is-active', active);
        this.dom.btnFullscreen.setAttribute('aria-pressed', active ? 'true' : 'false');
      }
      if (this.dom.fullscreenLabel) {
        this.dom.fullscreenLabel.textContent = active ? 'Exit Full Screen' : 'Full Screen';
      }
      this.currentSession?.handleViewportResize?.();
    }

    async toggleFullscreen() {
      const dialog = this.dom.dialog;
      if (!dialog || typeof document === 'undefined') return;
      try {
        if (document.fullscreenElement === dialog) {
          await document.exitFullscreen?.();
        } else if (typeof dialog.requestFullscreen === 'function') {
          await dialog.requestFullscreen();
        } else {
          this.dom.dialog.classList.toggle('is-windowed');
          this.currentSession?.handleViewportResize?.();
        }
      } catch (_) {
        this.dom.dialog.classList.toggle('is-windowed');
        this.currentSession?.handleViewportResize?.();
      }
      this.syncFullscreenUI();
    }

    teardownSession() {
      this.teardownSearch();
      if (this.activeController) {
        this.activeController.abort();
        this.activeController = null;
      }
      if (this.offlineController) {
        this.offlineController.abort();
        this.offlineController = null;
      }
      if (this.currentSession) {
        this.currentSession.destroy();
        this.currentSession = null;
      }
      this.currentOfflineCached = false;
      this.hideLoadingState();
    }

    close({ fromPopstate = false } = {}) {
      FocitStorage.ProgressStore.flushPending();
      this.activeSessionId += 1;
      this.toggleFocusMode(false);
      this.closeFindBar({ clear: true, restoreFocus: false });
      this.teardownSession();
      this.configureControls({});

      if (typeof document !== 'undefined' && document.fullscreenElement === this.dom.dialog) {
        document.exitFullscreen?.().catch?.(() => { });
      }
      this.dom.dialog?.classList?.remove('is-windowed');
      this.syncFullscreenUI();

      if (this.dom.dialog?.open) {
        this.dom.dialog.close();
      }
      if (typeof document !== 'undefined') {
        if (!document.querySelector('dialog[open]')) {
          document.documentElement?.classList?.remove('dialog-open-lock');
        }
        if (document.body) {
          document.body.style.overflow = '';
        }
      }

      if (!fromPopstate && typeof history !== 'undefined') {
        if (history.state?.readerOpened) {
          history.back();
        } else {
          this.onCloseSyncUrl();
        }
      }

      this.onProgressUpdated();
      if (this.lastTrigger && typeof this.lastTrigger.focus === 'function') {
        this.lastTrigger.focus();
      }
    }
  }

  return {
    CHUNK_SIZE,
    FULL_PDF_FAST_OPEN_BYTES,
    MAX_DOCX_BYTES,
    MAX_TEXT_BYTES,
    VENDOR_PATHS,
    DOC_SANITIZE_CONFIG,
    getSafeDownloadUrl,
    getSafeDriveViewUrl,
    getSafePreviewUrl,
    getReadableResource,
    hardenDocxArticleDom,
    invalidateVendorScript,
    loadVendorScript,
    AlignedBucketFetcher,
    createAlignedChunkRangeTransport,
    evictRenderedPage,
    sanitizeDocxHtml,
    parseProxyError,
    PdfSession,
    DocxSession,
    TextSession,
    SlideCardSession,
    DocumentReaderController,
    ReaderHttpError,
  };
});
