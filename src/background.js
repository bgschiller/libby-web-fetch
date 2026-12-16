// @ts-check
/// <reference types="chrome"/>

// @ts-ignore - importScripts is available in the service worker global scope
importScripts("logger.js");

const bgLogger = /** @type {any} */ (globalThis).LibbyLogger;
if (bgLogger) {
  bgLogger.install("background", { persist: true });
  bgLogger.restorePersisted();
}

// Background service worker for Libby audiobook downloads

/** @type {{isDownloading: boolean, mode: string, bookTitle: string, kebabTitle: string, downloadedUrls: Set<string>, pendingUrls: Set<string>, fileCount: number, tabId: number|null, currentPercent: number, expectedDuration: string, nextRuleId: number, spineData: Array<any>, spineByPartId: {[key: string]: any}, spineWithTimes: Array<any>, missingFiles: Array<any>, capturedRequests: Array<{tabId: number, url: string, baseUrl: string}>}} */
const state = {
  isDownloading: false,
  mode: "listen-along", // "listen-along" (passive) or "skip-through" (fast)
  bookTitle: "",
  kebabTitle: "",
  downloadedUrls: new Set(),
  pendingUrls: new Set(), // URLs currently being processed (to prevent race conditions)
  fileCount: 0,
  tabId: null,
  currentPercent: 0,
  expectedDuration: "",
  nextRuleId: 1,
  spineData: [],
  spineByPartId: {},
  spineWithTimes: [],  // spine entries with cumulative start times, for gap detection
  missingFiles: [],     // files declared in manifest but not downloaded
  capturedRequests: [],
};

const DOWNLOAD_STATE_KEY = "downloadState";

/**
 * Fields of `state` that are serializable to chrome.storage.session.
 * Sets are stored as arrays and rehydrated on restore.
 */
function serializeState(/** @type {typeof state} */ s) {
  return {
    isDownloading: s.isDownloading,
    mode: s.mode,
    bookTitle: s.bookTitle,
    kebabTitle: s.kebabTitle,
    fileCount: s.fileCount,
    tabId: s.tabId,
    currentPercent: s.currentPercent,
    expectedDuration: s.expectedDuration,
    nextRuleId: s.nextRuleId,
    downloadedUrls: Array.from(s.downloadedUrls),
    pendingUrls: Array.from(s.pendingUrls),
    spineData: s.spineData,
    spineByPartId: s.spineByPartId,
    spineWithTimes: s.spineWithTimes,
    missingFiles: s.missingFiles,
    capturedRequests: s.capturedRequests,
  };
}

/**
 * Reapply persisted state into the live `state` object.
 */
function restoreState(/** @type {any} */ stored) {
  const src = /** @type {any} */ (stored);
  if (!src || typeof src !== "object") return;

  if (typeof src.isDownloading === "boolean") state.isDownloading = src.isDownloading;
  if (typeof src.mode === "string") state.mode = src.mode;
  if (typeof src.bookTitle === "string") state.bookTitle = src.bookTitle;
  if (typeof src.kebabTitle === "string") state.kebabTitle = src.kebabTitle;
  if (typeof src.fileCount === "number") state.fileCount = src.fileCount;
  if (typeof src.tabId === "number") state.tabId = src.tabId;
  if (typeof src.currentPercent === "number") state.currentPercent = src.currentPercent;
  if (typeof src.expectedDuration === "string") state.expectedDuration = src.expectedDuration;
  if (typeof src.nextRuleId === "number") state.nextRuleId = src.nextRuleId;
  if (Array.isArray(src.downloadedUrls)) state.downloadedUrls = new Set(src.downloadedUrls);
  if (Array.isArray(src.pendingUrls)) state.pendingUrls = new Set(src.pendingUrls);
  if (Array.isArray(src.spineData)) state.spineData = src.spineData;
  if (src.spineByPartId && typeof src.spineByPartId === "object" && !Array.isArray(src.spineByPartId)) state.spineByPartId = src.spineByPartId;
  if (Array.isArray(src.spineWithTimes)) state.spineWithTimes = src.spineWithTimes;
  if (Array.isArray(src.missingFiles)) state.missingFiles = src.missingFiles;

  if (Array.isArray(src.capturedRequests)) {
    for (const r of src.capturedRequests) {
      if (r && typeof r.tabId === "number" && typeof r.url === "string" && typeof r.baseUrl === "string") {
        const exists = state.capturedRequests.some(
          (c) => c.tabId === r.tabId && c.baseUrl === r.baseUrl
        );
        if (!exists) state.capturedRequests.push(r);
      }
    }
  }

  console.log(
    "[libby-fetch] Restored download state: downloading=", state.isDownloading,
    ", files=", state.fileCount,
    ", captured=", state.capturedRequests.length
  );
}

