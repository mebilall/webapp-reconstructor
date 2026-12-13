import { deriveAppSlug, shouldIgnoreUrl } from '../shared/domain-filter';
import {
  getSessionMetadata,
  saveAsset,
  saveInteraction,
  saveNetworkCall,
  saveScriptChunk,
  saveSessionMetadata,
  saveSnapshot,
  saveStorageSchema,
  saveStyleSheet,
} from '../shared/idb-store';
import {
  DEFAULT_RECORDING_OPTIONS,
  EMPTY_COUNTERS,
  type CapturedAsset,
  type CapturedNetworkCall,
  type CapturedScriptChunk,
  type CapturedSnapshot,
  type CapturedStorageSchema,
  type CapturedStyleSheet,
  type PipelineProgressUpdate,
  type RecordingOptions,
  type RecordingSessionMetadata,
  type UserInteractionEvent,
} from '../shared/types';

/**
 * Manifest V3 Background Service Worker
 *
 * STRICT ANTI-CLOUDFLARE GUARANTEE:
 * - In Passive / Login state (default), zero content scripts are injected,
 *   zero debuggers are attached, and zero page globals are modified.
 * - Instrumentation only begins after the user manually clicks
 *   "I'm Logged In — Start Recording" in the Chrome Side Panel.
 */

let currentSession: RecordingSessionMetadata | null = null;
let lastBuildSummary: {
  zipFileName: string;
  summary: Record<string, number>;
  textFilesPreview?: Record<string, string>;
} | null = null;
let latestProgress: PipelineProgressUpdate | null = null;
let debuggerAttachedTabId: number | null = null;

const fetchedFallbackUrls = new Set<string>();
const seenNetworkCallIds = new Set<string>();
const cdpNetworkUrlById = new Map<
  string,
  { url: string; mimeType: string; sourceMapHeader?: string }
>();

const ACTIVE_SESSION_STORAGE_KEY = 'webapp_reconstructor_active_session_id';

// Configure Side Panel to open on extension toolbar icon click (strictly passive)
if (typeof chrome !== 'undefined' && chrome.sidePanel?.setPanelBehavior) {
  chrome.sidePanel
    .setPanelBehavior({ openPanelOnActionClick: true })
    .catch(() => {});
}

// Keepalive port while Side Panel is open so MV3 Service Worker never drops mid-session
if (typeof chrome !== 'undefined' && chrome.runtime?.onConnect) {
  chrome.runtime.onConnect.addListener((port) => {
    if (port.name !== 'webapp-reconstructor-keepalive') return;
    port.onMessage.addListener((msg) => {
      if (msg?.type === 'PING') {
        port.postMessage({ type: 'PONG', ts: Date.now() });
      }
    });
  });
}

async function persistActiveSessionIdPointer(sessionId: string | null) {
  try {
    if (chrome.storage?.session) {
      if (sessionId) {
        await chrome.storage.session.set({
          [ACTIVE_SESSION_STORAGE_KEY]: sessionId,
        });
      } else {
        await chrome.storage.session.remove(ACTIVE_SESSION_STORAGE_KEY);
      }
    } else if (chrome.storage?.local) {
      if (sessionId) {
        await chrome.storage.local.set({
          [ACTIVE_SESSION_STORAGE_KEY]: sessionId,
        });
      } else {
        await chrome.storage.local.remove(ACTIVE_SESSION_STORAGE_KEY);
      }
    }
  } catch {}
}

async function ensureCurrentSessionLoaded(): Promise<RecordingSessionMetadata | null> {
  if (currentSession) return currentSession;
  try {
    let storedId: string | undefined;
    if (chrome.storage?.session) {
      const data = await chrome.storage.session.get(ACTIVE_SESSION_STORAGE_KEY);
      storedId = data?.[ACTIVE_SESSION_STORAGE_KEY] as string | undefined;
    }
    if (!storedId && chrome.storage?.local) {
      const data = await chrome.storage.local.get(ACTIVE_SESSION_STORAGE_KEY);
      storedId = data?.[ACTIVE_SESSION_STORAGE_KEY] as string | undefined;
    }
    if (storedId) {
      const restored = await getSessionMetadata(storedId);
      if (restored) {
        currentSession = restored;
        return currentSession;
      }
    }
  } catch {}
  return null;
}

