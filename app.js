import {
  GEMINI_ENDPOINT,
  planImageSlices,
  buildDetectRequest,
  buildRedrawRequest,
  extractInteractionOutput,
  parseAndMapBubbles,
  dedupeBubbles,
  fitTextInBox,
  sampleBubbleFill,
  expandToCleanInterior,
  clampRectAgainstNeighbors,
  computeCleanBubbleMask,
} from './translator-core.js';

const STORAGE_KEY = 'panelflow_settings_v1';

const FONT_PRESETS = {
  manga: {
    mood: 'classic clean manga',
    speech: { family: '"Comic Neue", "Comic Sans MS", cursive', weight: '700', upper: true },
    thought: { family: '"Comic Neue", "Comic Sans MS", cursive', weight: '700', italic: true, upper: true },
    narration: { family: '"Chakra Petch", "Inter", sans-serif', weight: '600', upper: false },
    shout: { family: '"Bangers", "Impact", sans-serif', weight: '400', upper: true, tracking: 1 },
    sfx: { family: '"Permanent Marker", "Bangers", sans-serif', weight: '400', upper: true },
    floating: { family: '"Comic Neue", "Inter", sans-serif', weight: '700', upper: true },
  },
  webtoon: {
    mood: 'modern clean webtoon',
    speech: { family: '"Balsamiq Sans", "Inter", sans-serif', weight: '700', upper: false },
    thought: { family: '"Balsamiq Sans", "Inter", sans-serif', weight: '400', italic: true, upper: false },
    narration: { family: '"Inter", sans-serif', weight: '600', upper: false },
    shout: { family: '"Bangers", sans-serif', weight: '400', upper: true },
    sfx: { family: '"Permanent Marker", sans-serif', weight: '400', upper: true },
    floating: { family: '"Balsamiq Sans", sans-serif', weight: '700', upper: false },
  },
  bold: {
    mood: 'bold comic book',
    speech: { family: '"Balsamiq Sans", "Comic Neue", sans-serif', weight: '700', upper: true },
    thought: { family: '"Comic Neue", cursive', weight: '700', italic: true, upper: true },
    narration: { family: '"Chakra Petch", sans-serif', weight: '700', upper: true },
    shout: { family: '"Permanent Marker", sans-serif', weight: '400', upper: true },
    sfx: { family: '"Bangers", sans-serif', weight: '400', upper: true },
    floating: { family: '"Permanent Marker", sans-serif', weight: '400', upper: true },
  },
};

const els = {
  apiKey: document.getElementById('apiKey'),
  toggleKeyBtn: document.getElementById('toggleKeyBtn'),
  toggleSettingsBtn: document.getElementById('toggleSettingsBtn'),
  settingsPanel: document.getElementById('settingsPanel'),
  modeSelect: document.getElementById('modeSelect'),
  visionModel: document.getElementById('visionModel'),
  redrawModel: document.getElementById('redrawModel'),
  fontPreset: document.getElementById('fontPreset'),
  sourceLang: document.getElementById('sourceLang'),
  targetLang: document.getElementById('targetLang'),
  dropzone: document.getElementById('dropzone'),
  fileInput: document.getElementById('fileInput'),
  pickBtn: document.getElementById('pickBtn'),
  clearAllBtn: document.getElementById('clearAllBtn'),
  translateAllBtn: document.getElementById('translateAllBtn'),
  downloadAllBtn: document.getElementById('downloadAllBtn'),
  toolbar: document.getElementById('toolbar'),
  globalStatus: document.getElementById('globalStatus'),
  pages: document.getElementById('pages'),
  editDialog: document.getElementById('editDialog'),
  editOriginal: document.getElementById('editOriginal'),
  editText: document.getElementById('editText'),
  editDeleteBtn: document.getElementById('editDeleteBtn'),
  editCancelBtn: document.getElementById('editCancelBtn'),
  editSaveBtn: document.getElementById('editSaveBtn'),
};

const pages = [];
let nextId = 1;
let activeEdit = null;

