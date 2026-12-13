import 'fake-indexeddb/auto';
import fs from 'node:fs';
import path from 'node:path';
import { strFromU8, unzipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { executeReconstructionPipeline } from '../pipeline';
import {
  splitLargeModuleByAst,
  unminifyAndFormatJs,
} from '../pipeline/ast-unminifier';
import { runStage2BundleUnpacking } from '../pipeline/stage2-unbundler';
import { runStage4BlueprintGeneration } from '../pipeline/stage4-blueprint';
import {
  buildSimulatedNetworkCall,
  createCapturedCssomSheet,
  createInitialRecordedBundle,
  createLazyChunkWithAuthenticSourceMap,
  createSampleSvgAsset,
  createSimulatedStorageSchema,
  createSnapshotFromRoute,
  SAMPLE_MINIFIED_WEBPACK_BUNDLE,
} from '../sandbox/realisticSaaSFixtures';
import { shouldIgnoreUrl } from '../shared/domain-filter';
import {
  loadFullRecordingDataset,
  saveAsset,
  saveInteraction,
  saveNetworkCall,
  saveScriptChunk,
  saveSessionMetadata,
  saveSnapshot,
  saveStorageSchema,
  saveStyleSheet,
} from '../shared/idb-store';
import { parseErrorStack, sanitizeRequestHeaders } from '../shared/sanitizer';
import {
  DEFAULT_RECORDING_OPTIONS,
  EMPTY_COUNTERS,
  type CapturedStyleSheet,
  type RecordingSessionMetadata,
  type UserInteractionEvent,
} from '../shared/types';

describe('WebApp Reconstructor — End-to-End Verification Suite', () => {
  it('1. unpacks minified Webpack/Vite bundles into individual ES modules, applies AST unminification, formats with Prettier, and splits >800-line modules', async () => {
    const unpacked = await runStage2BundleUnpacking(
      [
        {
          id: 'chunk_wp_1',
          sessionId: 'test_s1',
          url: 'https://app.pulseflow.io/assets/main-bundle.8f29d.js',
          inline: false,
          source: SAMPLE_MINIFIED_WEBPACK_BUNDLE,
          discoveredVia: 'initial-dom',
          timestamp: Date.now(),
        },
      ],
      new Set()
    );

    // Webpack 5 bundle contains 3 distinct modules (101, 202, 303)
    expect(unpacked.length).toBeGreaterThanOrEqual(3);

    const apiMod = unpacked.find((m) => m.moduleId === '101');
    const toolbarMod = unpacked.find((m) => m.moduleId === '202');
    const storeMod = unpacked.find((m) => m.moduleId === '303');

    expect(apiMod).toBeDefined();
    expect(toolbarMod).toBeDefined();
    expect(storeMod).toBeDefined();

    expect(apiMod!.category).toBe('api');
    expect(apiMod!.outputPath).toMatch(/^frontend\/src\/modules\/api\/.+\.js$/);

    // Verify AST readability transforms: void 0 -> undefined, !0 -> true, !1 -> false, Yoda flipped
    expect(apiMod!.code).toContain('undefined');
    expect(apiMod!.code).not.toContain('void 0');
    expect(apiMod!.code).toContain('true');
    expect(apiMod!.code).not.toContain('!0');
    expect(apiMod!.code).not.toContain('!1');
    expect(apiMod!.code).toContain('export {');
    expect(apiMod!.code).toContain('saveWorkflow');

    // Verify cross-module require(101) rewritten to clean ESM import + ternary statement -> if/else
    expect(toolbarMod!.code).toMatch(/import \* as dep_101 from ['"]\.\.\/api\/.+\.js['"]/);
    expect(toolbarMod!.code).toContain('if (');
    expect(toolbarMod!.code).toContain('else if (');
    // Computed static property e["title"] -> item.title and array map params unmangled
    expect(toolbarMod!.code).toContain('item.title');

    // Verify comma-sequence + short-circuit statement expansion on standalone Vite/Rollup code
    const formattedSnippet = await unminifyAndFormatJs(
      `function sync(e){var a=void 0,b=!0;return(a=prepare(e),b&&notify(a),null===a?fallback():a)}`
    );
    expect(formattedSnippet).toContain('let a = undefined;');
    expect(formattedSnippet).toContain('let b = true;');
    expect(formattedSnippet).toContain('if (b) {\n    notify(a);\n  }');
    expect(formattedSnippet).toContain('a === null');

    // Verify >800-line AST module splitter
    const manyFunctions = Array.from({ length: 140 }, (_, idx) => {
      return [
        `function helperBlock_${idx}(input) {`,
        `  const step1 = input + ${idx};`,
        `  const step2 = step1 * 2;`,
        `  if (step2 > 10) {`,
        `    return step2 - 1;`,
        `  }`,
        `  return step2;`,
        `}`,
      ].join('\n');
    }).join('\n\n');

    expect(manyFunctions.split('\n').length).toBeGreaterThan(850);
    const splitResult = await splitLargeModuleByAst(
      'frontend/src/modules/utils/hugeHelpers.js',
      manyFunctions,
      800
    );
    expect(splitResult.length).toBeGreaterThanOrEqual(3); // Barrel + part1 + part2
    for (const part of splitResult) {
      expect(part.code.split('\n').length).toBeLessThanOrEqual(800);
    }
  });

  it('2. captures fetch/XHR stack traces, redacts auth secrets, and injects [SUPABASE_INTEGRATION_POINT] above both source-mapped and unpacked call sites', async () => {
    const sessionId = 'test_trace_session';

    // Verify stack trace parser strips internal extension frames and keeps exact app call site
    const rawStack = [
      'Error',
      '    at __webappReconstructorFetch (chrome-extension://abcdef/injected-main.js:44:19)',
      '    at r (https://app.pulseflow.io/assets/main-bundle.8f29d.js:1:215)',
      '    at HTMLButtonElement.onclick (https://app.pulseflow.io/assets/main-bundle.8f29d.js:1:985)',
    ].join('\n');
    const frames = parseErrorStack(rawStack);
    expect(frames).toHaveLength(2);
    expect(frames[0].functionName).toBe('r');
    expect(frames[0].fileUrl).toBe('https://app.pulseflow.io/assets/main-bundle.8f29d.js');
    expect(frames[0].columnNumber).toBe(215);

    // Verify header credential redaction
    const { sanitizedHeaders, detectedAuth } = sanitizeRequestHeaders({
      Authorization: 'Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.payload.secret',
      'Content-Type': 'application/json',
    });
    expect(detectedAuth.type).toBe('bearer-jwt');
    expect(sanitizedHeaders.Authorization).toBe('Bearer ${VITE_API_BEARER_TOKEN}');

    // Build full dataset with BOTH a minified Webpack bundle (no .map) AND a lazy chunk WITH VLQ .js.map
    const meta: RecordingSessionMetadata = {
      sessionId,
      tabId: 1,
      appName: 'PulseFlow',
      origin: 'https://app.pulseflow.io',
      initialUrl: 'https://app.pulseflow.io/workflows',
      startedAt: Date.now(),
      status: 'recording',
      options: { ...DEFAULT_RECORDING_OPTIONS },
      counters: { ...EMPTY_COUNTERS },
      blockedNoiseCount: 0,
    };

    const saveClick: UserInteractionEvent = {
      id: 'act_save_1',
      sessionId,
      kind: 'click',
      selector: '#save-workflow-btn',
      label: 'Save Workflow',
      tagName: 'button',
      route: '/workflows',
      timestamp: Date.now(),
    };

    const analyticsClick: UserInteractionEvent = {
      id: 'act_analytics_2',
      sessionId,
      kind: 'click',
      selector: '#tab-analytics',
      label: 'Open Analytics',
      tagName: 'button',
      route: '/analytics',
      timestamp: Date.now() + 10,
    };

    const postWorkflowCall = buildSimulatedNetworkCall({
      sessionId,
      transport: 'fetch',
      url: 'https://app.pulseflow.io/api/workflows',
      method: 'POST',
      rawHeaders: {
        Authorization: 'Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.test.sig',
      },
      requestBody: { title: 'Sync Leads', is_active: true },
      responseBody: {
        id: '7c9e6679-7425-40de-944b-e07fc1f90ae7',
        title: 'Sync Leads',
        is_active: true,
      },
      stackTrace: rawStack,
      interaction: saveClick,
    });

    const xhrAnalyticsCall = buildSimulatedNetworkCall({
      sessionId,
      transport: 'xhr',
      url: 'https://app.pulseflow.io/api/analytics_metrics?project_id=550e8400-e29b-41d4-a716-446655440000',
      method: 'GET',
      rawHeaders: { Accept: 'application/json' },
      responseBody: {
        data: [
          {
            id: 'a11bc220-1111-4222-8333-444455556666',
            project_id: '550e8400-e29b-41d4-a716-446655440000',
            p95_latency_ms: 135,
          },
        ],
      },
      stackTrace:
        'Error\n    at loadWorkspaceAnalytics (https://app.pulseflow.io/assets/AnalyticsPanel-c81f2a.js:2:16)',
      interaction: analyticsClick,
    });

    const buildResult = await executeReconstructionPipeline({
      metadata: meta,
      scripts: [
        createInitialRecordedBundle(sessionId),
        createLazyChunkWithAuthenticSourceMap(sessionId),
      ],
      stylesheets: [createCapturedCssomSheet(sessionId)],
      assets: [createSampleSvgAsset(sessionId)],
      snapshots: [
        createSnapshotFromRoute(
          sessionId,
          '/workflows',
          'Workflows',
          'initial',
          '<div>Canvas</div>'
        ),
      ],
      interactions: [saveClick, analyticsClick],
      networkCalls: [postWorkflowCall, xhrAnalyticsCall],
      storageSchema: createSimulatedStorageSchema(sessionId),
    });

    expect(buildResult.integrationPoints.length).toBe(2);

    // Check annotation injected into unpacked Webpack ES module
    const annotatedModuleEntry = Object.entries(buildResult.textFilesPreview).find(
      ([p, content]) =>
        p.startsWith('frontend/src/modules/api/') &&
        content.includes('[SUPABASE_INTEGRATION_POINT: ID=API_001]')
    );
    expect(annotatedModuleEntry).toBeDefined();
    expect(annotatedModuleEntry![1]).toContain(
      'Triggered by clicking "Save Workflow" (#save-workflow-btn) -> POST /api/workflows'
    );

    // Check annotation injected into VLQ source-map recovered original TSX file
    const recoveredTsx =
      buildResult.textFilesPreview['frontend/src/original/src/views/AnalyticsPanel.tsx'];
    expect(recoveredTsx).toBeDefined();
    expect(recoveredTsx).toContain('[SUPABASE_INTEGRATION_POINT: ID=API_002]');
    expect(recoveredTsx).toContain('GET /api/analytics_metrics');
  });

  it('3. deduplicates endpoints, groups GraphQL operations, and infers TypeScript interfaces, OpenAPI 3.1 YAML, Supabase PostgreSQL DDL + RLS, and Edge Functions', async () => {
    const sessionId = 'test_blueprint';
    const dummyAction: UserInteractionEvent = {
      id: 'act_1',
      sessionId,
      kind: 'click',
      selector: '#btn',
      label: 'Load',
      tagName: 'button',
      route: '/',
      timestamp: Date.now(),
    };

    const calls = [
      // Two distinct numeric/UUID calls to /api/projects/:id -> must deduplicate into 1 endpoint!
      buildSimulatedNetworkCall({
        sessionId,
        url: 'https://app.acme.io/api/projects/123',
        method: 'GET',
        rawHeaders: { Authorization: 'Bearer eyJhbGciOiJIUzI1NiJ9.a.b' },
        responseBody: {
          id: 123,
          name: 'Alpha Workspace',
          is_archived: false,
          created_at: '2025-03-01T10:00:00Z',
        },
        stackTrace: 'Error\n    at getProj (https://app.acme.io/app.js:1:10)',
        interaction: dummyAction,
      }),
      buildSimulatedNetworkCall({
        sessionId,
        url: 'https://app.acme.io/api/projects/456',
        method: 'GET',
        rawHeaders: { Authorization: 'Bearer eyJhbGciOiJIUzI1NiJ9.a.b' },
        responseBody: {
          id: 456,
          name: 'Beta Workspace',
          is_archived: true,
          description: 'Optional field only on second sample',
          created_at: '2025-03-02T10:00:00Z',
        },
        stackTrace: 'Error\n    at getProj (https://app.acme.io/app.js:1:10)',
        interaction: dummyAction,
      }),
      // Child table referencing project_id
      buildSimulatedNetworkCall({
        sessionId,
        url: 'https://app.acme.io/api/tasks?status=open',
        method: 'POST',
        rawHeaders: { 'Content-Type': 'application/json' },
        requestBody: { project_id: 123, title: 'Wire Supabase', priority: 2 },
        responseBody: {
          id: 9001,
          project_id: 123,
          title: 'Wire Supabase',
          priority: 2,
          tags: ['backend', 'migration'],
          metadata: { estimateHours: 3 },
        },
        stackTrace: 'Error\n    at addTask (https://app.acme.io/app.js:1:90)',
        interaction: dummyAction,
      }),
      // Non-CRUD RPC endpoint -> must generate Deno Edge Function stub
      buildSimulatedNetworkCall({
        sessionId,
        url: 'https://app.acme.io/api/projects/123/deploy',
        method: 'POST',
        rawHeaders: { 'X-Api-Key': 'secret_live_key' },
        requestBody: { environment: 'production' },
        responseBody: { deploymentId: 'dep_88', ok: true },
        stackTrace: 'Error\n    at deployProj (https://app.acme.io/app.js:1:150)',
        interaction: dummyAction,
      }),
      // GraphQL endpoint grouped by operationName
      buildSimulatedNetworkCall({
        sessionId,
        url: 'https://app.acme.io/graphql',
        method: 'POST',
        rawHeaders: { 'Content-Type': 'application/json' },
        requestBody: {
          operationName: 'SyncBillingWebhook',
          query: 'mutation SyncBillingWebhook($plan: String!) { syncBilling(plan: $plan) { ok } }',
          variables: { plan: 'enterprise' },
        },
        responseBody: { data: { syncBilling: { ok: true } } },
        stackTrace: 'Error\n    at syncBilling (https://app.acme.io/app.js:1:210)',
        interaction: dummyAction,
      }),
    ];

    const bp = await runStage4BlueprintGeneration(
      calls,
      'Acme Studio',
      'https://app.acme.io'
    );

    // 5 calls deduplicated into 4 normalized endpoints (/api/projects/:id merged!)
    expect(bp.endpoints).toHaveLength(4);
    expect(bp.endpoints.find((e) => e.endpointTemplate === '/api/projects/:id')).toBeDefined();
    expect(
      bp.endpoints.find((e) => e.endpointTemplate === '/graphql#SyncBillingWebhook')
    ).toBeDefined();

    // Verify TypeScript interfaces inferred optional `description?: string`
    expect(bp.typesTs).toContain('export interface GetProjectByIdResponse');
    expect(bp.typesTs).toContain('description?: string;');
    expect(bp.typesTs).toContain('is_archived: boolean;');

    // Verify OpenAPI 3.1 YAML contract
    expect(bp.openApiYaml).toContain('openapi: 3.1.0');
    expect(bp.openApiYaml).toContain('"/api/projects/{id}":');
    expect(bp.openApiYaml).toContain('BearerAuth:');

    // Verify Supabase PostgreSQL schema DDL, FK, indexes & RLS policies
    expect(bp.inferredSchemaSql).toContain('create table if not exists public.projects');
    expect(bp.inferredSchemaSql).toContain('create table if not exists public.tasks');
    expect(bp.inferredSchemaSql).toContain(
      'project_id bigint references public.projects(id) on delete cascade'
    );
    expect(bp.inferredSchemaSql).toContain(
      'create index if not exists idx_tasks_project_id on public.tasks(project_id);'
    );
    expect(bp.inferredSchemaSql).toContain(
      'alter table public.projects enable row level security;'
    );
    expect(bp.inferredSchemaSql).toContain('create policy "projects_select_own"');

    // Verify MOCK_REPLAY + Supabase client adapter & Edge Function stubs
    expect(bp.apiClientAdapterTs).toContain('MOCK_REPLAY');
    expect(bp.apiClientAdapterTs).toContain('.from(\'projects\')');
    expect(
      bp.edgeFunctionsByPath['backend-blueprint/supabase/functions/projects-deploy/index.ts']
    ).toContain('Deno.serve');
    expect(bp.envExample).toContain('VITE_SUPABASE_URL=');
    expect(bp.envExample).toContain('VITE_API_BEARER_TOKEN=');
    expect(bp.envExample).toContain('VITE_X_API_KEY=');
  });

  it('4. streams >256KB chunked payloads through IndexedDB, filters telemetry noise, and produces a valid .zip with exact directory structure and README_FOR_AI_AGENT.md', async () => {
    // Verify telemetry/Cloudflare challenge domain filtering
    expect(
      shouldIgnoreUrl('https://challenges.cloudflare.com/turnstile/v0/api.js', {
        ignoreThirdPartyNoise: true,
      })
    ).toBe(true);
    expect(
      shouldIgnoreUrl('https://app.pulseflow.io/cdn-cgi/challenge-platform/h/b/orchestrate', {
        ignoreThirdPartyNoise: true,
      })
    ).toBe(true);
    expect(
      shouldIgnoreUrl('https://o1234.ingest.sentry.io/api/1/envelope/', {
        ignoreThirdPartyNoise: true,
      })
    ).toBe(true);
    expect(
      shouldIgnoreUrl('https://app.pulseflow.io/api/workflows', {
        ignoreThirdPartyNoise: true,
      })
    ).toBe(false);

    // Stream a multi-chunk (>600 KB) script payload into IndexedDB and verify lossless rehydration
    const sessionId = 'idb_large_zip_test';
    const paddedComments = '// ' + 'x'.repeat(620 * 1024) + '\n';
    const largeSource = paddedComments + SAMPLE_MINIFIED_WEBPACK_BUNDLE;

    await saveSessionMetadata({
      sessionId,
      tabId: 7,
      appName: 'workflow-cloud',
      origin: 'https://workflow.cloud',
      initialUrl: 'https://workflow.cloud/dashboard',
      startedAt: Date.now(),
      status: 'recording',
      options: { ...DEFAULT_RECORDING_OPTIONS },
      counters: { ...EMPTY_COUNTERS, jsChunks: 1 },
      blockedNoiseCount: 3,
    });

    await saveScriptChunk({
      id: 'large_js_1',
      sessionId,
      url: 'https://workflow.cloud/assets/app.bundle.js',
      inline: false,
      source: largeSource,
      discoveredVia: 'initial-dom',
      timestamp: Date.now(),
    });
    await saveStyleSheet(createCapturedCssomSheet(sessionId));
    await saveAsset(createSampleSvgAsset(sessionId));
    await saveSnapshot(
      createSnapshotFromRoute(
        sessionId,
        '/dashboard',
        'Workflow Cloud',
        'initial',
        '<div id="root">Dashboard Ready</div>'
      )
    );
    await saveStorageSchema(createSimulatedStorageSchema(sessionId));

    const clickEv: UserInteractionEvent = {
      id: 'act_zip_1',
      sessionId,
      kind: 'click',
      selector: '#save-btn',
      label: 'Save Workflow',
      tagName: 'button',
      route: '/dashboard',
      timestamp: Date.now(),
    };
    await saveInteraction(clickEv);
    await saveNetworkCall(
      buildSimulatedNetworkCall({
        sessionId,
        url: 'https://workflow.cloud/api/workflows',
        method: 'POST',
        rawHeaders: { Authorization: 'Bearer eyJhbGciOiJIUzI1NiJ9.u.s' },
        requestBody: { name: 'Daily Digest' },
        responseBody: { id: '550e8400-e29b-41d4-a716-446655440000', name: 'Daily Digest' },
        stackTrace: 'Error\n    at r (https://workflow.cloud/assets/app.bundle.js:2:215)',
        interaction: clickEv,
      })
    );

    const hydrated = await loadFullRecordingDataset(sessionId);
    expect(hydrated.scripts[0].source.length).toBe(largeSource.length);

    const progressLog: number[] = [];
    const built = await executeReconstructionPipeline(hydrated, (p) => {
      progressLog.push(p.percent);
    });

    expect(built.zipFileName).toBe('workflow-cloud-reconstructed.zip');
    expect(progressLog).toContain(100);

    // Decompress the generated .zip bytes with fflate.unzipSync and verify exact Section 4 tree!
    const unzipped = unzipSync(built.zipBytes);
    const paths = Object.keys(unzipped);

    expect(paths).toContain('README_FOR_AI_AGENT.md');
    expect(paths).toContain('ai-context/architecture-map.json');
    expect(paths).toContain('ai-context/action-to-api-trace.json');
    expect(paths).toContain('ai-context/integration-points.md');
    expect(paths).toContain('frontend/package.json');
    expect(paths).toContain('frontend/index.html');
    expect(paths.some((p) => p.startsWith('frontend/snapshots/'))).toBe(true);
    expect(paths.some((p) => p.startsWith('frontend/src/original/'))).toBe(true);
    expect(paths.some((p) => p.startsWith('frontend/src/modules/'))).toBe(true);
    expect(paths.some((p) => p.startsWith('frontend/styles/'))).toBe(true);
    expect(paths.some((p) => p.startsWith('frontend/assets/'))).toBe(true);
    expect(paths).toContain('backend-blueprint/openapi.yaml');
    expect(paths).toContain('backend-blueprint/types.ts');
    expect(paths).toContain('backend-blueprint/api-client-adapter.ts');
    expect(paths.some((p) => p.startsWith('backend-blueprint/mock-fixtures/'))).toBe(true);
    expect(paths).toContain('backend-blueprint/.env.example');
    expect(paths).toContain('backend-blueprint/supabase/migrations/001_inferred_schema.sql');
    expect(paths.some((p) => p.startsWith('backend-blueprint/supabase/functions/'))).toBe(true);

    const readmeText = strFromU8(unzipped['README_FOR_AI_AGENT.md']);
    expect(readmeText).toContain('Step-by-Step Supabase Wiring Checklist');
    expect(readmeText).toContain('API_001');

    // Verify MV3 public/manifest.json compliance (zero content_scripts, strict CSP)
    const manifestJson = JSON.parse(
      fs.readFileSync(path.resolve(process.cwd(), 'public/manifest.json'), 'utf8')
    );
    expect(manifestJson.manifest_version).toBe(3);
    expect(manifestJson.content_scripts).toBeUndefined();
    expect(manifestJson.permissions).toEqual(
      expect.arrayContaining([
        'sidePanel',
        'scripting',
        'storage',
        'downloads',
        'activeTab',
        'debugger',
        'offscreen',
      ])
    );
    expect(manifestJson.host_permissions).toContain('<all_urls>');
  });

  it('5. completes smoothly past 82%->100% under Webflow-Designer-scale Deep Capture load (227 assets, multi-MB CSSOM, 35 large DOM snapshots, 586 API calls)', async () => {
    const sessionId = 'webflow_deep_scale_test';
    const origin = 'https://bilals-stellar-site-f5daec.design.webflow.com';

    const assets = Array.from({ length: 227 }, (_, i) => ({
      id: `wf_asset_${i}`,
      sessionId,
      originalUrl: `${origin}/static/media/icon-${i}.svg?v=1234`,
      localPath: `assets/svg/icon-${i}.svg`,
      kind: 'svg' as const,
      mimeType: 'image/svg+xml',
      svgText: `<svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="${(i % 7) + 1}"/></svg>`,
      byteSize: 64,
      timestamp: Date.now() + i,
    }));

    // 1.8 MB compiled CSS sheet (>160 KB Prettier threshold) + duplicate CDP copy
    const repeatedRules = Array.from(
      { length: 18000 },
      (_, i) =>
        `.wf-panel-${i}{display:flex;background:url("${origin}/static/media/icon-${i % 20}.svg?v=1234");color:#f1f5f9}`
    ).join('');
    const megaCss = `:root{--wf-brand:#146ef5}${repeatedRules}@keyframes wfSpin{from{transform:rotate(0deg)}to{transform:rotate(360deg)}}`;
    expect(megaCss.length).toBeGreaterThan(1_500_000);

    const stylesheets: CapturedStyleSheet[] = [
      {
        id: 'wf_css_1',
        sessionId,
        href: `${origin}/css/designer.min.css`,
        kind: 'external-link' as const,
        cssText: megaCss,
        ruleCount: 18002,
        keyframes: ['@keyframes wfSpin{from{transform:rotate(0deg)}to{transform:rotate(360deg)}}'],
        customProperties: { '--wf-brand': '#146ef5' },
        fontFaces: [],
        timestamp: Date.now(),
      },
      // Duplicate from CDP CSS.styleSheetAdded — should be deduplicated automatically
      {
        id: 'wf_css_cdp_dup',
        sessionId,
        href: `${origin}/css/designer.min.css`,
        kind: 'cdp-stylesheet' as const,
        cssText: megaCss,
        ruleCount: 18002,
        keyframes: [],
        customProperties: {},
        fontFaces: [],
        timestamp: Date.now() + 5,
      },
    ];

    // 35 large HTML snapshots (>200 KB each) with embedded CSSOM tags
    const largeDomBody = `<div class="designer-canvas">${'<div class="node-row"><span>Hero Heading Wrap</span></div>'.repeat(3800)}</div>`;
    const snapshots = Array.from({ length: 35 }, (_, i) => ({
      id: `wf_snap_${i}`,
      sessionId,
      route: `/?locale=en&panel=${i % 10}`,
      url: `${origin}/?locale=en&panel=${i % 10}`,
      title: 'Webflow Designer',
      trigger: (i === 0 ? 'initial' : 'dom-mutation') as 'initial' | 'dom-mutation',
      html: `<!doctype html><html><head><style data-reconstructed-cssom="true">${megaCss.slice(0, 80000)}</style></head><body>${largeDomBody}</body></html>`,
      scopedCss: '',
      viewport: { width: 1920, height: 1080 },
      timestamp: Date.now() + i * 50,
    }));

    const clickInteraction: UserInteractionEvent = {
      id: 'wf_act_1',
      sessionId,
      kind: 'click',
      selector: '#publish-btn',
      label: 'Publish',
      tagName: 'button',
      route: '/',
      timestamp: Date.now(),
    };

    // 586 network calls across dynamic IDs
    const networkCalls = Array.from({ length: 586 }, (_, i) =>
      buildSimulatedNetworkCall({
        sessionId,
        url: `${origin}/api/sites/65f00112233445566778899a/elements/${1000 + i}`,
        method: i % 5 === 0 ? 'PUT' : 'GET',
        rawHeaders: { Authorization: 'Bearer eyJhbGciOiJIUzI1NiJ9.wf.token' },
        requestBody: i % 5 === 0 ? { label: `Node ${i}`, visible: true } : undefined,
        responseBody: {
          id: `elem_${1000 + i}`,
          site_id: '65f00112233445566778899a',
          label: `Node ${i}`,
          visible: true,
        },
        stackTrace: `Error\n    at r (${origin}/assets/main-bundle.8f29d.js:1:215)`,
        interaction: clickInteraction,
      })
    );

    const stagesSeen: number[] = [];
    const startedAt = Date.now();
    const result = await executeReconstructionPipeline(
      {
        metadata: {
          sessionId,
          tabId: 9,
          appName: 'Webflow Designer: bilals-stellar-site',
          origin,
          initialUrl: `${origin}/?locale=en`,
          startedAt: Date.now() - 30000,
          status: 'processing',
          options: { ...DEFAULT_RECORDING_OPTIONS, mode: 'deep-cdp' },
          counters: {
            jsChunks: 1,
            sourceMaps: 0,
            cssSheets: 2,
            cssRules: 18002,
            keyframes: 1,
            cssVariables: 1,
            assets: 227,
            viewsAndInteractions: 432,
            apiAndWsCalls: 586,
            storageEntries: 15,
          },
          blockedNoiseCount: 12,
        },
        scripts: [
          {
            ...createInitialRecordedBundle(sessionId),
            url: `${origin}/assets/main-bundle.8f29d.js`,
          },
        ],
        stylesheets,
        assets,
        snapshots,
        interactions: [clickInteraction],
        networkCalls,
        storageSchema: createSimulatedStorageSchema(sessionId),
      },
      (upd) => stagesSeen.push(upd.percent)
    );
    const elapsedMs = Date.now() - startedAt;

    // Must complete past 82% -> 85% -> 88% -> 96% -> 100% rapidly without hanging
    expect(stagesSeen).toContain(82);
    expect(stagesSeen).toContain(85);
    expect(stagesSeen).toContain(88);
    expect(stagesSeen).toContain(96);
    expect(stagesSeen).toContain(100);
    expect(elapsedMs).toBeLessThan(8000);

    // Filename strictly sanitized for chrome.downloads.download (no colons or spaces!)
    expect(result.zipFileName).toMatch(/^[a-z0-9-]+-reconstructed\.zip$/);
    expect(result.zipBytes.byteLength).toBeGreaterThan(10000);

    const archiveEntries = unzipSync(result.zipBytes);
    expect(Object.keys(archiveEntries)).toContain('README_FOR_AI_AGENT.md');
    // Duplicate CDP stylesheet was deduplicated to 1 external sheet + variables-and-keyframes.css
    const styleFiles = Object.keys(archiveEntries).filter((k) =>
      k.startsWith('frontend/styles/')
    );
    expect(styleFiles).toHaveLength(2);
  });
});
