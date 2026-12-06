import {
  GEMINI_ENDPOINT,
  MODELS,
  buildDetectRequest,
  buildRedrawRequest,
  extractInteractionOutput,
} from './translator-core.js';

const DEFAULT_SETTINGS = {
  apiKey: '',
  mode: 'canvas',
  visionModel: MODELS.visionLite,
  redrawModel: MODELS.redrawBalanced,
  sourceLang: 'Auto',
  targetLang: 'English',
  glossary: '',
  autoScrollHosts: [],
};

const CACHE_KEY = 'pf_bubble_cache_v1';
const CACHE_LIMIT = 120;

function setupMenus() {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: 'pf-root',
      title: 'PanelFlow Manga Translator',
      contexts: ['image', 'page'],
    });
    chrome.contextMenus.create({
      id: 'pf-translate-fast',
      parentId: 'pf-root',
      title: 'Translate This Panel (Fast Typeset)',
      contexts: ['image', 'page'],
    });
    chrome.contextMenus.create({
      id: 'pf-translate-redraw',
      parentId: 'pf-root',
      title: 'Translate This Panel (HQ Redraw)',
      contexts: ['image', 'page'],
    });
    chrome.contextMenus.create({
      id: 'pf-sep',
      parentId: 'pf-root',
      type: 'separator',
      contexts: ['image', 'page'],
    });
    chrome.contextMenus.create({
      id: 'pf-translate-chapter',
      parentId: 'pf-root',
      title: 'Translate Whole Chapter (All Panels)',
      contexts: ['image', 'page'],
    });
    chrome.contextMenus.create({
      id: 'pf-toggle-autoscroll',
      parentId: 'pf-root',
      title: 'Toggle Auto-Translate as I Scroll',
      contexts: ['image', 'page'],
    });
  });
}

chrome.runtime.onInstalled.addListener(setupMenus);
chrome.runtime.onStartup.addListener(setupMenus);

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (!tab?.id) return;
  const actionMap = {
    'pf-translate-fast': { type: 'PF_TRANSLATE_TARGET', mode: 'canvas', srcUrl: info.srcUrl || null },
    'pf-translate-redraw': { type: 'PF_TRANSLATE_TARGET', mode: 'redraw', srcUrl: info.srcUrl || null },
    'pf-translate-chapter': { type: 'PF_TRANSLATE_CHAPTER' },
    'pf-toggle-autoscroll': { type: 'PF_TOGGLE_AUTOSCROLL' },
  };
  const msg = actionMap[info.menuItemId];
  if (!msg) return;
  chrome.tabs.sendMessage(tab.id, msg).catch(() => {
    // Tab may be a restricted chrome:// page or predates extension reload
  });
});

async function getSettings() {
  const stored = await chrome.storage.local.get(DEFAULT_SETTINGS);
  return { ...DEFAULT_SETTINGS, ...stored };
}

function arrayBufferToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

async function handleFetchImage(url, tabUrl) {
  let ruleId = null;
  try {
    if (tabUrl && chrome.declarativeNetRequest?.updateSessionRules) {
      const referer = new URL(tabUrl).origin + '/';
      const parsed = new URL(url);
      // Avoid query-string wildcards (*, |, ^) breaking DNR urlFilter
      const filter = `${parsed.origin}${parsed.pathname}`;
      ruleId = Math.floor(Math.random() * 800000) + 1000;
      await chrome.declarativeNetRequest.updateSessionRules({
        removeRuleIds: [ruleId],
        addRules: [{
          id: ruleId,
          priority: 1,
          action: {
            type: 'modifyHeaders',
            requestHeaders: [
              { header: 'Referer', operation: 'set', value: referer },
              { header: 'Origin', operation: 'remove' },
            ],
          },
          condition: {
            urlFilter: filter,
            resourceTypes: ['xmlhttprequest', 'other', 'image'],
          },
        }],
      });
    }

    const res = await fetch(url, { credentials: 'include' });
    if (!res.ok) throw new Error(`Image fetch failed (HTTP ${res.status})`);
    const mime = res.headers.get('content-type')?.split(';')[0] || 'image/jpeg';
    const buf = await res.arrayBuffer();
    return `data:${mime};base64,${arrayBufferToBase64(buf)}`;
  } finally {
    if (ruleId !== null) {
      chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [ruleId] }).catch(() => {});
    }
  }
}