/**
 * Persist the full download state so it survives service worker restarts.
 * Uses chrome.storage.session because in-progress state should not outlive the
 * browser session.
 */
function persistState() {
  if (!chrome.storage.session) return;
  const snapshot = serializeState(state);
  chrome.storage.session.set({ [DOWNLOAD_STATE_KEY]: snapshot })
    .then(() => {
      // Recompute badge from restored state so the icon never disagrees
      // with what the popup will show.
      updateBadge();
    })
    .catch((err) => {
      console.error("[libby-fetch] Failed to persist download state:", err);
    });
}

/**
 * Reset the download state to a clean slate. Used when the user dismisses the
 * "Download Complete!" view, so a completed download doesn't keep resurfacing
 * when the popup is reopened or refreshed.
 */
function resetDownloadState() {
  state.isDownloading = false;
  state.mode = "listen-along";
  state.bookTitle = "";
  state.kebabTitle = "";
  state.downloadedUrls.clear();
  state.pendingUrls.clear();
  state.fileCount = 0;
  state.tabId = null;
  state.currentPercent = 0;
  state.expectedDuration = "";
  state.nextRuleId = 1;
  state.spineData = [];
  state.spineByPartId = {};
  state.spineWithTimes = [];
  state.missingFiles = [];
  state.capturedRequests = [];

  clearBlockRules();
  persistState();

  chrome.action.setBadgeText({ text: "" });
  console.log("[libby-fetch] Download state reset");
}

/**
 * Reconcile state.nextRuleId against the rules Chrome has already persisted.
 * DeclarativeNetRequest rules survive service-worker restarts, but
 * state.nextRuleId is in-memory (and may be saved a step behind), so on
 * resume the two can drift, causing updateDynamicRules to reject new rules
 * with colliding IDs. Call on worker startup after restoring state.
 */
async function reconcileNextRuleId() {
  try {
    const rules = await chrome.declarativeNetRequest.getDynamicRules();
    let maxId = 0;
    for (const r of rules) {
      if (typeof r.id === "number" && r.id > maxId) maxId = r.id;
    }
    state.nextRuleId = maxId + 1;
    if (maxId > 0) {
      console.log("[libby-fetch] Reconciled next rule id to", state.nextRuleId, "(existing rules:", maxId, ")");
    }
  } catch (err) {
    console.error("[libby-fetch] Failed to reconcile rule ids:", err);
  }
}

// Restore persisted download state before anything else can query it.
if (chrome.storage.session) {
  chrome.storage.session.get(DOWNLOAD_STATE_KEY).then((result) => {
    restoreState(result?.[DOWNLOAD_STATE_KEY]);
    // Reconcile the badge with restored state so the icon never disagrees
    // with what the popup will show.
    updateBadge();
    // Re-sync the rule-id counter against Chrome's persisted rules so
    // future blockUrl() calls don't collide on IDs.
    reconcileNextRuleId();
  }).catch((err) => {
    console.error("[libby-fetch] Failed to restore download state:", err);
  });
}

// URL patterns for audio files
const AUDIO_URL_PATTERNS = [
  /^https:\/\/odrmediaclips\.cachefly\.net/,
  /^https:\/\/audioclips\.cdn\.overdrive\.com/,
];

/**
 * @param {string} str
 * @returns {string}
 */
function toKebabCase(str) {
  return str
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, "")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
}

