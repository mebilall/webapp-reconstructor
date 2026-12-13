# WebApp Reconstructor (100% Local Manifest V3 Chrome Extension)

**WebApp Reconstructor** is a 100% local Manifest V3 Chrome Extension built with TypeScript, Vite, React, Tailwind CSS, IndexedDB chunk streaming, and Offscreen Web Workers. It records complex authenticated web applications after manual login, unpacks and AST-unminifies frontend bundles, correlates UI actions and JavaScript call stacks to backend API calls, and exports a single token-optimized **`<app-name>-reconstructed.zip`** ready to wire up to **Supabase**.

Zero external servers, MCP servers, Python/Node backends, or Playwright/Puppeteer launchers are used.

---

## Strict Two-Step Anti-Cloudflare Workflow

1. **Passive / Login State (Default):**
   - `manifest.json` declares **zero** `content_scripts`.
   - On install and while browsing/authenticating, zero scripts are injected, zero `chrome.debugger` sessions are attached, and zero globals are patched. Cloudflare Turnstile, WAF checks, OAuth popups, clipboard paste, and password managers operate 100% natively.
2. **Active Recording State (Manual Side Panel Trigger):**
   - Open the **Chrome Side Panel** (`chrome.sidePanel`), log into your target web app normally, and click **"I'm Logged In — Start Recording"**.
   - Choose between **Stealth Mode** (default — post-login `chrome.scripting.executeScript` in `MAIN` and `ISOLATED` worlds with zero debugger banner) or **Deep Capture Mode** (optional post-login `chrome.debugger` attachment across `Debugger`, `Network`, `CSS`, and `Page` domains).
   - Stream JS chunks, `.js.map` / `.css.map` source maps, runtime `document.styleSheets` & `document.adoptedStyleSheets` CSSOM rules, `@keyframes`, CSS variables, fonts/SVGs/images, DOM snapshots, storage schemas, and stack-traced `fetch` / `XMLHttpRequest` / `WebSocket` / `EventSource` calls into chunked **IndexedDB** (`256 KB` segments).
   - Click **"Stop & Build Clean ZIP"** to run the 4-stage Offscreen Web Worker pipeline and download `<app-name>-reconstructed.zip`.

---

## Build, Verify & Load Unpacked in Chrome

```bash
pnpm install
npm run test
npm run build
```

1. Open `chrome://extensions` in Google Chrome.
2. Enable **Developer mode** (top-right toggle).
3. Click **Load unpacked** and select the generated **`dist/`** folder.
4. Click the **WebApp Reconstructor** icon in Chrome's toolbar to open the Side Panel.