function parseRetryDelayMs(errMsg, retryAfterHeader) {
  const secHeader = Number(retryAfterHeader);
  if (Number.isFinite(secHeader) && secHeader > 0) return Math.min(secHeader * 1000 + 1000, 70000);
  const m = /retry in\s+(\d+(?:\.\d+)?)\s*s/i.exec(errMsg || '');
  if (m) return Math.min(Math.ceil(Number(m[1]) * 1000) + 1500, 70000);
  return 18000;
}

const VISION_FALLBACKS = [
  MODELS.visionLite,
  'gemini-3.1-flash-lite',
  MODELS.visionFast,
  'gemini-4-carbon',
];

const REDRAW_FALLBACKS = [
  MODELS.redrawBalanced,
  MODELS.redrawLite,
];

function buildModelChain(preferred, list) {
  return [preferred, ...list.filter((m) => m !== preferred)];
}

async function readCacheEntry(cacheKey) {
  if (!cacheKey) return null;
  const bag = (await chrome.storage.local.get(CACHE_KEY))[CACHE_KEY];
  if (!bag || typeof bag !== 'object') return null;
  return bag[cacheKey]?.bubbles || null;
}

let cacheWriteChain = Promise.resolve();

function writeCacheEntry(cacheKey, bubbles) {
  if (!cacheKey || !Array.isArray(bubbles)) return Promise.resolve();
  // Serialize read-modify-write so concurrent panels never overwrite each other's cache entries
  cacheWriteChain = cacheWriteChain
    .catch(() => {})
    .then(async () => {
      const bag = (await chrome.storage.local.get(CACHE_KEY))[CACHE_KEY] || {};
      bag[cacheKey] = { bubbles, ts: Date.now() };
      const keys = Object.keys(bag);
      if (keys.length > CACHE_LIMIT) {
        keys
          .sort((a, b) => (bag[a].ts || 0) - (bag[b].ts || 0))
          .slice(0, keys.length - CACHE_LIMIT)
          .forEach((k) => delete bag[k]);
      }
      await chrome.storage.local.set({ [CACHE_KEY]: bag });
    });
  return cacheWriteChain;
}