/**
 * Extract a normalized identifier for deduplication.
 * Audio URLs have a badurl parameter that's base64-encoded and contains the actual file path.
 * Example: ...;badurl=aHR0cHM6Ly9vZnMt...;... decodes to https://ofs-.../Part01.mp3
 * We extract the Part number (e.g., "Part01") as the unique identifier.
 * @param {string} url
 * @returns {string}
 */
function getBaseUrl(url) {
  try {
    // Try to extract the badurl parameter which contains the actual file identifier.
    // The badurl value is URL-safe base64 (uses _ and - instead of / and +).
    const badUrlMatch = url.match(/badurl=([^;/]+)/);
    if (badUrlMatch) {
      // Convert URL-safe base64 to standard base64 for atob
      const b64 = badUrlMatch[1].replace(/_/g, '/').replace(/-/g, '+');
      const decoded = atob(b64);
      // Extract the Part number (e.g., Part01, Part02)
      const partMatch = decoded.match(/Part(\d+)\.mp3/i);
      if (partMatch) {
        return 'Part' + partMatch[1];
      }
      // Fallback: use the decoded filename
      const filenameMatch = decoded.match(/([^/]+\.mp3)$/i);
      if (filenameMatch) {
        return filenameMatch[1];
      }
    }
  } catch (e) {
    console.log("[libby-fetch] Error decoding URL:", /** @type {Error} */ (e).message);
  }

  // Fallback: use the path from the URL
  const urlObj = new URL(url);
  const pathParts = urlObj.pathname.split('/');
  return pathParts[pathParts.length - 1] || url;
}

/**
 * Extract the Part suffix from a spine entry's path.
 * e.g. "%7BGUID%7DFmt425-Part01.mp3" -> "Part01.mp3"
 * @param {{path: string}} entry
 * @returns {string}
 */
function extractPartSuffix(entry) {
  const decoded = decodeURIComponent(entry.path);
  const match = decoded.match(/Part(\d+)\.mp3$/i);
  if (match) return match[1] + '.mp3';  // e.g., "08.mp3" instead of "Part08.mp3"
  // Fallback: filename after last / or \
  return decoded.replace(/.*[/\\]/, '') || decoded;
}

/**
 * Add a blocking rule for a URL to prevent duplicate requests
 * @param {string} baseUrl
 */
async function blockUrl(baseUrl) {
  const ruleId = state.nextRuleId++;

  try {
    await chrome.declarativeNetRequest.updateDynamicRules({
      addRules: [{
        id: ruleId,
        priority: 1,
        action: { type: /** @type {chrome.declarativeNetRequest.RuleActionType} */ ("block") },
        condition: {
          urlFilter: baseUrl,
          resourceTypes: /** @type {chrome.declarativeNetRequest.ResourceType[]} */ (["media", "xmlhttprequest", "other"])
        }
      }],
      removeRuleIds: []
    });
    console.log("[libby-fetch] Added block rule", ruleId, "for", baseUrl);
  } catch (err) {
    console.error("[libby-fetch] Failed to add block rule:", err);
  }
}

/**
 * Clear all blocking rules (called when download starts or stops)
 */
async function clearBlockRules() {
  try {
    const rules = await chrome.declarativeNetRequest.getDynamicRules();
    const ruleIds = rules.map(r => r.id);
    if (ruleIds.length > 0) {
      await chrome.declarativeNetRequest.updateDynamicRules({
        removeRuleIds: ruleIds,
        addRules: []
      });
      console.log("[libby-fetch] Cleared", ruleIds.length, "block rules");
    }
  } catch (err) {
    console.error("[libby-fetch] Failed to clear block rules:", err);
  }
  state.nextRuleId = 1;
}

/**
 * @param {string} url
 * @returns {boolean}
 */
function isAudioUrl(url) {
  return AUDIO_URL_PATTERNS.some((pattern) => pattern.test(url));
}

/**
 * Persist captured requests so they survive service worker restarts.
 */
function persistCapturedRequests() {
  persistState();
}

/**
 * Record an audio request that fired before the user clicked "Start Download".
 * These are processed (downloaded) once the user starts a download for this tab.
 * @param {number} tabId
 * @param {string} url
 * @param {string} baseUrl
 */
