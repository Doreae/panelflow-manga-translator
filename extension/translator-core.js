// Pure shared logic for MangaTranslator (used by browser app.js and verified by test.mjs)

export const GEMINI_ENDPOINT = 'https://generativelanguage.googleapis.com/v1/interactions';

export const MODELS = {
  visionFast: 'gemini-4-hydrogen',
  visionLite: 'gemini-3.5-flash-lite',
  redrawBalanced: 'gemini-nano-banana-2.1',
  redrawLite: 'gemini-3.1-flash-lite-image',
  redrawPro: 'gemini-3-pro-image',
};

export const BUBBLE_SCHEMA = {
  type: 'object',
  properties: {
    bubbles: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          box_2d: {
            type: 'array',
            items: { type: 'integer' },
            description: '[ymin, xmin, ymax, xmax] normalized 0-1000 covering the text inside the bubble/box.',
          },
          original: { type: 'string', description: 'Transcribed source text.' },
          translation: { type: 'string', description: 'Natural English translation matching comic tone.' },
          kind: {
            type: 'string',
            enum: ['speech', 'thought', 'narration', 'shout', 'sfx', 'floating'],
            description: 'Visual style of the text region.',
          },
          bg_color: {
            type: 'string',
            description: 'Hex color of the bubble background (e.g. #FFFFFF, #111111), or "transparent" if floating over art.',
          },
          text_color: {
            type: 'string',
            description: 'Hex color for translated text (e.g. #111111, #FFFFFF).',
          },
        },
        required: ['box_2d', 'translation', 'kind', 'bg_color', 'text_color'],
      },
    },
  },
  required: ['bubbles'],
};

/**
 * Plan vertical slices for tall webtoon/manhwa strips so Gemini never downscales text to unreadable sizes.
 */
export function planImageSlices(width, height, maxSliceHeight = 1600, overlap = 160) {
  if (height <= maxSliceHeight && height / Math.max(1, width) <= 2.4) {
    return [{ y: 0, height }];
  }
  const targetH = Math.min(maxSliceHeight, Math.max(900, Math.round(width * 1.6)));
  if (height <= targetH) return [{ y: 0, height }];

  const safeOverlap = Math.min(overlap, Math.floor(targetH * 0.25));
  const step = Math.max(1, targetH - safeOverlap);
  const slices = [];
  let y = 0;
  while (y < height) {
    const remaining = height - y;
    if (remaining <= targetH) {
      slices.push({ y, height: remaining });
      break;
    }
    slices.push({ y, height: targetH });
    y += step;
  }
  return slices;
}

/**
 * Build request body for Gemini Interactions API (Fast Vision JSON detection + translation).
 */
export function buildDetectRequest({ model, base64, mimeType, sourceLang = 'Auto', targetLang = 'English', contextHint = '', glossary = '' }) {
  const langClause = sourceLang === 'Auto'
    ? 'Detect any foreign language (Korean, Japanese, Chinese, Spanish, Indonesian, etc.)'
    : `Read the ${sourceLang} text`;
  const contextLine = contextHint
    ? `\nPrevious panel context for consistent names/tone (do not re-translate): ${contextHint}`
    : '';
  const glossaryLine = glossary?.trim()
    ? `\nKeep these names/terms consistent: ${glossary.trim()}`
    : '';

  const prompt = `${langClause} in this manga/manhwa/comic panel and translate every dialogue/caption text block into natural, concise ${targetLang}.
Return ONLY valid JSON matching the schema.
Rules:
- Order bubbles in natural reading order (right-to-left for Japanese manga, left-to-right for Western/manhwa).
- Group ALL lines inside the SAME speech bubble or text box into ONE single entry (never split one bubble into two boxes, and never leave lower lines untranslated).
- box_2d is [ymin, xmin, ymax, xmax] normalized 0-1000. It MUST completely enclose every single letter, accent, and punctuation mark of the original text inside the bubble with generous padding (without crossing outside the black bubble outline).
- Keep translations short and natural so they fit cleanly inside the original bubble.
- Classify kind accurately: "speech", "thought", "narration", "shout", or "floating" (dialogue/notes outside a solid bubble).
- Skip decorative hand-drawn background SFX brushstrokes drawn over character faces/art, tiny translator credits, and page numbers. If there is no dialogue/caption text, return {"bubbles": []}.${glossaryLine}${contextLine}`;

  return {
    model,
    store: false,
    input: [
      {
        type: 'user_input',
        content: [
          { type: 'text', text: prompt },
          { type: 'image', data: base64, mime_type: mimeType },
        ],
      },
    ],
    response_format: {
      type: 'text',
      mime_type: 'application/json',
      schema: BUBBLE_SCHEMA,
    },
  };
}