async function handleTranslateSlice({ mode, base64, mimeType, contextHint }) {
  const cfg = await getSettings();
  if (!cfg.apiKey?.trim()) {
    throw new Error('No Gemini API key set. Click the PanelFlow extension icon and paste your API key.');
  }

  const effectiveMode = mode || cfg.mode || 'canvas';
  const rawPreferred = effectiveMode === 'redraw'
    ? (cfg.redrawModel || MODELS.redrawBalanced)
    : (cfg.visionModel || MODELS.visionLite);
  const preferredModel = rawPreferred === 'gemini-4-argon' ? MODELS.visionLite : rawPreferred;
  const modelChain = buildModelChain(
    preferredModel,
    effectiveMode === 'redraw' ? REDRAW_FALLBACKS : VISION_FALLBACKS,
  );

  let lastError = null;
  let rateLimitDelayMs = 0;

  for (let mIdx = 0; mIdx < modelChain.length; mIdx++) {
    const model = modelChain[mIdx];
    const body = effectiveMode === 'redraw'
      ? buildRedrawRequest({
          model,
          base64,
          mimeType,
          sourceLang: cfg.sourceLang,
          targetLang: cfg.targetLang,
          glossary: cfg.glossary || '',
        })
      : buildDetectRequest({
          model,
          base64,
          mimeType,
          sourceLang: cfg.sourceLang,
          targetLang: cfg.targetLang,
          contextHint: contextHint || '',
          glossary: cfg.glossary || '',
        });

    const res = await fetch(GEMINI_ENDPOINT, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': cfg.apiKey.trim(),
      },
      body: JSON.stringify(body),
    });

    const data = await res.json().catch(() => null);
    const errMsg = data?.error?.message || `Gemini HTTP ${res.status}`;

    // 503 / high demand / unavailable / 404 model: immediately try next model in chain
    if ((res.status === 503 || res.status === 404 || /high demand|overloaded|unavailable|no longer available|not found/i.test(errMsg)) && mIdx < modelChain.length - 1) {
      lastError = new Error(errMsg);
      continue;
    }

    // 429 rate limit: try next model first; if all exhausted, return retryAfterMs to content.js (avoids MV3 worker sleep timeout)
    if (res.status === 429) {
      const delayMs = parseRetryDelayMs(errMsg, res.headers.get('retry-after'));
      rateLimitDelayMs = rateLimitDelayMs ? Math.min(rateLimitDelayMs, delayMs) : delayMs;
      lastError = new Error(errMsg);
      if (mIdx < modelChain.length - 1) continue;
      const err = new Error(errMsg);
      err.rateLimited = true;
      err.retryAfterMs = rateLimitDelayMs;
      throw err;
    }

    if (!res.ok) {
      throw new Error(errMsg);
    }
    return extractInteractionOutput(data);
  }

  if (rateLimitDelayMs > 0) {
    const err = lastError || new Error('Rate limit exceeded across available models.');
    err.rateLimited = true;
    err.retryAfterMs = rateLimitDelayMs;
    throw err;
  }
  throw lastError || new Error('All Gemini models are currently busy. Try again in a moment.');
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg?.type) return;

  if (msg.type === 'PF_FETCH_IMAGE') {
    handleFetchImage(msg.url, sender.tab?.url)
      .then((dataUrl) => sendResponse({ ok: true, dataUrl }))
      .catch((err) => sendResponse({ ok: false, error: err.message || String(err) }));
    return true;
  }

  if (msg.type === 'PF_CAPTURE_TAB') {
    const winId = sender.tab?.windowId;
    chrome.tabs.captureVisibleTab(winId, { format: 'jpeg', quality: 92 })
      .then((dataUrl) => sendResponse({ ok: true, dataUrl }))
      .catch((err) => sendResponse({ ok: false, error: err.message || String(err) }));
    return true;
  }

  if (msg.type === 'PF_TRANSLATE_SLICE') {
    handleTranslateSlice(msg)
      .then((output) => sendResponse({ ok: true, output }))
      .catch((err) => sendResponse({
        ok: false,
        error: err.message || String(err),
        rateLimited: Boolean(err.rateLimited),
        retryAfterMs: err.retryAfterMs || 0,
      }));
    return true;
  }

  if (msg.type === 'PF_CACHE_GET') {
    readCacheEntry(msg.key)
      .then((bubbles) => sendResponse({ ok: true, bubbles }))
      .catch(() => sendResponse({ ok: false, bubbles: null }));
    return true;
  }

  if (msg.type === 'PF_CACHE_SET') {
    writeCacheEntry(msg.key, msg.bubbles)
      .then(() => sendResponse({ ok: true }))
      .catch(() => sendResponse({ ok: false }));
    return true;
  }

  if (msg.type === 'PF_SET_HOST_AUTOSCROLL') {
    getSettings()
      .then(async (settings) => {
        const host = (msg.host || '').toLowerCase();
        const set = new Set(Array.isArray(settings.autoScrollHosts) ? settings.autoScrollHosts : []);
        if (host) {
          if (msg.enabled) set.add(host);
          else set.delete(host);
        }
        await chrome.storage.local.set({ autoScrollHosts: [...set] });
        sendResponse({ ok: true, enabled: host ? set.has(host) : false });
      })
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  if (msg.type === 'PF_GET_SETTINGS') {
    getSettings()
      .then((settings) => sendResponse({ ok: true, settings: { ...settings, hasKey: Boolean(settings.apiKey?.trim()), apiKey: undefined } }))
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }
});