function captureRequest(tabId, url, baseUrl) {
  const alreadyCaptured = state.capturedRequests.some(
    (r) => r.tabId === tabId && r.baseUrl === baseUrl
  );
  if (alreadyCaptured) return;
  state.capturedRequests.push({ tabId, url, baseUrl });
  persistCapturedRequests();
}

/**
 * Remove captured requests for a tab (e.g. when it navigates or closes).
 * @param {number} tabId
 */
function clearCapturedRequestsForTab(tabId) {
  const before = state.capturedRequests.length;
  state.capturedRequests = state.capturedRequests.filter((r) => r.tabId !== tabId);
  if (state.capturedRequests.length !== before) {
    persistCapturedRequests();
  }
}

/**
 * Load spine data from page context and build the partId lookup map.
 * @param {number} tabId
 * @returns {Promise<void>}
 */
async function loadSpineData(tabId) {
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      world: "MAIN",
      func: () => {
        try {
          // @ts-ignore
          return window.BIF?.map?.spine || [];
        } catch (e) {
          return [];
        }
      }
    });
    // The player (and window.BIF) lives in an iframe on *.listen.libbyapp.com,
    // so scan all frames for the one that actually returned spine data.
    let spine = [];
    for (const result of results || []) {
      if (Array.isArray(result?.result) && result.result.length > 0) {
        spine = result.result;
        break;
      }
    }
    state.spineData = spine;
    state.spineByPartId = {};
    for (const entry of spine) {
      const decoded = decodeURIComponent(entry.path);
      const partMatch = decoded.match(/Part(\d+)\.mp3/i);
      if (partMatch) {
        state.spineByPartId['Part' + partMatch[1]] = entry;
      }
    }
    console.log("[libby-fetch] Loaded spine:", state.spineData.length, "entries");
  } catch (err) {
    console.error("[libby-fetch] Failed to load spine data:", err);
    state.spineData = [];
    state.spineByPartId = {};
  }
}

/**
 * Download the manifest JSON file listing all expected audio parts with their time spans.
 */
function downloadManifest() {
  if (state.spineData.length === 0) {
    console.log("[libby-fetch] No spine data available, skipping manifest download");
    return;
  }

  let cumulativeTime = 0;
  /** @type {Array<{filename: string, startTime: number, duration: number, endTime: number, byteSize: any, bitrate: any, spinePosition: any, path: string, cumulativeStartTime: number}>} */
  const filesWithTimes = [];
  const files = state.spineData.map(entry => {
    const suffix = extractPartSuffix(entry);
    const duration = entry['audio-duration'] || 0;
    const file = {
      filename: `${state.kebabTitle}-${suffix}`,
      startTime: cumulativeTime,
      duration,
      endTime: cumulativeTime + duration,
      byteSize: entry['-odread-file-bytes'],
      bitrate: entry['audio-bitrate'],
      spinePosition: entry['-odread-spine-position'],
      path: entry.path,
    };
    cumulativeTime += duration;
    filesWithTimes.push({ ...file, cumulativeStartTime: cumulativeTime - duration });
    return file;
  });

  // Store spine entries with cumulative start times for gap detection later
  state.spineWithTimes = filesWithTimes;

  const manifest = {
    bookTitle: state.bookTitle,
    kebabTitle: state.kebabTitle,
    generatedAt: new Date().toISOString(),
    totalDuration: cumulativeTime,
    files,
  };

  const json = JSON.stringify(manifest, null, 2);
  const dataUrl = 'data:application/json;charset=utf-8,' + encodeURIComponent(json);

  chrome.downloads.download({
    url: dataUrl,
    filename: `${state.kebabTitle}/${state.kebabTitle}-manifest.json`,
    conflictAction: 'overwrite',
  }, (downloadId) => {
    if (chrome.runtime.lastError) {
      console.error("[libby-fetch] Manifest download error:", chrome.runtime.lastError);
    } else {
      console.log("[libby-fetch] Manifest downloaded:", downloadId);
    }
  });
}

/**
 * Build the track list sent to the content script for manifest-driven scrubbing.
 * @returns {Array<{partId: string, startTime: number, endTime: number}>}
 */
