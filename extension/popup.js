const els = {
  apiKey: document.getElementById('apiKey'),
  mode: document.getElementById('mode'),
  visionModel: document.getElementById('visionModel'),
  redrawModel: document.getElementById('redrawModel'),
  sourceLang: document.getElementById('sourceLang'),
  targetLang: document.getElementById('targetLang'),
  glossary: document.getElementById('glossary'),
  translateChapterBtn: document.getElementById('translateChapterBtn'),
  autoScrollBtn: document.getElementById('autoScrollBtn'),
  clearBtn: document.getElementById('clearBtn'),
  status: document.getElementById('status'),
};

const DEFAULTS = {
  apiKey: '',
  mode: 'canvas',
  visionModel: 'gemini-3.5-flash-lite',
  redrawModel: 'gemini-nano-banana-2.1',
  sourceLang: 'Auto',
  targetLang: 'English',
  glossary: '',
};

let currentAutoScroll = false;

async function getActiveTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab;
}

async function sendToTab(msg) {
  const tab = await getActiveTab();
  if (!tab?.id) throw new Error('No active tab found.');
  return await chrome.tabs.sendMessage(tab.id, msg);
}

async function load() {
  const saved = await chrome.storage.local.get(DEFAULTS);
  els.apiKey.value = saved.apiKey || '';
  els.mode.value = saved.mode || DEFAULTS.mode;
  els.visionModel.value = (saved.visionModel && saved.visionModel !== 'gemini-4-argon')
    ? saved.visionModel
    : 'gemini-3.5-flash-lite';
  els.redrawModel.value = saved.redrawModel || DEFAULTS.redrawModel;
  els.sourceLang.value = saved.sourceLang || DEFAULTS.sourceLang;
  els.targetLang.value = saved.targetLang || DEFAULTS.targetLang;
  els.glossary.value = saved.glossary || '';

  try {
    const res = await sendToTab({ type: 'PF_STATUS' });
    if (res?.ok) {
      currentAutoScroll = Boolean(res.autoScroll);
      renderAutoBtn();
      els.status.textContent = `${res.total} panels on page • ${res.done} translated${res.busy ? ` • ${res.busy} running` : ''}`;
    }
  } catch {
    els.status.textContent = 'Open a MangaDex or MangaFire chapter tab.';
  }
}

function save() {
  chrome.storage.local.set({
    apiKey: els.apiKey.value.trim(),
    mode: els.mode.value,
    visionModel: els.visionModel.value,
    redrawModel: els.redrawModel.value,
    sourceLang: els.sourceLang.value,
    targetLang: els.targetLang.value.trim() || 'English',
    glossary: els.glossary.value.trim(),
  });
}

for (const ctrl of [els.apiKey, els.mode, els.visionModel, els.redrawModel, els.sourceLang, els.targetLang, els.glossary]) {
  ctrl.addEventListener('change', save);
}
els.apiKey.addEventListener('input', save);
els.glossary.addEventListener('input', save);

function renderAutoBtn() {
  els.autoScrollBtn.textContent = `Auto-Translate as I Scroll: ${currentAutoScroll ? 'ON' : 'OFF'}`;
  els.autoScrollBtn.classList.toggle('active', currentAutoScroll);
}

function ensureKey() {
  if (els.apiKey.value.trim()) return true;
  els.status.textContent = 'Paste your Gemini API key above first.';
  els.apiKey.focus();
  return false;
}

els.translateChapterBtn.addEventListener('click', async () => {
  save();
  if (!ensureKey()) return;
  try {
    await sendToTab({ type: 'PF_TRANSLATE_CHAPTER', mode: els.mode.value });
    els.status.textContent = 'Translating chapter panels...';
  } catch {
    els.status.textContent = 'Refresh the manga tab once after installing the extension.';
  }
});

els.autoScrollBtn.addEventListener('click', async () => {
  save();
  if (!currentAutoScroll && !ensureKey()) return;
  try {
    const res = await sendToTab({ type: 'PF_TOGGLE_AUTOSCROLL', enabled: !currentAutoScroll });
    currentAutoScroll = Boolean(res?.autoScroll);
    renderAutoBtn();
  } catch {
    els.status.textContent = 'Refresh the manga tab once after installing the extension.';
  }
});

els.clearBtn.addEventListener('click', async () => {
  try {
    await sendToTab({ type: 'PF_CLEAR_OVERLAYS' });
    els.status.textContent = 'Cleared overlays.';
  } catch {
    els.status.textContent = 'Nothing to clear on this tab.';
  }
});

load();
