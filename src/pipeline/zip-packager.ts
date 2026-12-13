import { strToU8, zip } from 'fflate';
import { deriveAppSlug } from '../shared/domain-filter';
import type {
  CapturedAsset,
  FullRecordingDataset,
  IntegrationPointRecord,
  PipelineBuildResult,
  PipelineProgressUpdate,
} from '../shared/types';
import { formatCss, formatHtml } from './ast-unminifier';
import type { RecoveredSourceFile } from './stage1-sourcemaps';
import type { UnpackedModuleRecord } from './stage2-unbundler';
import type { ActionTraceRecord } from './stage3-annotator';
import type { BlueprintStageResult } from './stage4-blueprint';

const MAX_UI_PREVIEW_TOTAL_CHARS = 8 * 1024 * 1024;
const MAX_UI_PREVIEW_FILE_CHARS = 180 * 1024;

function yieldToWorker(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function fastStringSignature(text: string): string {
  let h = 2166136261;
  const step = Math.max(1, Math.floor(text.length / 2048));
  for (let i = 0; i < text.length; i += step) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return `${text.length}:${(h >>> 0).toString(16)}`;
}

export function sanitizeDownloadZipFileName(appSlug: string): string {
  const safeSlug = appSlug
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return `${safeSlug || 'webapp'}-reconstructed.zip`;
}

function base64ToBytes(base64: string): Uint8Array {
  const clean = base64.includes(',') ? base64.split(',')[1] ?? '' : base64;
  const binary = atob(clean.trim());
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function escapeRegexLiteral(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

interface CompiledAssetRewriter {
  rewrite(content: string): string;
}

function createCompiledAssetRewriter(
  assets: CapturedAsset[],
  relativePrefix: string
): CompiledAssetRewriter {
  const replacements = new Map<string, string>();
  for (const asset of assets) {
    if (!asset.originalUrl || asset.originalUrl.startsWith('data:')) continue;
    if (
      asset.originalUrl.startsWith('inline-svg:') ||
      asset.originalUrl.startsWith('canvas:')
    ) {
      continue;
    }
    const normalizedLocal = `${relativePrefix}${asset.localPath.replace(/^\/+/, '')}`;
    replacements.set(asset.originalUrl, normalizedLocal);
    try {
      const u = new URL(asset.originalUrl);
      const pathWithQuery = u.pathname + u.search;
      if (pathWithQuery.length > 5 && pathWithQuery !== '/') {
        replacements.set(pathWithQuery, normalizedLocal);
      }
    } catch {
      // Relative URL already mapped
    }
  }

  if (replacements.size === 0) {
    return { rewrite: (content) => content };
  }

  const sortedKeys = Array.from(replacements.keys()).sort(
    (a, b) => b.length - a.length
  );
  const combinedPattern = new RegExp(
    sortedKeys.map(escapeRegexLiteral).join('|'),
    'g'
  );

  return {
    rewrite(content: string): string {
      if (!content || content.length > 8 * 1024 * 1024) return content;
      return content.replace(
        combinedPattern,
        (matched) => replacements.get(matched) ?? matched
      );
    },
  };
}

function buildReadmeForAiAgent(params: {
  appName: string;
  appSlug: string;
  dataset: FullRecordingDataset;
  recoveredFiles: RecoveredSourceFile[];
  unpackedModules: UnpackedModuleRecord[];
  integrationPoints: IntegrationPointRecord[];
  blueprint: BlueprintStageResult;
}): string {
  const {
    appName,
    appSlug,
    dataset,
    recoveredFiles,
    unpackedModules,
    integrationPoints,
    blueprint,
  } = params;

  const checklistLines =
    integrationPoints.length > 0
      ? integrationPoints.map(
          (pt) =>
            `- [ ] **${pt.apiId}** (\`${pt.method} ${pt.endpointTemplate}\`) — Edit \`${pt.filePath}\` at line **${pt.lineNumber}** (\`${pt.functionName}\`) -> Wire to **${pt.targetKind === 'supabase-table' ? `Table \`public.${pt.targetName}\`` : pt.targetKind === 'supabase-edge-function' ? `Edge Function \`${pt.targetName}\`` : `Realtime Channel \`${pt.targetName}\``}** via \`backend-blueprint/api-client-adapter.ts\`.`
        )
      : [
          '- [ ] Inspect `backend-blueprint/api-client-adapter.ts` and connect any new interactive forms or views to Supabase.',
        ];

  return `# ${appName} — AI-Ready Reconstructed Package (\`${appSlug}-reconstructed.zip\`)

This repository was captured, unpacked, AST-unminified, and structured locally by **WebApp Reconstructor**.
It is designed so an AI coding agent (**Claude Code**, **Cursor**, **Windsurf**, **Antigravity**) can immediately run the UI offline and wire every backend call directly to **Supabase** without rewriting the frontend from scratch.

---

## 1. Start Here (Token-Efficient Context Order)

Do **not** read every file in \`frontend/src/\` at once. Read these concise index files first:

1. \`ai-context/architecture-map.json\` — Discovered routes, module dependency graph, \`localStorage\` / \`sessionStorage\` / \`IndexedDB\` schemas, and detected auth mechanism.
2. \`ai-context/integration-points.md\` — Exact lookup table of every \`[SUPABASE_INTEGRATION_POINT]\` marker injected into \`frontend/src/\`, including file path, line number, trigger UI interaction, payload types, and target Supabase table or Edge Function.
3. \`ai-context/action-to-api-trace.json\` — Chronological user interaction trace (\`User Action -> Function (file:line) -> Network Endpoint\`).
4. \`backend-blueprint/supabase/migrations/001_inferred_schema.sql\` — Inferred PostgreSQL \`CREATE TABLE\` statements, foreign keys, indexes, and Row-Level Security (RLS) policies.
5. \`backend-blueprint/api-client-adapter.ts\` & \`backend-blueprint/types.ts\` — Typed client functions with \`MOCK_REPLAY = true\` enabled out of the box plus ready-to-activate \`@supabase/supabase-js\` queries.

---

## 2. Run Locally right now (Offline Mock Replay Mode)

\`\`\`bash
cd frontend
npm install
npm run dev
\`\`\`

- \`frontend/index.html\` loads local extracted CSS/CSS-in-JS stylesheets (\`frontend/styles/\`), local assets (\`frontend/assets/\`), and a prewired offline mock replay interceptor backed by \`backend-blueprint/mock-fixtures/\`.
- Per-route HTML/DOM states captured during recording are preserved in \`frontend/snapshots/\`.

---

## 3. Reconstruction Summary

| Metric | Count |
| :--- | ---: |
| Captured Origin | \`${dataset.metadata.origin}\` |
| Capture Mode | \`${dataset.metadata.options.mode}\` |
| Source-Map Recovered Original Files (\`frontend/src/original/\`) | ${recoveredFiles.length} |
| AST-Unminified & Formatted Modules (\`frontend/src/modules/\`) | ${unpackedModules.length} |
| Extracted Stylesheets & Runtime CSSOM Sheets (\`frontend/styles/\`) | ${dataset.stylesheets.length} |
| Downloaded Local Assets (\`frontend/assets/\`) | ${dataset.assets.length} |
| Clean Route / View Snapshots (\`frontend/snapshots/\`) | ${dataset.snapshots.length} |
| Deduplicated Backend Endpoints (\`backend-blueprint/openapi.yaml\`) | ${blueprint.endpoints.length} |
| Annotated \`[SUPABASE_INTEGRATION_POINT]\` Call Sites | ${integrationPoints.length} |
| Inferred PostgreSQL Tables (\`001_inferred_schema.sql\`) | ${blueprint.inferredTableNames.length} |
| Generated Deno Edge Function Stubs (\`supabase/functions/\`) | ${Object.keys(blueprint.edgeFunctionsByPath).length} |

---

## 4. Step-by-Step Supabase Wiring Checklist

1. **Provision Database Schema:**
   - Copy \`backend-blueprint/.env.example\` to \`frontend/.env\` and fill in \`VITE_SUPABASE_URL\` and \`VITE_SUPABASE_ANON_KEY\`.
   - Apply \`backend-blueprint/supabase/migrations/001_inferred_schema.sql\` in the Supabase SQL Editor or via \`supabase db push\`.
2. **Deploy Edge Functions (for non-CRUD RPC / Compute endpoints):**
   - Deploy each folder under \`backend-blueprint/supabase/functions/\` with \`supabase functions deploy <name>\`.
3. **Replace Annotated Call Sites (\`[SUPABASE_INTEGRATION_POINT]\`):**
   - Search \`frontend/src/\` for \`SUPABASE_INTEGRATION_POINT\` and replace raw \`fetch\` / \`XMLHttpRequest\` calls with the typed functions in \`backend-blueprint/api-client-adapter.ts\`:

${checklistLines.join('\n')}

4. **Flip Live Mode:**
   - Set \`VITE_MOCK_REPLAY=false\` in \`frontend/.env\` and verify authenticated CRUD + RLS policies end-to-end.
`;
}

function buildIntegrationPointsMarkdown(
  integrationPoints: IntegrationPointRecord[]
): string {
  const lines: string[] = [
    '# Frontend-to-Supabase Integration Points',
    '',
    'Every backend network call captured at runtime has been mapped via `Error().stack` + source-map / AST module offsets and annotated directly in `frontend/src/` with `// [SUPABASE_INTEGRATION_POINT: ID=...]`.',
    '',
    '| API ID | Method & Endpoint | File Path | Line | Function | User Trigger | Request / Response Types | Target Supabase Resource | Auth |',
    '| :--- | :--- | :--- | ---: | :--- | :--- | :--- | :--- | :--- |',
  ];

  if (integrationPoints.length === 0) {
    lines.push(
      '| _None_ | _No network calls captured_ | - | - | - | - | - | - | - |'
    );
  } else {
    for (const pt of integrationPoints) {
      const targetLabel =
        pt.targetKind === 'supabase-table'
          ? `Table \`public.${pt.targetName}\``
          : pt.targetKind === 'supabase-edge-function'
            ? `Edge Fn \`${pt.targetName}\``
            : `Realtime \`${pt.targetName}\``;
      lines.push(
        `| **${pt.apiId}** | \`${pt.method} ${pt.endpointTemplate}\` | \`${pt.filePath}\` | ${pt.lineNumber} | \`${pt.functionName}\` | ${pt.triggerAction.replace(/\|/g, '\\|')} | \`${pt.requestTypeName}\` -> \`${pt.responseTypeName}\` | ${targetLabel} | \`${pt.authType}\` |`
      );
    }
  }

  lines.push('');
  return lines.join('\n');
}

export async function packageReconstructionZip(params: {
  dataset: FullRecordingDataset;
  recoveredFiles: RecoveredSourceFile[];
  unpackedModules: UnpackedModuleRecord[];
  mutableFilesByPath: Map<string, string>;
  integrationPoints: IntegrationPointRecord[];
  actionTimeline: ActionTraceRecord[];
  blueprint: BlueprintStageResult;
  onProgress?: (update: Omit<PipelineProgressUpdate, 'sessionId'>) => void;
}): Promise<PipelineBuildResult> {
  const {
    dataset,
    recoveredFiles,
    unpackedModules,
    mutableFilesByPath,
    integrationPoints,
    actionTimeline,
    blueprint,
    onProgress,
  } = params;

  const appSlug = deriveAppSlug(
    dataset.metadata.options.appNameOverride ||
      dataset.metadata.appName ||
      dataset.metadata.origin
  );
  const appTitle =
    dataset.metadata.options.appNameOverride ||
    dataset.metadata.appName ||
    appSlug;

  const zipEntries: Record<string, Uint8Array> = {};
  const textFilesPreview: Record<string, string> = {};
  let previewCharsUsed = 0;

  const addTextFile = (path: string, content: string) => {
    const cleanPath = path.replace(/^\/+/, '');
    zipEntries[cleanPath] = strToU8(content);
    if (previewCharsUsed < MAX_UI_PREVIEW_TOTAL_CHARS) {
      const previewSlice =
        content.length > MAX_UI_PREVIEW_FILE_CHARS
          ? `${content.slice(0, MAX_UI_PREVIEW_FILE_CHARS)}\n\n/* ... Preview truncated in UI (${content.length.toLocaleString()} chars full file included inside .zip) ... */`
          : content;
      textFilesPreview[cleanPath] = previewSlice;
      previewCharsUsed += previewSlice.length;
    }
  };

  onProgress?.({
    percent: 82,
    stage: 'packaging-zip',
    message: 'Formatting extracted CSSOM stylesheets, @keyframes, and HTML snapshots...',
  });
  await yieldToWorker();

  const parentAssetRewriter = createCompiledAssetRewriter(dataset.assets, '../');
  const rootAssetRewriter = createCompiledAssetRewriter(dataset.assets, './');

  // 1. Stylesheets + CSS variables + @keyframes
  const styleLinksForIndex: string[] = [];
  const aggregatedVariables: Record<string, string> = {};
  const aggregatedKeyframesSet = new Set<string>();
  const seenStyleSigs = new Set<string>();
  let writtenSheetIndex = 0;

  for (let i = 0; i < dataset.stylesheets.length; i++) {
    const sheet = dataset.stylesheets[i];
    Object.assign(aggregatedVariables, sheet.customProperties || {});
    for (const kf of sheet.keyframes || []) {
      aggregatedKeyframesSet.add(kf);
    }
    if (!sheet.cssText || !sheet.cssText.trim()) continue;
    const sig = fastStringSignature(sheet.cssText);
    if (seenStyleSigs.has(sig)) continue;
    seenStyleSigs.add(sig);

    if (writtenSheetIndex > 0 && writtenSheetIndex % 5 === 0) {
      await yieldToWorker();
    }

    const rewrittenCss = parentAssetRewriter.rewrite(sheet.cssText);
    const formattedCss = await formatCss(rewrittenCss);
    const prefix =
      sheet.kind === 'external-link'
        ? 'external'
        : sheet.kind === 'adopted-stylesheet'
          ? 'adopted-cssom'
          : 'css-in-js';
    writtenSheetIndex += 1;
    const fileName = `${String(writtenSheetIndex).padStart(2, '0')}-${prefix}.css`;
    addTextFile(`frontend/styles/${fileName}`, formattedCss);
    styleLinksForIndex.push(`./styles/${fileName}`);
  }

  const varsBlockLines: string[] = [
    '/* Extracted CSS Custom Properties (--vars) & @keyframes Animations */',
    ':root {',
    ...Object.entries(aggregatedVariables).map(([k, v]) => `  ${k}: ${v};`),
    '}',
    '',
    ...Array.from(aggregatedKeyframesSet),
  ];
  const varsCssFormatted = await formatCss(varsBlockLines.join('\n'));
  addTextFile('frontend/styles/variables-and-keyframes.css', varsCssFormatted);
  styleLinksForIndex.unshift('./styles/variables-and-keyframes.css');

  onProgress?.({
    percent: 85,
    stage: 'packaging-zip',
    message: `Embedding ${dataset.assets.length} local fonts, SVGs, and binary assets...`,
  });
  await yieldToWorker();

  // 2. Local assets (fonts, SVGs, images, icons)
  if (dataset.assets.length === 0) {
    addTextFile(
      'frontend/assets/ASSET_MANIFEST.json',
      JSON.stringify({ capturedAssets: [] }, null, 2)
    );
  } else {
    const manifestList: Array<{ originalUrl: string; localPath: string; kind: string }> = [];
    for (const asset of dataset.assets) {
      const cleanRel = asset.localPath.replace(/^\/+/, '');
      const fullAssetPath = cleanRel.startsWith('frontend/')
        ? cleanRel
        : `frontend/${cleanRel}`;
      manifestList.push({
        originalUrl: asset.originalUrl,
        localPath: fullAssetPath,
        kind: asset.kind,
      });
      if (asset.svgText) {
        addTextFile(fullAssetPath, asset.svgText);
      } else if (asset.dataBase64) {
        try {
          zipEntries[fullAssetPath] = base64ToBytes(asset.dataBase64);
          if (Object.keys(textFilesPreview).length < 400) {
            textFilesPreview[fullAssetPath] = `[Binary ${asset.kind} asset (${asset.mimeType}, ${asset.byteSize} bytes) <- ${asset.originalUrl}]`;
          }
        } catch {
          addTextFile(fullAssetPath, '');
        }
      }
    }
    addTextFile(
      'frontend/assets/ASSET_MANIFEST.json',
      JSON.stringify({ capturedAssets: manifestList }, null, 2)
    );
  }

  // 3. Recovered original source-map files & AST-unminified modules (with Stage 3 annotations!)
  let wroteOriginalAny = false;
  let wroteModuleAny = false;
  for (const [filePath, code] of mutableFilesByPath.entries()) {
    addTextFile(filePath, code);
    if (filePath.startsWith('frontend/src/original/')) wroteOriginalAny = true;
    if (filePath.startsWith('frontend/src/modules/')) wroteModuleAny = true;
  }
  if (!wroteOriginalAny) {
    addTextFile(
      'frontend/src/original/README.md',
      '# Original Source Map Files\n\nNo external or inline `.map` source maps with `sourcesContent` were exposed by this target deployment. All unpacked and AST-unminified modules are available in `../modules/`.\n'
    );
  }
  if (!wroteModuleAny) {
    addTextFile(
      'frontend/src/modules/index.js',
      '// All application chunks were recovered directly into ../original/ via source maps.\nexport {};\n'
    );
  }

  // 4. Snapshots & Entry HTML + Offline Mock Interceptor
  onProgress?.({
    percent: 88,
    stage: 'packaging-zip',
    message: 'Writing clean DOM snapshots and offline mock replay entry HTML...',
  });
  await yieldToWorker();

  const inlineMockMap: Record<string, unknown> = {};
  for (const ep of blueprint.endpoints.slice(0, 120)) {
    const serializedSample = JSON.stringify(ep.sampleResponseJson ?? { ok: true });
    inlineMockMap[`${ep.method} ${ep.endpointTemplate}`] =
      serializedSample && serializedSample.length <= 32768
        ? ep.sampleResponseJson ?? { ok: true }
        : { ok: true, note: 'See backend-blueprint/mock-fixtures/ for full large payload' };
  }

  const mockInterceptorScript = `// Offline Mock Replay Interceptor — serves recorded JSON fixtures immediately when running locally
const MOCK_RESPONSES = ${JSON.stringify(inlineMockMap, null, 2)};
const origFetch = window.fetch.bind(window);
window.fetch = async (input, init) => {
  const method = (init?.method || 'GET').toUpperCase();
  const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  try {
    const u = new URL(rawUrl, window.location.origin);
    const directKey = \`\${method} \${u.pathname}\`;
    if (directKey in MOCK_RESPONSES) {
      return new Response(JSON.stringify(MOCK_RESPONSES[directKey]), {
        status: 200,
        headers: { 'Content-Type': 'application/json', 'X-Reconstructor-Mock': 'true' },
      });
    }
  } catch {}
  return origFetch(input, init);
};
`;
  addTextFile('frontend/src/mock-replay-bootstrap.js', mockInterceptorScript);

  const selectedSnapshots = (() => {
    const seenAutoRoutes = new Set<string>();
    const list: typeof dataset.snapshots = [];
    for (const snap of dataset.snapshots) {
      if (snap.trigger === 'manual' || snap.trigger === 'initial') {
        list.push(snap);
      } else if (!seenAutoRoutes.has(snap.route)) {
        seenAutoRoutes.add(snap.route);
        list.push(snap);
      }
      if (list.length >= 25) break;
    }
    return list;
  })();

  if (selectedSnapshots.length === 0) {
    addTextFile(
      'frontend/snapshots/README.md',
      '# Captured DOM Snapshots\n\nUse "Snapshot Current View" during recording to save additional route states here.\n'
    );
  } else {
    const snapshotStyleTags = styleLinksForIndex
      .map((href) => `<link rel="stylesheet" href=".${href}" />`)
      .join('\n    ');

    for (let i = 0; i < selectedSnapshots.length; i++) {
      if (i > 0 && i % 4 === 0) await yieldToWorker();
      const snap = selectedSnapshots[i];
      const routeSlug =
        snap.route
          .replace(/[^A-Za-z0-9-_]+/g, '-')
          .replace(/^-+|-+$/g, '')
          .slice(0, 48) || 'root';
      const snapFileName = `${String(i + 1).padStart(2, '0')}-${routeSlug}.html`;
      let cleanedSnapHtml = snap.html.replace(
        /<style data-reconstructed-cssom="true">[\s\S]*?<\/style>/gi,
        snapshotStyleTags
      );
      cleanedSnapHtml = parentAssetRewriter.rewrite(cleanedSnapHtml);
      const formattedSnap = await formatHtml(cleanedSnapHtml);
      addTextFile(`frontend/snapshots/${snapFileName}`, formattedSnap);
    }
  }

  const primarySnapshotBody = (() => {
    const firstHtml = dataset.snapshots[0]?.html;
    if (!firstHtml) {
      return `<main id="app"><h1>${appTitle} (Reconstructed Frontend)</h1></main>`;
    }
    const bodyMatch = /<body[^>]*>([\s\S]*?)<\/body>/i.exec(firstHtml);
    const inner = bodyMatch ? bodyMatch[1] : firstHtml;
    return rootAssetRewriter.rewrite(inner);
  })();

  const entryModuleScriptPath = unpackedModules[0]
    ? `./${unpackedModules[0].outputPath.replace(/^frontend\//, '')}`
    : './src/modules/index.js';

  const indexHtmlRaw = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>${appTitle} — Reconstructed App</title>
    ${styleLinksForIndex.map((href) => `<link rel="stylesheet" href="${href}" />`).join('\n    ')}
    <script type="module" src="./src/mock-replay-bootstrap.js"></script>
  </head>
  <body>
    ${primarySnapshotBody}
    <script type="module" src="${entryModuleScriptPath}"></script>
  </body>
</html>`;
  addTextFile('frontend/index.html', await formatHtml(indexHtmlRaw));

  // 5. frontend/package.json
  addTextFile(
    'frontend/package.json',
    JSON.stringify(
      {
        name: `${appSlug}-reconstructed-frontend`,
        private: true,
        version: '1.0.0',
        type: 'module',
        scripts: {
          dev: 'vite',
          build: 'vite build',
          preview: 'vite preview',
        },
        dependencies: {
          '@supabase/supabase-js': '^2.49.1',
        },
        devDependencies: {
          vite: '^6.2.0',
          typescript: '^5.7.0',
        },
      },
      null,
      2
    ) + '\n'
  );

  onProgress?.({
    percent: 90,
    stage: 'packaging-zip',
    message: 'Writing backend-blueprint/, ai-context/, and README_FOR_AI_AGENT.md...',
  });

  // 6. backend-blueprint/
  addTextFile('backend-blueprint/openapi.yaml', blueprint.openApiYaml);
  addTextFile('backend-blueprint/types.ts', blueprint.typesTs);
  addTextFile('backend-blueprint/api-client-adapter.ts', blueprint.apiClientAdapterTs);
  addTextFile('backend-blueprint/.env.example', blueprint.envExample);
  addTextFile(
    'backend-blueprint/supabase/migrations/001_inferred_schema.sql',
    blueprint.inferredSchemaSql
  );

  if (Object.keys(blueprint.mockFixturesByPath).length === 0) {
    addTextFile(
      'backend-blueprint/mock-fixtures/README.json',
      JSON.stringify({ fixtures: [] }, null, 2)
    );
  } else {
    for (const [fPath, fContent] of Object.entries(blueprint.mockFixturesByPath)) {
      addTextFile(fPath, fContent);
    }
  }

  if (Object.keys(blueprint.edgeFunctionsByPath).length === 0) {
    addTextFile(
      'backend-blueprint/supabase/functions/README.md',
      '# Supabase Edge Functions\n\nAll observed endpoints mapped cleanly to relational PostgREST CRUD tables in `../migrations/001_inferred_schema.sql`. Add custom Deno Edge Functions here if server-side webhooks or third-party secrets are needed.\n'
    );
  } else {
    for (const [fnPath, fnContent] of Object.entries(blueprint.edgeFunctionsByPath)) {
      addTextFile(fnPath, fnContent);
    }
  }

  // 7. ai-context/
  const routesObserved = Array.from(
    new Set([
      ...dataset.snapshots.map((s) => s.route),
      ...dataset.interactions.map((i) => i.route),
    ].filter(Boolean))
  );

  const authMechanismsDetected = Array.from(
    new Set(
      dataset.networkCalls
        .map((c) => c.detectedAuth.type)
        .filter((t) => t !== 'none')
    )
  );

  const architectureMap = {
    appName: appTitle,
    origin: dataset.metadata.origin,
    capturedAt: new Date(dataset.metadata.startedAt).toISOString(),
    captureMode: dataset.metadata.options.mode,
    routes: routesObserved.length > 0 ? routesObserved : ['/'],
    authSummary: {
      detectedMechanisms:
        authMechanismsDetected.length > 0 ? authMechanismsDetected : ['none'],
      cookiesObserved: dataset.storageSchema?.cookiesDetected ?? [],
      recommendedSupabaseReplacement: 'supabase.auth (JWT + Row Level Security)',
    },
    storageSchemas: {
      localStorage: dataset.storageSchema?.localStorageKeys ?? [],
      sessionStorage: dataset.storageSchema?.sessionStorageKeys ?? [],
      indexedDB: dataset.storageSchema?.indexedDbDatabases ?? [],
    },
    moduleDependencyGraph: unpackedModules.map((m) => ({
      moduleId: m.moduleId,
      path: m.outputPath,
      category: m.category,
      bundlerType: m.bundlerType,
      exports: m.exportedSymbols,
      imports: m.importedModuleIds,
    })),
    recoveredSourceMapFiles: recoveredFiles.map((f) => f.outputPath),
    supabaseTargets: {
      tables: blueprint.inferredTableNames,
      edgeFunctions: Object.keys(blueprint.edgeFunctionsByPath).map((p) =>
        p.replace('backend-blueprint/supabase/functions/', '').replace('/index.ts', '')
      ),
    },
  };
  addTextFile(
    'ai-context/architecture-map.json',
    JSON.stringify(architectureMap, null, 2) + '\n'
  );

  addTextFile(
    'ai-context/action-to-api-trace.json',
    JSON.stringify(
      {
        chronologicalTrace: actionTimeline,
        recordedUiInteractions: dataset.interactions.map((ev) => ({
          timestamp: ev.timestamp,
          kind: ev.kind,
          selector: ev.selector,
          label: ev.label,
          route: ev.route,
        })),
      },
      null,
      2
    ) + '\n'
  );

  addTextFile(
    'ai-context/integration-points.md',
    buildIntegrationPointsMarkdown(integrationPoints)
  );

  // 8. README_FOR_AI_AGENT.md
  addTextFile(
    'README_FOR_AI_AGENT.md',
    buildReadmeForAiAgent({
      appName: appTitle,
      appSlug,
      dataset,
      recoveredFiles,
      unpackedModules,
      integrationPoints,
      blueprint,
    })
  );

  onProgress?.({
    percent: 96,
    stage: 'packaging-zip',
    message: `Compressing ${Object.keys(zipEntries).length} files into ${appSlug}-reconstructed.zip...`,
  });
  await yieldToWorker();

  const zipFileName = sanitizeDownloadZipFileName(appSlug);
  const zipBytes = await new Promise<Uint8Array>((resolve, reject) => {
    zip(zipEntries, { level: 6 }, (err, data) => {
      if (err) reject(err);
      else resolve(data);
    });
  });

  onProgress?.({
    percent: 100,
    stage: 'complete',
    message: `Ready: ${zipFileName} (${(zipBytes.byteLength / 1024).toFixed(1)} KB)`,
  });

  return {
    zipFileName,
    zipBytes,
    summary: {
      fileCount: Object.keys(zipEntries).length,
      zipByteSize: zipBytes.byteLength,
      recoveredOriginalFiles: recoveredFiles.length,
      unpackedModules: unpackedModules.length,
      integrationPointsCount: integrationPoints.length,
      normalizedEndpointsCount: blueprint.endpoints.length,
      inferredTablesCount: blueprint.inferredTableNames.length,
      edgeFunctionsCount: Object.keys(blueprint.edgeFunctionsByPath).length,
    },
    integrationPoints,
    textFilesPreview,
  };
}