function extractKeyframesLinear(cssText: string): string[] {
  const results: string[] = [];
  const needle = 'keyframes';
  let searchFrom = 0;
  while (searchFrom < cssText.length) {
    const idx = cssText.indexOf(needle, searchFrom);
    if (idx === -1) break;
    // Walk back to '@'
    let atIdx = idx - 1;
    while (atIdx >= 0 && cssText[atIdx] !== '@' && idx - atIdx <= 12) {
      atIdx--;
    }
    if (atIdx < 0 || cssText[atIdx] !== '@') {
      searchFrom = idx + needle.length;
      continue;
    }
    const openBrace = cssText.indexOf('{', idx);
    if (openBrace === -1) break;
    let depth = 1;
    let pos = openBrace + 1;
    while (pos < cssText.length && depth > 0) {
      const ch = cssText[pos];
      if (ch === '{') depth++;
      else if (ch === '}') depth--;
      pos++;
    }
    if (depth === 0) {
      results.push(cssText.slice(atIdx, pos));
      searchFrom = pos;
    } else {
      break;
    }
  }
  return results;
}

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  const chunkSize = 0x8000;
  const segments: string[] = [];
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const sub = bytes.subarray(i, i + chunkSize);
    segments.push(String.fromCharCode(...sub));
  }
  return btoa(segments.join(''));
}