// --- Settings persistence ---
function loadSettings() {
  try {
    const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}');
    if (saved.apiKey) els.apiKey.value = saved.apiKey;
    if (saved.mode) els.modeSelect.value = saved.mode;
    if (saved.visionModel) els.visionModel.value = saved.visionModel;
    if (saved.redrawModel) els.redrawModel.value = saved.redrawModel;
    if (saved.fontPreset) els.fontPreset.value = saved.fontPreset;
    if (saved.sourceLang) els.sourceLang.value = saved.sourceLang;
    if (saved.targetLang) els.targetLang.value = saved.targetLang;
    if (saved.apiKey) els.settingsPanel.classList.add('hidden');
  } catch { /* ignore corrupted storage */ }
}

function saveSettings() {
  const payload = {
    apiKey: els.apiKey.value.trim(),
    mode: els.modeSelect.value,
    visionModel: els.visionModel.value,
    redrawModel: els.redrawModel.value,
    fontPreset: els.fontPreset.value,
    sourceLang: els.sourceLang.value,
    targetLang: els.targetLang.value.trim() || 'English',
  };
  localStorage.setItem(STORAGE_KEY, JSON.stringify(payload));
}

for (const ctrl of [els.apiKey, els.modeSelect, els.visionModel, els.redrawModel, els.fontPreset, els.sourceLang, els.targetLang]) {
  ctrl.addEventListener('change', () => {
    saveSettings();
    if (ctrl === els.fontPreset) {
      pages.forEach((p) => { if (p.renderKind === 'canvas') renderCanvasPage(p); });
    }
  });
}
els.apiKey.addEventListener('input', saveSettings);

els.toggleKeyBtn.addEventListener('click', () => {
  const hidden = els.apiKey.type === 'password';
  els.apiKey.type = hidden ? 'text' : 'password';
  els.toggleKeyBtn.textContent = hidden ? 'Hide' : 'Show';
});

els.toggleSettingsBtn.addEventListener('click', () => {
  els.settingsPanel.classList.toggle('hidden');
});

// --- File input, drag-drop, and clipboard paste ---
els.pickBtn.addEventListener('click', (e) => {
  e.stopPropagation();
  els.fileInput.click();
});
els.dropzone.addEventListener('click', () => els.fileInput.click());
els.fileInput.addEventListener('change', () => {
  if (els.fileInput.files?.length) addFiles([...els.fileInput.files]);
  els.fileInput.value = '';
});

els.dropzone.addEventListener('dragover', (e) => {
  e.preventDefault();
  els.dropzone.classList.add('drag');
});
els.dropzone.addEventListener('dragleave', () => els.dropzone.classList.remove('drag'));
els.dropzone.addEventListener('drop', (e) => {
  e.preventDefault();
  els.dropzone.classList.remove('drag');
  const files = [...(e.dataTransfer?.files || [])].filter((f) => f.type.startsWith('image/'));
  if (files.length) addFiles(files);
});

window.addEventListener('paste', (e) => {
  const items = [...(e.clipboardData?.items || [])];
  const imgs = items
    .filter((i) => i.type.startsWith('image/'))
    .map((i) => i.getAsFile())
    .filter(Boolean);
  if (imgs.length) addFiles(imgs);
});

els.clearAllBtn.addEventListener('click', () => {
  pages.length = 0;
  els.pages.innerHTML = '';
  refreshToolbar();
});

els.translateAllBtn.addEventListener('click', async () => {
  if (!requireApiKey()) return;
  els.translateAllBtn.disabled = true;
  let lastContext = '';
  for (const page of pages) {
    if (page.status === 'done') {
      if (page.bubbles?.length) lastContext = page.bubbles.slice(-3).map((b) => b.translation).join(' | ');
      continue;
    }
    await translatePage(page, els.modeSelect.value, lastContext);
    if (page.bubbles?.length) lastContext = page.bubbles.slice(-3).map((b) => b.translation).join(' | ');
  }
  refreshToolbar();
});

els.downloadAllBtn.addEventListener('click', () => {
  pages.filter((p) => p.status === 'done').forEach((p, idx) => {
    setTimeout(() => downloadPage(p), idx * 180);
  });
});

// --- Edit bubble dialog ---
els.editCancelBtn.addEventListener('click', () => els.editDialog.close());
els.editSaveBtn.addEventListener('click', () => {
  if (!activeEdit) return;
  const val = els.editText.value.trim();
  if (val) {
    activeEdit.page.bubbles[activeEdit.index].translation = val;
  } else {
    activeEdit.page.bubbles.splice(activeEdit.index, 1);
  }
  renderCanvasPage(activeEdit.page);
  els.editDialog.close();
});
els.editDeleteBtn.addEventListener('click', () => {
  if (!activeEdit) return;
  activeEdit.page.bubbles.splice(activeEdit.index, 1);
  renderCanvasPage(activeEdit.page);
  els.editDialog.close();
});