function buildTrackList() {
  return state.spineWithTimes
    .map((entry) => {
      const suffixMatch = entry.filename.match(/-(\d+)\.mp3$/);
      if (!suffixMatch) return null;
      return {
        partId: 'Part' + suffixMatch[1],
        startTime: entry.startTime,
        endTime: entry.endTime,
      };
    })
    .filter((t) => t !== null);
}

/**
 * Compare downloaded URLs against the manifest spine to detect missing files.
 * Reports gaps to the popup and content script.
 */
function verifyAndReport() {
  if (state.spineWithTimes.length === 0) {
    console.log("[libby-fetch] No spine timing data available, skipping verification");
    return;
  }

  const missing = [];
  for (const entry of state.spineWithTimes) {
    // Determine the part ID that getBaseUrl() would produce for this file.
    // The entry's filename is like "operation-bounce-house-01.mp3", the part suffix is "01.mp3"
    // and getBaseUrl returns "Part01".
    const suffixMatch = entry.filename.match(/-(\d+)\.mp3$/);
    const partId = suffixMatch ? 'Part' + suffixMatch[1] : null;

    if (!partId) {
      console.log("[libby-fetch] Could not extract part ID from:", entry.filename);
      continue;
    }

    if (!state.downloadedUrls.has(partId)) {
      missing.push({
        filename: entry.filename,
        partId,
        startTime: entry.cumulativeStartTime,
        duration: entry.duration,
        path: entry.path,
      });
    }
  }

  state.missingFiles = missing;

  if (missing.length > 0) {
    console.warn(
      "[libby-fetch] MISSING FILES:",
      missing.map(f => f.filename).join(", "),
      `(${missing.length} of ${state.spineWithTimes.length} expected)`
    );
  } else {
    console.log("[libby-fetch] All", state.spineWithTimes.length, "expected files accounted for");
  }

  // Notify popup and content script of completion with gap info
  const msg = {
    type: "DOWNLOAD_COMPLETE",
    fileCount: state.fileCount,
    expectedCount: state.spineWithTimes.length,
    missingFiles: missing,
    totalDuration: state.spineWithTimes.length > 0
      ? state.spineWithTimes[state.spineWithTimes.length - 1].endTime
      : 0,
  };

  chrome.runtime.sendMessage(msg).catch(() => {});
  if (state.tabId) {
    chrome.tabs.sendMessage(state.tabId, msg).catch(() => {});
  }
}

/**
 * Called when all spine entries have been collected. Stops the download and notifies UI.
 * Content script stops scrubbing when it receives DOWNLOAD_PROGRESS with isDownloading=false.
 */
function completeDownload() {
  state.isDownloading = false;
  persistState();
  clearBlockRules();
  verifyAndReport();
  notifyProgress();
}

/**
 * Download a single audio URL and record its dedupe/blocking state.
 * @param {string} url
 * @param {string} baseUrl
 */
function handleAudioRequest(url, baseUrl) {
  if (!state.isDownloading) return;

  // Check if we've already downloaded or are currently processing this URL
  if (state.downloadedUrls.has(baseUrl) || state.pendingUrls.has(baseUrl)) {
    console.log("[libby-fetch] Skipping duplicate URL:", baseUrl);
    return;
  }

  // Mark as pending immediately to prevent race conditions
  state.pendingUrls.add(baseUrl);

  // Then mark as downloaded
  state.downloadedUrls.add(baseUrl);
  state.fileCount++;
  persistState();

  // Ack the content script so its manifest-driven scrub loop can advance.
  if (state.tabId) {
    chrome.tabs.sendMessage(state.tabId, { type: "TRACK_DOWNLOADED", partId: baseUrl }).catch(() => {});
  }

  // Determine filename: look up the spine entry by part ID (e.g., "Part08")
  // getBaseUrl now correctly extracts the part ID from the URL-safe-base64 badurl parameter
  const spineEntry = state.spineByPartId[baseUrl];
  const fileSuffix = spineEntry ? extractPartSuffix(spineEntry) : `${baseUrl}.mp3`;
  const filename = `${state.kebabTitle}-${fileSuffix}`;
  console.log("[libby-fetch] Matched:", baseUrl, "→", fileSuffix);
  const downloadPath = `${state.kebabTitle}/${filename}`;

  console.log("[libby-fetch] Downloading:", downloadPath, "from", url);

  // Block future requests for this URL to reduce server load
  blockUrl(baseUrl);

  // Download the full file (the URL is signed, so we can fetch it directly)
  chrome.downloads.download(
    {
      url,
      filename: downloadPath,
      conflictAction: "uniquify",
    },
    (downloadId) => {
      if (chrome.runtime.lastError) {
        console.error("[libby-fetch] Download error:", chrome.runtime.lastError);
      } else {
        console.log("[libby-fetch] Started download:", downloadId, filename);
      }
    }
  );

  // Notify popup and content script of progress
  notifyProgress();

  // Check if all spine entries have been collected
  if (state.spineData.length > 0 && state.downloadedUrls.size >= state.spineData.length) {
    console.log("[libby-fetch] All", state.spineData.length, "spine entries collected, completing download");
    completeDownload();
  }
}