function extractSourceMapRef(source: string): string | undefined {
  const js = /\/\/[#@]\s*sourceMappingURL=(\S+)\s*$/m.exec(source);
  if (js?.[1]) return js[1].trim();
  const css = /\/\*[#@]\s*sourceMappingURL=(\S+?)\s*\*\//m.exec(source);
  if (css?.[1]) return css[1].trim();
  return undefined;
}

function broadcastStateToSidePanel() {
  chrome.runtime
    .sendMessage({
      source: 'webapp-reconstructor-bg',
      type: 'SESSION_STATE_UPDATE',
      session: currentSession,
      progress: latestProgress,
      lastBuildSummary,
    })
    .catch(() => {
      // Side panel might be closed momentarily
    });
}

async function persistSessionCounters() {
  if (!currentSession) return;
  await saveSessionMetadata(currentSession);
  broadcastStateToSidePanel();
}

async function fetchSourceMapTextIfPresent(
  baseUrl: string,
  explicitHeaderMap: string | null | undefined,
  sourceText: string
): Promise<{ sourceMapUrl?: string; sourceMapRaw?: string }> {
  const ref = explicitHeaderMap || extractSourceMapRef(sourceText);
  if (!ref) return {};
  if (ref.startsWith('data:')) {
    return { sourceMapUrl: ref };
  }
  let resolved: string;
  try {
    resolved = new URL(ref, baseUrl).href;
  } catch {
    return {};
  }
  try {
    const res = await fetch(resolved);
    if (!res.ok) return { sourceMapUrl: resolved };
    const raw = await res.text();
    return { sourceMapUrl: resolved, sourceMapRaw: raw };
  } catch {
    return { sourceMapUrl: resolved };
  }
}

async function handleFallbackExternalScriptFetch(
  url: string,
  discoveredVia: CapturedScriptChunk['discoveredVia']
) {
  await ensureCurrentSessionLoaded();
  if (!currentSession || currentSession.status !== 'recording') return;
  const cleanKey = `js:${url.split('#')[0]}`;
  if (fetchedFallbackUrls.has(cleanKey)) return;
  if (shouldIgnoreUrl(url, currentSession.options)) {
    currentSession.blockedNoiseCount += 1;
    broadcastStateToSidePanel();
    return;
  }
  fetchedFallbackUrls.add(cleanKey);

  try {
    const res = await fetch(url);
    if (!res.ok) return;
    const source = await res.text();
    const mapHeader =
      res.headers.get('SourceMap') || res.headers.get('X-SourceMap');
    const { sourceMapUrl, sourceMapRaw } = await fetchSourceMapTextIfPresent(
      url,
      mapHeader,
      source
    );

    const chunk: CapturedScriptChunk = {
      id: `sw_js_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      sessionId: currentSession.sessionId,
      url,
      inline: false,
      source,
      sourceMapUrl,
      sourceMapRaw,
      discoveredVia: discoveredVia || 'sw-fallback',
      timestamp: Date.now(),
    };
    await saveScriptChunk(chunk);
    currentSession.counters.jsChunks += 1;
    if (sourceMapRaw || sourceMapUrl?.startsWith('data:')) {
      currentSession.counters.sourceMaps += 1;
    }
    await persistSessionCounters();
  } catch {
    // Unreachable resource
  }
}

async function handleFallbackExternalCssFetch(href: string) {
  await ensureCurrentSessionLoaded();
  if (!currentSession || currentSession.status !== 'recording') return;
  if (fetchedFallbackUrls.has(`css:${href}`)) return;
  if (shouldIgnoreUrl(href, currentSession.options)) {
    currentSession.blockedNoiseCount += 1;
    return;
  }
  fetchedFallbackUrls.add(`css:${href}`);

  try {
    const res = await fetch(href);
    if (!res.ok) return;
    const cssText = await res.text();
    const mapHeader =
      res.headers.get('SourceMap') || res.headers.get('X-SourceMap');
    const { sourceMapUrl, sourceMapRaw } = await fetchSourceMapTextIfPresent(
      href,
      mapHeader,
      cssText
    );

    const keyframes = extractKeyframesLinear(cssText);
    const customProperties: Record<string, string> = {};
    const varRe = /(--[A-Za-z0-9_-]+)\s*:\s*([^;!}]+)/g;
    let m: RegExpExecArray | null;
    while ((m = varRe.exec(cssText)) !== null) {
      customProperties[m[1]] = m[2].trim();
    }
    const ruleCount = (cssText.match(/\{/g) || []).length;

    const sheet: CapturedStyleSheet = {
      id: `sw_css_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      sessionId: currentSession.sessionId,
      href,
      kind: 'external-link',
      cssText,
      ruleCount,
      keyframes,
      customProperties,
      fontFaces: [],
      sourceMapUrl,
      sourceMapRaw,
      timestamp: Date.now(),
    };
    await saveStyleSheet(sheet);
    currentSession.counters.cssSheets += 1;
    currentSession.counters.cssRules += ruleCount;
    currentSession.counters.keyframes += keyframes.length;
    currentSession.counters.cssVariables += Object.keys(customProperties).length;
    if (sourceMapRaw || sourceMapUrl?.startsWith('data:')) {
      currentSession.counters.sourceMaps += 1;
    }
    await persistSessionCounters();
  } catch {}
}

async function handleFallbackAssetFetch(
  originalUrl: string,
  localPath: string,
  kind: CapturedAsset['kind']
) {
  await ensureCurrentSessionLoaded();
  if (!currentSession || currentSession.status !== 'recording') return;
  if (fetchedFallbackUrls.has(`asset:${originalUrl}`)) return;
  if (shouldIgnoreUrl(originalUrl, currentSession.options)) return;
  fetchedFallbackUrls.add(`asset:${originalUrl}`);

  try {
    const res = await fetch(originalUrl);
    if (!res.ok) return;
    const mimeType =
      res.headers.get('content-type')?.split(';')[0]?.trim() ||
      'application/octet-stream';

    if (kind === 'svg' || mimeType.includes('svg')) {
      const svgText = await res.text();
      await saveAsset({
        id: `sw_asset_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
        sessionId: currentSession.sessionId,
        originalUrl,
        localPath,
        kind: 'svg',
        mimeType: 'image/svg+xml',
        svgText,
        byteSize: svgText.length,
        timestamp: Date.now(),
      });
    } else {
      const buf = await res.arrayBuffer();
      if (buf.byteLength > 15 * 1024 * 1024) return; // Cap single binary asset at 15MB
      await saveAsset({
        id: `sw_asset_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
        sessionId: currentSession.sessionId,
        originalUrl,
        localPath,
        kind,
        mimeType,
        dataBase64: arrayBufferToBase64(buf),
        byteSize: buf.byteLength,
        timestamp: Date.now(),
      });
    }
    currentSession.counters.assets += 1;
    await persistSessionCounters();
  } catch {}
}

async function injectStealthScriptsIntoTab(
  tabId: number,
  sessionId: string,
  options: RecordingOptions
) {
  await chrome.scripting.executeScript({
    target: { tabId },
    files: ['injected-isolated.js'],
    world: 'ISOLATED',
  });
  await chrome.scripting.executeScript({
    target: { tabId },
    files: ['injected-main.js'],
    world: 'MAIN',
  });
  await chrome.tabs.sendMessage(tabId, {
    target: 'webapp-reconstructor-page',
    command: 'START_CAPTURE',
    data: { sessionId, options },
  });
}

// -----------------------------------------------------------------------------
// Optional Deep Capture Mode (CDP via chrome.debugger — attached ONLY post-login)
// -----------------------------------------------------------------------------
async function attachDeepCdpCapture(tabId: number) {
  const debuggee: chrome.debugger.Debuggee = { tabId };
  await chrome.debugger.attach(debuggee, '1.3');
  debuggerAttachedTabId = tabId;

  await chrome.debugger.sendCommand(debuggee, 'Network.enable', {});
  await chrome.debugger.sendCommand(debuggee, 'Page.enable', {});
  await chrome.debugger.sendCommand(debuggee, 'DOM.enable', {});
  await chrome.debugger.sendCommand(debuggee, 'CSS.enable', {});
  await chrome.debugger.sendCommand(debuggee, 'Debugger.enable', {});
}

async function detachDeepCdpCapture() {
  if (debuggerAttachedTabId !== null) {
    const tabId = debuggerAttachedTabId;
    debuggerAttachedTabId = null;
    try {
      await chrome.debugger.detach({ tabId });
    } catch {}
  }
  cdpNetworkUrlById.clear();
}

if (typeof chrome !== 'undefined' && chrome.debugger?.onEvent) {
  chrome.debugger.onEvent.addListener(async (source, method, rawParams) => {
    await ensureCurrentSessionLoaded();
    if (
      !currentSession ||
      currentSession.status !== 'recording' ||
      source.tabId !== currentSession.tabId
    ) {
      return;
    }
    const params = (rawParams ?? {}) as Record<string, unknown>;

    if (method === 'Debugger.scriptParsed') {
      const scriptId = String(params.scriptId ?? '');
      const url = String(params.url ?? '');
      const sourceMapURL = params.sourceMapURL ? String(params.sourceMapURL) : undefined;
      const cleanKey = `js:${url.split('#')[0]}`;
      if (!scriptId || !url || fetchedFallbackUrls.has(cleanKey)) return;
      if (shouldIgnoreUrl(url, currentSession.options)) return;
      fetchedFallbackUrls.add(cleanKey);

      try {
        const res = (await chrome.debugger.sendCommand(
          { tabId: source.tabId },
          'Debugger.getScriptSource',
          { scriptId }
        )) as { scriptSource?: string };
        if (!res?.scriptSource) return;

        const { sourceMapUrl, sourceMapRaw } = await fetchSourceMapTextIfPresent(
          url,
          sourceMapURL,
          res.scriptSource
        );

        await saveScriptChunk({
          id: `cdp_js_${Date.now()}_${scriptId}`,
          sessionId: currentSession.sessionId,
          url,
          inline: false,
          source: res.scriptSource,
          sourceMapUrl,
          sourceMapRaw,
          discoveredVia: 'cdp-debugger',
          timestamp: Date.now(),
        });
        currentSession.counters.jsChunks += 1;
        if (sourceMapRaw || sourceMapUrl?.startsWith('data:')) {
          currentSession.counters.sourceMaps += 1;
        }
        await persistSessionCounters();
      } catch {}
    } else if (method === 'CSS.styleSheetAdded') {
      const header = (params.header ?? {}) as Record<string, unknown>;
      const styleSheetId = String(header.styleSheetId ?? '');
      const sourceURL = String(header.sourceURL ?? '');
      if (!styleSheetId) return;
      if (sourceURL && shouldIgnoreUrl(sourceURL, currentSession.options)) return;
      if (sourceURL && fetchedFallbackUrls.has(`css:${sourceURL}`)) return;

      try {
        const res = (await chrome.debugger.sendCommand(
          { tabId: source.tabId },
          'CSS.getStyleSheetText',
          { styleSheetId }
        )) as { text?: string };
        if (!res?.text?.trim()) return;
        const sig = sourceURL ? `css:${sourceURL}` : `cdp_css:${styleSheetId}`;
        if (fetchedFallbackUrls.has(sig)) return;
        fetchedFallbackUrls.add(sig);

        await saveStyleSheet({
          id: `cdp_css_${Date.now()}_${styleSheetId}`,
          sessionId: currentSession.sessionId,
          href: sourceURL || undefined,
          kind: 'cdp-stylesheet',
          cssText: res.text,
          ruleCount: (res.text.match(/\{/g) || []).length,
          keyframes: [],
          customProperties: {},
          fontFaces: [],
          timestamp: Date.now(),
        });
        currentSession.counters.cssSheets += 1;
        await persistSessionCounters();
      } catch {}
    } else if (method === 'Network.responseReceived') {
      const requestId = String(params.requestId ?? '');
      const response = (params.response ?? {}) as Record<string, unknown>;
      const url = String(response.url ?? '');
      const mimeType = String(response.mimeType ?? '');
      const headers = (response.headers ?? {}) as Record<string, string>;
      const smHeader =
        headers.SourceMap ||
        headers.sourcemap ||
        headers['X-SourceMap'] ||
        headers['x-sourcemap'];
      if (requestId && url) {
        cdpNetworkUrlById.set(requestId, {
          url,
          mimeType,
          sourceMapHeader: smHeader,
        });
      }
    } else if (method === 'Network.loadingFinished') {
      const requestId = String(params.requestId ?? '');
      const meta = cdpNetworkUrlById.get(requestId);
      if (!meta) return;
      cdpNetworkUrlById.delete(requestId);
      const cleanJsKey = `js:${meta.url.split('#')[0]}`;
      if (
        meta.mimeType.includes('javascript') &&
        !fetchedFallbackUrls.has(cleanJsKey) &&
        !shouldIgnoreUrl(meta.url, currentSession.options)
      ) {
        try {
          const bodyRes = (await chrome.debugger.sendCommand(
            { tabId: source.tabId },
            'Network.getResponseBody',
            { requestId }
          )) as { body?: string; base64Encoded?: boolean };
          if (bodyRes?.body && !bodyRes.base64Encoded) {
            fetchedFallbackUrls.add(cleanJsKey);
            const { sourceMapUrl, sourceMapRaw } =
              await fetchSourceMapTextIfPresent(
                meta.url,
                meta.sourceMapHeader,
                bodyRes.body
              );
            await saveScriptChunk({
              id: `cdp_net_js_${Date.now()}_${requestId}`,
              sessionId: currentSession.sessionId,
              url: meta.url,
              inline: false,
              source: bodyRes.body,
              sourceMapUrl,
              sourceMapRaw,
              discoveredVia: 'cdp-debugger',
              timestamp: Date.now(),
            });
            currentSession.counters.jsChunks += 1;
            if (sourceMapRaw) currentSession.counters.sourceMaps += 1;
            await persistSessionCounters();
          }
        } catch {}
      }
    }
  });
}

// Re-inject Stealth hooks if the user navigates to a full SSR page inside the active recorded tab
if (typeof chrome !== 'undefined' && chrome.tabs?.onUpdated) {
  chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
    if (
      currentSession &&
      currentSession.status === 'recording' &&
      currentSession.tabId === tabId &&
      changeInfo.status === 'complete'
    ) {
      void injectStealthScriptsIntoTab(
        tabId,
        currentSession.sessionId,
        currentSession.options
      ).catch(() => {});
    }
  });
}

async function ensureOffscreenDocument(): Promise<void> {
  if ('getContexts' in chrome.runtime) {
    const existing = await chrome.runtime.getContexts({
      contextTypes: [chrome.runtime.ContextType.OFFSCREEN_DOCUMENT],
    });
    if (existing.length > 0) return;
  }
  await chrome.offscreen.createDocument({
    url: 'offscreen.html',
    reasons: [chrome.offscreen.Reason.WORKERS, chrome.offscreen.Reason.BLOBS],
    justification:
      'Execute AST unbundling, Prettier formatting, Supabase blueprint generation, and ZIP archive creation in a dedicated Worker without MV3 service worker timeout.',
  });
}

// -----------------------------------------------------------------------------
// Central Message Router (Side Panel <-> Service Worker <-> Content <-> Offscreen)
// -----------------------------------------------------------------------------
chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || typeof message !== 'object') return false;

  // 1. Relay progress updates from Offscreen Worker to Side Panel
  if (
    message.source === 'webapp-reconstructor-offscreen' &&
    message.type === 'OFFSCREEN_PROGRESS'
  ) {
    latestProgress = message.progress as PipelineProgressUpdate;
    broadcastStateToSidePanel();
    return false;
  }

  // 2. Stream captured artifacts from Injected Page into IndexedDB
  if (message.source === 'webapp-reconstructor-content' && message.payload) {
    const { sessionId, kind, record } = message.payload as {
      sessionId: string;
      kind: string;
      record: unknown;
    };

    void (async () => {
      await ensureCurrentSessionLoaded();
      if (!currentSession || currentSession.sessionId !== sessionId) {
        return;
      }
      switch (kind) {
        case 'SCRIPT_CHUNK': {
          const chunk = record as CapturedScriptChunk;
          if (!chunk.inline && chunk.url) {
            const cleanKey = `js:${chunk.url.split('#')[0]}`;
            if (fetchedFallbackUrls.has(cleanKey)) break;
            fetchedFallbackUrls.add(cleanKey);
          }
          if (!chunk.sourceMapRaw && chunk.sourceMapUrl && !chunk.sourceMapUrl.startsWith('data:')) {
            const fetched = await fetchSourceMapTextIfPresent(
              chunk.url,
              chunk.sourceMapUrl,
              chunk.source
            );
            chunk.sourceMapRaw = fetched.sourceMapRaw;
          }
          await saveScriptChunk(chunk);
          currentSession!.counters.jsChunks += 1;
          if (chunk.sourceMapRaw || chunk.sourceMapUrl?.startsWith('data:')) {
            currentSession!.counters.sourceMaps += 1;
          }
          await persistSessionCounters();
          break;
        }
        case 'FETCH_EXTERNAL_SCRIPT_VIA_SW': {
          const req = record as {
            url: string;
            discoveredVia: CapturedScriptChunk['discoveredVia'];
          };
          await handleFallbackExternalScriptFetch(req.url, req.discoveredVia);
          break;
        }
        case 'STYLESHEET': {
          const sheet = record as CapturedStyleSheet;
          if (sheet.href) {
            const cssKey = `css:${sheet.href}`;
            if (fetchedFallbackUrls.has(cssKey)) break;
            fetchedFallbackUrls.add(cssKey);
          }
          await saveStyleSheet(sheet);
          currentSession!.counters.cssSheets += 1;
          currentSession!.counters.cssRules += sheet.ruleCount;
          currentSession!.counters.keyframes += sheet.keyframes.length;
          currentSession!.counters.cssVariables += Object.keys(
            sheet.customProperties
          ).length;
          await persistSessionCounters();
          break;
        }
        case 'FETCH_EXTERNAL_CSS_VIA_SW': {
          const req = record as { href: string };
          await handleFallbackExternalCssFetch(req.href);
          break;
        }
        case 'ASSET': {
          await saveAsset(record as CapturedAsset);
          currentSession!.counters.assets += 1;
          await persistSessionCounters();
          break;
        }
        case 'FETCH_ASSET_VIA_SW': {
          const req = record as {
            originalUrl: string;
            localPath: string;
            kind: CapturedAsset['kind'];
          };
          await handleFallbackAssetFetch(req.originalUrl, req.localPath, req.kind);
          break;
        }
        case 'SNAPSHOT': {
          await saveSnapshot(record as CapturedSnapshot);
          currentSession!.counters.viewsAndInteractions += 1;
          await persistSessionCounters();
          break;
        }
        case 'INTERACTION': {
          await saveInteraction(record as UserInteractionEvent);
          currentSession!.counters.viewsAndInteractions += 1;
          await persistSessionCounters();
          break;
        }
        case 'NETWORK_CALL': {
          const netCall = record as CapturedNetworkCall;
          await saveNetworkCall(netCall);
          if (!seenNetworkCallIds.has(netCall.id)) {
            seenNetworkCallIds.add(netCall.id);
            currentSession!.counters.apiAndWsCalls += 1;
          }
          await persistSessionCounters();
          break;
        }
        case 'STORAGE_SCHEMA': {
          const schema = record as CapturedStorageSchema;
          await saveStorageSchema(schema);
          currentSession!.counters.storageEntries =
            schema.localStorageKeys.length +
            schema.sessionStorageKeys.length +
            schema.indexedDbDatabases.length;
          await persistSessionCounters();
          break;
        }
        case 'BLOCKED_NOISE': {
          currentSession!.blockedNoiseCount += 1;
          broadcastStateToSidePanel();
          break;
        }
      }
    })();
    return false;
  }

  // 3. Commands from Side Panel UI
  if (message.target === 'webapp-reconstructor-bg') {
    if (message.command === 'GET_STATE') {
      void (async () => {
        await ensureCurrentSessionLoaded();
        sendResponse({
          ok: true,
          session: currentSession,
          progress: latestProgress,
          lastBuildSummary,
        });
      })();
      return true;
    }

    if (message.command === 'START_RECORDING') {
      void (async () => {
        try {
          const [activeTab] = await chrome.tabs.query({
            active: true,
            currentWindow: true,
          });
          if (!activeTab?.id || !activeTab.url) {
            sendResponse({
              ok: false,
              error: 'No active web tab found. Open your logged-in web app tab first.',
            });
            return;
          }
          if (
            activeTab.url.startsWith('chrome://') ||
            activeTab.url.startsWith('chrome-extension://')
          ) {
            sendResponse({
              ok: false,
              error:
                'Cannot record internal chrome:// pages. Switch to your target https:// web app tab.',
            });
            return;
          }

          fetchedFallbackUrls.clear();
          seenNetworkCallIds.clear();
          lastBuildSummary = null;
          latestProgress = null;

          const opts: RecordingOptions = {
            ...DEFAULT_RECORDING_OPTIONS,
            ...(message.options as Partial<RecordingOptions>),
          };
          const parsedOrigin = new URL(activeTab.url).origin;
          const appName =
            opts.appNameOverride?.trim() ||
            activeTab.title?.split(/[|\-—]/)[0]?.trim() ||
            deriveAppSlug(parsedOrigin);

          const sessionId = `rec_${Date.now()}`;
          currentSession = {
            sessionId,
            tabId: activeTab.id,
            appName,
            origin: parsedOrigin,
            initialUrl: activeTab.url,
            startedAt: Date.now(),
            status: 'recording',
            options: opts,
            counters: { ...EMPTY_COUNTERS },
            blockedNoiseCount: 0,
          };

          await saveSessionMetadata(currentSession);
          await persistActiveSessionIdPointer(sessionId);

          if (opts.mode === 'deep-cdp') {
            try {
              await attachDeepCdpCapture(activeTab.id);
            } catch {
              // If DevTools is already open on the tab, continue cleanly with Stealth + SW capture
            }
          }

          await injectStealthScriptsIntoTab(activeTab.id, sessionId, opts);
          await chrome.action.setBadgeText({ text: 'REC', tabId: activeTab.id });
          await chrome.action.setBadgeBackgroundColor({
            color: '#ef4444',
            tabId: activeTab.id,
          });

          broadcastStateToSidePanel();
          sendResponse({ ok: true, session: currentSession });
        } catch (err) {
          sendResponse({
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      })();
      return true;
    }

    if (message.command === 'SNAPSHOT_CURRENT_VIEW') {
      void (async () => {
        await ensureCurrentSessionLoaded();
        if (!currentSession || currentSession.status !== 'recording') {
          sendResponse({ ok: false, error: 'No active recording session' });
          return;
        }
        try {
          await chrome.tabs.sendMessage(currentSession.tabId, {
            target: 'webapp-reconstructor-page',
            command: 'SNAPSHOT_NOW',
          });
          sendResponse({ ok: true });
        } catch (err) {
          sendResponse({
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      })();
      return true;
    }

    // Fast (<300ms) capture teardown so Side Panel runs the Web Worker & Download directly without MV3 SW timeouts
    if (message.command === 'STOP_CAPTURE_ONLY') {
      void (async () => {
        await ensureCurrentSessionLoaded();
        if (!currentSession) {
          sendResponse({ ok: false, error: 'No active recording session found' });
          return;
        }
        const activeSession = currentSession;
        activeSession.status = 'processing';
        activeSession.stoppedAt = Date.now();
        await saveSessionMetadata(activeSession);
        broadcastStateToSidePanel();

        await Promise.race([
          chrome.tabs
            .sendMessage(activeSession.tabId, {
              target: 'webapp-reconstructor-page',
              command: 'STOP_CAPTURE',
            })
            .catch(() => {}),
          new Promise((resolve) => setTimeout(resolve, 1200)),
        ]);

        await detachDeepCdpCapture();
        await chrome.action
          .setBadgeText({ text: '', tabId: activeSession.tabId })
          .catch(() => {});

        sendResponse({ ok: true, session: activeSession });
      })();
      return true;
    }

    if (message.command === 'MARK_BUILD_STATUS') {
      void (async () => {
        await ensureCurrentSessionLoaded();
        if (currentSession && message.status) {
          currentSession.status = message.status;
          await saveSessionMetadata(currentSession);
        }
        if (message.lastBuildSummary !== undefined) {
          lastBuildSummary = message.lastBuildSummary;
        }
        if (message.progress !== undefined) {
          latestProgress = message.progress;
        }
        broadcastStateToSidePanel();
        sendResponse({ ok: true });
      })();
      return true;
    }

    if (message.command === 'STOP_AND_BUILD_ZIP') {
      void (async () => {
        await ensureCurrentSessionLoaded();
        if (!currentSession) {
          sendResponse({ ok: false, error: 'No active session to build' });
          return;
        }
        const activeSession = currentSession;
        activeSession.status = 'processing';
        activeSession.stoppedAt = Date.now();
        await saveSessionMetadata(activeSession);
        broadcastStateToSidePanel();

        try {
          await chrome.tabs
            .sendMessage(activeSession.tabId, {
              target: 'webapp-reconstructor-page',
              command: 'STOP_CAPTURE',
            })
            .catch(() => {});
          await detachDeepCdpCapture();
          await chrome.action
            .setBadgeText({ text: '', tabId: activeSession.tabId })
            .catch(() => {});

          await ensureOffscreenDocument();
          const workerRes = (await chrome.runtime.sendMessage({
            target: 'webapp-reconstructor-offscreen',
            type: 'RUN_PIPELINE_JOB',
            sessionId: activeSession.sessionId,
          })) as {
            ok: boolean;
            blobUrl?: string;
            zipFileName?: string;
            summary?: Record<string, number>;
            textFilesPreview?: Record<string, string>;
            error?: string;
          };

          if (!workerRes?.ok || !workerRes.blobUrl || !workerRes.zipFileName) {
            throw new Error(workerRes?.error || 'Failed to build clean ZIP archive');
          }

          await chrome.downloads.download({
            url: workerRes.blobUrl,
            filename: workerRes.zipFileName,
            saveAs: false,
            conflictAction: 'uniquify',
          });

          activeSession.status = 'complete';
          lastBuildSummary = {
            zipFileName: workerRes.zipFileName,
            summary: workerRes.summary || {},
          };
          await saveSessionMetadata(activeSession);
          broadcastStateToSidePanel();
          sendResponse({ ok: true, lastBuildSummary });
        } catch (err) {
          activeSession.status = 'error';
          await saveSessionMetadata(activeSession);
          broadcastStateToSidePanel();
          sendResponse({
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      })();
      return true;
    }

    if (message.command === 'RESET_SESSION') {
      void (async () => {
        await ensureCurrentSessionLoaded();
        if (currentSession?.tabId) {
          await chrome.tabs
            .sendMessage(currentSession.tabId, {
              target: 'webapp-reconstructor-page',
              command: 'STOP_CAPTURE',
            })
            .catch(() => {});
          await chrome.action
            .setBadgeText({ text: '', tabId: currentSession.tabId })
            .catch(() => {});
        }
        await detachDeepCdpCapture();
        currentSession = null;
        latestProgress = null;
        lastBuildSummary = null;
        fetchedFallbackUrls.clear();
        seenNetworkCallIds.clear();
        await persistActiveSessionIdPointer(null);
        broadcastStateToSidePanel();
        sendResponse({ ok: true });
      })();
      return true;
    }
  }

  return false;
});
