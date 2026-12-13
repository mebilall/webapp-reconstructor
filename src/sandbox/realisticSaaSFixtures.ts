import { SourceMapGenerator } from 'source-map-js';
import { parseErrorStack, sanitizeRequestHeaders } from '../shared/sanitizer';
import type {
  CapturedAsset,
  CapturedNetworkCall,
  CapturedScriptChunk,
  CapturedSnapshot,
  CapturedStorageSchema,
  CapturedStyleSheet,
  UserInteractionEvent,
} from '../shared/types';

/**
 * Realistic Webpack 5 minified bundle (no .map) containing:
 * - Module 101: Workflow API service with minified void 0, !0/!1, comma sequences, ternaries, and fetch() calls
 * - Module 202: Project Dashboard component importing Module 101 via __webpack_require__(101)
 * - Module 303: Local workflow draft state store
 */
export const SAMPLE_MINIFIED_WEBPACK_BUNDLE = `(self.webpackChunk_pulseflow=self.webpackChunk_pulseflow||[]).push([[179],{101:(e,t,n)=>{"use strict";n.r(t),n.d(t,{saveWorkflow:()=>r,fetchProjectById:()=>a,runWorkflowOptimization:()=>i});async function r(e){let t=void 0,o=!0;return(t=JSON.stringify(e),o&&console.info("saving"),fetch("https://app.pulseflow.io/api/workflows",{method:"POST",headers:{"Content-Type":"application/json",Authorization:"Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJ1c3JfNDIiLCJyb2xlIjoiYWRtaW4ifQ.sig"},body:t}).then(e=>200===e.status?e.json():Promise.reject("failed")))}async function a(e){const t=null===e?"default":e;return fetch("https://app.pulseflow.io/api/projects/"+t,{method:"GET",headers:{Authorization:"Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJ1c3JfNDIiLCJyb2xlIjoiYWRtaW4ifQ.sig"}}).then(e=>e.json())}async function i(e,t){let n=!1;return(n=!0,fetch("https://app.pulseflow.io/api/workflows/"+e+"/execute",{method:"POST",headers:{"Content-Type":"application/json","X-Api-Key":"pf_live_9988776655443322"},body:JSON.stringify(t)}).then(e=>e.json()))}},202:(e,t,n)=>{"use strict";n.r(t),n.d(t,{WorkflowToolbar:()=>s});var o=n(101);function s(e){e.isSaving?console.log("busy"):e.hasChanges?o.saveWorkflow(e.draft):console.log("idle");const t=e.nodes.map((e,t)=>({order:t,label:e["title"],enabled:!0,meta:void 0}));return t}},303:(e,t)=>{"use strict";t.persistDraft=function(e){e&&localStorage.setItem("pf_workflow_draft",JSON.stringify(e))}}}]);`;

export const ORIGINAL_ANALYTICS_TSX = `import React from 'react';

export interface AnalyticsMetric {
  id: string;
  project_id: string;
  metric_key: string;
  p95_latency_ms: number;
  success_rate: number;
  recorded_at: string;
}

export async function loadWorkspaceAnalytics(projectId: string): Promise<AnalyticsMetric[]> {
  const response = await fetch(\`https://app.pulseflow.io/api/analytics_metrics?project_id=\${projectId}\`, {
    method: 'GET',
    headers: {
      Accept: 'application/json',
    },
  });
  const json = await response.json();
  return json.data;
}
`;

export function createLazyChunkWithAuthenticSourceMap(sessionId: string): CapturedScriptChunk {
  const chunkUrl = 'https://app.pulseflow.io/assets/AnalyticsPanel-c81f2a.js';
  const minifiedLines = [
    'export async function loadWorkspaceAnalytics(p){',
    '  const r=await fetch("https://app.pulseflow.io/api/analytics_metrics?project_id="+p,{method:"GET",headers:{Accept:"application/json"}});',
    '  return (await r.json()).data;',
    '}',
    '//# sourceMappingURL=AnalyticsPanel-c81f2a.js.map',
  ];
  const minifiedCode = minifiedLines.join('\n');

  const gen = new SourceMapGenerator({
    file: 'AnalyticsPanel-c81f2a.js',
    sourceRoot: 'webpack://pulseflow/',
  });
  const srcPath = './src/views/AnalyticsPanel.tsx';
  gen.setSourceContent(srcPath, ORIGINAL_ANALYTICS_TSX);

  gen.addMapping({
    source: srcPath,
    original: { line: 12, column: 0 },
    generated: { line: 1, column: 0 },
    name: 'loadWorkspaceAnalytics',
  });
  gen.addMapping({
    source: srcPath,
    original: { line: 13, column: 24 },
    generated: { line: 2, column: 16 },
    name: 'fetch',
  });
  gen.addMapping({
    source: srcPath,
    original: { line: 19, column: 2 },
    generated: { line: 3, column: 2 },
  });

  return {
    id: `js_lazy_${Date.now()}`,
    sessionId,
    url: chunkUrl,
    inline: false,
    source: minifiedCode,
    sourceMapUrl: `${chunkUrl}.map`,
    sourceMapRaw: gen.toString(),
    discoveredVia: 'performance-observer',
    timestamp: Date.now(),
  };
}

export function createInitialRecordedBundle(sessionId: string): CapturedScriptChunk {
  return {
    id: `js_main_${Date.now()}`,
    sessionId,
    url: 'https://app.pulseflow.io/assets/main-bundle.8f29d.js',
    inline: false,
    source: SAMPLE_MINIFIED_WEBPACK_BUNDLE,
    discoveredVia: 'initial-dom',
    timestamp: Date.now(),
  };
}

