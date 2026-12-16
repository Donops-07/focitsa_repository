/* ═══════════════════════════════════════════════════════════════════════════
   FOCITSA Knowledge Base — Client Application Logic
   Zero-trust client: strict escaping, URL state sync, monotonic search IDs,
   mobile-first course grouping, in-place progress patching, and reader wiring.
   ═══════════════════════════════════════════════════════════════════════════ */

'use strict';

// ── Constants ─────────────────────────────────────────────────────────────────

const PREF_KEY = 'focit_prefs_v2';
const PAGE_SIZE = 100;
const SAFE_DRIVE_ID_RE = /^[a-zA-Z0-9_-]+$/;
const SAFE_DRIVE_URL_RE = /^https:\/\/(drive|docs)\.google\.com\//;
const SHARED_COURSE_PREFIXES = new Set(['GST', 'MTH', 'ESI', 'STA', 'ENT', 'GNS']);

const TYPE_CLASS = {
  'Past Question': 'past-question',
  'Lecture Notes': 'lecture-notes',
  'Tutorial': 'tutorial',
  'Syllabus': 'syllabus',
  'Textbook': 'textbook',
  'Resource': 'resource',
};

const TYPE_SORT_ORDER = {
  'Past Question': 1,
  'Lecture Notes': 2,
  'Syllabus': 3,
  'Tutorial': 4,
  'Textbook': 5,
  'Resource': 6,
};

const COURSE_CATEGORY_SECTIONS = [
  { id: 'questions', label: 'Past & Practice Questions', badgeClass: 'is-questions', types: new Set(['Past Question', 'Practical', 'Practice']) },
  { id: 'materials', label: 'Course Materials & Notes', badgeClass: 'is-materials', types: new Set(['Lecture Notes', 'Tutorial', 'Syllabus']) },
  { id: 'textbooks', label: 'Textbooks', badgeClass: 'is-textbooks', types: new Set(['Textbook']) },
  { id: 'other', label: 'Other Resources', badgeClass: 'is-other', types: null },
];

const EXT_CLASS = {
  PDF: 'ext-pdf',
  DOCX: 'ext-docx',
  DOC: 'ext-doc',
  GDOC: 'ext-gdoc',
  PPTX: 'ext-pptx',
  PPT: 'ext-ppt',
  GSLIDES: 'ext-gslides',
  XLSX: 'ext-xlsx',
  XLS: 'ext-xls',
  GSHEET: 'ext-gsheet',
  TXT: 'ext-txt',
  MD: 'ext-md',
  ZIP: 'ext-zip',
};

// ── Application State ─────────────────────────────────────────────────────────

const state = {
  allResources: [],
  resourceById: new Map(),
  searchResults: null,
  filters: {
    dept: '',
    level: '',
    sem: '',
    type: '',
    year: '',
    offlineOnly: false,
  },
  query: '',
  pendingDocId: '',
  usingSavedPrefs: false,
  visibleLimit: PAGE_SIZE,
  indexReady: false,
  workerReady: false,
  hasError: false,
  latestSearchRequestId: 0,
  offlineFileIds: new Set(),
  openCourseKeys: new Set(),
  closedCourseKeys: new Set(),
  courseCategoryTab: new Map(),
  renderedGroupItems: new Map(),
  appToastTimer: null,
  activeAppToastBlobUrl: null,
  downloadMenuResource: null,
  downloadMenuTrigger: null,
  activeFacetKey: '',
  facetTriggerBtn: null,
};

// ── DOM References ────────────────────────────────────────────────────────────

const dom = {
  headerTotalBadge: document.getElementById('header-total-badge'),
  btnCopyLink: document.getElementById('btn-copy-link'),
  copyLinkLabel: document.getElementById('copy-link-label'),

  offlineBanner: document.getElementById('offline-banner'),
  btnBannerOfflineOnly: document.getElementById('btn-banner-offline-only'),

  continueSection: document.getElementById('continue-reading-section'),
  continueList: document.getElementById('continue-reading-list'),

  searchInput: document.getElementById('search-input'),
  searchKbd: document.getElementById('search-kbd'),
  searchClear: document.getElementById('search-clear'),

  mobileChipBar: document.getElementById('mobile-chip-bar'),
  mobileFacetSlotDept: document.getElementById('mobile-facet-slot-dept'),
  mobileFacetSlotType: document.getElementById('mobile-facet-slot-type'),
  mobileFacetSlotLevel: document.getElementById('mobile-facet-slot-level'),
  btnOpenFilterSheet: document.getElementById('btn-open-filter-sheet'),
  mobileFilterBadge: document.getElementById('mobile-filter-badge'),
  chipOfflineOnly: document.getElementById('chip-offline-only'),
  activeFiltersBar: document.getElementById('active-filters-bar'),
  searchScopeBanner: document.getElementById('search-scope-banner'),

  filterBar: document.querySelector('.filter-bar'),
  filterDept: document.getElementById('filter-dept'),
  filterLevel: document.getElementById('filter-level'),
  filterSem: document.getElementById('filter-sem'),
  filterType: document.getElementById('filter-type'),
  filterYear: document.getElementById('filter-year'),
  btnFilterOffline: document.getElementById('btn-filter-offline'),
  btnResetFilters: document.getElementById('btn-reset-filters'),

  filterSheet: document.getElementById('mobile-filter-sheet'),
  btnSheetClose: document.getElementById('btn-sheet-close'),
  sheetDept: document.getElementById('sheet-dept'),
  sheetLevel: document.getElementById('sheet-level'),
  sheetSem: document.getElementById('sheet-sem'),
  sheetType: document.getElementById('sheet-type'),
  sheetYear: document.getElementById('sheet-year'),
  btnSheetReset: document.getElementById('btn-sheet-reset'),
  btnSheetApply: document.getElementById('btn-sheet-apply'),

  facetSheet: document.getElementById('mobile-facet-sheet'),
  facetSheetTitle: document.getElementById('facet-sheet-title'),
  facetSheetOptions: document.getElementById('facet-sheet-options'),
  btnFacetSheetClose: document.getElementById('btn-facet-sheet-close'),

  statusDot: document.getElementById('status-dot'),
  statusText: document.getElementById('status-text'),
  savedPrefsNotice: document.getElementById('saved-prefs-notice'),
  resultCount: document.getElementById('result-count'),

  resultsGrid: document.getElementById('results-grid'),
  paginationBar: document.getElementById('pagination-bar'),
  btnLoadMore: document.getElementById('btn-load-more'),
  appToast: document.getElementById('app-toast'),

  readerDialog: document.getElementById('reader-dialog'),
  readerClose: document.getElementById('reader-close'),
  readerCourseCode: document.getElementById('reader-course-code'),
  readerFileExt: document.getElementById('reader-file-ext'),
  readerTitle: document.getElementById('reader-title'),
  readerBtnSearch: document.getElementById('reader-btn-search'),
  readerBtnOffline: document.getElementById('reader-btn-offline'),
  readerOfflineLabel: document.getElementById('reader-offline-label'),
  readerBtnDone: document.getElementById('reader-btn-done'),
  readerBtnDisplay: document.getElementById('reader-btn-display'),
  readerBtnFocus: document.getElementById('reader-btn-focus'),
  readerBtnFullscreen: document.getElementById('reader-btn-fullscreen'),
  readerFullscreenLabel: document.getElementById('reader-fullscreen-label'),
  readerBtnDownload: document.getElementById('reader-btn-download'),
  readerFindBar: document.getElementById('reader-find-bar'),
  readerFindInput: document.getElementById('reader-find-input'),
  readerFindStatus: document.getElementById('reader-find-status'),
  readerFindPrev: document.getElementById('reader-find-prev'),
  readerFindNext: document.getElementById('reader-find-next'),
  readerFindScanFull: document.getElementById('reader-find-scan-full'),
  readerFindCancel: document.getElementById('reader-find-cancel'),
  readerFindClose: document.getElementById('reader-find-close'),
  readerDisplayBar: document.getElementById('reader-display-bar'),
  readerTypoControls: document.getElementById('reader-typo-controls'),
  readerFontDec: document.getElementById('reader-font-dec'),
  readerFontInc: document.getElementById('reader-font-inc'),
  readerFontFamily: document.getElementById('reader-font-family'),
  readerLineHeight: document.getElementById('reader-line-height'),
  readerZoomControls: document.getElementById('reader-zoom-controls'),
  readerZoomOut: document.getElementById('reader-zoom-out'),
  readerZoomIn: document.getElementById('reader-zoom-in'),
  readerZoomLabel: document.getElementById('reader-zoom-label'),
  readerViewport: document.getElementById('reader-viewport'),
  readerExitFocus: document.getElementById('reader-exit-focus'),
  readerLoading: document.getElementById('reader-loading'),
  readerLoadingTitle: document.getElementById('reader-loading-title'),
  readerLoadingDetail: document.getElementById('reader-loading-detail'),
  readerLoadingBar: document.getElementById('reader-loading-bar'),
  readerLoadingEscape: document.getElementById('reader-loading-escape'),
  readerLoadingDriveLink: document.getElementById('reader-loading-drive-link'),
  readerLoadingCancel: document.getElementById('reader-loading-cancel'),
  readerToast: document.getElementById('reader-toast'),
  readerScrubberBar: document.getElementById('reader-scrubber-bar'),
  readerPagePrev: document.getElementById('reader-page-prev'),
  readerPageRange: document.getElementById('reader-page-range'),
  readerPageLabel: document.getElementById('reader-page-label'),
  readerPageInput: document.getElementById('reader-page-input'),
  readerPageNext: document.getElementById('reader-page-next'),

  downloadMenuDialog: document.getElementById('download-menu-dialog'),
  downloadMenuTitle: document.getElementById('download-menu-title'),
  downloadMenuMeta: document.getElementById('download-menu-meta'),
  btnDownloadMenuClose: document.getElementById('btn-download-menu-close'),
  btnMenuDownloadLocal: document.getElementById('btn-menu-download-local'),
  downloadMenuLocalSub: document.getElementById('download-menu-local-sub'),
  linkMenuOpenDrive: document.getElementById('link-menu-open-drive'),
  downloadMenuDriveSub: document.getElementById('download-menu-drive-sub'),
  downloadMenuNote: document.getElementById('download-menu-note'),
};

// ── Security & Formatting Helpers ─────────────────────────────────────────────

function escHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

function isValidFileId(fileId) {
  return typeof fileId === 'string' && SAFE_DRIVE_ID_RE.test(fileId);
}

function getSafeDriveUrls(resource) {
  const idValid = isValidFileId(resource?.fileId);
  if (!idValid) {
    return { valid: false, previewUrl: '#', downloadUrl: '#', driveViewUrl: '#' };
  }

  const fallbackPreview = `https://drive.google.com/file/d/${resource.fileId}/preview`;
  const fallbackDownload = `https://drive.google.com/uc?export=download&id=${resource.fileId}`;
  const fallbackView = `https://drive.google.com/file/d/${resource.fileId}/view`;

  const previewUrl = SAFE_DRIVE_URL_RE.test(resource.previewUrl || '') ? resource.previewUrl : fallbackPreview;
  const downloadUrl = SAFE_DRIVE_URL_RE.test(resource.downloadUrl || '') ? resource.downloadUrl : fallbackDownload;
  const driveViewUrl = SAFE_DRIVE_URL_RE.test(resource.driveViewUrl || '') ? resource.driveViewUrl : fallbackView;

  return { valid: true, previewUrl, downloadUrl, driveViewUrl };
}

function formatBytes(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) return null;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10240 ? 1 : 0)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

function cleanDisplayFileName(fileName, fallbackTitle) {
  const raw = String(fileName || fallbackTitle || 'Untitled File').trim();
  return raw.replace(/[_]+/g, ' ').replace(/\s+/g, ' ');
}

function debounce(fn, ms) {
  let timer;
  return (...args) => {
    clearTimeout(timer);
    timer = setTimeout(() => fn(...args), ms);
  };
}

function revokeAppToastBlob() {
  if (state.activeAppToastBlobUrl) {
    window.FocitStorage?.DownloadManager?.revokeBlobUrl?.(state.activeAppToastBlobUrl);
    state.activeAppToastBlobUrl = null;
  }
}