// --- Image loading ---
async function addFiles(fileList) {
  const sorted = [...fileList].sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
  for (const file of sorted) {
    const img = await loadImageFromFile(file);
    const page = {
      id: nextId++,
      name: file.name || `panel-${nextId}.png`,
      img,
      width: img.naturalWidth,
      height: img.naturalHeight,
      status: 'idle',
      renderKind: 'original', // 'original' | 'canvas' | 'redraw'
      showOriginal: false,
      bubbles: [],
      redrawCanvas: null,
      error: null,
      dom: null,
    };
    pages.push(page);
    mountPageCard(page);
  }
  refreshToolbar();
}

function loadImageFromFile(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      resolve(img);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error(`Could not decode image: ${file.name}`));
    };
    img.src = url;
  });
}

function loadImageFromBase64(base64, mimeType) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('Could not decode image returned by Gemini.'));
    img.src = `data:${mimeType};base64,${base64}`;
  });
}

// --- Page Card UI ---
function mountPageCard(page) {
  const card = document.createElement('article');
  card.className = 'page-card';
  card.innerHTML = `
    <div class="page-head">
      <div class="page-title">
        <span class="page-name"></span>
        <span class="tag">Ready</span>
      </div>
      <div class="page-controls">
        <button class="btn btn-sm btn-primary act-fast" type="button">Fast Typeset</button>
        <button class="btn btn-sm act-redraw" type="button">HQ Redraw</button>
        <button class="btn btn-sm act-orig hidden" type="button">Original</button>
        <button class="btn btn-sm act-dl hidden" type="button">Save PNG</button>
        <button class="btn btn-sm btn-danger act-rm" type="button">×</button>
      </div>
    </div>
    <div class="canvas-wrap"><canvas></canvas></div>
    <div class="page-hint hidden">Tip: tap any translated bubble to edit its English text directly.</div>
    <div class="page-err hidden"></div>
  `;

  const nameEl = card.querySelector('.page-name');
  const tagEl = card.querySelector('.tag');
  const canvas = card.querySelector('canvas');
  const hintEl = card.querySelector('.page-hint');
  const errEl = card.querySelector('.page-err');
  const fastBtn = card.querySelector('.act-fast');
  const redrawBtn = card.querySelector('.act-redraw');
  const origBtn = card.querySelector('.act-orig');
  const dlBtn = card.querySelector('.act-dl');
  const rmBtn = card.querySelector('.act-rm');

  nameEl.textContent = page.name;
  canvas.width = page.width;
  canvas.height = page.height;
  canvas.getContext('2d', { willReadFrequently: true }).drawImage(page.img, 0, 0);

  fastBtn.addEventListener('click', () => {
    if (requireApiKey()) translatePage(page, 'canvas');
  });
  redrawBtn.addEventListener('click', () => {
    if (requireApiKey()) translatePage(page, 'redraw');
  });
  origBtn.addEventListener('click', () => {
    page.showOriginal = !page.showOriginal;
    origBtn.textContent = page.showOriginal ? 'Translated' : 'Original';
    paintPage(page);
  });
  dlBtn.addEventListener('click', () => downloadPage(page));
  rmBtn.addEventListener('click', () => {
    const idx = pages.indexOf(page);
    if (idx >= 0) pages.splice(idx, 1);
    card.remove();
    refreshToolbar();
  });

  canvas.addEventListener('click', (e) => {
    if (page.renderKind !== 'canvas' || page.showOriginal || !page.bubbles.length) return;
    const rect = canvas.getBoundingClientRect();
    const cx = ((e.clientX - rect.left) / rect.width) * canvas.width;
    const cy = ((e.clientY - rect.top) / rect.height) * canvas.height;
    const hitIdx = page.bubbles.findIndex((b) => cx >= b.x && cx <= b.x + b.w && cy >= b.y && cy <= b.y + b.h);
    if (hitIdx < 0) return;

    activeEdit = { page, index: hitIdx };
    const b = page.bubbles[hitIdx];
    els.editOriginal.textContent = b.original ? `Original: ${b.original}` : 'Edit translated bubble';
    els.editText.value = b.translation;
    els.editDialog.showModal();
  });

  page.dom = { card, tagEl, canvas, hintEl, errEl, fastBtn, redrawBtn, origBtn, dlBtn };
  els.pages.appendChild(card);
}

