import assert from 'node:assert/strict';
import {
  planImageSlices,
  extractInteractionOutput,
  parseAndMapBubbles,
  dedupeBubbles,
  fitTextInBox,
  buildDetectRequest,
  buildRedrawRequest,
  computeCleanBubbleMask,
  clampRectAgainstNeighbors,
} from './translator-core.js';

// 1. Slicing: normal manga page stays 1 slice; tall webtoon strip gets overlapping slices
const single = planImageSlices(900, 1300);
assert.equal(single.length, 1);
assert.deepEqual(single[0], { y: 0, height: 1300 });

const tall = planImageSlices(800, 5000);
assert.ok(tall.length >= 4, `expected >= 4 slices, got ${tall.length}`);
assert.equal(tall[0].y, 0);
const last = tall[tall.length - 1];
assert.equal(last.y + last.height, 5000, 'slices must reach bottom of image');
assert.ok(tall[0].y + tall[0].height > tall[1].y, 'adjacent slices must overlap');

// 2. Response extraction for v1 Interactions API steps (text + image)
const textOut = extractInteractionOutput({
  status: 'completed',
  steps: [
    { type: 'thought', summary: 'thinking...' },
    { type: 'model_output', content: [{ type: 'text', text: '{"bubbles":[]}' }] },
  ],
});
assert.equal(textOut.text, '{"bubbles":[]}');
assert.equal(textOut.image, null);

const imgOut = extractInteractionOutput({
  status: 'completed',
  steps: [
    { type: 'model_output', content: [{ type: 'image', data: 'QUJD', mime_type: 'image/png' }] },
  ],
});
assert.deepEqual(imgOut.image, { data: 'QUJD', mimeType: 'image/png' });

assert.throws(() => extractInteractionOutput({ status: 'failed', error: { message: 'quota' } }), /quota/);

// 3. Coordinate mapping + seam deduplication
const rawJson = '```json\n{"bubbles":[{"box_2d":[100,200,300,600],"original":"안녕","translation":"Hey!","kind":"speech","bg_color":"#FFFFFF","text_color":"#111111"}]}\n```';
const mapped = parseAndMapBubbles(rawJson, { y: 1000, height: 1000 }, 800, 3000);
assert.equal(mapped.length, 1);
assert.equal(mapped[0].x, 160);
assert.equal(mapped[0].y, 1100);
assert.equal(mapped[0].w, 320);
assert.equal(mapped[0].h, 200);

const deduped = dedupeBubbles([
  mapped[0],
  { ...mapped[0], y: 1105 }, // near-identical seam duplicate
  { ...mapped[0], y: 1800 }, // distinct bubble
]);
assert.equal(deduped.length, 2);

// 4. Text fitting inside narrow speech bubble (must not split words mid-word when a smaller font fits)
const monoWidth = (str, size) => str.length * size * 0.6;
const fit = fitTextInBox('WATCH OUT BEHIND YOU RIGHT NOW!', 120, 140, monoWidth);
assert.ok(fit.lines.length >= 2, 'should wrap into multiple lines');
assert.ok(fit.lines.length * fit.lineHeight <= 140, 'wrapped text must fit vertically');
for (const line of fit.lines) {
  assert.ok(monoWidth(line, fit.fontSize) <= 120 * 1.02, `line "${line}" overflows width`);
}
const wholeWord = fitTextInBox('SUDDENLY', 60, 80, monoWidth);
assert.deepEqual(wholeWord.lines, ['SUDDENLY'], 'must shrink font instead of splitting SUDDENLY mid-word');

// 5. Request payload shapes (v1 Interactions API requires user_input step wrapper)
const detectReq = buildDetectRequest({ model: 'gemini-4-hydrogen', base64: 'AA==', mimeType: 'image/jpeg', glossary: 'Marion, Lillie' });
assert.equal(detectReq.store, false);
assert.equal(detectReq.input[0].type, 'user_input');
assert.equal(detectReq.input[0].content[1].type, 'image');
assert.ok(detectReq.input[0].content[0].text.includes('Marion, Lillie'), 'glossary must appear in prompt');
assert.equal(detectReq.response_format.mime_type, 'application/json');