function showAppInteractiveToast({
  message = '',
  actionLabel = '',
  actionHref = '',
  actionDownload = '',
  actionTarget = '',
  onAction = null,
  dismissible = false,
  durationMs = 3200,
} = {}) {
  if (!dom.appToast) return;
  clearTimeout(state.appToastTimer);
  if (state.activeAppToastBlobUrl && state.activeAppToastBlobUrl !== actionHref) {
    revokeAppToastBlob();
  }
  state.activeAppToastBlobUrl = actionHref && String(actionHref).startsWith('blob:') ? actionHref : null;
  dom.appToast.innerHTML = '';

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
        clearTimeout(state.appToastTimer);
        revokeAppToastBlob();
        dom.appToast?.classList.add('hidden');
      });
      actions.appendChild(dismissBtn);
    }

    inner.appendChild(actions);
  }

  dom.appToast.appendChild(inner);
  dom.appToast.classList.remove('hidden');

  if (durationMs > 0) {
    state.appToastTimer = setTimeout(() => {
      dom.appToast?.classList.add('hidden');
    }, durationMs);
  }
}

function showAppToast(message) {
  showAppInteractiveToast({ message, durationMs: 3200 });
}

function presentDownloadToast(toastOpts) {
  if (readerController.isOpen()) {
    readerController.showInteractiveToast(toastOpts);
  } else {
    showAppInteractiveToast(toastOpts);
  }
}

function handleResourceDownload(resource) {
  if (!resource || !isValidFileId(resource.fileId)) return;
  const DownloadManager = window.FocitStorage?.DownloadManager;
  if (!DownloadManager) return;

  if (DownloadManager.isDownloading(resource.fileId)) {
    presentDownloadToast({ message: 'Download already in progress…', durationMs: 2200 });
    return;
  }

  const urls = getSafeDriveUrls(resource);
  const versionTag = window.FocitStorage.computeVersionTag(resource);
  const safeName = window.FocitStorage.sanitizeFileName(
    resource.fileName || resource.courseTitle || resource.fileId,
    resource.fileExt || 'PDF'
  );

  DownloadManager.startDownload({
    resource,
    versionTag,
    onStateChange: () => {
      patchProgressAndOfflineUI();
    },
    onProgress: ({ percent }) => {
      const pctLabel = percent !== null && Number.isFinite(percent) ? ` ${percent}%` : '';
      presentDownloadToast({
        message: `Downloading ${safeName}…${pctLabel}`,
        actionLabel: 'Cancel',
        onAction: () => DownloadManager.cancelDownload(resource.fileId),
        durationMs: 0,
      });
    },
    onComplete: (result) => {
      if (result.mode === 'native') {
        presentDownloadToast({
          message: `Starting download: ${result.fileName}`,
          durationMs: 3200,
        });
        return;
      }
      presentDownloadToast({
        message: `Ready: ${result.fileName}`,
        actionLabel: 'Save File',
        actionHref: result.blobUrl,
        actionDownload: result.fileName,
        dismissible: true,
        durationMs: result.revokeAfterMs || 60000,
      });
    },
    onError: (err, info) => {
      if (info?.status === 'cancelled') {
        presentDownloadToast({ message: 'Download cancelled', durationMs: 2500 });
      } else {
        presentDownloadToast({
          message: `Download failed: ${err?.message || 'Check connection'}`,
          actionLabel: urls.valid ? 'Open in Drive' : '',
          actionHref: urls.valid ? urls.driveViewUrl : '',
          actionTarget: '_blank',
          dismissible: true,
          durationMs: 6000,
        });
      }
    },
  }).then((result) => {
    if (result?.status === 'too_large') {
      presentDownloadToast({
        message: `${safeName} exceeds the 50 MB browser limit.`,
        actionLabel: urls.valid ? 'Open in Drive' : '',
        actionHref: urls.valid ? urls.driveViewUrl : '',
        actionTarget: '_blank',
        dismissible: true,
        durationMs: 6000,
      });
    } else if (result?.status === 'busy_other_large' && !DownloadManager.getActiveLargeDownloadFileId()) {
      presentDownloadToast({
        message: 'Another large download is already in progress.',
        durationMs: 2800,
      });
    }
  }).catch(() => { });
}

function openDownloadMenu(resource, triggerBtn = null) {
  if (!resource || !dom.downloadMenuDialog) {
    handleResourceDownload(resource);
    return;
  }

  const DownloadManager = window.FocitStorage?.DownloadManager;
  const urls = getSafeDriveUrls(resource);
  const displayName = cleanDisplayFileName(resource.fileName, resource.courseTitle || resource.courseCode);
  const ext = String(resource.fileExt || 'FILE').toUpperCase();
  const sizeStr = formatBytes(resource.fileSize);
  const fileSize = Number(resource.fileSize) || 0;

  state.downloadMenuResource = resource;
  state.downloadMenuTrigger = triggerBtn || null;

  if (dom.downloadMenuTitle) {
    dom.downloadMenuTitle.textContent = displayName;
    dom.downloadMenuTitle.title = resource.fileName || displayName;
  }
  if (dom.downloadMenuMeta) {
    dom.downloadMenuMeta.textContent = [ext, sizeStr].filter(Boolean).join(' · ');
  }

  const isCachedOffline = state.offlineFileIds.has(resource.fileId);
  const isThisDownloading = Boolean(DownloadManager?.isDownloading?.(resource.fileId));
  const activeLargeId = DownloadManager?.getActiveLargeDownloadFileId?.() || null;
  const isOtherLargeBusy = Boolean(
    activeLargeId &&
    activeLargeId !== resource.fileId &&
    DownloadManager?.isLargeChunkDownload?.(resource)
  );
  const canLocal = DownloadManager?.canAssembleInBrowser
    ? DownloadManager.canAssembleInBrowser(resource)
    : urls.valid;

  if (dom.btnMenuDownloadLocal && dom.downloadMenuLocalSub) {
    let disabled = false;
    let subtext = sizeStr ? `Save local copy (${sizeStr})` : 'Save local copy';

    if (!urls.valid) {
      disabled = true;
      subtext = 'File unavailable';
    } else if (isThisDownloading) {
      disabled = true;
      subtext = 'Downloading… (already in progress)';
    } else if (isCachedOffline) {
      subtext = 'Instant save from offline cache';
    } else if (!canLocal) {
      disabled = true;
      subtext = 'Exceeds 50 MB browser limit — open in Google Drive';
    } else if (isOtherLargeBusy) {
      disabled = true;
      subtext = 'Finish or cancel the active large download first';
    }

    dom.btnMenuDownloadLocal.disabled = disabled;
    dom.btnMenuDownloadLocal.setAttribute('aria-busy', isThisDownloading ? 'true' : 'false');
    dom.downloadMenuLocalSub.textContent = subtext;
  }

  if (dom.downloadMenuNote) {
    if (!canLocal && !isCachedOffline) {
      dom.downloadMenuNote.textContent = 'Files over 50 MB cannot be assembled in browser memory. Use Open in Google Drive to download directly.';
      dom.downloadMenuNote.classList.remove('hidden');
    } else if (fileSize > 10 * 1024 * 1024 && !isCachedOffline) {
      dom.downloadMenuNote.textContent = `Large file (${sizeStr}) — uses mobile data. Tap Download to Device to confirm, or Open in Google Drive.`;
      dom.downloadMenuNote.classList.remove('hidden');
    } else {
      dom.downloadMenuNote.textContent = '';
      dom.downloadMenuNote.classList.add('hidden');
    }
  }

  if (dom.linkMenuOpenDrive) {
    const driveValid = urls.valid && SAFE_DRIVE_URL_RE.test(urls.driveViewUrl);
    if (driveValid) {
      dom.linkMenuOpenDrive.href = urls.driveViewUrl;
      dom.linkMenuOpenDrive.classList.remove('hidden');
    } else {
      dom.linkMenuOpenDrive.href = '#';
      dom.linkMenuOpenDrive.classList.add('hidden');
    }
  }

  if (!dom.downloadMenuDialog.open) {
    dom.downloadMenuDialog.showModal();
  }
  syncDialogLockClass();
}

function closeDownloadMenu({ restoreFocus = true } = {}) {
  const trigger = state.downloadMenuTrigger;
  state.downloadMenuResource = null;
  state.downloadMenuTrigger = null;
  if (dom.downloadMenuDialog?.open) {
    dom.downloadMenuDialog.close();
  }
  syncDialogLockClass();
  if (restoreFocus && trigger && typeof trigger.focus === 'function') {
    trigger.focus();
  }
}

function syncDialogLockClass() {
  const anyOpen = Boolean(document.querySelector('dialog[open]'));
  document.documentElement.classList.toggle('dialog-open-lock', anyOpen);
  document.body.style.overflow = anyOpen ? 'hidden' : '';
}

// ── Reader Controller Initialization ──────────────────────────────────────────

const readerController = new window.FocitReader.DocumentReaderController({
  dom: {
    dialog: dom.readerDialog,
    btnClose: dom.readerClose,
    courseCode: dom.readerCourseCode,
    fileExt: dom.readerFileExt,
    title: dom.readerTitle,
    btnSaveOffline: dom.readerBtnOffline,
    saveOfflineLabel: dom.readerOfflineLabel,
    btnMarkDone: dom.readerBtnDone,
    btnSearch: dom.readerBtnSearch,
    btnDisplay: dom.readerBtnDisplay,
    btnFocus: dom.readerBtnFocus,
    exitFocusBtn: dom.readerExitFocus,
    displayBar: dom.readerDisplayBar,
    findBar: dom.readerFindBar,
    findInput: dom.readerFindInput,
    findStatus: dom.readerFindStatus,
    findPrevBtn: dom.readerFindPrev,
    findNextBtn: dom.readerFindNext,
    findScanFullBtn: dom.readerFindScanFull,
    findCancelBtn: dom.readerFindCancel,
    findCloseBtn: dom.readerFindClose,
    btnFullscreen: dom.readerBtnFullscreen,
    fullscreenLabel: dom.readerFullscreenLabel,
    btnDownload: dom.readerBtnDownload,
    typoControls: dom.readerTypoControls,
    zoomControls: dom.readerZoomControls,
    viewport: dom.readerViewport,
    loadingOverlay: dom.readerLoading,
    loadingTitle: dom.readerLoadingTitle,
    loadingDetail: dom.readerLoadingDetail,
    loadingBar: dom.readerLoadingBar,
    loadingEscape: dom.readerLoadingEscape,
    loadingDriveLink: dom.readerLoadingDriveLink,
    toast: dom.readerToast,
    scrubberBar: dom.readerScrubberBar,
    pageRange: dom.readerPageRange,
    pageLabel: dom.readerPageLabel,
    pageInput: dom.readerPageInput,
  },
  getVersionTag: () => window.FocitStorage.computeVersionTag(readerController.currentResource),
  onProgressUpdated: () => patchProgressAndOfflineUI(),
  onOfflineUpdated: async () => {
    state.offlineFileIds = await window.FocitStorage.OfflineBlobCache.listIds();
    patchProgressAndOfflineUI();
  },
  onCloseSyncUrl: () => clearDocFromUrl(),
  onDownloadRequested: (resource) => handleResourceDownload(resource),
});

// ── Web Worker & Resilient Loader ─────────────────────────────────────────────

let worker = null;

function terminateWorker() {
  if (worker) {
    try { worker.terminate(); } catch (_) { }
    worker = null;
  }
  state.workerReady = false;
}

function createWorker() {
  terminateWorker();

  try {
    worker = new Worker('assets/search.worker.js?v=2026.9');
  } catch (err) {
    console.error('[App] Failed to construct Worker:', err);
    loadManifestDirectly();
    return;
  }

  worker.onmessage = (e) => {
    const payload = e.data || {};

    if (payload.type === 'READY') {
      state.workerReady = true;
      handleIndexReady(Array.isArray(payload.resources) ? payload.resources : []);
      return;
    }

    if (payload.type === 'RESULTS') {
      if (payload.requestId !== state.latestSearchRequestId) {
        return;
      }
      state.searchResults = Array.isArray(payload.results) ? payload.results : [];
      state.visibleLimit = PAGE_SIZE;
      renderResults();
      return;
    }

    if (payload.type === 'ERROR') {
      console.error('[App] Worker error:', payload.message);
      terminateWorker();
      handleLoadError(payload.message || 'Search index failed to load.');
    }
  };

  worker.onerror = (err) => {
    console.error('[App] Worker uncaught error:', err);
    terminateWorker();
    handleLoadError('Search worker failed to initialize.');
  };

  worker.postMessage({ type: 'INIT' });
}