function setPageState(page, status, label, errorMsg = null) {
  page.status = status;
  page.error = errorMsg;
  const { tagEl, errEl, fastBtn, redrawBtn, origBtn, dlBtn, hintEl, canvas } = page.dom;
  tagEl.textContent = label;
  tagEl.className = `tag ${status === 'done' ? 'done' : status === 'error' ? 'err' : status === 'busy' ? 'busy' : ''}`;
  fastBtn.disabled = status === 'busy';
  redrawBtn.disabled = status === 'busy';
  origBtn.classList.toggle('hidden', page.renderKind === 'original');
  dlBtn.classList.toggle('hidden', page.renderKind === 'original');
  hintEl.classList.toggle('hidden', page.renderKind !== 'canvas');
  canvas.classList.toggle('editable', page.renderKind === 'canvas' && !page.showOriginal);
  errEl.classList.toggle('hidden', !errorMsg);
  if (errorMsg) errEl.textContent = errorMsg;
  refreshToolbar();
}

function refreshToolbar() {
  const hasPages = pages.length > 0;
  const doneCount = pages.filter((p) => p.status === 'done').length;
  const busy = pages.some((p) => p.status === 'busy');
  els.toolbar.classList.toggle('hidden', !hasPages);
  els.clearAllBtn.classList.toggle('hidden', !hasPages);
  els.translateAllBtn.disabled = !hasPages || busy;
  els.downloadAllBtn.disabled = doneCount === 0;
  els.globalStatus.textContent = `${pages.length} page${pages.length === 1 ? '' : 's'} • ${doneCount} translated`;
}

function requireApiKey() {
  if (els.apiKey.value.trim()) return true;
  els.settingsPanel.classList.remove('hidden');
  els.apiKey.focus();
  alert('Enter your Gemini API key in Settings first.');
  return false;
}

// --- Gemini API calls ---
async function callGemini(body) {
  const apiKey = els.apiKey.value.trim();
  const res = await fetch(GEMINI_ENDPOINT, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': apiKey,
    },
    body: JSON.stringify(body),
  });

  const data = await res.json().catch(() => null);
  if (!res.ok) {
    const msg = data?.error?.message || `HTTP ${res.status}`;
    throw new Error(msg);
  }
  return extractInteractionOutput(data);
}

function extractSliceBase64(img, slice, maxWidth = 1400) {
  const scale = img.naturalWidth > maxWidth ? maxWidth / img.naturalWidth : 1;
  const w = Math.max(1, Math.round(img.naturalWidth * scale));
  const h = Math.max(1, Math.round(slice.height * scale));
  const tmp = document.createElement('canvas');
  tmp.width = w;
  tmp.height = h;
  const ctx = tmp.getContext('2d');
  ctx.drawImage(img, 0, slice.y, img.naturalWidth, slice.height, 0, 0, w, h);
  const dataUrl = tmp.toDataURL('image/jpeg', 0.9);
  return { base64: dataUrl.split(',')[1], mimeType: 'image/jpeg' };
}

