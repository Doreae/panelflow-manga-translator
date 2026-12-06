# PanelFlow — BYOK Gemini Manga Translator

Translate manga, manhwa, and webtoon panels directly inside your browser (PC & Android) using **your own Gemini API key** — no middleman servers, no token markups.

## Features
- **Works directly on MangaDex, MangaFire, and any manga site** (Chrome, Edge, Brave, and Android Mises/Lemur Browser)
- **Fast Typeset (default):** Detects bubbles, cleans speech interiors with clamped contour flood-fill, auto-fits manga lettering, and supports grey screentone & dark bubbles
- **HQ Redraw (1-tap per panel):** Uses Gemini Nano Banana image editing to erase text and rebuild artwork on tricky panels
- **Hands-free reading:** Auto-Translate as I Scroll (remembered per site), automatic model fallback on high demand / rate limits, and a 120-panel local cache
- **Tall webtoon support:** Auto-slices long vertical manhwa strips and stitches results back
- **Privacy first:** Your Gemini API key is stored only in your browser's local storage and sent directly to Google's Gemini API (`store: false`)

---

## Quick Setup

### 1. Get a Gemini API Key
Create a free or pay-as-you-go API key at https://aistudio.google.com/apikey.

### 2. Install on PC (Chrome / Edge / Brave)
1. Download or clone this repository.
2. Open `chrome://extensions` (or `edge://extensions`) and turn **Developer mode** ON.
3. Click **Load unpacked** and select the `extension` folder.
4. Click the **PanelFlow** icon in your toolbar, paste your Gemini API key, and open any MangaDex or MangaFire chapter.
5. Right-click any panel to translate it, or toggle **Auto-Translate as I Scroll** ON.

### 3. Install on Android (Works with PC Off)
1. Zip the contents of the `extension/` folder (so `manifest.json` is at the top level of the zip).
2. Install **Mises Browser** (or **Lemur Browser**) from the Google Play Store.
3. Open **Extensions** → turn **Developer mode** ON → **Load from `.zip`** → pick your zip file.
4. Open MangaFire or MangaDex, open the PanelFlow extension popup, paste your API key, and toggle **Auto-Translate as I Scroll** ON.

### 4. Optional: Standalone Local Web App
For translating saved images or clipboard screenshots offline from your reader:
```bash
node serve.mjs
```
Then open `http://localhost:8080` (or double-click `start.bat` on Windows).

---

## Tests
```bash
node test.mjs
```

## License
MIT. Bundled font `ComicNeue-Bold.ttf` is licensed under the SIL Open Font License 1.1.
