import { shouldIgnoreUrl } from '../shared/domain-filter';
import {
  inferStructuralShape,
  parseErrorStack,
  sanitizeRequestHeaders,
  sanitizeResponseHeaders,
} from '../shared/sanitizer';
import type {
  CapturedAsset,
  CapturedNetworkCall,
  CapturedScriptChunk,
  CapturedSnapshot,
  CapturedStorageSchema,
  CapturedStyleSheet,
  FontFaceDescriptorRecord,
  IndexedDbDatabaseSchema,
  RecordingOptions,
  StorageKeyRecord,
  UserInteractionEvent,
} from '../shared/types';

/**
 * MAIN-world runtime instrumentation injected ONLY after the user logs in
 * and clicks "I'm Logged In — Start Recording".
 * Cleanly restores all native browser globals when recording stops.
 */
(() => {
  const MAIN_TO_EXT_EVENT = '__WEBAPP_RECONSTRUCTOR_MAIN_TO_EXT__';
  const EXT_TO_MAIN_EVENT = '__WEBAPP_RECONSTRUCTOR_EXT_TO_MAIN__';

  interface ActiveMainController {
    stop: () => void;
    snapshotNow: (trigger: CapturedSnapshot['trigger']) => void;
  }

  const win = window as unknown as Window & {
    __webappReconstructorController?: ActiveMainController;
  };

  if (win.__webappReconstructorController) {
    return;
  }

  let sessionId = 'pending-session';
  let options: RecordingOptions = {
    mode: 'stealth',
    autoSnapshotOnNavigation: true,
    autoSnapshotOnMajorDomChange: false,
    ignoreThirdPartyNoise: true,
    customBlockedDomains: [],
  };
  let active = false;

  const seenScriptUrls = new Set<string>();
  const seenInlineHashes = new Set<string>();
  const seenStyleSheetSignatures = new Set<string>();
  const seenAssetUrls = new Set<string>();
  const seenAutoSnapshotRoutes = new Set<string>();
  let autoSnapshotCount = 0;
  let lastAutoSnapshotAt = 0;
  let seqCounter = 0;

  let lastUserInteraction: {
    id: string;
    summary: string;
    timestamp: number;
  } | null = null;

  const nextId = (prefix: string): string => {
    seqCounter += 1;
    return `${prefix}_${Date.now()}_${seqCounter}`;
  };

  const emitToExtension = (kind: string, record: unknown) => {
    if (!active && kind !== 'CAPTURE_STOPPED') return;
    window.dispatchEvent(
      new CustomEvent(MAIN_TO_EXT_EVENT, {
        detail: { sessionId, kind, record },
      })
    );
  };

  const fastHash = (str: string): string => {
    let h = 2166136261;
    for (let i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return (h >>> 0).toString(16);
  };

  const resolveUrl = (raw: string): string => {
    if (!raw) return '';
    if (raw.startsWith('data:') || raw.startsWith('blob:')) return raw;
    try {
      return new URL(raw, window.location.href).href;
    } catch {
      return raw;
    }
  };

  const extractSourceMapComment = (text: string): string | undefined => {
    const js = /\/\/[#@]\s*sourceMappingURL=(\S+)\s*$/m.exec(text);
    if (js?.[1]) return js[1].trim();
    const css = /\/\*[#@]\s*sourceMappingURL=(\S+?)\s*\*\//m.exec(text);
    if (css?.[1]) return css[1].trim();
    return undefined;
  };

  // ---------------------------------------------------------------------------
  // 1. Script & Dynamic Chunk Capture
  // ---------------------------------------------------------------------------
  const captureExternalScriptUrl = async (
    rawUrl: string,
    via: CapturedScriptChunk['discoveredVia']
  ) => {
    const fullUrl = resolveUrl(rawUrl);
    if (!fullUrl || seenScriptUrls.has(fullUrl)) return;
    if (shouldIgnoreUrl(fullUrl, options)) {
      emitToExtension('BLOCKED_NOISE', { url: fullUrl });
      return;
    }
    seenScriptUrls.add(fullUrl);

    try {
      const res = await origFetch(fullUrl, { credentials: 'include' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const source = await res.text();
      const headerMap =
        res.headers.get('SourceMap') || res.headers.get('X-SourceMap');
      const commentMap = extractSourceMapComment(source);
      const rawMapRef = headerMap || commentMap;
      const resolvedMapUrl = rawMapRef
        ? rawMapRef.startsWith('data:')
          ? rawMapRef
          : new URL(rawMapRef, fullUrl).href
        : undefined;

      let sourceMapRaw: string | undefined;
      if (resolvedMapUrl && !resolvedMapUrl.startsWith('data:')) {
        try {
          const mapRes = await origFetch(resolvedMapUrl, { credentials: 'include' });
          if (mapRes.ok) {
            sourceMapRaw = await mapRes.text();
          }
        } catch {
          // Background SW fallback will fetch cross-origin source map if needed
        }
      }

      const chunk: CapturedScriptChunk = {
        id: nextId('js'),
        sessionId,
        url: fullUrl,
        inline: false,
        source,
        sourceMapUrl: resolvedMapUrl,
        sourceMapRaw,
        discoveredVia: via,
        timestamp: Date.now(),
      };
      emitToExtension('SCRIPT_CHUNK', chunk);
    } catch {
      // Delegate CORS-restricted static script + sourcemap fetch to MV3 service worker
      emitToExtension('FETCH_EXTERNAL_SCRIPT_VIA_SW', {
        url: fullUrl,
        discoveredVia: via,
      });
    }
  };

  const scanDocumentScripts = (via: CapturedScriptChunk['discoveredVia']) => {
    const scripts = Array.from(document.querySelectorAll('script'));
    for (const el of scripts) {
      const typeAttr = (el.getAttribute('type') || '').toLowerCase();
      if (
        typeAttr === 'application/ld+json' ||
        typeAttr === 'application/json' ||
        typeAttr === 'importmap'
      ) {
        continue;
      }
      if (el.src) {
        void captureExternalScriptUrl(el.src, via);
      } else if (el.textContent && el.textContent.trim().length > 0) {
        const code = el.textContent;
        if (code.includes('__WEBAPP_RECONSTRUCTOR_')) continue;
        const hash = fastHash(code);
        if (seenInlineHashes.has(hash)) continue;
        seenInlineHashes.add(hash);
        const chunk: CapturedScriptChunk = {
          id: nextId('inline_js'),
          sessionId,
          url: `${window.location.origin}${window.location.pathname}#inline-${hash}`,
          inline: true,
          source: code,
          sourceMapUrl: extractSourceMapComment(code),
          discoveredVia: via,
          timestamp: Date.now(),
        };
        emitToExtension('SCRIPT_CHUNK', chunk);
      }
    }
  };

  // ---------------------------------------------------------------------------
  // 2. Runtime CSSOM, CSS-in-JS, @keyframes, Variables & Asset Extraction
  // ---------------------------------------------------------------------------
  const queueAssetDownload = (
    rawUrl: string,
    kind: CapturedAsset['kind']
  ) => {
    const fullUrl = resolveUrl(rawUrl);
    if (!fullUrl || fullUrl.startsWith('data:') || seenAssetUrls.has(fullUrl)) {
      return;
    }
    if (shouldIgnoreUrl(fullUrl, options)) return;
    seenAssetUrls.add(fullUrl);

    const extGuess = (() => {
      try {
        const pathname = new URL(fullUrl).pathname;
        const m = /\.([a-zA-Z0-9]{2,5})$/.exec(pathname);
        if (m?.[1]) return m[1].toLowerCase();
      } catch {}
      return kind === 'font'
        ? 'woff2'
        : kind === 'svg'
          ? 'svg'
          : kind === 'icon'
            ? 'png'
            : 'png';
    })();

    const folder =
      kind === 'font'
        ? 'fonts'
        : kind === 'svg'
          ? 'svg'
          : kind === 'icon'
            ? 'icons'
            : 'images';
    const localPath = `assets/${folder}/asset-${seenAssetUrls.size}.${extGuess}`;

    emitToExtension('FETCH_ASSET_VIA_SW', {
      originalUrl: fullUrl,
      localPath,
      kind,
    });
  };

  const inspectSingleStyleSheet = (
    sheet: CSSStyleSheet,
    kind: CapturedStyleSheet['kind']
  ) => {
    let rules: CSSRuleList;
    try {
      rules = sheet.cssRules;
    } catch {
      // Cross-origin stylesheet blocked by CSSOM CORS — ask SW to fetch raw text + map
      if (sheet.href && !shouldIgnoreUrl(sheet.href, options)) {
        const sig = `cors:${sheet.href}`;
        if (!seenStyleSheetSignatures.has(sig)) {
          seenStyleSheetSignatures.add(sig);
          emitToExtension('FETCH_EXTERNAL_CSS_VIA_SW', { href: sheet.href });
        }
      }
      return;
    }

    const serializedRules: string[] = [];
    const keyframes: string[] = [];
    const customProperties: Record<string, string> = {};
    const fontFaces: FontFaceDescriptorRecord[] = [];

    for (let i = 0; i < rules.length; i++) {
      const rule = rules[i];
      const text = rule.cssText;
      serializedRules.push(text);

      if (
        rule.type === CSSRule.KEYFRAMES_RULE ||
        text.trimStart().startsWith('@keyframes') ||
        text.trimStart().startsWith('@-webkit-keyframes')
      ) {
        keyframes.push(text);
      } else if (
        rule.type === CSSRule.FONT_FACE_RULE ||
        text.trimStart().startsWith('@font-face')
      ) {
        const familyMatch = /font-family:\s*['"]?([^;'"]+)['"]?/i.exec(text);
        const urls: string[] = [];
        const urlRegex = /url\(\s*['"]?([^'")]+)['"]?\s*\)/gi;
        let m: RegExpExecArray | null;
        while ((m = urlRegex.exec(text)) !== null) {
          if (m[1] && !m[1].startsWith('data:')) {
            const resolved = resolveUrl(m[1]);
            urls.push(resolved);
            queueAssetDownload(resolved, 'font');
          }
        }
        fontFaces.push({
          family: familyMatch?.[1]?.trim() || 'custom-font',
          srcUrls: urls,
          rawRule: text,
        });
      }

      // Extract CSS custom properties (--var: value)
      const varRegex = /(--[A-Za-z0-9_-]+)\s*:\s*([^;!}]+)/g;
      let vm: RegExpExecArray | null;
      while ((vm = varRegex.exec(text)) !== null) {
        customProperties[vm[1]] = vm[2].trim();
      }

      // Queue CSS background/mask asset URLs
      if (!text.trimStart().startsWith('@font-face')) {
        const bgUrlRe = /url\(\s*['"]?([^'")]+)['"]?\s*\)/gi;
        let bm: RegExpExecArray | null;
        while ((bm = bgUrlRe.exec(text)) !== null) {
          const u = bm[1];
          if (u && !u.startsWith('data:') && !u.startsWith('#')) {
            queueAssetDownload(
              u,
              /\.svg(\?|$)/i.test(u) ? 'svg' : 'image'
            );
          }
        }
      }
    }

    const fullCss = serializedRules.join('\n');
    if (!fullCss.trim()) return;
    const sig = fastHash(`${sheet.href || kind}:${fullCss}`);
    if (seenStyleSheetSignatures.has(sig)) return;
    seenStyleSheetSignatures.add(sig);

    const record: CapturedStyleSheet = {
      id: nextId('css'),
      sessionId,
      href: sheet.href || undefined,
      kind,
      cssText: fullCss,
      ruleCount: serializedRules.length,
      keyframes,
      customProperties,
      fontFaces,
      timestamp: Date.now(),
    };
    emitToExtension('STYLESHEET', record);
  };

  const captureAllStyleSheetsAndDomAssets = () => {
    for (const sheet of Array.from(document.styleSheets)) {
      inspectSingleStyleSheet(
        sheet,
        sheet.href ? 'external-link' : 'style-tag'
      );
    }
    if (Array.isArray(document.adoptedStyleSheets)) {
      for (const sheet of document.adoptedStyleSheets) {
        inspectSingleStyleSheet(sheet, 'adopted-stylesheet');
      }
    }

    // Inline SVGs
    const svgs = Array.from(document.querySelectorAll('svg'));
    svgs.slice(0, 60).forEach((svgEl) => {
      const outer = svgEl.outerHTML;
      const sig = `inline-svg:${fastHash(outer)}`;
      if (seenAssetUrls.has(sig)) return;
      seenAssetUrls.add(sig);
      const asset: CapturedAsset = {
        id: nextId('svg'),
        sessionId,
        originalUrl: sig,
        localPath: `assets/svg/inline-${seenAssetUrls.size}.svg`,
        kind: 'svg',
        mimeType: 'image/svg+xml',
        svgText: outer,
        byteSize: outer.length,
        timestamp: Date.now(),
      };
      emitToExtension('ASSET', asset);
    });

    // Images & Icons
    for (const img of Array.from(document.querySelectorAll('img'))) {
      if (img.currentSrc || img.src) {
        const src = img.currentSrc || img.src;
        queueAssetDownload(src, /\.svg(\?|$)/i.test(src) ? 'svg' : 'image');
      }
    }
    for (const iconLink of Array.from(
      document.querySelectorAll<HTMLLinkElement>('link[rel*="icon"]')
    )) {
      if (iconLink.href) {
        queueAssetDownload(iconLink.href, 'icon');
      }
    }
    for (const canvas of Array.from(document.querySelectorAll('canvas')).slice(0, 10)) {
      try {
        if (canvas.width > 0 && canvas.height > 0) {
          const dataUrl = canvas.toDataURL('image/png');
          const sig = `canvas:${fastHash(dataUrl.slice(0, 256))}`;
          if (!seenAssetUrls.has(sig)) {
            seenAssetUrls.add(sig);
            emitToExtension('ASSET', {
              id: nextId('canvas'),
              sessionId,
              originalUrl: sig,
              localPath: `assets/images/canvas-${seenAssetUrls.size}.png`,
              kind: 'canvas',
              mimeType: 'image/png',
              dataBase64: dataUrl,
              byteSize: Math.round(dataUrl.length * 0.75),
              timestamp: Date.now(),
            } satisfies CapturedAsset);
          }
        }
      } catch {
        // Tainted cross-origin canvas ignored safely
      }
    }
  };

  // ---------------------------------------------------------------------------
  // 3. Clean HTML / DOM View Snapshotter
  // ---------------------------------------------------------------------------
  const captureDomSnapshot = (trigger: CapturedSnapshot['trigger']) => {
    const routeKey =
      window.location.pathname + window.location.search + window.location.hash || '/';
    if (trigger !== 'manual' && trigger !== 'initial') {
      const now = Date.now();
      if (autoSnapshotCount >= 20) return;
      if (now - lastAutoSnapshotAt < 2000 && seenAutoSnapshotRoutes.has(routeKey)) {
        return;
      }
      seenAutoSnapshotRoutes.add(routeKey);
      autoSnapshotCount += 1;
      lastAutoSnapshotAt = now;
    }

    captureAllStyleSheetsAndDomAssets();
    const clone = document.documentElement.cloneNode(true) as HTMLElement;

    // Sync live input values (excluding password inputs!)
    const liveInputs = Array.from(document.querySelectorAll('input, textarea, select'));
    const clonedInputs = Array.from(clone.querySelectorAll('input, textarea, select'));
    liveInputs.forEach((liveEl, idx) => {
      const clonedEl = clonedInputs[idx];
      if (!clonedEl) return;
      if (liveEl instanceof HTMLInputElement) {
        if (liveEl.type === 'password') {
          clonedEl.setAttribute('value', '');
        } else if (liveEl.type === 'checkbox' || liveEl.type === 'radio') {
          if (liveEl.checked) clonedEl.setAttribute('checked', 'checked');
          else clonedEl.removeAttribute('checked');
        } else {
          clonedEl.setAttribute('value', liveEl.value);
        }
      } else if (liveEl instanceof HTMLTextAreaElement) {
        clonedEl.textContent = liveEl.value;
      }
    });

    // Remove executable scripts from static HTML snapshot for clean offline rendering
    for (const s of Array.from(clone.querySelectorAll('script'))) {
      s.remove();
    }

    // Collect compact runtime CSSOM rules (large sheets are already saved once as STYLESHEET records and linked by zip-packager)
    const cssomChunks: string[] = [];
    let cssomChars = 0;
    for (const sheet of Array.from(document.styleSheets)) {
      if (sheet.href) continue;
      try {
        const rulesText = Array.from(sheet.cssRules)
          .map((r) => r.cssText)
          .join('\n');
        if (rulesText.trim() && cssomChars + rulesText.length <= 96 * 1024) {
          cssomChunks.push(rulesText);
          cssomChars += rulesText.length;
        }
      } catch {}
    }
    if (Array.isArray(document.adoptedStyleSheets)) {
      for (const sheet of document.adoptedStyleSheets) {
        try {
          const rulesText = Array.from(sheet.cssRules)
            .map((r) => r.cssText)
            .join('\n');
          if (rulesText.trim() && cssomChars + rulesText.length <= 96 * 1024) {
            cssomChunks.push(rulesText);
            cssomChars += rulesText.length;
          }
        } catch {}
      }
    }

    const scopedCss = cssomChunks.join('\n\n');
    if (scopedCss) {
      const head = clone.querySelector('head');
      if (head) {
        const styleTag = document.createElement('style');
        styleTag.setAttribute('data-reconstructed-cssom', 'true');
        styleTag.textContent = scopedCss;
        head.appendChild(styleTag);
      }
    }

    const snapshot: CapturedSnapshot = {
      id: nextId('snap'),
      sessionId,
      route: window.location.pathname + window.location.hash || '/',
      url: window.location.href,
      title: document.title || 'App View',
      trigger,
      html: `<!doctype html>\n${clone.outerHTML}`,
      scopedCss: '',
      viewport: {
        width: window.innerWidth,
        height: window.innerHeight,
      },
      timestamp: Date.now(),
    };
    emitToExtension('SNAPSHOT', snapshot);
  };

  // ---------------------------------------------------------------------------
  // 4. User Interaction Tracker -> Backend Call Correlation
  // ---------------------------------------------------------------------------
  const describeElementSelector = (el: Element): { selector: string; label: string } => {
    const testId =
      el.getAttribute('data-testid') ||
      el.getAttribute('data-cy') ||
      el.getAttribute('data-qa');
    let selector = el.tagName.toLowerCase();
    if (el.id) {
      selector = `#${el.id}`;
    } else if (testId) {
      selector = `${selector}[data-testid="${testId}"]`;
    } else if (el.className && typeof el.className === 'string') {
      const classes = el.className
        .trim()
        .split(/\s+/)
        .filter((c) => c && !c.includes(':'))
        .slice(0, 2);
      if (classes.length > 0) {
        selector = `${selector}.${classes.join('.')}`;
      }
    }

    const aria = el.getAttribute('aria-label') || el.getAttribute('title');
    const rawText = (aria || (el as HTMLElement).innerText || el.textContent || '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 64);
    const label = rawText || selector;
    return { selector, label };
  };

  const recordInteraction = (
    kind: UserInteractionEvent['kind'],
    selector: string,
    label: string,
    tagName: string
  ) => {
    const id = nextId('act');
    const now = Date.now();
    const verb =
      kind === 'click'
        ? `clicking "${label}" (${selector})`
        : kind === 'submit'
          ? `submitting form "${label}" (${selector})`
          : kind === 'navigation'
            ? `navigating to "${label}"`
            : `changing "${label}" (${selector})`;

    lastUserInteraction = { id, summary: verb, timestamp: now };
    emitToExtension('INTERACTION', {
      id,
      sessionId,
      kind,
      selector,
      label,
      tagName,
      route: window.location.pathname + window.location.hash || '/',
      timestamp: now,
    } satisfies UserInteractionEvent);
  };

  const getRecentInteractionCorrelation = (): {
    id?: string;
    summary?: string;
  } => {
    if (!lastUserInteraction) return {};
    if (Date.now() - lastUserInteraction.timestamp <= 8000) {
      return {
        id: lastUserInteraction.id,
        summary: lastUserInteraction.summary,
      };
    }
    return {};
  };

  const onDocClick = (e: MouseEvent) => {
    const target = (e.target as Element | null)?.closest(
      'button, a, [role="button"], [role="tab"], [role="menuitem"], input[type="submit"], summary'
    ) ?? (e.target as Element | null);
    if (!target) return;
    const { selector, label } = describeElementSelector(target);
    recordInteraction('click', selector, label, target.tagName.toLowerCase());
  };

  const onDocSubmit = (e: SubmitEvent) => {
    const target = e.target as Element | null;
    if (!target) return;
    const { selector, label } = describeElementSelector(target);
    recordInteraction('submit', selector, label, 'form');
  };

  const onDocChange = (e: Event) => {
    const target = e.target as Element | null;
    if (!target) return;
    if (target instanceof HTMLInputElement && target.type === 'password') return;
    const { selector, label } = describeElementSelector(target);
    recordInteraction('change', selector, label, target.tagName.toLowerCase());
  };

  // ---------------------------------------------------------------------------
  // 5. Network Interception (fetch, XHR, WebSocket, EventSource) + Stack Traces
  // ---------------------------------------------------------------------------
  const origFetch = window.fetch.bind(window);
  const OrigXHR = window.XMLHttpRequest;
  const origXhrOpen = OrigXHR.prototype.open;
  const origXhrSetHeader = OrigXHR.prototype.setRequestHeader;
  const origXhrSend = OrigXHR.prototype.send;
  const OrigWebSocket = window.WebSocket;
  const OrigEventSource = window.EventSource;
  const origPushState = history.pushState.bind(history);
  const origReplaceState = history.replaceState.bind(history);

  const extractQueryParams = (fullUrl: string): Record<string, string> => {
    const out: Record<string, string> = {};
    try {
      const u = new URL(fullUrl, window.location.origin);
      u.searchParams.forEach((v, k) => {
        out[k] = v;
      });
    } catch {}
    return out;
  };

  const normalizeHeadersInit = (headers?: HeadersInit): Record<string, string> => {
    const out: Record<string, string> = {};
    if (!headers) return out;
    if (headers instanceof Headers) {
      headers.forEach((v, k) => {
        out[k] = v;
      });
    } else if (Array.isArray(headers)) {
      for (const [k, v] of headers) out[k] = v;
    } else {
      for (const [k, v] of Object.entries(headers)) {
        if (v !== undefined) out[k] = String(v);
      }
    }
    return out;
  };

  const patchNetworkGlobals = () => {
    // Patch window.fetch
    window.fetch = async function __webappReconstructorFetch(
      input: RequestInfo | URL,
      init?: RequestInit
    ): Promise<Response> {
      const stackTrace = new Error().stack || '';
      const startedAt = Date.now();
      const corr = getRecentInteractionCorrelation();

      const rawUrl =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.href
            : input.url;
      const fullUrl = resolveUrl(rawUrl);

      if (!active || shouldIgnoreUrl(fullUrl, options)) {
        if (active && shouldIgnoreUrl(fullUrl, options)) {
          emitToExtension('BLOCKED_NOISE', { url: fullUrl });
        }
        return origFetch(input, init);
      }

      const method = (
        init?.method ||
        (input instanceof Request ? input.method : 'GET')
      ).toUpperCase();

      const rawReqHeaders = {
        ...(input instanceof Request ? normalizeHeadersInit(input.headers) : {}),
        ...normalizeHeadersInit(init?.headers),
      };
      if (document.cookie && !rawReqHeaders.cookie && !rawReqHeaders.Cookie) {
        const sameOrigin = (() => {
          try {
            return new URL(fullUrl).origin === window.location.origin;
          } catch {
            return false;
          }
        })();
        if (sameOrigin) {
          rawReqHeaders.Cookie = document.cookie;
        }
      }

      const { sanitizedHeaders, detectedAuth } = sanitizeRequestHeaders(rawReqHeaders);
      const requestBody =
        typeof init?.body === 'string' ? init.body.slice(0, 512 * 1024) : undefined;

      const response = await origFetch(input, init);

      const rawResHeaders: Record<string, string> = {};
      response.headers.forEach((v, k) => {
        rawResHeaders[k] = v;
      });

      let responseBody: string | undefined;
      const contentType = (response.headers.get('content-type') || '').toLowerCase();
      if (
        contentType.includes('json') ||
        contentType.includes('text') ||
        contentType.includes('graphql') ||
        contentType === ''
      ) {
        try {
          const cloned = response.clone();
          const text = await cloned.text();
          responseBody = text.slice(0, 2 * 1024 * 1024);
        } catch {}
      }

      // Skip static JS/CSS asset fetches from API blueprint table
      const isStaticAsset =
        /\.(m?js|css|woff2?|ttf|png|jpe?g|gif|svg|ico|webp|map)(\?|$)/i.test(
          fullUrl
        ) && !contentType.includes('application/json');

      if (!isStaticAsset) {
        const callRecord: CapturedNetworkCall = {
          id: nextId('net'),
          sessionId,
          transport: 'fetch',
          url: fullUrl,
          method,
          queryParams: extractQueryParams(fullUrl),
          requestHeaders: sanitizedHeaders,
          detectedAuth,
          requestBody,
          statusCode: response.status,
          responseHeaders: sanitizeResponseHeaders(rawResHeaders),
          responseBody,
          stackTrace,
          parsedFrames: parseErrorStack(stackTrace),
          correlatedInteractionId: corr.id,
          correlatedInteractionSummary: corr.summary,
          timestamp: startedAt,
          durationMs: Date.now() - startedAt,
        };
        emitToExtension('NETWORK_CALL', callRecord);
      }

      return response;
    };

    // Patch XMLHttpRequest
    interface TrackedXHR extends XMLHttpRequest {
      __reconMeta?: {
        method: string;
        url: string;
        headers: Record<string, string>;
      };
    }

    OrigXHR.prototype.open = function __webappReconstructorXhrOpen(
      this: TrackedXHR,
      method: string,
      url: string | URL,
      async: boolean = true,
      username?: string | null,
      password?: string | null
    ) {
      this.__reconMeta = {
        method: String(method || 'GET').toUpperCase(),
        url: resolveUrl(String(url)),
        headers: {},
      };
      return origXhrOpen.call(this, method, url, async, username ?? undefined, password ?? undefined);
    };

    OrigXHR.prototype.setRequestHeader = function __webappReconstructorXhrHeader(
      this: TrackedXHR,
      name: string,
      value: string
    ) {
      if (this.__reconMeta) {
        this.__reconMeta.headers[name] = value;
      }
      return origXhrSetHeader.call(this, name, value);
    };

    OrigXHR.prototype.send = function __webappReconstructorXhrSend(
      this: TrackedXHR,
      body?: Document | XMLHttpRequestBodyInit | null
    ) {
      const meta = this.__reconMeta;
      if (active && meta && !shouldIgnoreUrl(meta.url, options)) {
        const stackTrace = new Error().stack || '';
        const startedAt = Date.now();
        const corr = getRecentInteractionCorrelation();
        const reqBody = typeof body === 'string' ? body.slice(0, 512 * 1024) : undefined;
        const { sanitizedHeaders, detectedAuth } = sanitizeRequestHeaders(meta.headers);

        this.addEventListener(
          'loadend',
          () => {
            let responseBody: string | undefined;
            try {
              if (!this.responseType || this.responseType === 'text') {
                responseBody = (this.responseText || '').slice(0, 2 * 1024 * 1024);
              } else if (this.responseType === 'json' && this.response) {
                responseBody = JSON.stringify(this.response);
              }
            } catch {}

            const resHeaders: Record<string, string> = {};
            const rawHeaderBlock = this.getAllResponseHeaders() || '';
            for (const line of rawHeaderBlock.split(/\r?\n/)) {
              const idx = line.indexOf(':');
              if (idx > 0) {
                resHeaders[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
              }
            }

            emitToExtension('NETWORK_CALL', {
              id: nextId('xhr'),
              sessionId,
              transport: 'xhr',
              url: meta.url,
              method: meta.method,
              queryParams: extractQueryParams(meta.url),
              requestHeaders: sanitizedHeaders,
              detectedAuth,
              requestBody: reqBody,
              statusCode: this.status || 200,
              responseHeaders: sanitizeResponseHeaders(resHeaders),
              responseBody,
              stackTrace,
              parsedFrames: parseErrorStack(stackTrace),
              correlatedInteractionId: corr.id,
              correlatedInteractionSummary: corr.summary,
              timestamp: startedAt,
              durationMs: Date.now() - startedAt,
            } satisfies CapturedNetworkCall);
          },
          { once: true }
        );
      }
      return origXhrSend.call(this, body);
    };

    // Patch WebSocket
    const PatchedWebSocket = function __webappReconstructorWS(
      url: string | URL,
      protocols?: string | string[]
    ): WebSocket {
      const stackTrace = new Error().stack || '';
      const ws =
        protocols !== undefined
          ? new OrigWebSocket(url, protocols)
          : new OrigWebSocket(url);
      const fullUrl = String(url);
      if (!active || shouldIgnoreUrl(fullUrl, options)) return ws;

      const corr = getRecentInteractionCorrelation();
      const frames: NonNullable<CapturedNetworkCall['wsFrames']> = [];
      const wsCallId = nextId('ws');
      const startedAt = Date.now();

      const flushWsRecord = () => {
        emitToExtension('NETWORK_CALL', {
          id: wsCallId,
          sessionId,
          transport: 'websocket',
          url: fullUrl,
          method: 'WS',
          queryParams: extractQueryParams(fullUrl),
          requestHeaders: {},
          detectedAuth: { type: 'none' },
          statusCode: 101,
          responseHeaders: {},
          wsFrames: frames.slice(0, 50),
          stackTrace,
          parsedFrames: parseErrorStack(stackTrace),
          correlatedInteractionId: corr.id,
          correlatedInteractionSummary: corr.summary,
          timestamp: startedAt,
          durationMs: Date.now() - startedAt,
        } satisfies CapturedNetworkCall);
      };

      const origWsSend = ws.send.bind(ws);
      ws.send = (data: string | ArrayBufferLike | Blob | ArrayBufferView) => {
        if (typeof data === 'string' && frames.length < 50) {
          frames.push({
            direction: 'sent',
            data: data.slice(0, 16384),
            timestamp: Date.now(),
          });
          flushWsRecord();
        }
        return origWsSend(data);
      };

      ws.addEventListener('message', (ev) => {
        if (typeof ev.data === 'string' && frames.length < 50) {
          frames.push({
            direction: 'received',
            data: ev.data.slice(0, 16384),
            timestamp: Date.now(),
          });
          flushWsRecord();
        }
      });

      ws.addEventListener('open', () => flushWsRecord(), { once: true });
      return ws;
    } as unknown as typeof WebSocket;
    Object.setPrototypeOf(PatchedWebSocket, OrigWebSocket);
    PatchedWebSocket.prototype = OrigWebSocket.prototype;
    window.WebSocket = PatchedWebSocket;

    // Patch EventSource
    if (typeof OrigEventSource === 'function') {
      const PatchedEventSource = function __webappReconstructorSSE(
        url: string | URL,
        eventSourceInitDict?: EventSourceInit
      ): EventSource {
        const stackTrace = new Error().stack || '';
        const es = new OrigEventSource(url, eventSourceInitDict);
        const fullUrl = resolveUrl(String(url));
        if (!active || shouldIgnoreUrl(fullUrl, options)) return es;
        const corr = getRecentInteractionCorrelation();
        const sseId = nextId('sse');
        const startedAt = Date.now();
        let firstPayload = '';

        es.addEventListener('message', (ev) => {
          if (!firstPayload && typeof ev.data === 'string') {
            firstPayload = ev.data.slice(0, 65536);
            emitToExtension('NETWORK_CALL', {
              id: sseId,
              sessionId,
              transport: 'eventsource',
              url: fullUrl,
              method: 'GET',
              queryParams: extractQueryParams(fullUrl),
              requestHeaders: {},
              detectedAuth: eventSourceInitDict?.withCredentials
                ? { type: 'cookie-session' }
                : { type: 'none' },
              statusCode: 200,
              responseHeaders: { 'content-type': 'text/event-stream' },
              responseBody: firstPayload,
              stackTrace,
              parsedFrames: parseErrorStack(stackTrace),
              correlatedInteractionId: corr.id,
              correlatedInteractionSummary: corr.summary,
              timestamp: startedAt,
              durationMs: Date.now() - startedAt,
            } satisfies CapturedNetworkCall);
          }
        });
        return es;
      } as unknown as typeof EventSource;
      Object.setPrototypeOf(PatchedEventSource, OrigEventSource);
      PatchedEventSource.prototype = OrigEventSource.prototype;
      window.EventSource = PatchedEventSource;
    }
  };

  // ---------------------------------------------------------------------------
  // 6. Client Storage Schema Inspector (localStorage, sessionStorage, IndexedDB)
  // ---------------------------------------------------------------------------
  const captureClientStorageSchemas = async () => {
    const readWebStorage = (store: Storage): StorageKeyRecord[] => {
      const out: StorageKeyRecord[] = [];
      try {
        for (let i = 0; i < store.length; i++) {
          const key = store.key(i);
          if (!key || key.startsWith('__figma_')) continue;
          const raw = store.getItem(key);
          const { shape, redacted } = inferStructuralShape(raw, key);
          out.push({
            key,
            inferredType: typeof shape === 'object' ? 'json-object' : String(shape),
            sampleShape: shape,
            redacted,
          });
        }
      } catch {}
      return out;
    };

    const idbDatabases: IndexedDbDatabaseSchema[] = [];
    if (typeof indexedDB !== 'undefined' && typeof indexedDB.databases === 'function') {
      try {
        const dbs = await indexedDB.databases();
        for (const info of dbs) {
          if (!info.name || info.name.startsWith('webapp-reconstructor')) continue;
          await new Promise<void>((resolve) => {
            const openReq = indexedDB.open(info.name!);
            openReq.onsuccess = () => {
              const db = openReq.result;
              const stores: IndexedDbDatabaseSchema['objectStores'] = [];
              for (const sName of Array.from(db.objectStoreNames)) {
                try {
                  const tx = db.transaction(sName, 'readonly');
                  const os = tx.objectStore(sName);
                  stores.push({
                    name: sName,
                    keyPath: os.keyPath as string | string[] | null,
                    autoIncrement: os.autoIncrement,
                    indexes: Array.from(os.indexNames),
                  });
                } catch {}
              }
              idbDatabases.push({
                name: db.name,
                version: db.version,
                objectStores: stores,
              });
              db.close();
              resolve();
            };
            openReq.onerror = () => resolve();
          });
        }
      } catch {}
    }

    const cookieNames = (document.cookie || '')
      .split(';')
      .map((c) => c.trim().split('=')[0]?.trim())
      .filter(Boolean) as string[];

    const schema: CapturedStorageSchema = {
      sessionId,
      origin: window.location.origin,
      localStorageKeys: readWebStorage(window.localStorage),
      sessionStorageKeys: readWebStorage(window.sessionStorage),
      indexedDbDatabases: idbDatabases,
      cookiesDetected: cookieNames,
      capturedAt: Date.now(),
    };
    emitToExtension('STORAGE_SCHEMA', schema);
  };

  // ---------------------------------------------------------------------------
  // 7. Observers (MutationObserver, PerformanceObserver, SPA Route Hooks)
  // ---------------------------------------------------------------------------
  let domSnapshotDebounceTimer = 0;
  const mutationObserver = new MutationObserver((mutations) => {
    if (!active) return;
    let addedElementCount = 0;
    for (const m of mutations) {
      for (const node of Array.from(m.addedNodes)) {
        if (!(node instanceof Element)) continue;
        addedElementCount += 1;
        if (node.tagName === 'SCRIPT') {
          const sEl = node as HTMLScriptElement;
          if (sEl.src) void captureExternalScriptUrl(sEl.src, 'mutation-observer');
        } else {
          for (const nestedScript of Array.from(node.querySelectorAll('script[src]'))) {
            const src = (nestedScript as HTMLScriptElement).src;
            if (src) void captureExternalScriptUrl(src, 'mutation-observer');
          }
        }
        if (node.tagName === 'STYLE' || node.tagName === 'LINK') {
          setTimeout(() => captureAllStyleSheetsAndDomAssets(), 80);
        }
      }
    }

    if (options.autoSnapshotOnMajorDomChange && addedElementCount >= 12) {
      if (domSnapshotDebounceTimer) window.clearTimeout(domSnapshotDebounceTimer);
      domSnapshotDebounceTimer = window.setTimeout(() => {
        if (active) captureDomSnapshot('dom-mutation');
      }, 750);
    }
  });

  let perfObserver: PerformanceObserver | null = null;
  if (typeof PerformanceObserver !== 'undefined') {
    perfObserver = new PerformanceObserver((list) => {
      if (!active) return;
      for (const entry of list.getEntries()) {
        const resEntry = entry as PerformanceResourceTiming;
        const url = resEntry.name;
        if (!url) continue;
        if (
          resEntry.initiatorType === 'script' ||
          /\.m?js(\?|$)/i.test(url)
        ) {
          void captureExternalScriptUrl(url, 'performance-observer');
        } else if (resEntry.initiatorType === 'link' && /\.css(\?|$)/i.test(url)) {
          captureAllStyleSheetsAndDomAssets();
        }
      }
    });
  }

  const handleRouteTransition = () => {
    if (!active) return;
    const route = window.location.pathname + window.location.hash || '/';
    recordInteraction('navigation', 'window.location', route, 'route');
    if (options.autoSnapshotOnNavigation) {
      window.setTimeout(() => {
        if (active) captureDomSnapshot('route-change');
      }, 300);
    }
  };

  const startCapture = (incomingSessionId: string, incomingOptions: RecordingOptions) => {
    sessionId = incomingSessionId;
    options = incomingOptions;
    active = true;

    patchNetworkGlobals();

    history.pushState = function (...args) {
      const res = origPushState(...args);
      handleRouteTransition();
      return res;
    };
    history.replaceState = function (...args) {
      const res = origReplaceState(...args);
      handleRouteTransition();
      return res;
    };
    window.addEventListener('popstate', handleRouteTransition);
    window.addEventListener('hashchange', handleRouteTransition);

    document.addEventListener('click', onDocClick, true);
    document.addEventListener('submit', onDocSubmit, true);
    document.addEventListener('change', onDocChange, true);

    if (document.documentElement) {
      mutationObserver.observe(document.documentElement, {
        childList: true,
        subtree: true,
      });
    }
    try {
      perfObserver?.observe({ type: 'resource', buffered: true });
    } catch {}

    // Initial sweep of already-loaded post-login dashboard state
    scanDocumentScripts('initial-dom');
    captureAllStyleSheetsAndDomAssets();
    captureDomSnapshot('initial');
    void captureClientStorageSchemas();
  };

  const stopCapture = () => {
    if (!active) return;
    void captureClientStorageSchemas();
    captureAllStyleSheetsAndDomAssets();
    active = false;

    // Cleanly restore all native browser globals
    window.fetch = origFetch;
    OrigXHR.prototype.open = origXhrOpen;
    OrigXHR.prototype.setRequestHeader = origXhrSetHeader;
    OrigXHR.prototype.send = origXhrSend;
    window.WebSocket = OrigWebSocket;
    if (OrigEventSource) window.EventSource = OrigEventSource;
    history.pushState = origPushState;
    history.replaceState = origReplaceState;

    window.removeEventListener('popstate', handleRouteTransition);
    window.removeEventListener('hashchange', handleRouteTransition);
    document.removeEventListener('click', onDocClick, true);
    document.removeEventListener('submit', onDocSubmit, true);
    document.removeEventListener('change', onDocChange, true);
    mutationObserver.disconnect();
    perfObserver?.disconnect();
    if (domSnapshotDebounceTimer) window.clearTimeout(domSnapshotDebounceTimer);

    window.removeEventListener(EXT_TO_MAIN_EVENT, onExtensionCommand);
    delete win.__webappReconstructorController;
    emitToExtension('CAPTURE_STOPPED', { stoppedAt: Date.now() });
  };

  const onExtensionCommand = (ev: Event) => {
    const custom = ev as CustomEvent<{
      command?: string;
      data?: { sessionId?: string; options?: RecordingOptions };
    }>;
    const cmd = custom.detail?.command;
    if (cmd === 'START_CAPTURE' && custom.detail?.data) {
      startCapture(
        custom.detail.data.sessionId || `sess_${Date.now()}`,
        custom.detail.data.options || options
      );
    } else if (cmd === 'SNAPSHOT_NOW') {
      if (active) captureDomSnapshot('manual');
    } else if (cmd === 'STOP_CAPTURE') {
      stopCapture();
    }
  };

  window.addEventListener(EXT_TO_MAIN_EVENT, onExtensionCommand);

  win.__webappReconstructorController = {
    stop: stopCapture,
    snapshotNow: captureDomSnapshot,
  };
})();