async function translatePage(page, mode, contextHint = '') {
  const t0 = performance.now();
  const slices = planImageSlices(page.width, page.height, mode === 'redraw' ? 1400 : 1600, mode === 'redraw' ? 0 : 160);
  const sourceLang = els.sourceLang.value;
  const targetLang = els.targetLang.value.trim() || 'English';

  setPageState(page, 'busy', slices.length > 1 ? `0/${slices.length} slices...` : 'Translating...');
  page.showOriginal = false;
  page.dom.origBtn.textContent = 'Original';

  try {
    await document.fonts.ready;

    if (mode === 'canvas') {
      const allBubbles = [];
      for (let i = 0; i < slices.length; i++) {
        if (slices.length > 1) setPageState(page, 'busy', `Slice ${i + 1}/${slices.length}...`);
        const { base64, mimeType } = extractSliceBase64(page.img, slices[i]);
        const body = buildDetectRequest({
          model: els.visionModel.value,
          base64,
          mimeType,
          sourceLang,
          targetLang,
          contextHint,
        });
        const out = await callGemini(body);
        const mapped = parseAndMapBubbles(out.text, slices[i], page.width, page.height);
        allBubbles.push(...mapped);
      }

      page.bubbles = dedupeBubbles(allBubbles);
      page.renderKind = 'canvas';
      renderCanvasPage(page);
      const sec = ((performance.now() - t0) / 1000).toFixed(1);
      setPageState(page, 'done', `Typeset • ${page.bubbles.length} box${page.bubbles.length === 1 ? '' : 'es'} • ${sec}s`);
    } else {
      // HQ Image-to-Image Redraw (Nano Banana)
      const outCanvas = document.createElement('canvas');
      outCanvas.width = page.width;
      outCanvas.height = page.height;
      const outCtx = outCanvas.getContext('2d');
      outCtx.drawImage(page.img, 0, 0);

      const mood = FONT_PRESETS[els.fontPreset.value]?.mood || 'classic clean manga';
      for (let i = 0; i < slices.length; i++) {
        if (slices.length > 1) setPageState(page, 'busy', `Redraw ${i + 1}/${slices.length}...`);
        const { base64, mimeType } = extractSliceBase64(page.img, slices[i], 1536);
        const body = buildRedrawRequest({
          model: els.redrawModel.value,
          base64,
          mimeType,
          sourceLang,
          targetLang,
          fontMood: mood,
        });
        const out = await callGemini(body);
        if (!out.image?.data) {
          throw new Error(out.text || 'Model returned no edited image (it may have refused this panel). Try Fast Typeset.');
        }
        const editedImg = await loadImageFromBase64(out.image.data, out.image.mimeType);
        outCtx.drawImage(editedImg, 0, 0, editedImg.naturalWidth, editedImg.naturalHeight, 0, slices[i].y, page.width, slices[i].height);
      }

      page.redrawCanvas = outCanvas;
      page.renderKind = 'redraw';
      paintPage(page);
      const sec = ((performance.now() - t0) / 1000).toFixed(1);
      setPageState(page, 'done', `HQ Redraw • ${sec}s`);
    }
  } catch (err) {
    setPageState(page, 'error', 'Failed', err.message || String(err));
  }
}

// --- Canvas Cleaning & Seamless Manga Typesetting ---
function paintPage(page) {
  const { canvas } = page.dom;
  const ctx = canvas.getContext('2d');
  ctx.clearRect(0, 0, canvas.width, canvas.height);

  if (page.showOriginal || page.renderKind === 'original') {
    ctx.drawImage(page.img, 0, 0);
  } else if (page.renderKind === 'redraw' && page.redrawCanvas) {
    ctx.drawImage(page.redrawCanvas, 0, 0);
  } else {
    renderCanvasPage(page);
  }
}

function renderCanvasPage(page) {
  const { canvas } = page.dom;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(page.img, 0, 0);

  if (page.showOriginal) return;

  const preset = FONT_PRESETS[els.fontPreset.value] || FONT_PRESETS.manga;
  const imgData = ctx.getImageData(0, 0, canvas.width, canvas.height);

  const textJobs = [];
  for (const b of page.bubbles) {
    const isFloating = b.kind === 'floating' || b.kind === 'sfx' || b.bgColor.toLowerCase() === 'transparent';
    const fillRgb = sampleBubbleFill(imgData.data, canvas.width, canvas.height, b, b.bgColor);
    const fillLum = 0.299 * fillRgb[0] + 0.587 * fillRgb[1] + 0.114 * fillRgb[2];
    let drawBox = b;

    if (!isFloating) {
      const [r, g, bl] = fillRgb;
      const flood = b.kind !== 'narration'
        ? computeCleanBubbleMask(imgData.data, canvas.width, canvas.height, b, fillRgb)
        : null;
      if (flood) {
        const safeBounds = clampRectAgainstNeighbors({ x: flood.rx, y: flood.ry, w: flood.rw, h: flood.rh }, b, page.bubbles, 2);
        const patch = ctx.getImageData(flood.rx, flood.ry, flood.rw, flood.rh);
        const pd = patch.data;
        for (let ly = 0; ly < flood.rh; ly++) {
          const gy = flood.ry + ly;
          if (gy < safeBounds.y || gy >= safeBounds.y + safeBounds.h) continue;
          const rowOff = ly * flood.rw;
          for (let lx = 0; lx < flood.rw; lx++) {
            const gx = flood.rx + lx;
            if (gx < safeBounds.x || gx >= safeBounds.x + safeBounds.w) continue;
            const i = rowOff + lx;
            if (flood.mask[i]) {
              const o = i * 4;
              pd[o] = r; pd[o + 1] = g; pd[o + 2] = bl; pd[o + 3] = 255;
            }
          }
        }
        ctx.putImageData(patch, flood.rx, flood.ry);
        drawBox = { ...b, ...clampRectAgainstNeighbors(flood.textBox, b, page.bubbles, 4) };
      } else {
        const expanded = expandToCleanInterior(imgData.data, canvas.width, canvas.height, b, fillRgb);
        const cleanRect = clampRectAgainstNeighbors(expanded, b, page.bubbles, 3);
        ctx.save();
        ctx.fillStyle = `rgb(${r}, ${g}, ${bl})`;
        ctx.beginPath();
        const rad = b.kind === 'narration'
          ? Math.min(6, cleanRect.w * 0.08, cleanRect.h * 0.08)
          : Math.min(cleanRect.w * 0.36, cleanRect.h * 0.36);
        ctx.roundRect(cleanRect.x, cleanRect.y, cleanRect.w, cleanRect.h, rad);
        ctx.fill();
        ctx.restore();
        drawBox = { ...b, x: cleanRect.x, y: cleanRect.y, w: cleanRect.w, h: cleanRect.h };
      }
    }

    textJobs.push({ drawBox, isFloating, fillLum });
  }
  for (const job of textJobs) {
    drawBubbleText(ctx, job.drawBox, preset, job.isFloating, job.fillLum);
  }
}