/**
 * Process audio requests captured before the user clicked "Start Download".
 * @param {number} tabId
 */
function processCapturedRequests(tabId) {
  const relevant = state.capturedRequests.filter((r) => r.tabId === tabId);
  if (relevant.length === 0) return;

  state.capturedRequests = state.capturedRequests.filter((r) => r.tabId !== tabId);
  persistCapturedRequests();

  console.log("[libby-fetch] Processing", relevant.length, "captured request(s) for tab", tabId);
  for (const r of relevant) {
    handleAudioRequest(r.url, r.baseUrl);
  }
}

// Listen for audio file requests
chrome.webRequest.onBeforeRequest.addListener(
  (details) => {
    const baseUrl = getBaseUrl(details.url);
    const shouldDownload = state.isDownloading;

    // Capture requests immediately so we don't miss the first part of the book,
    // which Libby requests when the player loads (before the user clicks Start).
    if (details.tabId >= 0 && !shouldDownload) {
      captureRequest(details.tabId, details.url, baseUrl);
    }

    if (!shouldDownload) return;

    handleAudioRequest(details.url, baseUrl);
  },
  {
    urls: [
      "*://odrmediaclips.cachefly.net/*",
      "*://audioclips.cdn.overdrive.com/*",
    ],
  }
);

function notifyProgress() {
  const message = {
    type: "DOWNLOAD_PROGRESS",
    fileCount: state.fileCount,
    percent: state.currentPercent,
    expectedCount: state.spineWithTimes.length,
    isDownloading: state.isDownloading,
  };

  // Notify popup (if open)
  chrome.runtime.sendMessage(message).catch(() => {
    // Popup might not be open, that's fine
  });

  // Notify content script (for on-page progress banner)
  if (state.tabId) {
    chrome.tabs.sendMessage(state.tabId, message).catch(() => {
      // Content script might not be ready
    });
  }

  updateBadge();
}

/**
 * Update the extension icon badge: spinner-like dot while downloading,
 * checkmark when complete. No numbers (kept minimal to avoid drawing attention).
 */
function updateBadge() {
  if (state.isDownloading) {
    chrome.action.setBadgeBackgroundColor({ color: "#1565c0" });
    chrome.action.setBadgeText({ text: "…" });
    return;
  }

  if (state.fileCount > 0) {
    chrome.action.setBadgeBackgroundColor({ color: "#2e7d32" });
    chrome.action.setBadgeText({ text: "✓" });
    return;
  }

  chrome.action.setBadgeText({ text: "" });
}