/**
 * Build request body for Gemini Interactions API (HQ Image-to-Image redraw).
 */
export function buildRedrawRequest({ model, base64, mimeType, sourceLang = 'Auto', targetLang = 'English', fontMood = 'classic manga', glossary = '' }) {
  const langClause = sourceLang === 'Auto' ? 'all non-English text' : `all ${sourceLang} text`;
  const glossaryLine = glossary?.trim() ? `\n- Use these exact names/terms: ${glossary.trim()}` : '';
  const prompt = `Translate ${langClause} in this manga/manhwa panel into natural, concise ${targetLang}.
Edit ONLY the text areas:
- Erase the original foreign text cleanly and reconstruct the bubble fill or background artwork seamlessly behind it.
- Typeset the ${targetLang} translation neatly centered inside each bubble/box using clean, crisp ${fontMood} comic lettering (uppercase for dialogue, bold expressive lettering for shouts/SFX).
- Keep every character, face, line art, panel border, color, and composition 100% identical to the input image.
- Do not crop, zoom, or change the aspect ratio.${glossaryLine}`;

  return {
    model,
    store: false,
    input: [
      {
        type: 'user_input',
        content: [
          { type: 'text', text: prompt },
          { type: 'image', data: base64, mime_type: mimeType },
        ],
      },
    ],
    response_format: {
      type: 'image',
    },
  };
}

/**
 * Extract text or image content from a Gemini Interactions API v1 response (with legacy outputs fallback).
 */
export function extractInteractionOutput(data) {
  if (!data || typeof data !== 'object') {
    throw new Error('Empty response from Gemini API.');
  }
  if (data.error) {
    throw new Error(data.error.message || JSON.stringify(data.error));
  }
  if (data.status === 'failed' || data.status === 'cancelled') {
    throw new Error(`Gemini interaction ${data.status}${data.error?.message ? ': ' + data.error.message : ''}`);
  }

  let textParts = [];
  let imagePart = null;

  const inspectContent = (items) => {
    if (!Array.isArray(items)) return;
    for (const part of items) {
      if (!part || typeof part !== 'object') continue;
      if (part.type === 'text' && typeof part.text === 'string') {
        textParts.push(part.text);
      } else if (part.type === 'image' && part.data) {
        imagePart = { data: part.data, mimeType: part.mime_type || 'image/png' };
      }
    }
  };

  if (Array.isArray(data.steps)) {
    for (const step of data.steps) {
      if (step?.type === 'model_output') inspectContent(step.content);
    }
  }
  // Fallback for older response shapes
  if (textParts.length === 0 && !imagePart && Array.isArray(data.outputs)) {
    inspectContent(data.outputs);
  }

  return {
    text: textParts.join('\n').trim(),
    image: imagePart,
  };
}

/**
 * Parse bubble JSON safely (handles accidental markdown code fences) and map normalized coords to full-image pixel rects.
 */