async function loadManifestDirectly() {
  terminateWorker();
  updateStatus('loading', 'Loading repository fallback…');
  try {
    const res = await fetch('/manifest.json', { cache: 'no-cache' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    if (!Array.isArray(data)) throw new Error('Invalid manifest format');
    handleIndexReady(data);
  } catch (err) {
    handleLoadError(`Could not load resources (${err.message}).`);
  }
}

function handleIndexReady(resources) {
  const seenFileIds = new Set();
  const safeResources = [];
  for (const r of Array.isArray(resources) ? resources : []) {
    if (!r || typeof r !== 'object' || r.isDuplicate === true) continue;
    if (r.fileId) {
      if (seenFileIds.has(r.fileId)) continue;
      seenFileIds.add(r.fileId);
    }
    safeResources.push(r);
  }

  state.allResources = safeResources;
  state.resourceById = new Map();
  for (const r of safeResources) {
    if (r.id) {
      state.resourceById.set(r.id, r);
    }
  }
  state.indexReady = true;
  state.hasError = false;

  dom.headerTotalBadge.textContent = `${safeResources.length} files`;
  syncOnlineStatusUI();

  buildYearOptions();
  syncFilterControlsUI();
  renderContinueReadingShelf();

  if (state.query.trim()) {
    dispatchSearchImmediate(state.query);
  } else {
    renderResults();
  }

  // Hydrate offline badges asynchronously without blocking initial render
  window.FocitStorage.OfflineBlobCache.listIds()
    .then((ids) => {
      state.offlineFileIds = ids;
      patchProgressAndOfflineUI();
    })
    .catch(() => { });

  // Cold-boot ?doc={resourceId} deep-link resolution (Contract #3 + M-2 Android back guard)
  if (state.pendingDocId) {
    const targetDocId = state.pendingDocId;
    state.pendingDocId = '';
    const target = state.resourceById.get(targetDocId);
    if (target) {
      if (!window.history.state?.readerOpened) {
        clearDocFromUrl();
        readerController.open(target, { skipHistoryPush: false });
      } else {
        readerController.open(target, { skipHistoryPush: true });
      }
    } else {
      clearDocFromUrl();
      showAppToast('Requested document link is unavailable or has moved.');
    }
  }
}

function handleLoadError(message) {
  state.hasError = true;
  state.indexReady = false;
  dom.headerTotalBadge.textContent = 'Offline';
  dom.resultCount.textContent = '';
  dom.paginationBar.classList.add('hidden');
  updateStatus('error', 'Failed to load repository');

  dom.resultsGrid.innerHTML = `
    <div class="state-panel is-error" role="alert">
      <div class="state-icon" aria-hidden="true">
        <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/></svg>
      </div>
      <p class="state-title">Unable to load course repository</p>
      <p class="state-sub">${escHtml(message)} Check your connection and retry.</p>
      <button type="button" id="btn-retry-load" class="btn-state-action">Retry loading</button>
    </div>
  `;
}

// ── URL State & Saved Preference Persistence ──────────────────────────────────

function readStateFromUrlOrStorage() {
  const params = new URLSearchParams(window.location.search);
  const hasFilterParams = ['dept', 'level', 'sem', 'type', 'year', 'q'].some((k) => params.has(k));
  state.pendingDocId = params.get('doc') || '';

  if (hasFilterParams) {
    state.filters.dept = params.get('dept') || '';
    state.filters.level = params.get('level') || '';
    state.filters.sem = params.get('sem') || '';
    state.filters.type = params.get('type') || '';
    state.filters.year = params.get('year') || '';
    state.query = params.get('q') || '';
    state.usingSavedPrefs = false;
  } else {
    state.filters = { dept: '', level: '', sem: '', type: '', year: '', offlineOnly: false };
    state.query = '';
    try {
      const saved = JSON.parse(localStorage.getItem(PREF_KEY) || '{}');
      state.filters.dept = typeof saved.dept === 'string' ? saved.dept : '';
      state.filters.level = typeof saved.level === 'string' ? saved.level : '';
      state.usingSavedPrefs = Boolean(state.filters.dept || state.filters.level);
    } catch (_) {
      state.usingSavedPrefs = false;
    }
  }

  dom.searchInput.value = state.query;
  updateSearchDecorators();
}

function buildFilterSearchParams(includeDocFromCurrentUrl = true) {
  const params = new URLSearchParams();
  if (state.filters.dept) params.set('dept', state.filters.dept);
  if (state.filters.level) params.set('level', state.filters.level);
  if (state.filters.sem) params.set('sem', state.filters.sem);
  if (state.filters.type) params.set('type', state.filters.type);
  if (state.filters.year) params.set('year', state.filters.year);
  if (state.query.trim()) params.set('q', state.query.trim());

  if (includeDocFromCurrentUrl) {
    const currDoc = new URLSearchParams(window.location.search).get('doc');
    if (currDoc) params.set('doc', currDoc);
  }
  return params;
}

function syncUrlAndPrefs() {
  const params = buildFilterSearchParams(true);
  const qs = params.toString();
  const targetUrl = qs ? `${window.location.pathname}?${qs}` : window.location.pathname;
  try {
    window.history.replaceState(window.history.state, '', targetUrl);
  } catch (_) { }

  try {
    if (state.filters.dept || state.filters.level) {
      localStorage.setItem(PREF_KEY, JSON.stringify({
        dept: state.filters.dept,
        level: state.filters.level,
      }));
    } else {
      localStorage.removeItem(PREF_KEY);
    }
  } catch (_) { }
}

function clearDocFromUrl() {
  const params = new URLSearchParams(window.location.search);
  if (!params.has('doc')) return;
  params.delete('doc');
  const qs = params.toString();
  const targetUrl = qs ? `${window.location.pathname}?${qs}` : window.location.pathname;
  try {
    window.history.replaceState(null, '', targetUrl);
  } catch (_) { }
}

// ── Status, Dropdown & Mobile Chip UI Sync ────────────────────────────────────

function updateStatus(dotState, text) {
  dom.statusText.textContent = text;
  dom.statusDot.className = `status-dot ${dotState}`;
}

function syncOnlineStatusUI() {
  const isOffline = typeof navigator !== 'undefined' && navigator.onLine === false;
  dom.offlineBanner?.classList.toggle('hidden', !isOffline);
  syncOfflineFilterButtons();
  if (state.indexReady) {
    updateStatus(isOffline ? 'loading' : 'ready', isOffline ? 'Offline mode · saved files available' : 'Repository ready');
  }
}

function syncOfflineFilterButtons() {
  const count = state.offlineFileIds.size;
  const label = count > 0 ? `Offline Saved (${count})` : 'Offline Saved';
  const active = Boolean(state.filters.offlineOnly);
  const isOffline = typeof navigator !== 'undefined' && navigator.onLine === false;
  const showMobileOfflineChip = count > 0 || isOffline || active;

  if (dom.btnFilterOffline) {
    dom.btnFilterOffline.textContent = label;
    dom.btnFilterOffline.classList.toggle('is-active', active);
    dom.btnFilterOffline.setAttribute('aria-pressed', active ? 'true' : 'false');
  }
  if (dom.chipOfflineOnly) {
    dom.chipOfflineOnly.textContent = label;
    dom.chipOfflineOnly.classList.toggle('is-active', active);
    dom.chipOfflineOnly.classList.toggle('hidden', !showMobileOfflineChip);
    dom.chipOfflineOnly.setAttribute('aria-pressed', active ? 'true' : 'false');
  }
}

function updateSearchDecorators() {
  const hasText = dom.searchInput.value.length > 0;
  dom.searchClear.classList.toggle('hidden', !hasText);
  dom.searchKbd.classList.toggle('hidden', hasText);
}

function syncSelectPair(desktopEl, sheetEl, value) {
  for (const selectEl of [desktopEl, sheetEl]) {
    if (!selectEl) continue;
    const hasOption = [...selectEl.options].some((opt) => opt.value === value);
    selectEl.value = hasOption ? value : '';
    selectEl.classList.toggle('is-filtered', Boolean(selectEl.value));
  }
}

function getFacetDisplayLabel(key, value) {
  if (!value) return '';
  if (key === 'dept') {
    if (value === 'Library and Information Science') return 'Library & Info Sci';
    return value;
  }
  if (key === 'type') {
    if (value === 'Past Question') return 'Past Questions';
    return value;
  }
  if (key === 'level') return `${value}L`;
  if (key === 'sem') return value === '1' ? '1st Sem' : '2nd Sem';
  if (key === 'year') return String(value);
  if (key === 'offlineOnly') return 'Offline Saved';
  return String(value);
}

function getActiveFilterEntries() {
  const entries = [];
  for (const key of ['dept', 'level', 'sem', 'type', 'year']) {
    if (state.filters[key]) {
      entries.push({ key, label: getFacetDisplayLabel(key, state.filters[key]) });
    }
  }
  if (state.filters.offlineOnly) {
    entries.push({ key: 'offlineOnly', label: 'Offline Saved' });
  }
  return entries;
}

const MOBILE_CHIPBAR_KEYS = new Set(['dept', 'type', 'level', 'offlineOnly']);

function renderMobileFacetSlot(slotEl, key, defaultLabel) {
  if (!slotEl) return;
  const val = state.filters[key];
  slotEl.classList.toggle('is-active', Boolean(val));
  if (val) {
    const activeLabel = getFacetDisplayLabel(key, val);
    slotEl.innerHTML = `
      <span class="mobile-chip-group">
        <button type="button" class="mobile-chip-btn mobile-chip-label" data-facet-open="${escHtml(key)}" aria-haspopup="dialog" aria-label="Change ${escHtml(defaultLabel)}: ${escHtml(activeLabel)}">
          <span>${escHtml(activeLabel)}</span>
        </button>
        <button type="button" class="mobile-chip-btn mobile-chip-remove" data-remove-filter="${escHtml(key)}" aria-label="Remove ${escHtml(activeLabel)} filter">×</button>
      </span>
    `;
  } else {
    slotEl.innerHTML = `
      <button type="button" class="mobile-chip" data-facet-open="${escHtml(key)}" aria-haspopup="dialog">
        <span>${escHtml(defaultLabel)}</span>
        <svg class="chip-caret" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="6 9 12 15 18 9" /></svg>
      </button>
    `;
  }
}

function renderActiveFiltersBar(activeEntries) {
  if (!dom.activeFiltersBar) return;
  if (activeEntries.length === 0) {
    dom.activeFiltersBar.innerHTML = '';
    dom.activeFiltersBar.classList.add('hidden');
    dom.activeFiltersBar.classList.remove('has-mobile-extra');
    return;
  }

  const hasMobileExtra = activeEntries.some((e) => !MOBILE_CHIPBAR_KEYS.has(e.key));
  const savedTag = state.usingSavedPrefs
    ? '<span class="active-filters-tag">Saved default</span>'
    : '';
  const pillsHtml = activeEntries
    .map(({ key, label }) => {
      const mobileDupClass = MOBILE_CHIPBAR_KEYS.has(key) ? ' is-mobile-in-chipbar' : '';
      return `
        <span class="active-filter-pill${mobileDupClass}" data-active-pill-key="${escHtml(key)}">
          <span class="active-filter-pill-text">${escHtml(label)}</span>
          <button type="button" class="active-filter-remove" data-remove-filter="${escHtml(key)}" aria-label="Remove ${escHtml(label)} filter">×</button>
        </span>
      `;
    })
    .join('');
  const clearAllHtml = activeEntries.length >= 2 || state.usingSavedPrefs
    ? '<button type="button" id="btn-clear-filter-pills" class="btn-clear-all-pills">Clear all</button>'
    : '';

  dom.activeFiltersBar.innerHTML = `${savedTag}${pillsHtml}${clearAllHtml}`;
  dom.activeFiltersBar.classList.toggle('has-mobile-extra', hasMobileExtra);
  dom.activeFiltersBar.classList.remove('hidden');
}

function updateSheetApplyCount() {
  if (!dom.btnSheetApply) return;
  if (!state.indexReady) {
    dom.btnSheetApply.textContent = 'Show Results';
    return;
  }
  const source = state.searchResults !== null
    ? state.searchResults.map((r) => r.item)
    : state.allResources;
  const count = applyFilters(source).length;
  dom.btnSheetApply.textContent = count === 0
    ? 'No Matches — Adjust Filters'
    : `Show ${count} ${count === 1 ? 'Result' : 'Results'}`;
}

function syncFilterControlsUI() {
  syncSelectPair(dom.filterDept, dom.sheetDept, state.filters.dept);
  syncSelectPair(dom.filterLevel, dom.sheetLevel, state.filters.level);
  syncSelectPair(dom.filterSem, dom.sheetSem, state.filters.sem);
  syncSelectPair(dom.filterType, dom.sheetType, state.filters.type);
  syncSelectPair(dom.filterYear, dom.sheetYear, state.filters.year);

  const activeEntries = getActiveFilterEntries();
  const activeFilterCount = activeEntries.length;
  const anyActive = Boolean(state.query.trim()) || activeFilterCount > 0;
  dom.btnResetFilters.classList.toggle('hidden', !anyActive);
  syncOfflineFilterButtons();

  // Mobile facet trigger pills & filter counter badge
  renderMobileFacetSlot(dom.mobileFacetSlotDept, 'dept', 'Department');
  renderMobileFacetSlot(dom.mobileFacetSlotType, 'type', 'Category');
  renderMobileFacetSlot(dom.mobileFacetSlotLevel, 'level', 'Level');

  if (dom.mobileFilterBadge) {
    dom.mobileFilterBadge.textContent = String(activeFilterCount);
    dom.mobileFilterBadge.classList.toggle('hidden', activeFilterCount === 0);
  }
  dom.btnOpenFilterSheet?.classList.toggle('is-active', activeFilterCount > 0);

  // Always-visible removable active filter pills under search bar (including restored focit_prefs_v2)
  renderActiveFiltersBar(activeEntries);
  updateSheetApplyCount();

  // Saved-prefs visibility now lives inside #active-filters-bar as removable pills
  if (dom.savedPrefsNotice) {
    dom.savedPrefsNotice.classList.add('hidden');
    dom.savedPrefsNotice.textContent = '';
  }
}

function buildYearOptions() {
  const minValidYear = 2018;
  const maxValidYear = new Date().getFullYear() + 1;

  const years = [...new Set(
    state.allResources
      .map((r) => Number(r.year))
      .filter((y) => Number.isInteger(y) && y >= minValidYear && y <= maxValidYear)
  )].sort((a, b) => b - a);

  for (const selectEl of [dom.filterYear, dom.sheetYear]) {
    if (!selectEl) continue;
    selectEl.querySelectorAll('option:not([value=""])').forEach((opt) => opt.remove());
    for (const year of years) {
      const opt = document.createElement('option');
      opt.value = String(year);
      opt.textContent = String(year);
      selectEl.appendChild(opt);
    }
    selectEl.disabled = years.length === 0;
  }
}

// ── Filtering & Search Dispatch ───────────────────────────────────────────────

function matchesDepartment(resource, selectedDept) {
  if (!selectedDept) return true;
  if (resource.department === selectedDept) return true;
  if (Array.isArray(resource.departments)) {
    if (resource.departments.includes('ALL') || resource.departments.includes(selectedDept)) {
      return true;
    }
  }
  const prefix = String(resource.courseCode || '').split(/\s+/)[0].toUpperCase();
  return SHARED_COURSE_PREFIXES.has(prefix);
}

function isResourceCachedOffline(resource) {
  if (!resource) return false;
  if (state.offlineFileIds.has(resource.fileId)) return true;
  const convertedId = resource.convertedPdf?.id;
  return Boolean(convertedId && state.offlineFileIds.has(convertedId));
}

function applyFilters(resources) {
  return resources.filter((r) => {
    if (state.filters.offlineOnly && !isResourceCachedOffline(r)) return false;
    if (!matchesDepartment(r, state.filters.dept)) return false;
    if (state.filters.level && Number(r.level) !== Number(state.filters.level)) return false;
    if (state.filters.sem && Number(r.semester) !== Number(state.filters.sem)) return false;
    if (state.filters.type && r.type !== state.filters.type) return false;
    if (state.filters.year && Number(r.year) !== Number(state.filters.year)) return false;
    return true;
  });
}

const FALLBACK_FULL_CODE_RE = /^([a-z]{2,4})\s*[-]?\s*(\d{3})([a-z])?$/i;
const FALLBACK_EMBEDDED_CODE_RE = /(?:^|[^a-z0-9])([a-z]{2,4})\s*[-]?\s*(\d{3})([a-z])?(?=$|[^0-9])/i;

function normalizeCompactCode(str) {
  return String(str || '').toUpperCase().replace(/[\s-]+/g, '');
}

function escapeRegExpStr(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildFallbackSearchText(r) {
  const compactCode = normalizeCompactCode(r.courseCode);
  return [
    r.courseCode,
    compactCode,
    Array.isArray(r.aliases) ? r.aliases.join(' ') : '',
    r.courseTitle,
    r.fileName,
    r.type,
    r.year != null ? String(r.year) : '',
    Array.isArray(r.tags) ? r.tags.join(' ') : '',
  ].filter(Boolean).join(' ').toLowerCase();
}

function matchesCompactCodeFallback(candidate, targetCompact, allowTrailingLetter) {
  const c = normalizeCompactCode(candidate);
  if (!c) return false;
  if (c === targetCompact) return true;
  if (allowTrailingLetter && c.length === targetCompact.length + 1 && c.startsWith(targetCompact)) {
    return /[A-Z]$/.test(c);
  }
  return false;
}

function runFallbackSearch(trimmed) {
  const fullMatch = FALLBACK_FULL_CODE_RE.exec(trimmed);
  if (fullMatch) {
    const dept = fullMatch[1].toUpperCase();
    const digits = fullMatch[2];
    const suffix = (fullMatch[3] || '').toUpperCase();
    const targetCompact = `${dept}${digits}${suffix}`;
    const allowTrailingLetter = !suffix;
    const tail = suffix ? '(?=$|[^a-z0-9])' : '(?=$|[^0-9])';
    const re = new RegExp(`(?:^|[^a-z0-9])${escapeRegExpStr(dept)}[\\s-]*${digits}${suffix ? escapeRegExpStr(suffix) : ''}${tail}`, 'i');
    const results = [];
    for (const item of state.allResources) {
      if (matchesCompactCodeFallback(item.courseCode, targetCompact, allowTrailingLetter)) {
        const exact = normalizeCompactCode(item.courseCode) === targetCompact;
        results.push({ item, score: exact ? 0.001 : 0.002 });
      } else if (Array.isArray(item.aliases) && item.aliases.some((a) => matchesCompactCodeFallback(a, targetCompact, allowTrailingLetter))) {
        results.push({ item, score: 0.015 });
      } else {
        const secondary = [item.courseTitle, item.fileName, Array.isArray(item.tags) ? item.tags.join(' ') : ''].filter(Boolean).join(' ');
        if (re.test(secondary)) {
          results.push({ item, score: 0.04 });
        }
      }
    }
    results.sort((a, b) => a.score - b.score);
    return results;
  }

  const tokens = trimmed.toLowerCase().split(/\s+/).filter(Boolean);
  const embedded = FALLBACK_EMBEDDED_CODE_RE.exec(trimmed);
  let embeddedPattern = null;
  let embeddedCompact = null;
  let embeddedAllowTrailing = false;
  if (embedded) {
    const dept = embedded[1].toUpperCase();
    const digits = embedded[2];
    const suffix = (embedded[3] || '').toUpperCase();
    embeddedCompact = `${dept}${digits}${suffix}`;
    embeddedAllowTrailing = !suffix;
    const tail = suffix ? '(?=$|[^a-z0-9])' : '(?=$|[^0-9])';
    embeddedPattern = new RegExp(`(?:^|[^a-z0-9])${escapeRegExpStr(dept)}[\\s-]*${digits}${suffix ? escapeRegExpStr(suffix) : ''}${tail}`, 'i');
  }

  const compactQuery = normalizeCompactCode(trimmed);
  const results = [];
  for (const item of state.allResources) {
    const hay = buildFallbackSearchText(item);
    if (!tokens.every((tok) => hay.includes(tok))) continue;

    let score = 0.22;
    if (embeddedPattern) {
      const pMatch = matchesCompactCodeFallback(item.courseCode, embeddedCompact, embeddedAllowTrailing);
      const aMatch = Array.isArray(item.aliases) && item.aliases.some((a) => matchesCompactCodeFallback(a, embeddedCompact, embeddedAllowTrailing));
      const sMatch = embeddedPattern.test([item.courseTitle, item.fileName, Array.isArray(item.tags) ? item.tags.join(' ') : ''].filter(Boolean).join(' '));
      if (!pMatch && !aMatch && !sMatch) continue;
      if (pMatch) {
        score = 0.001;
      } else if (aMatch) {
        score = 0.015;
      } else {
        score = 0.04;
      }
    }

    const codeCompact = normalizeCompactCode(item.courseCode);
    const aliasesCompact = Array.isArray(item.aliases) ? item.aliases.map(normalizeCompactCode) : [];
    if (codeCompact === compactQuery || aliasesCompact.includes(compactQuery)) {
      score = Math.min(score, 0.001);
    } else if (compactQuery.length >= 2 && (codeCompact.startsWith(compactQuery) || aliasesCompact.some((a) => a.startsWith(compactQuery)))) {
      score = Math.min(score, 0.02);
    }
    results.push({ item, score });
  }
  results.sort((a, b) => a.score - b.score);
  return results;
}

function dispatchSearchImmediate(query) {
  const trimmed = String(query || '').trim();
  state.latestSearchRequestId += 1;
  const requestId = state.latestSearchRequestId;

  if (!state.indexReady) return;

  if (!trimmed) {
    state.searchResults = null;
    state.visibleLimit = PAGE_SIZE;
    renderResults();
    return;
  }

  if (worker && state.workerReady) {
    worker.postMessage({ type: 'SEARCH', query: trimmed, requestId });
  } else {
    state.searchResults = runFallbackSearch(trimmed);
    state.visibleLimit = PAGE_SIZE;
    renderResults();
  }
}

const dispatchSearch = debounce((query) => {
  dispatchSearchImmediate(query);
}, 180);

// ── Progress Formatting & Continue Reading Shelf ──────────────────────────────

function formatProgressLabel(prog) {
  if (!prog) return '';
  if (prog.completed) return 'Completed';
  if (prog.unit === 'page') {
    return `Pg ${prog.current}/${prog.total} · ${prog.percent}%`;
  }
  if (prog.unit === 'percent' && prog.percent > 0) {
    return `${prog.percent}% read`;
  }
  return '';
}

function renderContinueReadingShelf() {
  if (!dom.continueSection || !dom.continueList || !state.indexReady) return;

  const recent = window.FocitStorage.ProgressStore.getRecent(4)
    .filter((entry) => state.resourceById.has(entry.resourceId));

  if (recent.length === 0) {
    dom.continueSection.classList.add('hidden');
    dom.continueList.innerHTML = '';
    return;
  }

  const frag = document.createDocumentFragment();
  for (const entry of recent) {
    const resource = state.resourceById.get(entry.resourceId);
    const ext = String(resource.fileExt || entry.fileExt || 'PDF').toUpperCase();
    const extClass = EXT_CLASS[ext] || '';
    const isOffline = isResourceCachedOffline(resource);
    const displayName = cleanDisplayFileName(resource.fileName, resource.courseTitle);
    const label = entry.completed
      ? 'Completed'
      : (entry.unit === 'page' ? `Resume Pg ${entry.current}` : `${entry.percent}% read`);

    const card = document.createElement('button');
    card.type = 'button';
    card.className = 'continue-card';
    card.dataset.continueDocId = resource.id;
    card.innerHTML = `
      <div class="continue-card-top">
        <span class="course-code">${escHtml(resource.courseCode || 'GENERAL')}</span>
        <span class="ext-badge ${escHtml(extClass)}">${escHtml(ext)}</span>
        ${isOffline ? '<span class="offline-badge">Offline</span>' : ''}
      </div>
      <span class="continue-card-title">${escHtml(displayName)}</span>
      <div class="continue-card-foot">
        <span class="continue-card-progress">${escHtml(label)}</span>
        <span class="continue-card-cta">${entry.completed ? 'Review' : 'Resume'} →</span>
      </div>
      <div class="row-progress-track" aria-hidden="true">
        <div class="row-progress-fill${entry.completed ? ' is-done' : ''}" style="width: ${entry.completed ? 100 : Math.max(4, entry.percent)}%"></div>
      </div>
    `;
    frag.appendChild(card);
  }

  dom.continueList.innerHTML = '';
  dom.continueList.appendChild(frag);
  dom.continueSection.classList.remove('hidden');
}

// ── Course Grouping, Sorting & In-Place DOM Patching ──────────────────────────

function sortCourseItems(items) {
  return [...items].sort((a, b) => {
    const typeA = TYPE_SORT_ORDER[a.type] || 99;
    const typeB = TYPE_SORT_ORDER[b.type] || 99;
    if (typeA !== typeB) return typeA - typeB;

    const yearA = Number(a.year) || 0;
    const yearB = Number(b.year) || 0;
    if (yearB !== yearA) return yearB - yearA;

    return String(a.fileName || '').localeCompare(String(b.fileName || ''));
  });
}

function groupResourcesByCourse(items, hasActiveQuery, scoreById = null) {
  const groupMap = new Map();

  for (const r of items) {
    const rawCode = String(r.courseCode || '').trim().toUpperCase();
    const isGeneral = !rawCode || rawCode === 'GENERAL' || rawCode === 'UNKNOWN';
    const groupKey = isGeneral ? 'GENERAL' : rawCode;
    const itemScore = scoreById && scoreById.has(r.id) ? scoreById.get(r.id) : 1;

    if (!groupMap.has(groupKey)) {
      const isShared = Array.isArray(r.departments) && r.departments.includes('ALL');
      const deptText = isShared ? 'Faculty-wide' : (r.department || 'General');
      const levelNum = Number.isFinite(Number(r.level)) ? Number(r.level) : null;
      const semText = r.semester === 1 ? '1st Sem' : r.semester === 2 ? '2nd Sem' : null;
      const metaParts = [deptText, levelNum ? `${levelNum}L` : null, semText].filter(Boolean);

      groupMap.set(groupKey, {
        key: groupKey,
        isGeneral,
        level: levelNum,
        bestScore: itemScore,
        courseCode: isGeneral ? 'GENERAL' : r.courseCode,
        title: isGeneral ? 'Faculty & General Resources' : (r.courseTitle || r.courseCode),
        meta: metaParts.join(' · '),
        items: [],
      });
    }

    const group = groupMap.get(groupKey);
    group.items.push(r);
    if (itemScore < group.bestScore) {
      group.bestScore = itemScore;
    }

    if (!group.isGeneral && group.title === group.courseCode && r.courseTitle && r.courseTitle !== r.courseCode) {
      group.title = r.courseTitle;
    }
    if (!group.level && Number.isFinite(Number(r.level))) {
      group.level = Number(r.level);
    }
  }

  if (hasActiveQuery) {
    const allGroups = Array.from(groupMap.values());
    for (const group of allGroups) {
      group.items = sortCourseItems(group.items);
    }
    allGroups.sort((a, b) => {
      if (a.bestScore !== b.bestScore) return a.bestScore - b.bestScore;
      if (a.isGeneral !== b.isGeneral) return Number(a.isGeneral) - Number(b.isGeneral);
      const lvlA = a.level || 9999;
      const lvlB = b.level || 9999;
      if (lvlA !== lvlB) return lvlA - lvlB;
      return a.courseCode.localeCompare(b.courseCode);
    });
    return allGroups;
  }

  const namedGroups = [];
  let generalGroup = null;

  for (const group of groupMap.values()) {
    group.items = sortCourseItems(group.items);
    if (group.isGeneral) {
      generalGroup = group;
    } else {
      namedGroups.push(group);
    }
  }

  namedGroups.sort((a, b) => {
    const lvlA = a.level || 9999;
    const lvlB = b.level || 9999;
    if (lvlA !== lvlB) return lvlA - lvlB;
    return a.courseCode.localeCompare(b.courseCode);
  });

  if (generalGroup) {
    namedGroups.push(generalGroup);
  }

  return namedGroups;
}

function getGroupProgressStats(items, progressMap) {
  let readCount = 0;
  for (const item of items) {
    const p = progressMap[item.id];
    if (p && (p.completed || p.percent > 0 || (p.unit === 'page' && p.current > 1))) {
      readCount += 1;
    }
  }
  return { readCount, totalCount: items.length };
}

function partitionCourseItemsByCategory(items) {
  const buckets = new Map();
  for (const sec of COURSE_CATEGORY_SECTIONS) {
    buckets.set(sec.id, []);
  }

  for (const item of items) {
    const t = String(item.type || 'Resource');
    let placed = false;
    for (const sec of COURSE_CATEGORY_SECTIONS) {
      if (sec.types && sec.types.has(t)) {
        buckets.get(sec.id).push(item);
        placed = true;
        break;
      }
    }
    if (!placed) {
      buckets.get('other').push(item);
    }
  }

  return COURSE_CATEGORY_SECTIONS
    .map((sec) => ({
      id: sec.id,
      label: sec.label,
      badgeClass: sec.badgeClass,
      items: buckets.get(sec.id) || [],
    }))
    .filter((sec) => sec.items.length > 0);
}

function applyCourseCategoryVisibility(groupEl, selectedSectionId) {
  groupEl.querySelectorAll('.course-category-section').forEach((secEl) => {
    const match = !selectedSectionId || secEl.dataset.sectionId === selectedSectionId;
    secEl.classList.toggle('hidden', !match);
  });
  groupEl.querySelectorAll('.course-type-pill').forEach((pill) => {
    const active = pill.dataset.courseTab === selectedSectionId;
    pill.classList.toggle('is-active', active);
    pill.setAttribute('aria-selected', active ? 'true' : 'false');
  });
}

function updateSearchScopeBanner({ hasQuery, filteredCount, globalCount }) {
  if (!dom.searchScopeBanner) return;
  const activeEntries = getActiveFilterEntries();
  if (!hasQuery || activeEntries.length === 0 || filteredCount === 0 || globalCount <= filteredCount) {
    dom.searchScopeBanner.innerHTML = '';
    dom.searchScopeBanner.classList.add('hidden');
    return;
  }

  const summary = activeEntries.map((e) => e.label).join(' · ');
  dom.searchScopeBanner.innerHTML = `
    <span class="search-scope-text">Showing <strong>${filteredCount}</strong> of <strong>${globalCount}</strong> matches in ${escHtml(summary)}</span>
    <button type="button" id="btn-expand-search-scope" class="btn-scope-expand">Search all materials</button>
  `;
  dom.searchScopeBanner.classList.remove('hidden');
}

function renderResults() {
  if (!state.indexReady) return;

  const hasQuery = state.query.trim().length > 0;
  const scoreById = new Map();
  let source = state.allResources;
  if (state.searchResults !== null) {
    source = state.searchResults.map((r) => {
      if (r.item?.id && typeof r.score === 'number') {
        const prev = scoreById.get(r.item.id);
        if (prev === undefined || r.score < prev) {
          scoreById.set(r.item.id, r.score);
        }
      }
      return r.item;
    });
  }

  const globalCount = source.length;
  const filtered = applyFilters(source);
  updateSheetApplyCount();
  updateSearchScopeBanner({ hasQuery, filteredCount: filtered.length, globalCount });

  if (filtered.length === 0) {
    dom.resultCount.textContent = '0 files';
    dom.paginationBar.classList.add('hidden');
    state.renderedGroupItems.clear();
    dom.resultsGrid.innerHTML = buildEmptyState({ globalCount });
    return;
  }

  const visibleSlice = filtered.slice(0, state.visibleLimit);
  const groups = groupResourcesByCourse(visibleSlice, hasQuery, scoreById);
  const progressMap = window.FocitStorage.ProgressStore.getAllMap();

  dom.resultCount.textContent = `${filtered.length} ${filtered.length === 1 ? 'file' : 'files'} in ${groups.length} ${groups.length === 1 ? 'course' : 'courses'}`;

  const distinctLevels = new Set(groups.map((g) => (g.isGeneral ? 'GENERAL' : (g.level || 'OTHER'))));
  const showLevelDividers = !hasQuery && distinctLevels.size > 1;

  const fragment = document.createDocumentFragment();
  const expandAll = hasQuery || groups.length <= 2;
  state.renderedGroupItems.clear();

  let lastLevelKey = null;
  groups.forEach((group, idx) => {
    if (showLevelDividers) {
      const levelKey = group.isGeneral ? 'GENERAL' : (group.level ? `${group.level}` : 'OTHER');
      if (levelKey !== lastLevelKey) {
        lastLevelKey = levelKey;
        const levelCourses = groups.filter((g) => {
          const k = g.isGeneral ? 'GENERAL' : (g.level ? `${g.level}` : 'OTHER');
          return k === levelKey;
        });
        const divider = document.createElement('div');
        divider.className = 'level-divider';
        const title = levelKey === 'GENERAL'
          ? 'Faculty-Wide & Uncategorized'
          : (levelKey === 'OTHER' ? 'Other Courses' : `${levelKey} Level`);
        divider.innerHTML = `
          <span class="level-divider-title">${escHtml(title)}</span>
          <span class="level-divider-count">${levelCourses.length} ${levelCourses.length === 1 ? 'course' : 'courses'}</span>
        `;
        fragment.appendChild(divider);
      }
    }

    const isOpen =
      state.openCourseKeys.has(group.key) ||
      (!state.closedCourseKeys.has(group.key) && (expandAll || idx === 0));
    state.renderedGroupItems.set(group.key, group.items);
    fragment.appendChild(buildCourseGroup(group, isOpen, progressMap));
  });

  dom.resultsGrid.innerHTML = '';
  dom.resultsGrid.appendChild(fragment);

  const remaining = filtered.length - visibleSlice.length;
  if (remaining > 0) {
    dom.paginationBar.classList.remove('hidden');
    dom.btnLoadMore.textContent = `Show more (${remaining} remaining)`;
  } else {
    dom.paginationBar.classList.add('hidden');
  }
}

function buildCourseGroup(group, isOpen, progressMap) {
  const details = document.createElement('details');
  details.className = 'course-group';
  details.dataset.groupKey = group.key;
  if (isOpen) {
    details.setAttribute('open', '');
  }

  const { readCount, totalCount } = getGroupProgressStats(group.items, progressMap);
  const countLabel = `${totalCount} ${totalCount === 1 ? 'file' : 'files'}`;

  const summary = document.createElement('summary');
  summary.className = 'course-group-header';
  summary.innerHTML = `
    <div class="course-group-title-wrap">
      <span class="course-code">${escHtml(group.courseCode)}</span>
      <span class="course-group-heading">${escHtml(group.title)}</span>
      ${group.meta ? `<span class="course-group-meta">${escHtml(group.meta)}</span>` : ''}
    </div>
    <div class="course-group-right">
      <span class="group-progress-pill${readCount === 0 ? ' hidden' : ''}" data-group-progress>${readCount}/${totalCount} read</span>
      <span class="group-count-badge">${escHtml(countLabel)}</span>
      <svg class="group-chevron" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <polyline points="6 9 12 15 18 9"/>
      </svg>
    </div>
  `;

  const body = document.createElement('div');
  body.className = 'course-group-body';

  // Partition course items into separated category sections (Questions, Materials, Textbooks, Other)
  const sections = partitionCourseItemsByCategory(group.items);
  const sectionIds = new Set(sections.map((s) => s.id));
  const activeTab = state.courseCategoryTab.get(group.key) || '';

  if (sections.length >= 2) {
    const tabBar = document.createElement('div');
    tabBar.className = 'course-type-pills';
    tabBar.setAttribute('role', 'tablist');
    tabBar.setAttribute('aria-label', `Filter ${group.courseCode} by category`);

    const allBtn = document.createElement('button');
    allBtn.type = 'button';
    allBtn.className = `course-type-pill${activeTab === '' ? ' is-active' : ''}`;
    allBtn.dataset.courseTab = '';
    allBtn.setAttribute('role', 'tab');
    allBtn.setAttribute('aria-selected', activeTab === '' ? 'true' : 'false');
    allBtn.textContent = `All (${group.items.length})`;
    tabBar.appendChild(allBtn);

    for (const sec of sections) {
      const pill = document.createElement('button');
      pill.type = 'button';
      pill.className = `course-type-pill${activeTab === sec.id ? ' is-active' : ''}`;
      pill.dataset.courseTab = sec.id;
      pill.setAttribute('role', 'tab');
      pill.setAttribute('aria-selected', activeTab === sec.id ? 'true' : 'false');
      pill.textContent = `${sec.label} (${sec.items.length})`;
      tabBar.appendChild(pill);
    }

    body.appendChild(tabBar);
  }

  for (const sec of sections) {
    const sectionEl = document.createElement('section');
    sectionEl.className = 'course-category-section';
    sectionEl.dataset.sectionId = sec.id;
    sectionEl.dataset.sectionKey = `${group.key}:${sec.id}`;

    const secHeader = document.createElement('div');
    secHeader.className = 'course-category-header';
    secHeader.innerHTML = `
      <span class="course-category-title-wrap">
        <span class="course-category-dot ${escHtml(sec.badgeClass)}" aria-hidden="true"></span>
        <h3 class="course-category-title">${escHtml(sec.label)}</h3>
      </span>
      <span class="course-category-count">${sec.items.length} ${sec.items.length === 1 ? 'file' : 'files'}</span>
    `;
    sectionEl.appendChild(secHeader);

    const listEl = document.createElement('div');
    listEl.className = 'course-category-list';
    for (const item of sec.items) {
      listEl.appendChild(buildResourceRow(item, progressMap[item.id]));
    }
    sectionEl.appendChild(listEl);

    body.appendChild(sectionEl);
  }

  details.appendChild(summary);
  details.appendChild(body);

  if (activeTab && sectionIds.has(activeTab)) {
    applyCourseCategoryVisibility(details, activeTab);
  }

  return details;
}

function buildRowMetaBadgesHtml(r, prog, isOffline) {
  const typeClass = TYPE_CLASS[r.type] ?? 'resource';
  const isShared = Array.isArray(r.departments) && r.departments.includes('ALL');
  const sizeLabel = formatBytes(r.fileSize);
  const semLabel = r.semester === 1 ? 'Sem 1' : r.semester === 2 ? 'Sem 2' : null;
  const levelLabel = r.level ? `${r.level}L` : null;
  const metaParts = [levelLabel, semLabel, r.year ? String(r.year) : null, sizeLabel].filter(Boolean);
  const progLabel = formatProgressLabel(prog);

  return `
    <span class="type-badge ${escHtml(typeClass)}">${escHtml(r.type || 'Resource')}</span>
    ${isShared ? '<span class="shared-badge">Shared</span>' : ''}
    ${isOffline ? '<span class="offline-badge">Offline</span>' : ''}
    ${progLabel ? `<span class="progress-badge${prog?.completed ? ' is-done' : ''}">${escHtml(progLabel)}</span>` : ''}
    ${metaParts.length > 0 ? `<span class="meta-chip-mono">${metaParts.map(escHtml).join(' <span class="meta-sep">·</span> ')}</span>` : ''}
  `;
}

function buildResourceRow(r, prog) {
  const urls = getSafeDriveUrls(r);
  const fileExt = String(r.fileExt || 'PDF').toUpperCase();
  const extClass = EXT_CLASS[fileExt] || '';
  const displayFileName = cleanDisplayFileName(r.fileName, r.courseTitle || r.courseCode);
  const isOffline = isResourceCachedOffline(r);
  const isDownloading = Boolean(window.FocitStorage?.DownloadManager?.isDownloading?.(r.fileId));
  const isDone = Boolean(prog?.completed);
  const hasProgress = Boolean(prog && (prog.completed || prog.percent > 0 || (prog.unit === 'page' && prog.current > 1)));
  const readBtnLabel = isDone ? 'Review' : (hasProgress ? 'Resume' : 'Read');

  const row = document.createElement('article');
  row.className = 'resource-row';
  row.dataset.resourceId = r.id;
  row.dataset.fileId = r.fileId;
  row.dataset.resourceType = r.type || 'Resource';
  row.setAttribute('aria-label', `${r.courseCode || 'Resource'} — ${displayFileName}`);

  // Contract #4: Valid non-nested interactive markup. Main button contains only phrasing spans.
  row.innerHTML = `
    <button
      type="button"
      class="row-main-btn"
      data-action="read"
      data-resource-id="${escHtml(r.id)}"
      ${urls.valid ? '' : 'disabled'}
    >
      <span class="row-file-line">
        <span class="ext-badge ${escHtml(extClass)}">${escHtml(fileExt)}</span>
        <span class="row-filename-title" title="${escHtml(r.fileName || displayFileName)}">${escHtml(displayFileName)}</span>
      </span>
      <span class="row-sub" data-row-sub>
        ${buildRowMetaBadgesHtml(r, prog, isOffline)}
      </span>
      <span class="row-progress-track${hasProgress ? '' : ' hidden'}" data-row-progress-track aria-hidden="true">
        <span class="row-progress-fill${isDone ? ' is-done' : ''}" data-row-progress-fill style="width: ${isDone ? 100 : (prog?.percent || 0)}%"></span>
      </span>
    </button>
    <div class="row-actions">
      <button
        type="button"
        class="btn-read"
        data-action="read"
        data-resource-id="${escHtml(r.id)}"
        ${urls.valid ? '' : 'disabled'}
      >
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 3h6a4 4 0 0 1 4 4v14a3 3 0 0 0-3-3H2z"/><path d="M22 3h-6a4 4 0 0 0-4 4v14a3 3 0 0 1 3-3h7z"/></svg>
        <span data-read-label>${escHtml(readBtnLabel)}</span>
      </button>
      <button
        type="button"
        class="btn-row-icon${isDone ? ' is-done' : ''}"
        data-action="toggle-done"
        data-resource-id="${escHtml(r.id)}"
        aria-label="${isDone ? 'Mark as unread' : 'Mark as completed'}"
        aria-pressed="${isDone ? 'true' : 'false'}"
        title="${isDone ? 'Completed' : 'Mark as completed'}"
      >
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12"/></svg>
      </button>
      <button
        type="button"
        class="btn-row-icon${isDownloading ? ' is-busy' : ''}"
        data-action="download"
        data-resource-id="${escHtml(r.id)}"
        data-file-id="${escHtml(r.fileId)}"
        aria-label="${isDownloading ? `Downloading ${escHtml(displayFileName)}` : `Download or open ${escHtml(displayFileName)} in Drive`}"
        aria-haspopup="dialog"
        title="${isDownloading ? 'Downloading…' : 'Download or open in Drive'}"
        ${(!urls.valid || isDownloading) ? 'disabled' : ''}
        ${isDownloading ? 'aria-busy="true"' : ''}
      >
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>
      </button>
    </div>
  `;

  return row;
}

/**
 * Contract #3: In-place DOM patching after progress/offline updates.
 * Preserves open accordions, active category tabs, and scroll position.
 */
function patchProgressAndOfflineUI() {
  renderContinueReadingShelf();
  syncOfflineFilterButtons();

  const progressMap = window.FocitStorage.ProgressStore.getAllMap();
  const DownloadManager = window.FocitStorage?.DownloadManager;

  if (dom.readerBtnDownload && readerController.currentResource) {
    const readerBusy = Boolean(DownloadManager?.isDownloading?.(readerController.currentResource.fileId));
    dom.readerBtnDownload.disabled = readerBusy;
    dom.readerBtnDownload.setAttribute('aria-busy', readerBusy ? 'true' : 'false');
  }

  dom.resultsGrid.querySelectorAll('.resource-row[data-resource-id]').forEach((row) => {
    const resourceId = row.dataset.resourceId;
    const resource = state.resourceById.get(resourceId);
    if (!resource) return;

    const prog = progressMap[resourceId];
    const isOffline = isResourceCachedOffline(resource);
    const isDownloading = Boolean(DownloadManager?.isDownloading?.(resource.fileId));
    const isDone = Boolean(prog?.completed);
    const hasProgress = Boolean(prog && (prog.completed || prog.percent > 0 || (prog.unit === 'page' && prog.current > 1)));

    const subEl = row.querySelector('[data-row-sub]');
    if (subEl) {
      subEl.innerHTML = buildRowMetaBadgesHtml(resource, prog, isOffline);
    }

    const track = row.querySelector('[data-row-progress-track]');
    const fill = row.querySelector('[data-row-progress-fill]');
    if (track && fill) {
      track.classList.toggle('hidden', !hasProgress);
      fill.classList.toggle('is-done', isDone);
      fill.style.width = `${isDone ? 100 : (prog?.percent || 0)}%`;
    }

    const readLabel = row.querySelector('[data-read-label]');
    if (readLabel) {
      readLabel.textContent = isDone ? 'Review' : (hasProgress ? 'Resume' : 'Read');
    }

    const doneBtn = row.querySelector('[data-action="toggle-done"]');
    if (doneBtn) {
      doneBtn.classList.toggle('is-done', isDone);
      doneBtn.setAttribute('aria-pressed', isDone ? 'true' : 'false');
      doneBtn.setAttribute('aria-label', isDone ? 'Mark as unread' : 'Mark as completed');
    }

    const downloadBtn = row.querySelector('[data-action="download"]');
    if (downloadBtn) {
      const displayName = cleanDisplayFileName(resource.fileName, resource.courseTitle || resource.courseCode);
      const validId = isValidFileId(resource.fileId);
      downloadBtn.classList.toggle('is-busy', isDownloading);
      downloadBtn.disabled = !validId || isDownloading;
      downloadBtn.setAttribute('aria-busy', isDownloading ? 'true' : 'false');
      downloadBtn.setAttribute(
        'aria-label',
        isDownloading ? `Downloading ${displayName}` : `Download or open ${displayName} in Drive`
      );
      downloadBtn.title = isDownloading ? 'Downloading…' : 'Download or open in Drive';
    }
  });

  dom.resultsGrid.querySelectorAll('.course-group[data-group-key]').forEach((groupEl) => {
    const key = groupEl.dataset.groupKey;
    const items = state.renderedGroupItems.get(key);
    const badge = groupEl.querySelector('[data-group-progress]');
    if (!items || !badge) return;

    const { readCount, totalCount } = getGroupProgressStats(items, progressMap);
    badge.textContent = `${readCount}/${totalCount} read`;
    badge.classList.toggle('hidden', readCount === 0);
  });
}

function buildEmptyState({ globalCount = 0 } = {}) {
  const trimmedQuery = state.query.trim();
  const activeEntries = getActiveFilterEntries();
  const hasFilters = activeEntries.length > 0;
  const filterSummary = activeEntries.map((e) => e.label).join(' · ');

  const isScopedQueryEmpty = Boolean(trimmedQuery && hasFilters && globalCount > 0);
  const isOfflineEmpty = Boolean(!trimmedQuery && state.filters.offlineOnly && state.offlineFileIds.size === 0);

  const title = isScopedQueryEmpty
    ? `No matches for "${escHtml(trimmedQuery)}" in ${escHtml(filterSummary)}`
    : trimmedQuery
      ? `No matches for "${escHtml(trimmedQuery)}"`
      : isOfflineEmpty
        ? 'No documents saved for offline reading yet'
        : 'No materials uploaded for this selection yet';

  const subtitle = isScopedQueryEmpty
    ? `${globalCount} ${globalCount === 1 ? 'match exists' : 'matches exist'} across all departments and levels.`
    : trimmedQuery
      ? 'Try searching by course code (e.g. CSC 202 or COS 204), filename, or reset active filters.'
      : isOfflineEmpty
        ? 'Open any document while online and tap Save Offline to read it without an internet connection.'
        : filterSummary
          ? `No files are currently indexed under ${escHtml(filterSummary)}. New Drive uploads appear automatically after the daily sync.`
          : 'No files are currently in the repository.';

  let actionsHtml = '';
  if (isScopedQueryEmpty) {
    actionsHtml = `
      <div class="state-actions">
        <button type="button" id="btn-search-all-materials" class="btn-state-action">Search all materials (${globalCount})</button>
        <button type="button" id="btn-clear-filters" class="btn-state-action-secondary">Reset search &amp; filters</button>
      </div>
    `;
  } else if (trimmedQuery || hasFilters) {
    actionsHtml = '<button type="button" id="btn-clear-filters" class="btn-state-action">Reset all filters</button>';
  }

  return `
    <div class="state-panel">
      <div class="state-icon" aria-hidden="true">
        <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg>
      </div>
      <p class="state-title">${title}</p>
      <p class="state-sub">${subtitle}</p>
      ${actionsHtml}
    </div>
  `;
}

// ── Filter Actions & Bottom Sheets ────────────────────────────────────────────

const FACET_CONFIG = {
  dept: { title: 'Select Department', getSelect: () => dom.filterDept },
  type: { title: 'Select Category', getSelect: () => dom.filterType },
  level: { title: 'Select Level', getSelect: () => dom.filterLevel },
};

function applyFilterMutation(filterKey, value) {
  if (filterKey === 'offlineOnly') {
    toggleOfflineOnlyFilter(Boolean(value));
    return;
  }
  state.filters[filterKey] = value;
  state.usingSavedPrefs = false;
  state.visibleLimit = PAGE_SIZE;

  syncFilterControlsUI();
  syncUrlAndPrefs();
  renderResults();
}

function clearFiltersKeepQuery() {
  state.filters = { dept: '', level: '', sem: '', type: '', year: '', offlineOnly: false };
  state.usingSavedPrefs = false;
  state.visibleLimit = PAGE_SIZE;

  syncFilterControlsUI();
  syncUrlAndPrefs();
  renderResults();
}

function clearAllFilters() {
  state.filters = { dept: '', level: '', sem: '', type: '', year: '', offlineOnly: false };
  state.query = '';
  state.usingSavedPrefs = false;
  state.searchResults = null;
  state.visibleLimit = PAGE_SIZE;
  state.latestSearchRequestId += 1;

  dom.searchInput.value = '';
  updateSearchDecorators();
  syncFilterControlsUI();
  syncUrlAndPrefs();
  renderResults();
}

function openFacetSheet(facetKey, triggerBtn = null) {
  const cfg = FACET_CONFIG[facetKey];
  if (!cfg || !dom.facetSheet || !dom.facetSheetOptions) return;
  const sourceSelect = cfg.getSelect();
  if (!sourceSelect) return;

  state.activeFacetKey = facetKey;
  state.facetTriggerBtn = triggerBtn || null;
  if (dom.facetSheetTitle) {
    dom.facetSheetTitle.textContent = cfg.title;
  }

  const currentVal = state.filters[facetKey] || '';
  const frag = document.createDocumentFragment();
  for (const opt of sourceSelect.options) {
    const selected = opt.value === currentVal;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `facet-option-btn${selected ? ' is-selected' : ''}`;
    btn.dataset.facetValue = opt.value;
    btn.setAttribute('role', 'option');
    btn.setAttribute('aria-selected', selected ? 'true' : 'false');
    btn.innerHTML = `
      <span class="facet-option-label">${escHtml(opt.textContent || '')}</span>
      ${selected ? '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12" /></svg>' : ''}
    `;
    frag.appendChild(btn);
  }

  dom.facetSheetOptions.innerHTML = '';
  dom.facetSheetOptions.appendChild(frag);
  if (!dom.facetSheet.open) {
    dom.facetSheet.showModal();
  }
  syncDialogLockClass();
}

function closeFacetSheet({ restoreFocus = true } = {}) {
  const trigger = state.facetTriggerBtn;
  state.activeFacetKey = '';
  state.facetTriggerBtn = null;
  if (dom.facetSheet?.open) {
    dom.facetSheet.close();
  }
  syncDialogLockClass();
  if (restoreFocus && trigger && typeof trigger.focus === 'function') {
    trigger.focus();
  }
}

function openFilterSheet() {
  if (!dom.filterSheet || dom.filterSheet.open) return;
  syncFilterControlsUI();
  dom.filterSheet.showModal();
  syncDialogLockClass();
}

function closeFilterSheet() {
  if (!dom.filterSheet || !dom.filterSheet.open) return;
  dom.filterSheet.close();
  syncDialogLockClass();
}

// ── Reader Controls Wiring ────────────────────────────────────────────────────

function syncDisplayBarUI() {
  const prefs = window.FocitStorage.ReaderPrefsStore.get();
  dom.readerDisplayBar?.querySelectorAll('[data-reader-theme-btn]').forEach((btn) => {
    const active = btn.dataset.readerThemeBtn === prefs.theme;
    btn.classList.toggle('is-active', active);
    btn.setAttribute('aria-pressed', active ? 'true' : 'false');
  });
  dom.readerDisplayBar?.querySelectorAll('[data-reader-zoom]').forEach((btn) => {
    const active = String(prefs.zoomMode) === btn.dataset.readerZoom;
    btn.classList.toggle('is-active', active);
    btn.setAttribute('aria-pressed', active ? 'true' : 'false');
  });
  if (dom.readerZoomLabel) {
    if (prefs.zoomMode === 'fit-width') {
      dom.readerZoomLabel.textContent = 'Fit W';
    } else if (prefs.zoomMode === 'fit-page') {
      dom.readerZoomLabel.textContent = 'Fit P';
    } else {
      dom.readerZoomLabel.textContent = `${Math.round(Number(prefs.zoomMode) * 100)}%`;
    }
  }
  if (dom.readerFontFamily) {
    dom.readerFontFamily.textContent = prefs.fontFamily === 'serif' ? 'Sans' : 'Serif';
  }
  if (dom.readerLineHeight) {
    dom.readerLineHeight.textContent = `${Number(prefs.lineHeight || 1.7).toFixed(1)}×`;
  }
}

function wireReaderEvents() {
  dom.readerClose?.addEventListener('click', () => {
    readerController.close();
    syncDialogLockClass();
  });

  dom.readerLoadingCancel?.addEventListener('click', () => {
    readerController.close();
    syncDialogLockClass();
  });

  dom.readerDialog?.addEventListener('cancel', (e) => {
    e.preventDefault();
    if (readerController.isFindBarOpen()) {
      readerController.closeFindBar({ clear: true, restoreFocus: true });
      return;
    }
    if (readerController.isFocusMode()) {
      readerController.toggleFocusMode(false);
      return;
    }
    readerController.close();
    syncDialogLockClass();
  });

  dom.readerDialog?.addEventListener('close', () => {
    syncDialogLockClass();
  });

  dom.readerDialog?.addEventListener('click', (e) => {
    if (e.target === dom.readerDialog) {
      readerController.close();
      syncDialogLockClass();
    }
  });

  dom.readerBtnOffline?.addEventListener('click', () => {
    readerController.toggleSaveOffline();
  });

  dom.readerBtnDone?.addEventListener('click', () => {
    readerController.toggleMarkCompleted();
  });

  dom.readerBtnDownload?.addEventListener('click', () => {
    if (readerController.currentResource) {
      openDownloadMenu(readerController.currentResource, dom.readerBtnDownload);
    }
  });

  dom.btnDownloadMenuClose?.addEventListener('click', () => closeDownloadMenu());
  dom.downloadMenuDialog?.addEventListener('click', (e) => {
    if (e.target === dom.downloadMenuDialog) {
      closeDownloadMenu();
    }
  });
  dom.downloadMenuDialog?.addEventListener('close', () => {
    state.downloadMenuResource = null;
    syncDialogLockClass();
  });
  dom.btnMenuDownloadLocal?.addEventListener('click', () => {
    const resource = state.downloadMenuResource;
    closeDownloadMenu({ restoreFocus: false });
    if (resource) {
      handleResourceDownload(resource);
    }
  });
  dom.linkMenuOpenDrive?.addEventListener('click', () => {
    setTimeout(() => closeDownloadMenu({ restoreFocus: false }), 0);
  });

  dom.readerBtnSearch?.addEventListener('click', () => {
    if (readerController.isFindBarOpen()) {
      readerController.closeFindBar({ clear: true, restoreFocus: false });
    } else {
      readerController.openFindBar();
    }
  });

  let findDebounceTimer = null;
  dom.readerFindInput?.addEventListener('input', (e) => {
    const query = e.target.value;
    clearTimeout(findDebounceTimer);
    findDebounceTimer = setTimeout(() => {
      readerController.runSearch(query);
    }, 220);
  });

  dom.readerFindInput?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && e.shiftKey) {
      e.preventDefault();
      readerController.prevMatch();
    }
  });

  dom.readerFindBar?.addEventListener('submit', (e) => {
    e.preventDefault();
    clearTimeout(findDebounceTimer);
    const val = dom.readerFindInput?.value || '';
    if (readerController.searchState?.query === window.FocitReaderSearch?.normalizeQuery?.(val) &&
      (readerController.searchState?.matches?.length || 0) > 0) {
      readerController.nextMatch();
    } else {
      readerController.runSearch(val);
    }
  });

  dom.readerFindPrev?.addEventListener('click', () => readerController.prevMatch());
  dom.readerFindNext?.addEventListener('click', () => readerController.nextMatch());
  dom.readerFindScanFull?.addEventListener('click', () => {
    readerController.runSearch(dom.readerFindInput?.value || '', { fullScan: true });
  });
  dom.readerFindCancel?.addEventListener('click', () => readerController.cancelSearch());
  dom.readerFindClose?.addEventListener('click', () => {
    clearTimeout(findDebounceTimer);
    readerController.closeFindBar({ clear: true, restoreFocus: true });
  });

  dom.readerBtnFocus?.addEventListener('click', () => {
    readerController.toggleFocusMode();
  });

  dom.readerExitFocus?.addEventListener('click', (e) => {
    e.stopPropagation();
    readerController.toggleFocusMode(false);
  });

  dom.readerViewport?.addEventListener('click', (e) => {
    if (!readerController.isOpen()) return;
    if (e.target.closest('button, a, input, select, .reader-error-card, .reader-slide-card, .pdf-slot-error, .reader-text-subbar')) {
      return;
    }
    const sel = typeof window !== 'undefined' && window.getSelection ? window.getSelection() : null;
    if (sel && String(sel.toString() || '').trim().length > 0) {
      return;
    }
    if (readerController.capabilities?.supportsPages || readerController.capabilities?.supportsTypography) {
      readerController.toggleFocusMode();
    }
  });

  dom.readerBtnDisplay?.addEventListener('click', () => {
    const hidden = dom.readerDisplayBar.classList.toggle('hidden');
    dom.readerBtnDisplay.setAttribute('aria-expanded', hidden ? 'false' : 'true');
    syncDisplayBarUI();
  });

  dom.readerBtnFullscreen?.addEventListener('click', () => {
    readerController.toggleFullscreen();
  });

  document.addEventListener('fullscreenchange', () => {
    readerController.syncFullscreenUI();
  });

  dom.readerDisplayBar?.addEventListener('click', (e) => {
    const themeBtn = e.target.closest('[data-reader-theme-btn]');
    if (themeBtn) {
      readerController.setTheme(themeBtn.dataset.readerThemeBtn);
      syncDisplayBarUI();
      return;
    }

    const zoomBtn = e.target.closest('[data-reader-zoom]');
    if (zoomBtn) {
      const val = zoomBtn.dataset.readerZoom;
      const nextZoom = (val === 'fit-width' || val === 'fit-page') ? val : Number(val);
      readerController.setZoom(nextZoom);
      syncDisplayBarUI();
    }
  });

  dom.readerZoomOut?.addEventListener('click', () => {
    readerController.stepZoom(-1);
    syncDisplayBarUI();
  });

  dom.readerZoomIn?.addEventListener('click', () => {
    readerController.stepZoom(1);
    syncDisplayBarUI();
  });

  dom.readerFontDec?.addEventListener('click', () => readerController.adjustFontSize(-1));
  dom.readerFontInc?.addEventListener('click', () => readerController.adjustFontSize(1));
  dom.readerFontFamily?.addEventListener('click', () => {
    readerController.toggleFontFamily();
    syncDisplayBarUI();
  });
  dom.readerLineHeight?.addEventListener('click', () => {
    readerController.cycleLineHeight();
    syncDisplayBarUI();
  });

  // PDF Scrubber & Jump-to-Page
  dom.readerPagePrev?.addEventListener('click', () => {
    const curr = Number(dom.readerPageRange?.value || 1);
    readerController.jumpToPage(Math.max(1, curr - 1));
  });

  dom.readerPageNext?.addEventListener('click', () => {
    const curr = Number(dom.readerPageRange?.value || 1);
    const max = Number(dom.readerPageRange?.max || 1);
    readerController.jumpToPage(Math.min(max, curr + 1));
  });

  dom.readerPageRange?.addEventListener('input', (e) => {
    const page = Number(e.target.value);
    const max = Number(dom.readerPageRange?.max || 1);
    if (dom.readerPageLabel) dom.readerPageLabel.textContent = `Page ${page} / ${max}`;
    if (dom.readerPageInput) dom.readerPageInput.value = String(page);
  });

  dom.readerPageRange?.addEventListener('change', (e) => {
    readerController.jumpToPage(Number(e.target.value));
  });

  dom.readerPageInput?.addEventListener('change', (e) => {
    readerController.jumpToPage(Number(e.target.value));
  });
}