// Handle messages from popup and content script
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  // Ingest log entries forwarded from content scripts and the popup without
  // logging them again (that would recurse and double-count).
  if (message && message.type === "LOG_ENTRY" && message.entry) {
    bgLogger.appendEntry(message.entry);
    sendResponse({ success: true });
    return false;
  }

  console.log("[libby-fetch] Received message:", message);

  switch (message.type) {
    case "GET_EXPECTED_FILES":
      // Get the tab ID from the sender
      const tabId = sender.tab?.id;
      if (!tabId) {
        sendResponse({ expectedFiles: 0 });
        return;
      }

      // If spine is already loaded, use it directly
      if (state.spineData.length > 0) {
        sendResponse({ expectedFiles: state.spineData.length });
        return;
      }

      // Execute in page context to read window.BIF
      chrome.scripting.executeScript({
        target: { tabId, allFrames: true },
        world: "MAIN",
        func: () => {
          try {
            // @ts-ignore
            const spine = window.BIF?.map?.spine;
            return Array.isArray(spine) ? spine.length : 0;
          } catch (e) {
            return 0;
          }
        }
      }).then(results => {
        let count = 0;
        for (const result of results || []) {
          const n = /** @type {number|undefined} */ (result?.result);
          if (n !== undefined && n > 0) {
            count = n;
            break;
          }
        }
        sendResponse({ expectedFiles: count });
      }).catch(err => {
        console.error("[libby-fetch] Error getting expected files:", err);
        sendResponse({ expectedFiles: 0 });
      });

      return true; // Keep channel open for async response

    case "START_DOWNLOAD":
      // Clear any existing block rules from previous downloads
      clearBlockRules();

      // Start a fresh log buffer for this book so entries from a previous
      // download don't bleed into this one.
      bgLogger.clear();

      state.isDownloading = true;
      state.mode = message.mode === "skip-through" ? "skip-through" : "listen-along";
      state.bookTitle = message.bookTitle;
      chrome.action.setBadgeText({ text: "…" });
      state.kebabTitle = toKebabCase(message.bookTitle);
      state.downloadedUrls.clear();
      state.pendingUrls.clear();
      state.fileCount = 0;
      state.tabId = message.tabId;
      state.currentPercent = 0;
      state.expectedDuration = message.expectedDuration || "";
      state.spineData = [];
      state.spineByPartId = {};
      state.spineWithTimes = [];
      state.missingFiles = [];
      state.capturedRequests = state.capturedRequests.filter((r) => r.tabId !== message.tabId);

      console.log("[libby-fetch] Starting download for:", state.bookTitle);

      persistState();

      sendResponse({ success: true, kebabTitle: state.kebabTitle });

      // Load spine, download manifest, process any pre-start requests.
      // In listen-along mode, do NOT control the player: we only capture requests
      // as the user genuinely plays. In skip-through mode, start the scrub loop.
      loadSpineData(message.tabId).then(() => {
        downloadManifest();
        processCapturedRequests(message.tabId);
        if (state.mode === "skip-through" && state.tabId) {
          chrome.tabs.sendMessage(state.tabId, {
            type: "START_SCRUBBING",
            tracks: buildTrackList(),
            totalDuration: state.spineWithTimes.length > 0
              ? state.spineWithTimes[state.spineWithTimes.length - 1].endTime
              : 0,
            downloadedParts: Array.from(state.downloadedUrls),
          });
        } else if (state.mode === "listen-along" && state.tabId) {
          // Show the on-page 2x reminder until the first audio part is captured.
          chrome.tabs.sendMessage(state.tabId, {
            type: "LISTEN_ALONG_STARTED",
          });
        }
      });

      return true; // Keep channel open for async response

    case "STOP_DOWNLOAD":
      state.isDownloading = false;
      console.log("[libby-fetch] Stopping download");

      persistState();

      // Clear block rules
      clearBlockRules();

      // Tell content script to stop
      if (state.tabId) {
        chrome.tabs.sendMessage(state.tabId, { type: "STOP_SCRUBBING" });
      }

      // Clear the badge unless we already have files (partial download).
      if (state.fileCount === 0) {
        chrome.action.setBadgeText({ text: "" });
      } else {
        updateBadge();
      }

      sendResponse({ success: true });
      break;

    case "CLEAR_DOWNLOAD_STATE":
      resetDownloadState();
      sendResponse({ success: true });
      break;

    case "GET_STATUS":
      sendResponse({
        isDownloading: state.isDownloading,
        mode: state.mode,
        fileCount: state.fileCount,
        percent: state.currentPercent,
        bookTitle: state.bookTitle,
        kebabTitle: state.kebabTitle,
        expectedDuration: state.expectedDuration,
        expectedCount: state.spineWithTimes.length,
        missingFiles: state.missingFiles,
      });
      break;

    case "EXPORT_LOGS": {
      const entries = /** @type {Array<{ts: string, level: string, source: string, msg: string}>} */ (bgLogger.getEntries());
      entries.sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : 0));

      const lines = [
        "Libby Audiobook Downloader — debug log",
        "Generated: " + new Date().toISOString(),
        "Extension version: " + (chrome.runtime.getManifest().version || "unknown"),
        "Book: " + (state.bookTitle || "(none)"),
        "Expected files: " + (state.spineData.length || 0),
        "Downloaded files: " + state.fileCount,
        "Missing files: " + state.missingFiles.map((f) => f.partId).join(", "),
        "",
      ];

      for (const e of entries) {
        lines.push("[" + e.ts + "] [" + e.level + "] [" + e.source + "] " + e.msg);
      }

      const text = lines.join("\n");
      const dataUrl = "data:text/plain;charset=utf-8," + encodeURIComponent(text);
      const ts = new Date().toISOString().replace(/[:.]/g, "-");
      const bookPrefix = state.kebabTitle ? state.kebabTitle + "-" : "";
      const filename = "libby-logs-" + bookPrefix + ts + ".txt";

      chrome.downloads.download({ url: dataUrl, filename, conflictAction: "uniquify" }, () => {
        if (chrome.runtime.lastError) {
          console.error("[libby-fetch] Log export failed:", chrome.runtime.lastError);
        }
      });

      console.log("[libby-fetch] Exported", entries.length, "log entries to", filename);
      sendResponse({ success: true, entries: entries.length });
      break;
    }

    case "SCRUBBING_COMPLETE":
      // If background already completed via the file-count check, it already
      // verified and reported — nothing left to do.
      if (!state.isDownloading) {
        sendResponse({ success: true });
        break;
      }
      state.isDownloading = false;
      console.log("[libby-fetch] Scrubbing complete (content finished visiting tracks), total files:", state.fileCount);

      persistState();

      // Clear block rules now that we're done
      clearBlockRules();

      verifyAndReport();
      notifyProgress();
      sendResponse({ success: true });
      break;

    case "SCRUBBING_PROGRESS":
      state.currentPercent = message.percent;
      persistState();
      // Forward progress to popup and content script
      notifyProgress();
      sendResponse({ success: true });
      break;
  }

  return true; // Keep channel open for async response
});