export function parseAndMapBubbles(rawText, slice, fullWidth, fullHeight) {
  if (!rawText) return [];
  const cleaned = rawText
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  const parsed = JSON.parse(cleaned);
  const list = Array.isArray(parsed?.bubbles) ? parsed.bubbles : [];

  return list
    .map((b) => {
      if (!Array.isArray(b.box_2d) || b.box_2d.length !== 4 || !b.translation?.trim()) return null;
      const [ymin, xmin, ymax, xmax] = b.box_2d.map(Number);
      if ([ymin, xmin, ymax, xmax].some((n) => Number.isNaN(n))) return null;

      const x = Math.max(0, Math.round((Math.min(xmin, xmax) / 1000) * fullWidth));
      const y = Math.max(0, Math.round(slice.y + (Math.min(ymin, ymax) / 1000) * slice.height));
      const x2 = Math.min(fullWidth, Math.round((Math.max(xmin, xmax) / 1000) * fullWidth));
      const y2 = Math.min(fullHeight, Math.round(slice.y + (Math.max(ymin, ymax) / 1000) * slice.height));
      const w = x2 - x;
      const h = y2 - y;
      if (w < 8 || h < 8) return null;

      return {
        x,
        y,
        w,
        h,
        original: (b.original || '').trim(),
        translation: b.translation.trim(),
        kind: b.kind || 'speech',
        bgColor: (b.bg_color || '#FFFFFF').trim(),
        textColor: (b.text_color || '#111111').trim(),
      };
    })
    .filter(Boolean);
}

/**
 * Deduplicate bubbles that appeared in overlapping webtoon slice seams (IoU >= 0.45).
 */
export function dedupeBubbles(bubbles) {
  const kept = [];
  for (const b of bubbles) {
    const duplicate = kept.some((k) => boxIoU(k, b) >= 0.45);
    if (!duplicate) kept.push(b);
  }
  return kept;
}

export function boxIoU(a, b) {
  const ix1 = Math.max(a.x, b.x);
  const iy1 = Math.max(a.y, b.y);
  const ix2 = Math.min(a.x + a.w, b.x + b.w);
  const iy2 = Math.min(a.y + a.h, b.y + b.h);
  const iw = Math.max(0, ix2 - ix1);
  const ih = Math.max(0, iy2 - iy1);
  const inter = iw * ih;
  if (inter === 0) return 0;
  const union = a.w * a.h + b.w * b.h - inter;
  return union > 0 ? inter / union : 0;
}

/**
 * Word-wrap text into lines that fit maxWidth using a caller-supplied measureWidth(str, fontSize) function,
 * binary-searching for the largest clean font size that fits inside (boxW, boxH).
 */
export function fitTextInBox(text, boxW, boxH, measureWidth, { minSize = 10, maxSize = 64, lineHeightRatio = 1.18 } = {}) {
  const normalized = text.replace(/\s+/g, ' ').trim();
  if (!normalized || boxW <= 4 || boxH <= 4) {
    return { fontSize: minSize, lines: [normalized].filter(Boolean), lineHeight: Math.round(minSize * lineHeightRatio) };
  }

  const wrap = (size, allowWordSplit) => {
    const words = normalized.split(' ');
    const lines = [];
    let current = '';

    for (const word of words) {
      const candidate = current ? `${current} ${word}` : word;
      if (measureWidth(candidate, size) <= boxW) {
        current = candidate;
      } else if (!current) {
        if (!allowWordSplit) return null; // force smaller font size instead of splitting mid-word
        let chunk = '';
        for (const ch of word) {
          if (chunk && measureWidth(chunk + ch, size) > boxW) {
            lines.push(chunk);
            chunk = ch;
          } else {
            chunk += ch;
          }
        }
        current = chunk;
      } else {
        if (!allowWordSplit && measureWidth(word, size) > boxW) return null;
        lines.push(current);
        current = word;
      }
    }
    if (current) lines.push(current);
    return lines;
  };

  let lo = Math.min(minSize, 8);
  let hi = Math.min(maxSize, Math.max(lo, Math.floor(boxH * 0.85)));
  let best = null;

  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    const lines = wrap(mid, false);
    if (!lines) {
      hi = mid - 1;
      continue;
    }
    const lineHeight = Math.round(mid * lineHeightRatio);
    const totalH = lines.length * lineHeight;
    const widest = Math.max(...lines.map((l) => measureWidth(l, mid)), 0);

    if (totalH <= boxH && widest <= boxW * 1.01) {
      best = { fontSize: mid, lines, lineHeight };
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }

  if (!best) {
    const fallbackSize = Math.min(minSize, 8);
    best = {
      fontSize: fallbackSize,
      lines: wrap(fallbackSize, true),
      lineHeight: Math.round(fallbackSize * lineHeightRatio),
    };
  }

  return best;
}