// ── Event Wiring ──────────────────────────────────────────────────────────────

function toggleOfflineOnlyFilter(forceValue = null) {
  const nextVal = forceValue === null ? !state.filters.offlineOnly : Boolean(forceValue);
  state.filters.offlineOnly = nextVal;
  state.usingSavedPrefs = false;
  state.visibleLimit = PAGE_SIZE;
  syncFilterControlsUI();
  renderResults();
}

function init() {
  readStateFromUrlOrStorage();
  syncFilterControlsUI();
  syncOnlineStatusUI();
  wireReaderEvents();

  window.addEventListener('online', syncOnlineStatusUI);
  window.addEventListener('offline', syncOnlineStatusUI);

  if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('/sw.js').catch(() => { });
    });
  }

  dom.btnBannerOfflineOnly?.addEventListener('click', () => {
    toggleOfflineOnlyFilter(true);
  });

  dom.btnFilterOffline?.addEventListener('click', () => {
    toggleOfflineOnlyFilter();
  });

  // Desktop dropdown selects
  dom.filterBar?.addEventListener('change', (e) => {
    const select = e.target.closest('select.filter-select');
    if (!select || !select.dataset.filter) return;
    applyFilterMutation(select.dataset.filter, select.value);
  });

  // Mobile facet trigger bar
  dom.mobileChipBar?.addEventListener('click', (e) => {
    const removeBtn = e.target.closest('[data-remove-filter]');
    if (removeBtn) {
      applyFilterMutation(removeBtn.dataset.removeFilter, '');
      return;
    }

    const facetBtn = e.target.closest('[data-facet-open]');
    if (facetBtn) {
      openFacetSheet(facetBtn.dataset.facetOpen, facetBtn);
      return;
    }

    if (e.target.closest('#btn-open-filter-sheet')) {
      openFilterSheet();
      return;
    }

    if (e.target.closest('[data-quick-offline]')) {
      toggleOfflineOnlyFilter();
    }
  });

  // Always-visible active filter pills bar (desktop + mobile)
  dom.activeFiltersBar?.addEventListener('click', (e) => {
    const removeBtn = e.target.closest('[data-remove-filter]');
    if (removeBtn) {
      const key = removeBtn.dataset.removeFilter;
      if (key === 'offlineOnly') {
        toggleOfflineOnlyFilter(false);
      } else {
        applyFilterMutation(key, '');
      }
      return;
    }

    if (e.target.closest('#btn-clear-filter-pills')) {
      clearFiltersKeepQuery();
    }
  });

  // Scoped search recovery banner
  dom.searchScopeBanner?.addEventListener('click', (e) => {
    if (e.target.closest('#btn-expand-search-scope')) {
      clearFiltersKeepQuery();
    }
  });

  // Lightweight single-facet option sheet (1-tap apply & close)
  dom.facetSheetOptions?.addEventListener('click', (e) => {
    const optBtn = e.target.closest('[data-facet-value]');
    if (!optBtn || !state.activeFacetKey) return;
    const key = state.activeFacetKey;
    const val = optBtn.dataset.facetValue || '';
    applyFilterMutation(key, val);
    closeFacetSheet({ restoreFocus: false });
    const focusTarget = dom.mobileChipBar?.querySelector(`[data-facet-open="${key}"]`);
    if (focusTarget && typeof focusTarget.focus === 'function') {
      focusTarget.focus();
    }
  });
  dom.btnFacetSheetClose?.addEventListener('click', () => closeFacetSheet({ restoreFocus: true }));
  dom.facetSheet?.addEventListener('click', (e) => {
    if (e.target === dom.facetSheet) closeFacetSheet({ restoreFocus: true });
  });
  dom.facetSheet?.addEventListener('close', () => {
    state.activeFacetKey = '';
    syncDialogLockClass();
  });

  // Mobile bottom-sheet filter drawer
  dom.filterSheet?.addEventListener('change', (e) => {
    const select = e.target.closest('select[data-sheet-filter]');
    if (!select) return;
    applyFilterMutation(select.dataset.sheetFilter, select.value);
  });
  dom.btnSheetClose?.addEventListener('click', closeFilterSheet);
  dom.btnSheetApply?.addEventListener('click', closeFilterSheet);
  dom.btnSheetReset?.addEventListener('click', () => {
    clearAllFilters();
    closeFilterSheet();
  });
  dom.filterSheet?.addEventListener('click', (e) => {
    if (e.target === dom.filterSheet) closeFilterSheet();
  });
  dom.filterSheet?.addEventListener('close', syncDialogLockClass);

  // Continue Reading shelf clicks
  dom.continueList?.addEventListener('click', (e) => {
    const card = e.target.closest('[data-continue-doc-id]');
    if (!card) return;
    const res = state.resourceById.get(card.dataset.continueDocId);
    if (res) {
      readerController.open(res, { triggerBtn: card });
    }
  });

  // Reset Filters button
  dom.btnResetFilters.addEventListener('click', clearAllFilters);

  // "Show All" button inside saved-preferences notice
  dom.savedPrefsNotice.addEventListener('click', (e) => {
    if (e.target.closest('#btn-show-all-prefs')) {
      clearAllFilters();
    }
  });

  // Search input
  dom.searchInput.addEventListener('input', (e) => {
    state.query = e.target.value;
    updateSearchDecorators();
    syncFilterControlsUI();
    syncUrlAndPrefs();
    dispatchSearch(state.query);
  });

  dom.searchClear.addEventListener('click', () => {
    state.query = '';
    dom.searchInput.value = '';
    updateSearchDecorators();
    syncFilterControlsUI();
    syncUrlAndPrefs();
    dispatchSearchImmediate('');
    dom.searchInput.focus();
  });

  // Track open/closed accordions so progress updates and pagination never reset them
  dom.resultsGrid.addEventListener('toggle', (e) => {
    const details = e.target;
    if (!details || !details.classList?.contains('course-group')) return;
    const key = details.dataset.groupKey;
    if (!key) return;
    if (details.open) {
      state.openCourseKeys.add(key);
      state.closedCourseKeys.delete(key);
    } else {
      state.openCourseKeys.delete(key);
      state.closedCourseKeys.add(key);
    }
  }, true);

  // Results delegated actions (Contract #4: non-nested button delegation + stopPropagation)
  dom.resultsGrid.addEventListener('click', (e) => {
    const tabBtn = e.target.closest('[data-course-tab]');
    if (tabBtn) {
      const groupEl = tabBtn.closest('.course-group');
      if (groupEl) {
        const selectedType = tabBtn.dataset.courseTab || '';
        state.courseCategoryTab.set(groupEl.dataset.groupKey, selectedType);
        applyCourseCategoryVisibility(groupEl, selectedType);
      }
      return;
    }

    const actionEl = e.target.closest('[data-action]');
    if (actionEl) {
      const action = actionEl.dataset.action;
      const resId = actionEl.dataset.resourceId;
      const resource = state.resourceById.get(resId);
      if (!resource) return;

      if (action === 'download') {
        e.stopPropagation();
        openDownloadMenu(resource, actionEl);
        return;
      }

      if (action === 'toggle-done') {
        e.stopPropagation();
        const curr = window.FocitStorage.ProgressStore.get(resId);
        const nextDone = !Boolean(curr?.completed);
        window.FocitStorage.ProgressStore.markCompleted(resId, nextDone, {
          fileId: resource.fileId,
          courseCode: resource.courseCode,
          title: resource.fileName || resource.courseTitle,
          fileExt: resource.fileExt,
        });
        patchProgressAndOfflineUI();
        return;
      }

      if (action === 'read') {
        readerController.open(resource, { triggerBtn: actionEl });
        return;
      }
    }

    if (e.target.closest('#btn-search-all-materials')) {
      clearFiltersKeepQuery();
      return;
    }

    if (e.target.closest('#btn-clear-filters')) {
      clearAllFilters();
      return;
    }

    if (e.target.closest('#btn-retry-load')) {
      updateStatus('loading', 'Retrying…');
      loadManifestDirectly();
    }
  });

  // Pagination
  dom.btnLoadMore.addEventListener('click', () => {
    state.visibleLimit += PAGE_SIZE;
    renderResults();
  });

  // Shareable URL copy button
  dom.btnCopyLink.addEventListener('click', async () => {
    const url = window.location.href;
    try {
      await navigator.clipboard.writeText(url);
      dom.btnCopyLink.classList.add('copied');
      dom.copyLinkLabel.textContent = 'Copied!';
      setTimeout(() => {
        dom.btnCopyLink.classList.remove('copied');
        dom.copyLinkLabel.textContent = 'Copy Link';
      }, 2000);
    } catch (_) {
      window.prompt('Copy this link to share:', url);
    }
  });

  // Keyboard shortcuts: Ctrl+F finds inside open reader; '/' focuses global search; F/Arrows/+/- in reader
  document.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && !e.altKey && (e.key === 'f' || e.key === 'F') && readerController.isOpen()) {
      if (readerController.capabilities?.supportsSearch) {
        e.preventDefault();
        readerController.openFindBar();
      }
      return;
    }

    const tag = document.activeElement?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;

    if (readerController.isOpen()) {
      if ((e.key === 'f' || e.key === 'F') && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        readerController.toggleFullscreen();
        return;
      }
      if (readerController.capabilities?.supportsPages) {
        if (e.key === 'ArrowLeft') {
          e.preventDefault();
          const curr = Number(dom.readerPageRange?.value || 1);
          readerController.jumpToPage(Math.max(1, curr - 1));
          return;
        }
        if (e.key === 'ArrowRight') {
          e.preventDefault();
          const curr = Number(dom.readerPageRange?.value || 1);
          const max = Number(dom.readerPageRange?.max || 1);
          readerController.jumpToPage(Math.min(max, curr + 1));
          return;
        }
        if ((e.key === '+' || e.key === '=') && !e.ctrlKey && !e.metaKey) {
          e.preventDefault();
          readerController.stepZoom(1);
          syncDisplayBarUI();
          return;
        }
        if ((e.key === '-' || e.key === '_') && !e.ctrlKey && !e.metaKey) {
          e.preventDefault();
          readerController.stepZoom(-1);
          syncDisplayBarUI();
          return;
        }
      }
    }

    const anyDialogOpen = Boolean(document.querySelector('dialog[open]'));
    if (e.key === '/' && !anyDialogOpen && document.activeElement !== dom.searchInput) {
      e.preventDefault();
      dom.searchInput.focus();
    }
  });

  // Sync browser back/forward navigation (closes reader on hardware back button)
  window.addEventListener('popstate', () => {
    const params = new URLSearchParams(window.location.search);
    const docId = params.get('doc') || '';

    if (!docId && readerController.isOpen()) {
      readerController.close({ fromPopstate: true });
      syncDialogLockClass();
      return;
    }

    if (docId && state.indexReady) {
      const target = state.resourceById.get(docId);
      if (target) {
        if (!readerController.isOpen() || readerController.currentResource?.id !== docId) {
          readerController.open(target, { skipHistoryPush: true });
        }
        return;
      } else {
        clearDocFromUrl();
        showAppToast('Requested document link is unavailable or has moved.');
      }
    }

    readStateFromUrlOrStorage();
    syncFilterControlsUI();
    dispatchSearchImmediate(state.query);
  });

  createWorker();
}

init();