export function createCapturedCssomSheet(sessionId: string): CapturedStyleSheet {
  const cssText = `:root{--pf-bg:#090d16;--pf-surface:#111827;--pf-accent:#10b981;--pf-radius:12px}.sc-workflow-node{background:var(--pf-surface);border:1px solid rgba(16,185,129,0.35);border-radius:var(--pf-radius);transition:transform 180ms cubic-bezier(0.16,1,0.3,1)}.sc-pulse-indicator{animation:pfPulseGlow 2.2s ease-in-out infinite}@keyframes pfPulseGlow{0%,100%{opacity:0.55;transform:scale(1)}50%{opacity:1;transform:scale(1.08)}}`;
  return {
    id: `css_styled_${Date.now()}`,
    sessionId,
    kind: 'adopted-stylesheet',
    cssText,
    ruleCount: 4,
    keyframes: [
      '@keyframes pfPulseGlow{0%,100%{opacity:0.55;transform:scale(1)}50%{opacity:1;transform:scale(1.08)}}',
    ],
    customProperties: {
      '--pf-bg': '#090d16',
      '--pf-surface': '#111827',
      '--pf-accent': '#10b981',
      '--pf-radius': '12px',
    },
    fontFaces: [],
    timestamp: Date.now(),
  };
}

export function createSampleSvgAsset(sessionId: string): CapturedAsset {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32" fill="none"><rect width="32" height="32" rx="8" fill="#10B981" fill-opacity="0.18"/><path d="M8 16h5l3-7 4 14 3-7h1" stroke="#10B981" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
  return {
    id: `svg_logo_${Date.now()}`,
    sessionId,
    originalUrl: 'https://app.pulseflow.io/static/pulseflow-mark.svg',
    localPath: 'assets/svg/pulseflow-mark.svg',
    kind: 'svg',
    mimeType: 'image/svg+xml',
    svgText: svg,
    byteSize: svg.length,
    timestamp: Date.now(),
  };
}

export function createSimulatedStorageSchema(sessionId: string): CapturedStorageSchema {
  return {
    sessionId,
    origin: 'https://app.pulseflow.io',
    localStorageKeys: [
      {
        key: 'pf_workspace_prefs',
        inferredType: 'json-object',
        sampleShape: { sidebarCollapsed: 'boolean', theme: 'string', zoomLevel: 'number' },
        redacted: false,
      },
      {
        key: 'pf_access_token',
        inferredType: '<REDACTED_CREDENTIAL_STRING>',
        sampleShape: '<REDACTED_CREDENTIAL_STRING>',
        redacted: true,
      },
    ],
    sessionStorageKeys: [
      {
        key: 'pf_active_tab',
        inferredType: 'string',
        sampleShape: 'string',
        redacted: false,
      },
    ],
    indexedDbDatabases: [
      {
        name: 'pulseflow-canvas-cache',
        version: 2,
        objectStores: [
          {
            name: 'draft_nodes',
            keyPath: 'id',
            autoIncrement: false,
            indexes: ['byWorkflowId', 'updatedAt'],
          },
        ],
      },
    ],
    cookiesDetected: ['pf_session_id', 'cf_clearance'],
    capturedAt: Date.now(),
  };
}

export function createSnapshotFromRoute(
  sessionId: string,
  route: string,
  title: string,
  trigger: CapturedSnapshot['trigger'],
  innerMarkup: string
): CapturedSnapshot {
  const html = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <title>${title}</title>
  </head>
  <body class="pulseflow-shell" data-route="${route}">
    <header class="pf-topbar">
      <img src="https://app.pulseflow.io/static/pulseflow-mark.svg" alt="PulseFlow" />
      <span>${title}</span>
    </header>
    <main>${innerMarkup}</main>
  </body>
</html>`;
  return {
    id: `snap_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    sessionId,
    route,
    url: `https://app.pulseflow.io${route}`,
    title,
    trigger,
    html,
    scopedCss: '.pulseflow-shell { background: #090d16; color: #f8fafc; }',
    viewport: { width: 1440, height: 900 },
    timestamp: Date.now(),
  };
}

export function buildSimulatedNetworkCall(params: {
  sessionId: string;
  transport?: CapturedNetworkCall['transport'];
  url: string;
  method: string;
  rawHeaders: Record<string, string>;
  requestBody?: unknown;
  statusCode?: number;
  responseBody?: unknown;
  stackTrace: string;
  interaction: UserInteractionEvent;
  wsFrames?: CapturedNetworkCall['wsFrames'];
}): CapturedNetworkCall {
  const { sanitizedHeaders, detectedAuth } = sanitizeRequestHeaders(
    params.rawHeaders
  );
  const parsedUrl = new URL(params.url);
  const queryParams: Record<string, string> = {};
  parsedUrl.searchParams.forEach((v, k) => {
    queryParams[k] = v;
  });

  const verb =
    params.interaction.kind === 'click'
      ? `clicking "${params.interaction.label}" (${params.interaction.selector})`
      : `navigating to "${params.interaction.route}"`;

  return {
    id: `net_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    sessionId: params.sessionId,
    transport: params.transport ?? 'fetch',
    url: params.url,
    method: params.method,
    queryParams,
    requestHeaders: sanitizedHeaders,
    detectedAuth,
    requestBody:
      params.requestBody !== undefined
        ? JSON.stringify(params.requestBody)
        : undefined,
    statusCode: params.statusCode ?? 200,
    responseHeaders: { 'content-type': 'application/json' },
    responseBody:
      params.responseBody !== undefined
        ? JSON.stringify(params.responseBody)
        : undefined,
    wsFrames: params.wsFrames,
    stackTrace: params.stackTrace,
    parsedFrames: parseErrorStack(params.stackTrace),
    correlatedInteractionId: params.interaction.id,
    correlatedInteractionSummary: verb,
    timestamp: Date.now(),
    durationMs: 42,
  };
}