export function parseHex(hex) {
  const m = /^#?([0-9a-f]{6})$/i.exec((hex || '').trim());
  if (!m) return null;
  const n = parseInt(m[1], 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

export function isValidHex(hex) {
  return /^#[0-9a-f]{6}$/i.test((hex || '').trim());
}

export function isDarkHex(hex) {
  const rgb = parseHex(hex);
  if (!rgb) return true;
  return (0.299 * rgb[0] + 0.587 * rgb[1] + 0.114 * rgb[2]) < 128;
}

/**
 * Sample the actual bubble perimeter color so cream/pastel/dark bubbles match seamlessly.
 */
export function sampleBubbleFill(rgba, width, height, box, fallbackHex) {
  const samples = [];
  const stepX = Math.max(1, Math.floor(box.w / 10));
  const stepY = Math.max(1, Math.floor(box.h / 10));
  const push = (px, py) => {
    if (px < 0 || py < 0 || px >= width || py >= height) return;
    const idx = (py * width + px) * 4;
    samples.push([rgba[idx], rgba[idx + 1], rgba[idx + 2]]);
  };
  for (let x = box.x; x <= box.x + box.w; x += stepX) {
    push(x, Math.max(0, box.y - 1));
    push(x, Math.min(height - 1, box.y + box.h + 1));
  }
  for (let y = box.y; y <= box.y + box.h; y += stepY) {
    push(Math.max(0, box.x - 1), y);
    push(Math.min(width - 1, box.x + box.w + 1), y);
  }
  if (samples.length < 4) return parseHex(fallbackHex) || [255, 255, 255];
  const sorted = samples
    .map((rgb) => ({ rgb, lum: 0.299 * rgb[0] + 0.587 * rgb[1] + 0.114 * rgb[2] }))
    .sort((a, b) => a.lum - b.lum);
  return (fallbackHex && isDarkHex(fallbackHex))
    ? sorted[Math.floor(sorted.length * 0.25)].rgb
    : sorted[Math.floor(sorted.length * 0.72)].rgb;
}

/**
 * Fallback box expansion when flood-fill cannot segment a patterned/open bubble.
 * Narration boxes use tight padding so thin rectangular borders aren't erased.
 */
export function expandToCleanInterior(rgba, width, height, b, fillRgb) {
  if (b.kind === 'narration') {
    const pad = 2;
    const x1 = Math.max(0, b.x - pad);
    const y1 = Math.max(0, b.y - pad);
    const x2 = Math.min(width - 1, b.x + b.w + pad);
    const y2 = Math.min(height - 1, b.y + b.h + pad);
    return { x: x1, y: y1, w: Math.max(10, x2 - x1), h: Math.max(10, y2 - y1) };
  }
  const isBg = (px, py) => {
    if (px < 0 || py < 0 || px >= width || py >= height) return false;
    const i = (py * width + px) * 4;
    return Math.abs(rgba[i] - fillRgb[0]) + Math.abs(rgba[i + 1] - fillRgb[1]) + Math.abs(rgba[i + 2] - fillRgb[2]) < 75;
  };
  const padX = Math.max(6, Math.round(b.w * 0.10));
  const padY = Math.max(6, Math.round(b.h * 0.10));
  let x1 = Math.max(0, b.x - padX);
  let y1 = Math.max(0, b.y - padY);
  let x2 = Math.min(width - 1, b.x + b.w + padX);
  let y2 = Math.min(height - 1, b.y + b.h + padY);
  const maxNudge = Math.min(24, Math.round(Math.min(b.w, b.h) * 0.2));
  const edgeInkRatio = (vertical, pos, a, c) => {
    let dark = 0, total = 0;
    const step = Math.max(1, Math.floor((c - a) / 14));
    for (let t = a; t <= c; t += step) {
      total++;
      if (!(vertical ? isBg(pos, t) : isBg(t, pos))) dark++;
    }
    return total ? dark / total : 0;
  };
  for (let s = 0; s < maxNudge; s += 3) {
    const r = edgeInkRatio(true, x1, y1, y2);
    if (r > 0.05 && r < 0.55 && x1 > 2) x1 -= 3; else break;
  }
  for (let s = 0; s < maxNudge; s += 3) {
    const r = edgeInkRatio(true, x2, y1, y2);
    if (r > 0.05 && r < 0.55 && x2 < width - 3) x2 += 3; else break;
  }
  for (let s = 0; s < maxNudge; s += 3) {
    const r = edgeInkRatio(false, y1, x1, x2);
    if (r > 0.05 && r < 0.55 && y1 > 2) y1 -= 3; else break;
  }
  for (let s = 0; s < maxNudge; s += 3) {
    const r = edgeInkRatio(false, y2, x1, x2);
    if (r > 0.05 && r < 0.55 && y2 < height - 3) y2 += 3; else break;
  }
  return { x: x1, y: y1, w: Math.max(10, x2 - x1), h: Math.max(10, y2 - y1) };
}

/**
 * Clamp an expanded rect so adjacent side-by-side or stacked bubbles never overwrite each other.
 */
export function clampRectAgainstNeighbors(rect, selfBox, allBoxes, gap = 4) {
  let x1 = rect.x;
  let y1 = rect.y;
  let x2 = rect.x + rect.w;
  let y2 = rect.y + rect.h;
  const scx = selfBox.x + selfBox.w / 2;
  const scy = selfBox.y + selfBox.h / 2;

  for (const other of allBoxes) {
    if (other === selfBox) continue;
    const ox1 = other.x, oy1 = other.y, ox2 = other.x + other.w, oy2 = other.y + other.h;
    // Check if expanded rect overlaps neighbor
    if (x2 <= ox1 || x1 >= ox2 || y2 <= oy1 || y1 >= oy2) continue;

    const ocx = other.x + other.w / 2;
    const ocy = other.y + other.h / 2;
    const dx = Math.abs(scx - ocx) / Math.max(1, (selfBox.w + other.w) / 2);
    const dy = Math.abs(scy - ocy) / Math.max(1, (selfBox.h + other.h) / 2);

    if (dx >= dy) {
      // Side-by-side neighbors: clamp horizontally at midpoint between original edges
      if (scx < ocx) {
        const limit = Math.round((selfBox.x + selfBox.w + ox1) / 2) - gap;
        x2 = Math.max(selfBox.x + 12, Math.min(x2, limit));
      } else {
        const limit = Math.round((ox2 + selfBox.x) / 2) + gap;
        x1 = Math.min(selfBox.x + selfBox.w - 12, Math.max(x1, limit));
      }
    } else {
      // Vertically stacked neighbors: clamp vertically at midpoint
      if (scy < ocy) {
        const limit = Math.round((selfBox.y + selfBox.h + oy1) / 2) - gap;
        y2 = Math.max(selfBox.y + 12, Math.min(y2, limit));
      } else {
        const limit = Math.round((oy2 + selfBox.y) / 2) + gap;
        y1 = Math.min(selfBox.y + selfBox.h - 12, Math.max(y1, limit));
      }
    }
  }
  return { x: x1, y: y1, w: Math.max(12, x2 - x1), h: Math.max(12, y2 - y1) };
}

/**
 * Clamped interior bubble flood-fill mask:
 * Expands to find the full closed bubble wall (catching shifted box edges), rejects open-bubble leaks,
 * closes enclosed foreign-text spans, and returns a centered ellipse-safe textBox.
 */
export function computeCleanBubbleMask(rgba, imgW, imgH, box, fillRgb, colorTol = 78) {
  const runPass = (marginX, marginY) => {
    const rx = Math.max(0, box.x - marginX);
    const ry = Math.max(0, box.y - marginY);
    const rx2 = Math.min(imgW - 1, box.x + box.w + marginX);
    const ry2 = Math.min(imgH - 1, box.y + box.h + marginY);
    const rw = rx2 - rx + 1;
    const rh = ry2 - ry + 1;
    if (rw < 12 || rh < 12) return null;

    const isBg = (lx, ly) => {
      const idx = ((ry + ly) * imgW + (rx + lx)) * 4;
      return (
        Math.abs(rgba[idx] - fillRgb[0]) +
        Math.abs(rgba[idx + 1] - fillRgb[1]) +
        Math.abs(rgba[idx + 2] - fillRgb[2])
      ) <= colorTol;
    };

    const visited = new Uint8Array(rw * rh);
    const qx = new Int32Array(rw * rh);
    const qy = new Int32Array(rw * rh);
    let head = 0, tail = 0;

    const bx1 = Math.max(0, box.x - rx);
    const by1 = Math.max(0, box.y - ry);
    const bx2 = Math.min(rw - 1, box.x + box.w - rx);
    const by2 = Math.min(rh - 1, box.y + box.h - ry);
    const stepX = Math.max(1, Math.floor((bx2 - bx1) / 14));
    const stepY = Math.max(1, Math.floor((by2 - by1) / 14));

    for (let ly = by1; ly <= by2; ly += stepY) {
      for (let lx = bx1; lx <= bx2; lx += stepX) {
        const p = ly * rw + lx;
        if (!visited[p] && isBg(lx, ly)) {
          visited[p] = 1;
          qx[tail] = lx;
          qy[tail] = ly;
          tail++;
        }
      }
    }
    if (tail < 4) return null;

    let borderHits = 0;
    while (head < tail) {
      const cx = qx[head];
      const cy = qy[head];
      head++;
      if (cx === 0 || cx === rw - 1 || cy === 0 || cy === rh - 1) borderHits++;
      if (cx > 0) {
        const p = cy * rw + (cx - 1);
        if (!visited[p] && isBg(cx - 1, cy)) { visited[p] = 1; qx[tail] = cx - 1; qy[tail] = cy; tail++; }
      }
      if (cx + 1 < rw) {
        const p = cy * rw + (cx + 1);
        if (!visited[p] && isBg(cx + 1, cy)) { visited[p] = 1; qx[tail] = cx + 1; qy[tail] = cy; tail++; }
      }
      if (cy > 0) {
        const p = (cy - 1) * rw + cx;
        if (!visited[p] && isBg(cx, cy - 1)) { visited[p] = 1; qx[tail] = cx; qy[tail] = cy - 1; tail++; }
      }
      if (cy + 1 < rh) {
        const p = (cy + 1) * rw + cx;
        if (!visited[p] && isBg(cx, cy + 1)) { visited[p] = 1; qx[tail] = cx; qy[tail] = cy + 1; tail++; }
      }
    }

    const perimeter = 2 * (rw + rh);
    const leaked = borderHits / perimeter > 0.28;
    return { rx, ry, rw, rh, visited, leaked };
  };

  // Wide pass catches shifted boxes up to the true closed bubble wall; fall back to tight clamp if bubble is open/borderless
  const wideX = Math.min(110, Math.max(24, Math.round(box.w * 0.65)));
  const wideY = Math.min(110, Math.max(24, Math.round(box.h * 0.65)));
  let res = runPass(wideX, wideY);
  if (!res) return null;
  if (res.leaked) {
    res = runPass(Math.min(26, Math.max(10, Math.round(box.w * 0.16))), Math.min(26, Math.max(10, Math.round(box.h * 0.16))));
    if (!res) return null;
  }

  const { rx, ry, rw, rh, visited } = res;
  const rowMask = new Uint8Array(rw * rh);
  for (let ly = 0; ly < rh; ly++) {
    let minX = -1, maxX = -1;
    const rowOff = ly * rw;
    for (let lx = 0; lx < rw; lx++) {
      if (visited[rowOff + lx]) {
        if (minX === -1) minX = lx;
        maxX = lx;
      }
    }
    if (minX !== -1 && maxX > minX) {
      const s = Math.min(maxX, minX + 2);
      const e = Math.max(s, maxX - 2);
      for (let lx = s; lx <= e; lx++) rowMask[rowOff + lx] = 1;
    }
  }

  const mask = new Uint8Array(rw * rh);
  let filledCount = 0;
  let sumX = 0, sumY = 0;
  let minCleanX = rw, maxCleanX = 0, minCleanY = rh, maxCleanY = 0;

  for (let lx = 0; lx < rw; lx++) {
    let minY = -1, maxY = -1;
    for (let ly = 0; ly < rh; ly++) {
      if (visited[ly * rw + lx]) {
        if (minY === -1) minY = ly;
        maxY = ly;
      }
    }
    if (minY !== -1 && maxY > minY) {
      const s = Math.min(maxY, minY + 2);
      const e = Math.max(s, maxY - 2);
      for (let ly = s; ly <= e; ly++) {
        const p = ly * rw + lx;
        if (rowMask[p]) {
          mask[p] = 1;
          filledCount++;
          sumX += lx;
          sumY += ly;
          if (lx < minCleanX) minCleanX = lx;
          if (lx > maxCleanX) maxCleanX = lx;
          if (ly < minCleanY) minCleanY = ly;
          if (ly > maxCleanY) maxCleanY = ly;
        }
      }
    }
  }

  // Reject patchy masks (e.g. grainy grey screentone bubbles where dots block flood-fill):
  // the mask must cover >= 72% of Gemini's original text box so no old letters remain uncovered.
  let boxCovered = 0;
  const bx1 = Math.max(0, box.x - rx);
  const by1 = Math.max(0, box.y - ry);
  const bx2 = Math.min(rw - 1, box.x + box.w - rx);
  const by2 = Math.min(rh - 1, box.y + box.h - ry);
  const boxArea = Math.max(1, (bx2 - bx1 + 1) * (by2 - by1 + 1));
  for (let ly = by1; ly <= by2; ly++) {
    const off = ly * rw;
    for (let lx = bx1; lx <= bx2; lx++) {
      if (mask[off + lx]) boxCovered++;
    }
  }
  if (filledCount < box.w * box.h * 0.35 || boxCovered / boxArea < 0.72) return null;

  // Compute safe inscribed rectangle centered on the bubble's true centroid (~0.70 of ellipse axes so corners stay inside)
  const cw = Math.max(16, maxCleanX - minCleanX + 1);
  const ch = Math.max(16, maxCleanY - minCleanY + 1);
  const cx = rx + sumX / filledCount;
  const cy = ry + sumY / filledCount;
  const tw = Math.max(24, Math.round(cw * 0.70));
  const th = Math.max(24, Math.round(ch * 0.70));

  return {
    rx,
    ry,
    rw,
    rh,
    mask,
    textBox: {
      x: Math.round(cx - tw / 2),
      y: Math.round(cy - th / 2),
      w: tw,
      h: th,
    },
  };
}
