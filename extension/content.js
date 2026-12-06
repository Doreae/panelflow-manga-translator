(() => {
  if (window.__PANELFLOW_EXT_LOADED__) return;
  window.__PANELFLOW_EXT_LOADED__ = true;

  let corePromise = null;
  let fontLoaded = false;
  let lastClick = { x: 0, y: 0, time: 0 };
  let autoScrollEnabled = false;
  let runGeneration = 0;
  let lastContextHint = '';

  // Map<HTMLElement, PanelState>
  const panels = new Map();
  let intersectionObserver = null;
  let mutationObserver = null;
  let syncScheduled = false;

  const CONCURRENCY = 2;
  const queue = [];
  let activeWorkers = 0;

  function loadCore() {
    if (!corePromise) {
      corePromise = import(chrome.runtime.getURL('translator-core.js'));
    }
    return corePromise;
  }

  async function ensureMangaFont() {
    if (fontLoaded) return;
    try {
      const url = chrome.runtime.getURL('fonts/ComicNeue-Bold.ttf');
      const face = new FontFace('PanelFlowManga', `url(${url})`);
      await face.load();
      document.fonts.add(face);
      fontLoaded = true;
    } catch {
      // Fallback to system comic font if page blocks FontFace
    }
  }

  // Track right-click coordinates so we pierce invisible next/prev navigation overlays
  document.addEventListener('contextmenu', (e) => {
    lastClick = { x: e.clientX, y: e.clientY, time: Date.now() };
  }, true);

  // --- Toast notifications ---
  let toastEl = null;
  let toastTimer = null;

  function showToast(text, { showStop = false, sticky = false } = {}) {
    if (!toastEl) {
      toastEl = document.createElement('div');
      Object.assign(toastEl.style, {
        position: 'fixed',
        right: '16px',
        bottom: '16px',
        zIndex: '2147483647',
        background: 'rgba(15, 18, 26, 0.94)',
        color: '#f3f5fa',
        border: '1px solid #323a52',
        borderRadius: '12px',
        padding: '10px 14px',
        fontFamily: 'system-ui, -apple-system, sans-serif',
        fontSize: '13px',
        fontWeight: '600',
        display: 'flex',
        alignItems: 'center',
        gap: '10px',
        boxShadow: '0 8px 28px rgba(0,0,0,0.45)',
      });
      document.documentElement.appendChild(toastEl);
    }
    toastEl.innerHTML = '';
    const span = document.createElement('span');
    span.textContent = text;
    toastEl.appendChild(span);

    if (showStop) {
      const btn = document.createElement('button');
      btn.textContent = 'Stop';
      Object.assign(btn.style, {
        background: '#ff5d73',
        color: '#fff',
        border: 'none',
        borderRadius: '7px',
        padding: '4px 9px',
        fontSize: '12px',
        fontWeight: '700',
        cursor: 'pointer',
      });
      btn.onclick = () => {
        runGeneration++;
        queue.length = 0;
        showToast('PanelFlow: Stopped.', { sticky: false });
      };
      toastEl.appendChild(btn);
    }

    toastEl.style.display = 'flex';
    clearTimeout(toastTimer);
    if (!sticky) {
      toastTimer = setTimeout(() => {
        if (toastEl) toastEl.style.display = 'none';
      }, 3200);
    }
  }

  // --- Finding manga panel elements (IMG + CANVAS for MangaDex & MangaFire) ---
  function isLikelyMangaPanel(el) {
    if (!el || !el.isConnected) return false;
    if (el.dataset?.panelflowOverlay === '1') return false;
    const tag = el.tagName;
    if (tag !== 'IMG' && tag !== 'CANVAS') return false;
    const rect = el.getBoundingClientRect();
    if (rect.width < 180 || rect.height < 180) return false;
    if (tag === 'IMG') {
      if (!el.complete || el.naturalWidth < 260 || el.naturalHeight < 260) return false;
    } else if (el.width < 260 || el.height < 260) {
      return false;
    }
    const style = getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) return false;
    return true;
  }

  function findAllMangaPanels() {
    const candidates = [...document.querySelectorAll('img, canvas')].filter(isLikelyMangaPanel);
    return candidates.sort((a, b) => {
      const ra = a.getBoundingClientRect();
      const rb = b.getBoundingClientRect();
      const ay = ra.top + window.scrollY;
      const by = rb.top + window.scrollY;
      // Same horizontal row (double-page manga spread): read right-to-left
      if (Math.abs(ay - by) < 120) return rb.left - ra.left;
      return ay - by;
    });
  }

  function findTargetPanel(srcUrl) {
    // 1. Elements directly under right-click coordinates (pierces transparent reader overlays)
    if (Date.now() - lastClick.time < 15000) {
      const stack = document.elementsFromPoint(lastClick.x, lastClick.y);
      const hit = stack.find((el) => (el.tagName === 'IMG' || el.tagName === 'CANVAS') && el.dataset?.panelflowOverlay !== '1' && isLikelyMangaPanel(el));
      if (hit) return hit;

      // Also check any panel whose bounding box encloses the right-click point
      const all = findAllMangaPanels();
      const inside = all.find((el) => {
        const r = el.getBoundingClientRect();
        return lastClick.x >= r.left && lastClick.x <= r.right && lastClick.y >= r.top && lastClick.y <= r.bottom;
      });
      if (inside) return inside;
    }

    // 2. Match exact image URL reported by Chrome context menu
    if (srcUrl) {
      const bySrc = [...document.querySelectorAll('img')].find((img) => img.currentSrc === srcUrl || img.src === srcUrl);
      if (bySrc) return bySrc;
    }

    // 3. Fallback: largest manga panel currently visible in the viewport
    const visible = findAllMangaPanels().filter((el) => {
      const r = el.getBoundingClientRect();
      return r.bottom > 0 && r.top < window.innerHeight;
    });
    return visible[0] || null;
  }

  // --- Image pixel extraction (supports blob:, canvas, same-origin, and cross-origin CDN via background) ---
  function loadImageUrl(url) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error('Could not decode panel image.'));
      img.src = url;
    });
  }

  async function extractReadableImage(el) {
    if (el.tagName === 'CANVAS') {
      try {
        const dataUrl = el.toDataURL('image/jpeg', 0.92);
        return await loadImageUrl(dataUrl);
      } catch {
        const cropped = await captureVisiblePanelCrop(el);
        if (cropped) return cropped;
        throw new Error('This canvas is tainted by cross-origin security.');
      }
    }

    // Try direct draw first (works for blob: URLs like MangaDex and CORS-enabled images)
    try {
      const tmp = document.createElement('canvas');
      tmp.width = el.naturalWidth;
      tmp.height = el.naturalHeight;
      tmp.getContext('2d').drawImage(el, 0, 0);
      const dataUrl = tmp.toDataURL('image/jpeg', 0.92);
      return await loadImageUrl(dataUrl);
    } catch {
      // Cross-origin image without CORS header: fetch via MV3 background service worker
      const src = el.currentSrc || el.src;
      if (!src || src.startsWith('blob:')) {
        throw new Error('Could not read pixels from this image.');
      }
      const res = await chrome.runtime.sendMessage({ type: 'PF_FETCH_IMAGE', url: src });
      if (res?.ok && res.dataUrl) {
        return await loadImageUrl(res.dataUrl);
      }

      // Fallback if CDN still rejects fetch: capture visible viewport crop for on-screen panel
      const cropped = await captureVisiblePanelCrop(el);
      if (cropped) return cropped;

      throw new Error(res?.error || 'Background image fetch failed.');
    }
  }

  async function captureVisiblePanelCrop(el) {
    const r = el.getBoundingClientRect();
    const fullyVisible = r.width >= 100 && r.height >= 100 &&
      r.left >= -2 && r.top >= -2 &&
      r.right <= window.innerWidth + 2 && r.bottom <= window.innerHeight + 2;
    if (!fullyVisible) return null;

    const state = panels.get(el);
    if (state) state.wrap.style.visibility = 'hidden';
    try {
      await new Promise((res) => requestAnimationFrame(() => requestAnimationFrame(res)));
      const cap = await chrome.runtime.sendMessage({ type: 'PF_CAPTURE_TAB' });
      if (!cap?.ok || !cap.dataUrl) return null;
      const fullImg = await loadImageUrl(cap.dataUrl);
      const scaleX = fullImg.naturalWidth / window.innerWidth;
      const scaleY = fullImg.naturalHeight / window.innerHeight;
      const sx = Math.max(0, Math.round(r.left * scaleX));
      const sy = Math.max(0, Math.round(r.top * scaleY));
      const sw = Math.min(fullImg.naturalWidth - sx, Math.round(r.width * scaleX));
      const sh = Math.min(fullImg.naturalHeight - sy, Math.round(r.height * scaleY));
      if (sw < 50 || sh < 50) return null;

      const tmp = document.createElement('canvas');
      tmp.width = sw;
      tmp.height = sh;
      tmp.getContext('2d').drawImage(fullImg, sx, sy, sw, sh, 0, 0, sw, sh);
      return await loadImageUrl(tmp.toDataURL('image/jpeg', 0.92));
    } finally {
      if (state) state.wrap.style.visibility = 'visible';
    }
  }

  function sliceToBase64(img, slice, maxWidth = 1400) {
    const scale = img.naturalWidth > maxWidth ? maxWidth / img.naturalWidth : 1;
    const w = Math.max(1, Math.round(img.naturalWidth * scale));
    const h = Math.max(1, Math.round(slice.height * scale));
    const tmp = document.createElement('canvas');
    tmp.width = w;
    tmp.height = h;
    tmp.getContext('2d').drawImage(img, 0, slice.y, img.naturalWidth, slice.height, 0, 0, w, h);
    return { base64: tmp.toDataURL('image/jpeg', 0.9).split(',')[1], mimeType: 'image/jpeg' };
  }

  // --- Overlay DOM management (non-invasive, pinned to panel bounds) ---
  function ensureOverlay(el) {
    let state = panels.get(el);
    if (state) return state;

    const wrap = document.createElement('div');
    wrap.dataset.panelflowOverlay = '1';
    Object.assign(wrap.style, {
      position: 'absolute',
      pointerEvents: 'none',
      zIndex: '2147483640',
      overflow: 'hidden',
      display: 'block',
    });

    const canvas = document.createElement('canvas');
    canvas.dataset.panelflowOverlay = '1';
    Object.assign(canvas.style, {
      width: '100%',
      height: '100%',
      display: 'block',
      pointerEvents: 'none',
    });

    const pill = document.createElement('div');
    Object.assign(pill.style, {
      position: 'absolute',
      top: '8px',
      right: '8px',
      display: 'flex',
      gap: '4px',
      pointerEvents: 'auto',
      opacity: '0.92',
      transition: 'opacity 0.18s ease',
      fontFamily: 'system-ui, -apple-system, sans-serif',
      fontSize: '11px',
      fontWeight: '700',
    });
    pill.addEventListener('mouseenter', () => { pill.style.opacity = '0.98'; });
    pill.addEventListener('mouseleave', () => {
      if (state?.status === 'done') pill.style.opacity = '0.16';
    });
    pill.addEventListener('touchstart', () => { pill.style.opacity = '0.98'; }, { passive: true });

    const badge = document.createElement('span');
    Object.assign(badge.style, {
      background: 'rgba(12, 14, 22, 0.85)',
      color: '#9db4ff',
      border: '1px solid rgba(108,140,255,0.4)',
      borderRadius: '999px',
      padding: '3px 8px',
    });
    badge.textContent = 'Translating...';

    const origBtn = makePillBtn('Orig');
    const retryBtn = makePillBtn('↻');
    retryBtn.title = 'Re-translate this panel (bypass cache)';
    const hqBtn = makePillBtn('HQ');
    origBtn.style.display = 'none';
    retryBtn.style.display = 'none';
    hqBtn.style.display = 'none';

    pill.append(badge, origBtn, retryBtn, hqBtn);
    wrap.append(canvas, pill);
    document.body.appendChild(wrap);

    state = {
      el,
      srcKey: el.tagName === 'IMG' ? (el.currentSrc || el.src) : `canvas-${el.width}x${el.height}`,
      wrap,
      canvas,
      pill,
      badge,
      origBtn,
      retryBtn,
      hqBtn,
      status: 'idle',
      mode: null,
      showOriginal: false,
      resizeObserver: null,
      srcObserver: null,
    };

    origBtn.onclick = (e) => {
      e.stopPropagation();
      state.showOriginal = !state.showOriginal;
      canvas.style.visibility = state.showOriginal ? 'hidden' : 'visible';
      origBtn.textContent = state.showOriginal ? 'EN' : 'Orig';
    };

    retryBtn.onclick = (e) => {
      e.stopPropagation();
      enqueuePanel(el, state.mode || 'canvas', true);
    };

    hqBtn.onclick = (e) => {
      e.stopPropagation();
      enqueuePanel(el, 'redraw', true);
    };

    state.resizeObserver = new ResizeObserver(() => scheduleSyncAll());
    state.resizeObserver.observe(el);

    // If MangaDex swaps img.src on the same <img> element in single-page mode, reset overlay cleanly
    if (el.tagName === 'IMG') {
      state.srcObserver = new MutationObserver(() => {
        const nextKey = el.currentSrc || el.src;
        if (nextKey && nextKey !== state.srcKey) {
          removeOverlay(el);
          if (autoScrollEnabled) {
            setTimeout(() => { if (isLikelyMangaPanel(el)) enqueuePanel(el, null, false); }, 250);
          }
        }
      });
      state.srcObserver.observe(el, { attributes: true, attributeFilter: ['src'] });
    }

    panels.set(el, state);
    ensureSyncListeners();
    positionOverlay(state);
    return state;
  }

  function makePillBtn(label) {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = label;
    Object.assign(b.style, {
      background: 'rgba(12, 14, 22, 0.85)',
      color: '#f3f5fa',
      border: '1px solid rgba(255,255,255,0.22)',
      borderRadius: '999px',
      padding: '3px 8px',
      cursor: 'pointer',
      font: 'inherit',
    });
    return b;
  }

  function isElementVisible(el) {
    if (!el || !el.isConnected) return false;
    if (typeof el.checkVisibility === 'function') {
      if (!el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false;
    }
    const r = el.getBoundingClientRect();
    if (r.width < 40 || r.height < 40) return false;
    // Detect off-screen hidden slides (MangaFire / MangaDex double-page carousel)
    if (r.right < -200 || r.left > window.innerWidth + 200) return false;

    // Detect z-index stacked past pages (another manga panel sitting on top at center point)
    if (r.bottom > 0 && r.top < window.innerHeight) {
      const cx = Math.min(window.innerWidth - 2, Math.max(2, r.left + r.width / 2));
      const cy = Math.min(window.innerHeight - 2, Math.max(2, r.top + r.height / 2));
      const stack = document.elementsFromPoint(cx, cy);
      const topPanel = stack.find((node) =>
        (node.tagName === 'IMG' || node.tagName === 'CANVAS') &&
        node.dataset?.panelflowOverlay !== '1' &&
        node.getBoundingClientRect().width >= 200
      );
      if (topPanel && topPanel !== el) return false;
    }
    return true;
  }

  function positionOverlay(state) {
    if (!state.el.isConnected) {
      removeOverlay(state.el);
      return;
    }
    // Check if src changed on the same <img>
    if (state.el.tagName === 'IMG') {
      const curSrc = state.el.currentSrc || state.el.src;
      if (curSrc && curSrc !== state.srcKey) {
        removeOverlay(state.el);
        return;
      }
    }
    if (!isElementVisible(state.el)) {
      state.wrap.style.display = 'none';
      return;
    }
    const r = state.el.getBoundingClientRect();
    state.wrap.style.display = 'block';
    state.wrap.style.left = `${r.left + window.scrollX}px`;
    state.wrap.style.top = `${r.top + window.scrollY}px`;
    state.wrap.style.width = `${r.width}px`;
    state.wrap.style.height = `${r.height}px`;
  }

  function scheduleSyncAll() {
    if (syncScheduled) return;
    syncScheduled = true;
    requestAnimationFrame(() => {
      syncScheduled = false;
      for (const state of panels.values()) positionOverlay(state);
    });
  }

  let syncListenersActive = false;
  let syncIntervalId = null;

  const onDelayedSync = () => {
    scheduleSyncAll();
    setTimeout(scheduleSyncAll, 140);
    setTimeout(scheduleSyncAll, 360);
  };

  function ensureSyncListeners() {
    if (syncListenersActive) return;
    syncListenersActive = true;
    window.addEventListener('resize', scheduleSyncAll, { passive: true });
    window.addEventListener('scroll', scheduleSyncAll, { passive: true });
    window.addEventListener('wheel', onDelayedSync, { passive: true });
    window.addEventListener('touchend', onDelayedSync, { passive: true });
    window.addEventListener('click', onDelayedSync, true);
    window.addEventListener('keydown', onDelayedSync, true);
    syncIntervalId = setInterval(() => {
      if (panels.size === 0) {
        teardownSyncListeners();
      } else if (!document.hidden) {
        scheduleSyncAll();
      }
    }, 500);
  }

  function teardownSyncListeners() {
    if (!syncListenersActive) return;
    syncListenersActive = false;
    window.removeEventListener('resize', scheduleSyncAll);
    window.removeEventListener('scroll', scheduleSyncAll);
    window.removeEventListener('wheel', onDelayedSync);
    window.removeEventListener('touchend', onDelayedSync);
    window.removeEventListener('click', onDelayedSync, true);
    window.removeEventListener('keydown', onDelayedSync, true);
    clearInterval(syncIntervalId);
    syncIntervalId = null;
  }

  function removeOverlay(el) {
    const state = panels.get(el);
    if (!state) return;
    state.resizeObserver?.disconnect();
    state.srcObserver?.disconnect();
    state.wrap.remove();
    panels.delete(el);
    if (panels.size === 0) teardownSyncListeners();
  }

  function clearAllOverlays() {
    runGeneration++;
    queue.length = 0;
    for (const el of [...panels.keys()]) removeOverlay(el);
  }

  // --- Translation pipeline ---
  function enqueuePanel(el, mode = null, force = false) {
    const existing = panels.get(el);
    if (!force && existing && (existing.status === 'busy' || existing.status === 'done')) return;
    if (queue.some((q) => q.el === el && !force)) return;
    const state = ensureOverlay(el);
    state.status = 'busy';
    state.pill.style.opacity = '0.92';
    state.badge.textContent = 'Queued...';
    state.badge.style.display = 'inline-block';
    state.origBtn.style.display = 'none';
    state.retryBtn.style.display = 'none';
    state.hqBtn.style.display = 'none';
    queue.push({ el, mode, force, gen: runGeneration });
    drainQueue();
  }

  async function drainQueue() {
    while (activeWorkers < CONCURRENCY && queue.length > 0) {
      const job = queue.shift();
      if (job.gen !== runGeneration) continue;
      activeWorkers++;
      translatePanel(job.el, job.mode, job.force, job.gen).finally(() => {
        activeWorkers--;
        drainQueue();
      });
    }
  }

  let tabRateLimitUntil = 0;

  async function callSliceWithRetry(payload, state, gen) {
    const maxRetries = 3;
    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      while (tabRateLimitUntil > Date.now()) {
        if (gen !== runGeneration) throw new Error('Stopped.');
        const secs = Math.max(1, Math.ceil((tabRateLimitUntil - Date.now()) / 1000));
        state.badge.textContent = `Wait ${secs}s...`;
        await new Promise((r) => setTimeout(r, 1000));
      }
      if (gen !== runGeneration) throw new Error('Stopped.');

      const res = await chrome.runtime.sendMessage(payload);
      if (res?.ok) return res.output;
      if (res?.rateLimited && attempt < maxRetries) {
        const delayMs = Math.max(5000, res.retryAfterMs || 20000);
        tabRateLimitUntil = Math.max(tabRateLimitUntil, Date.now() + delayMs);
        continue;
      }
      throw new Error(res?.error || 'Translation failed');
    }
    throw new Error('Rate limit exceeded. Try again in a moment.');
  }

  function buildPanelCacheKey(el, settings) {
    if (el.tagName !== 'IMG') return null;
    const src = el.currentSrc || el.src || '';
    if (!src || src.startsWith('blob:') || src.startsWith('data:')) return null;
    const cleanUrl = src.split('#')[0];
    return `${cleanUrl}|${settings?.sourceLang || 'Auto'}|${settings?.targetLang || 'English'}|${settings?.glossary || ''}`;
  }

  async function translatePanel(el, explicitMode, bypassCache = false, gen = runGeneration) {
    const state = ensureOverlay(el);
    state.status = 'busy';
    state.showOriginal = false;
    state.canvas.style.visibility = 'visible';
    state.pill.style.opacity = '0.92';
    state.badge.style.display = 'inline-block';
    state.badge.textContent = 'Translating...';

    try {
      const core = await loadCore();
      await ensureMangaFont();
      if (gen !== runGeneration) return;

      const settingsRes = await chrome.runtime.sendMessage({ type: 'PF_GET_SETTINGS' });
      const settings = settingsRes?.settings || {};
      const mode = explicitMode || settings.mode || 'canvas';
      state.mode = mode;

      const readableImg = await extractReadableImage(el);
      if (gen !== runGeneration) return;
      const w = readableImg.naturalWidth;
      const h = readableImg.naturalHeight;
      const slices = core.planImageSlices(w, h, mode === 'redraw' ? 1400 : 1600, mode === 'redraw' ? 0 : 160);

      state.canvas.width = w;
      state.canvas.height = h;
      const ctx = state.canvas.getContext('2d', { willReadFrequently: true });
      ctx.clearRect(0, 0, w, h);

      if (mode === 'canvas') {
        const cacheKey = buildPanelCacheKey(el, settings);
        let bubbles = null;
        if (!bypassCache && cacheKey) {
          const cached = await chrome.runtime.sendMessage({ type: 'PF_CACHE_GET', key: cacheKey });
          if (cached?.ok && Array.isArray(cached.bubbles)) bubbles = cached.bubbles;
        }

        if (!bubbles) {
          const allBubbles = [];
          for (let i = 0; i < slices.length; i++) {
            if (slices.length > 1) state.badge.textContent = `${i + 1}/${slices.length}...`;
            const { base64, mimeType } = sliceToBase64(readableImg, slices[i]);
            const output = await callSliceWithRetry({
              type: 'PF_TRANSLATE_SLICE',
              mode: 'canvas',
              base64,
              mimeType,
              contextHint: lastContextHint,
            }, state, gen);
            const mapped = core.parseAndMapBubbles(output.text, slices[i], w, h);
            allBubbles.push(...mapped);
          }
          bubbles = core.dedupeBubbles(allBubbles);
          if (cacheKey) {
            chrome.runtime.sendMessage({ type: 'PF_CACHE_SET', key: cacheKey, bubbles }).catch(() => {});
          }
        }

        if (gen !== runGeneration) return;
        if (bubbles.length) {
          lastContextHint = bubbles.slice(-3).map((b) => b.translation).join(' | ');
        }
        renderBubblesOverlay(ctx, readableImg, bubbles, core);
        state.badge.style.display = 'none';
        state.origBtn.textContent = 'Orig';
        state.origBtn.style.display = 'inline-block';
        state.retryBtn.style.display = 'inline-block';
        state.hqBtn.style.display = 'inline-block';
        state.pill.style.opacity = '0.16';
        state.status = 'done';
      } else {
        // HQ Redraw (Nano Banana)
        ctx.drawImage(readableImg, 0, 0);
        for (let i = 0; i < slices.length; i++) {
          if (slices.length > 1) state.badge.textContent = `HQ ${i + 1}/${slices.length}...`;
          const { base64, mimeType } = sliceToBase64(readableImg, slices[i], 1536);
          const output = await callSliceWithRetry({
            type: 'PF_TRANSLATE_SLICE',
            mode: 'redraw',
            base64,
            mimeType,
          }, state, gen);
          if (!output?.image?.data) {
            throw new Error(output?.text || 'No image returned; try Fast Typeset.');
          }
          const edited = await loadImageUrl(`data:${output.image.mimeType};base64,${output.image.data}`);
          ctx.drawImage(edited, 0, 0, edited.naturalWidth, edited.naturalHeight, 0, slices[i].y, w, slices[i].height);
        }
        if (gen !== runGeneration) return;
        state.badge.style.display = 'none';
        state.origBtn.textContent = 'Orig';
        state.origBtn.style.display = 'inline-block';
        state.retryBtn.style.display = 'inline-block';
        state.hqBtn.style.display = 'none';
        state.pill.style.opacity = '0.16';
        state.status = 'done';
      }

      positionOverlay(state);
    } catch (err) {
      if (gen !== runGeneration) return;
      state.status = 'error';
      state.pill.style.opacity = '0.92';
      state.badge.textContent = 'Error';
      state.badge.title = err.message || String(err);
      state.retryBtn.style.display = 'inline-block';
      if (err.message !== 'Stopped.') showToast(`PanelFlow: ${err.message || err}`);
    }
  }

  // --- Clean bubble erasing (clamped contour flood-fill + rounded fallback) + manga typography ---
  function renderBubblesOverlay(ctx, srcImg, bubbles, core) {
    const srcCanvas = document.createElement('canvas');
    srcCanvas.width = srcImg.naturalWidth;
    srcCanvas.height = srcImg.naturalHeight;
    const sctx = srcCanvas.getContext('2d', { willReadFrequently: true });
    sctx.drawImage(srcImg, 0, 0);
    const imgData = sctx.getImageData(0, 0, srcCanvas.width, srcCanvas.height);

    ctx.clearRect(0, 0, srcCanvas.width, srcCanvas.height);

    // Two-pass rendering: Pass 1 cleans all bubble backgrounds; Pass 2 draws all text on top
    // so adjacent bubble fills never paint over a neighboring bubble's translated text.
    const textJobs = [];

    for (const b of bubbles) {
      const isFloating = b.kind === 'floating' || b.kind === 'sfx' || b.bgColor.toLowerCase() === 'transparent';
      const fillRgb = core.sampleBubbleFill(imgData.data, srcCanvas.width, srcCanvas.height, b, b.bgColor);
      const fillLum = 0.299 * fillRgb[0] + 0.587 * fillRgb[1] + 0.114 * fillRgb[2];
      let drawBox = b;

      if (!isFloating) {
        const [r, g, bl] = fillRgb;
        const flood = b.kind !== 'narration'
          ? core.computeCleanBubbleMask(imgData.data, srcCanvas.width, srcCanvas.height, b, fillRgb)
          : null;

        if (flood) {
          const safeBounds = core.clampRectAgainstNeighbors(
            { x: flood.rx, y: flood.ry, w: flood.rw, h: flood.rh },
            b,
            bubbles,
            2,
          );
          const patch = ctx.getImageData(flood.rx, flood.ry, flood.rw, flood.rh);
          const pd = patch.data;
          const m = flood.mask;
          for (let ly = 0; ly < flood.rh; ly++) {
            const gy = flood.ry + ly;
            if (gy < safeBounds.y || gy >= safeBounds.y + safeBounds.h) continue;
            const rowOff = ly * flood.rw;
            for (let lx = 0; lx < flood.rw; lx++) {
              const gx = flood.rx + lx;
              if (gx < safeBounds.x || gx >= safeBounds.x + safeBounds.w) continue;
              const i = rowOff + lx;
              if (m[i]) {
                const o = i * 4;
                pd[o] = r;
                pd[o + 1] = g;
                pd[o + 2] = bl;
                pd[o + 3] = 255;
              }
            }
          }
          ctx.putImageData(patch, flood.rx, flood.ry);
          drawBox = { ...b, ...core.clampRectAgainstNeighbors(flood.textBox, b, bubbles, 4) };
        } else {
          const expanded = core.expandToCleanInterior(imgData.data, srcCanvas.width, srcCanvas.height, b, fillRgb);
          const cleanRect = core.clampRectAgainstNeighbors(expanded, b, bubbles, 3);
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
      drawText(ctx, job.drawBox, core.fitTextInBox, job.isFloating, job.fillLum);
    }
  }

  function drawText(ctx, b, fitTextInBox, isFloating, fillLum) {
    const isShout = b.kind === 'shout' || b.kind === 'sfx';
    const isNarr = b.kind === 'narration';
    const family = isNarr
      ? 'system-ui, "Segoe UI", sans-serif'
      : fontLoaded
        ? '"PanelFlowManga", "Comic Sans MS", cursive'
        : '"Comic Sans MS", "Trebuchet MS", sans-serif';
    const weight = isShout ? '900' : '700';
    const italic = b.kind === 'thought' ? 'italic ' : '';
    const text = isNarr ? b.translation : b.translation.toUpperCase();
    const fontSpec = (size) => `${italic}${weight} ${size}px ${family}`;

    const padX = Math.max(4, Math.round(b.w * 0.06));
    const padY = Math.max(4, Math.round(b.h * 0.06));
    const availW = Math.max(16, b.w - padX * 2);
    const availH = Math.max(16, b.h - padY * 2);

    const layout = fitTextInBox(text, availW, availH, (str, size) => {
      ctx.font = fontSpec(size);
      return ctx.measureText(str).width;
    }, {
      minSize: Math.max(10, Math.round(Math.min(b.w, b.h) * 0.09)),
      maxSize: Math.max(24, Math.min(68, Math.round(b.h * 0.55))),
      lineHeightRatio: isShout ? 1.1 : 1.18,
    });

    ctx.save();
    ctx.font = fontSpec(layout.fontSize);
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';

    // Guarantee contrast against white, grey screentone, and dark bubbles
    let fill = '#111111';
    let stroke = null;
    if (isFloating) {
      fill = fillLum < 120 ? '#FFFFFF' : '#111111';
      stroke = fill === '#FFFFFF' ? '#111111' : '#FFFFFF';
    } else if (fillLum < 95) {
      fill = '#FFFFFF';
      stroke = isShout ? '#111111' : null;
    } else if (fillLum < 185) {
      // Mid-grey screentone bubble: crisp black lettering with white manga halo
      fill = '#111111';
      stroke = '#FFFFFF';
    } else if (isShout) {
      fill = '#111111';
      stroke = '#FFFFFF';
    }

    const totalH = layout.lines.length * layout.lineHeight;
    const cx = b.x + b.w / 2;
    let cy = b.y + (b.h - totalH) / 2 + layout.lineHeight / 2;

    for (const line of layout.lines) {
      if (stroke) {
        ctx.lineJoin = 'round';
        ctx.lineWidth = Math.max(3, Math.round(layout.fontSize * 0.24));
        ctx.strokeStyle = stroke;
        ctx.strokeText(line, cx, cy);
      }
      ctx.fillStyle = fill;
      ctx.fillText(line, cx, cy);
      cy += layout.lineHeight;
    }
    ctx.restore();
  }

  // --- Whole Chapter & Auto-Scroll modes ---
  function translateWholeChapter(mode = null) {
    const list = findAllMangaPanels();
    if (!list.length) {
      showToast('PanelFlow: No manga panels found on this page yet (scroll down to load them).');
      return;
    }
    let queuedCount = 0;
    for (const el of list) {
      const st = panels.get(el);
      if (st && (st.status === 'done' || st.status === 'busy')) continue;
      enqueuePanel(el, mode, false);
      queuedCount++;
    }
    showToast(`PanelFlow: Translating ${queuedCount} panel${queuedCount === 1 ? '' : 's'}...`, { showStop: true, sticky: false });
  }

  let mutationDebounceTimer = null;
  const pendingLoadImgs = new WeakSet();

  function observeAllForAutoScroll() {
    if (!intersectionObserver) {
      intersectionObserver = new IntersectionObserver((entries) => {
        if (!autoScrollEnabled) return;
        for (const entry of entries) {
          if (entry.isIntersecting && isLikelyMangaPanel(entry.target)) {
            enqueuePanel(entry.target, null, false);
          }
        }
      }, { rootMargin: '900px 0px' });
    }
    for (const el of findAllMangaPanels()) {
      intersectionObserver.observe(el);
    }
    // Hook slow-loading images (mobile data / lazy chapters) so they queue the instant they finish decoding
    for (const img of document.querySelectorAll('img')) {
      if (img.complete || img.dataset?.panelflowOverlay === '1' || pendingLoadImgs.has(img)) continue;
      pendingLoadImgs.add(img);
      img.addEventListener('load', () => {
        if (autoScrollEnabled && isLikelyMangaPanel(img)) {
          intersectionObserver?.observe(img);
        }
      }, { once: true });
    }
  }

  function setAutoScroll(enabled, { persist = true, silent = false } = {}) {
    autoScrollEnabled = Boolean(enabled);
    if (persist) {
      chrome.runtime.sendMessage({
        type: 'PF_SET_HOST_AUTOSCROLL',
        host: location.hostname,
        enabled: autoScrollEnabled,
      }).catch(() => {});
    }
    if (autoScrollEnabled) {
      observeAllForAutoScroll();
      if (!mutationObserver) {
        mutationObserver = new MutationObserver(() => {
          if (!autoScrollEnabled) return;
          clearTimeout(mutationDebounceTimer);
          mutationDebounceTimer = setTimeout(() => {
            if (autoScrollEnabled) observeAllForAutoScroll();
          }, 250);
        });
        mutationObserver.observe(document.body, { childList: true, subtree: true });
      }
      if (!silent) showToast(`PanelFlow: Auto-translate ON for ${location.hostname}`);
    } else {
      clearTimeout(mutationDebounceTimer);
      intersectionObserver?.disconnect();
      mutationObserver?.disconnect();
      mutationObserver = null;
      if (!silent) showToast(`PanelFlow: Auto-translate OFF for ${location.hostname}`);
    }
  }

  // Read only autoScrollHosts directly so non-manga tabs never wake up background.js (and apiKey stays out of content.js)
  chrome.storage.local.get({ autoScrollHosts: [] })
    .then((res) => {
      const hosts = Array.isArray(res?.autoScrollHosts) ? res.autoScrollHosts : [];
      if (hosts.includes(location.hostname.toLowerCase())) {
        setAutoScroll(true, { persist: false, silent: true });
      }
    })
    .catch(() => {});

  // --- Messages from background & popup ---
  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg?.type) return;

    if (msg.type === 'PF_TRANSLATE_TARGET') {
      const target = findTargetPanel(msg.srcUrl);
      if (!target) {
        showToast('PanelFlow: Right-click directly on a manga panel to translate it.');
        return;
      }
      enqueuePanel(target, msg.mode || null, true);
      return;
    }

    if (msg.type === 'PF_TRANSLATE_CHAPTER') {
      translateWholeChapter(msg.mode || null);
      sendResponse?.({ ok: true });
      return;
    }

    if (msg.type === 'PF_TOGGLE_AUTOSCROLL') {
      const next = typeof msg.enabled === 'boolean' ? msg.enabled : !autoScrollEnabled;
      setAutoScroll(next);
      sendResponse?.({ ok: true, autoScroll: autoScrollEnabled });
      return;
    }

    if (msg.type === 'PF_CLEAR_OVERLAYS') {
      clearAllOverlays();
      showToast('PanelFlow: Cleared translated overlays.');
      sendResponse?.({ ok: true });
      return;
    }

    if (msg.type === 'PF_STATUS') {
      const total = findAllMangaPanels().length;
      const done = [...panels.values()].filter((p) => p.status === 'done').length;
      const busy = [...panels.values()].filter((p) => p.status === 'busy').length;
      sendResponse?.({ ok: true, total, done, busy, autoScroll: autoScrollEnabled });
    }
  });
})();