function drawBubbleText(ctx, b, preset, isFloating, fillLum) {
  const style = preset[b.kind] || preset.speech;
  const text = style.upper ? b.translation.toUpperCase() : b.translation;
  const fontSpec = (size) => `${style.italic ? 'italic ' : ''}${style.weight} ${size}px ${style.family}`;

  const innerPadX = Math.max(4, Math.round(b.w * 0.06));
  const innerPadY = Math.max(4, Math.round(b.h * 0.06));
  const availW = Math.max(16, b.w - innerPadX * 2);
  const availH = Math.max(16, b.h - innerPadY * 2);

  const measureWidth = (str, size) => {
    ctx.font = fontSpec(size);
    return ctx.measureText(str).width;
  };

  const layout = fitTextInBox(text, availW, availH, measureWidth, {
    minSize: Math.max(10, Math.round(Math.min(b.w, b.h) * 0.09)),
    maxSize: Math.max(24, Math.min(72, Math.round(b.h * 0.55))),
    lineHeightRatio: b.kind === 'shout' || b.kind === 'sfx' ? 1.08 : 1.18,
  });

  ctx.save();
  ctx.font = fontSpec(layout.fontSize);
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';

  const isShout = b.kind === 'shout' || b.kind === 'sfx';
  let fill = '#111111';
  let stroke = null;
  if (isFloating) {
    fill = fillLum < 120 ? '#FFFFFF' : '#111111';
    stroke = fill === '#FFFFFF' ? '#111111' : '#FFFFFF';
  } else if (fillLum < 95) {
    fill = '#FFFFFF';
    stroke = isShout ? '#111111' : null;
  } else if (fillLum < 185) {
    fill = '#111111';
    stroke = '#FFFFFF';
  } else if (isShout) {
    fill = '#111111';
    stroke = '#FFFFFF';
  }

  const totalH = layout.lines.length * layout.lineHeight;
  const centerX = b.x + b.w / 2;
  let cursorY = b.y + (b.h - totalH) / 2 + layout.lineHeight / 2;

  for (const line of layout.lines) {
    if (stroke) {
      ctx.lineJoin = 'round';
      ctx.lineWidth = Math.max(3, Math.round(layout.fontSize * 0.24));
      ctx.strokeStyle = stroke;
      ctx.strokeText(line, centerX, cursorY);
    }
    ctx.fillStyle = fill;
    ctx.fillText(line, centerX, cursorY);
    cursorY += layout.lineHeight;
  }
  ctx.restore();
}

function downloadPage(page) {
  const { canvas } = page.dom;
  const link = document.createElement('a');
  const base = page.name.replace(/\.[^.]+$/, '');
  link.download = `${base}-en.png`;
  link.href = canvas.toDataURL('image/png');
  link.click();
}

loadSettings();