// Update icon when on Overdrive pages
chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  // Clear captured requests when a tab navigates to a new page so stale
  // captures from a previous book aren't applied to the next one.
  if (changeInfo.status === "loading") {
    clearCapturedRequestsForTab(tabId);
  }

  if (changeInfo.status === "complete" && tab.url) {
    if (tab.url.includes(".listen.overdrive.com") || tab.url.includes("libbyapp.com")) {
      chrome.action.setIcon({
        tabId,
        path: {
          16: "/icons/icon16-active.png",
          48: "/icons/icon48-active.png",
          128: "/icons/icon128-active.png",
        },
      });
    } else {
      chrome.action.setIcon({
        tabId,
        path: {
          16: "/icons/icon16.png",
          48: "/icons/icon48.png",
          128: "/icons/icon128.png",
        },
      });
    }
  }
});

// Clear captured requests when a tab is closed so stale captures can't leak
// into a future tab that happens to reuse the same tab ID.
chrome.tabs.onRemoved.addListener((tabId) => {
  clearCapturedRequestsForTab(tabId);

  // If the capture tab closed and we were no longer downloading, clear the
  // completed-download state so a stale "complete" view doesn't resurface for
  // an unrelated future book.
  if (!state.isDownloading && state.tabId === tabId && state.fileCount > 0) {
    state.fileCount = 0;
    state.bookTitle = "";
    state.kebabTitle = "";
    state.spineData = [];
    state.spineByPartId = {};
    state.spineWithTimes = [];
    state.missingFiles = [];
    state.downloadedUrls.clear();
    state.pendingUrls.clear();
    state.currentPercent = 0;
    state.expectedDuration = "";
    state.tabId = null;
    persistState();
  }
});

console.log("[libby-fetch] Background service worker initialized");