const redrawReq = buildRedrawRequest({ model: 'gemini-nano-banana-2.1', base64: 'AA==', mimeType: 'image/jpeg', glossary: 'Marion' });
assert.equal(redrawReq.store, false);
assert.equal(redrawReq.input[0].type, 'user_input');
assert.equal(redrawReq.input[0].content[1].type, 'image');
assert.ok(redrawReq.input[0].content[0].text.includes('Marion'), 'glossary must appear in redraw prompt');
assert.equal(redrawReq.response_format.type, 'image');

// 6. Clamped flood-fill bubble cleaner: erases dark text inside an oval bubble without bleeding past black border
const W = 120, H = 120;
const rgba = new Uint8ClampedArray(W * H * 4);
for (let y = 0; y < H; y++) {
  for (let x = 0; x < W; x++) {
    const dx = (x - 60) / 40;
    const dy = (y - 60) / 30;
    const d = dx * dx + dy * dy;
    // White interior, black 2px ring border, grey artwork outside
    let v = 120;
    if (d < 0.88) v = 255;
    else if (d <= 1.05) v = 0;
    // Simulate dark foreign text right in center of bubble
    if (x >= 48 && x <= 72 && y >= 55 && y <= 65) v = 10;
    const o = (y * W + x) * 4;
    rgba[o] = rgba[o + 1] = rgba[o + 2] = v;
    rgba[o + 3] = 255;
  }
}
const cleaned = computeCleanBubbleMask(rgba, W, H, { x: 40, y: 45, w: 40, h: 30 }, [255, 255, 255]);
assert.ok(cleaned, 'should segment solid oval bubble');
// Center text pixel (60, 60) must be marked for erasing
assert.equal(cleaned.mask[(60 - cleaned.ry) * cleaned.rw + (60 - cleaned.rx)], 1, 'dark center text must be erased');
// Exterior grey artwork pixel (5, 5) must not even be inside mask or must be 0
if (5 >= cleaned.rx && 5 < cleaned.rx + cleaned.rw && 5 >= cleaned.ry && 5 < cleaned.ry + cleaned.rh) {
  assert.equal(cleaned.mask[(5 - cleaned.ry) * cleaned.rw + (5 - cleaned.rx)], 0, 'must not leak outside border');
}

// 7. Grainy grey screentone bubble must reject patchy flood-fill so solid fallback cleanly erases old text
const grainy = new Uint8ClampedArray(W * H * 4);
for (let y = 0; y < H; y++) {
  for (let x = 0; x < W; x++) {
    const v = ((x + y) % 2 === 0) ? 185 : 70; // checkerboard screentone
    const o = (y * W + x) * 4;
    grainy[o] = grainy[o + 1] = grainy[o + 2] = v;
    grainy[o + 3] = 255;
  }
}
const grainyResult = computeCleanBubbleMask(grainy, W, H, { x: 30, y: 30, w: 60, h: 60 }, [160, 160, 160]);
assert.equal(grainyResult, null, 'grainy screentone must fall back to solid rounded cover');

// 8. Adjacent side-by-side narration boxes must never expand into each other
const leftBox = { x: 10, y: 20, w: 80, h: 150, kind: 'narration' };
const rightBox = { x: 100, y: 10, w: 80, h: 150, kind: 'narration' };
const clampedLeft = clampRectAgainstNeighbors({ x: 0, y: 10, w: 120, h: 170 }, leftBox, [leftBox, rightBox], 4);
const clampedRight = clampRectAgainstNeighbors({ x: 80, y: 0, w: 120, h: 170 }, rightBox, [leftBox, rightBox], 4);
assert.ok(clampedLeft.x + clampedLeft.w < clampedRight.x, 'adjacent boxes must stay separated');

console.log('All PanelFlow core tests passed!');
