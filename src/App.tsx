import { useCallback, useMemo, useRef, useState } from 'react';
import {
  Activity,
  Archive,
  ArrowRight,
  BarChart3,
  Blocks,
  CheckCircle2,
  Code2,
  Copy,
  Cpu,
  Database,
  Download,
  FileCode2,
  FolderTree,
  GitBranch,
  Globe,
  KeyRound,
  Layers,
  Lock,
  Network,
  PackageCheck,
  Play,
  Radio,
  Save,
  ShieldCheck,
  Sparkles,
  Terminal,
  Wand2,
  Workflow,
} from 'lucide-react';
import { runStage2BundleUnpacking } from './pipeline/stage2-unbundler';
import {
  buildSimulatedNetworkCall,
  createCapturedCssomSheet,
  createInitialRecordedBundle,
  createLazyChunkWithAuthenticSourceMap,
  createSampleSvgAsset,
  createSimulatedStorageSchema,
  createSnapshotFromRoute,
  SAMPLE_MINIFIED_WEBPACK_BUNDLE,
} from './sandbox/realisticSaaSFixtures';
import {
  saveAsset,
  saveInteraction,
  saveNetworkCall,
  saveScriptChunk,
  saveSessionMetadata,
  saveSnapshot,
  saveStorageSchema,
  saveStyleSheet,
} from './shared/idb-store';
import {
  EMPTY_COUNTERS,
  type PipelineProgressUpdate,
  type RecordingOptions,
  type RecordingSessionMetadata,
  type UserInteractionEvent,
} from './shared/types';
import SidePanelApp, { type BuildSummaryView } from './sidepanel/SidePanelApp';
import type {
  WorkerRequestMessage,
  WorkerResponseMessage,
} from './worker/pipeline.worker';

type WorkspaceTab = 'sandbox' | 'explorer' | 'ast-lab' | 'extension-install';
type SandboxSubView = 'workflows' | 'projects' | 'analytics';

interface LiveActivityLog {
  id: string;
  time: string;
  category: 'auth' | 'chunk' | 'cssom' | 'api' | 'ws' | 'blocked' | 'snapshot';
  summary: string;
  detail: string;
}

export default function App() {
  const [activeTab, setActiveTab] = useState<WorkspaceTab>('sandbox');
  const [isSaaSLoggedIn, setIsSaaSLoggedIn] = useState(false);
  const [turnstileVerified, setTurnstileVerified] = useState(false);
  const [sandboxView, setSandboxView] = useState<SandboxSubView>('workflows');
  const [workflowTitle, setWorkflowTitle] = useState(
    'Customer Onboarding -> Stripe Webhook -> Slack Alert'
  );
  const [loadedLazyAnalytics, setLoadedLazyAnalytics] = useState(false);

  // Side Panel Runtime Bridge State (streaming into real local IndexedDB + Web Worker)
  const [session, setSession] = useState<RecordingSessionMetadata | null>(null);
  const [progress, setProgress] = useState<PipelineProgressUpdate | null>(null);
  const [lastBuildSummary, setLastBuildSummary] =
    useState<BuildSummaryView | null>(null);
  const [lastZipBlobUrl, setLastZipBlobUrl] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [activityFeed, setActivityFeed] = useState<LiveActivityLog[]>([]);

  // ZIP Explorer State
  const [selectedZipFile, setSelectedZipFile] = useState<string>(
    'README_FOR_AI_AGENT.md'
  );
  const [copiedFile, setCopiedFile] = useState(false);

  // AST Lab State
  const [labInputBundle, setLabInputBundle] = useState<string>(
    SAMPLE_MINIFIED_WEBPACK_BUNDLE
  );
  const [labUnpackedModules, setLabUnpackedModules] = useState<
    Array<{ path: string; bundlerType: string; category: string; code: string }>
  >([]);
  const [labRunning, setLabRunning] = useState(false);

  const sessionRef = useRef<RecordingSessionMetadata | null>(null);
  sessionRef.current = session;

  const pushLog = useCallback(
    (category: LiveActivityLog['category'], summary: string, detail: string) => {
      const now = new Date();
      const time = now.toTimeString().split(' ')[0] || '00:00:00';
      setActivityFeed((prev) => [
        {
          id: `log_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
          time,
          category,
          summary,
          detail,
        },
        ...prev.slice(0, 39),
      ]);
    },
    []
  );

  const triggerBrowserDownload = (blobUrl: string, fileName: string) => {
    const a = document.createElement('a');
    a.href = blobUrl;
    a.download = fileName;
    document.body.appendChild(a);
    a.click();
    a.remove();
  };

  // ---------------------------------------------------------------------------
  // Start Recording (Post-Login Manual Trigger)
  // ---------------------------------------------------------------------------
  const handleStartRecording = useCallback(
    async (options: RecordingOptions) => {
      setErrorMsg(null);
      if (!isSaaSLoggedIn) {
        setErrorMsg(
          'Log into the target SaaS app on the left first (Step 1: Verify Turnstile & Sign In), then click "I\'m Logged In — Start Recording".'
        );
        return;
      }

      const sessionId = `sim_${Date.now()}`;
      const initialMeta: RecordingSessionMetadata = {
        sessionId,
        tabId: 1,
        appName: options.appNameOverride?.trim() || 'pulseflow-studio',
        origin: 'https://app.pulseflow.io',
        initialUrl: `https://app.pulseflow.io/${sandboxView}`,
        startedAt: Date.now(),
        status: 'recording',
        options,
        counters: { ...EMPTY_COUNTERS },
        blockedNoiseCount: options.ignoreThirdPartyNoise ? 4 : 0,
      };

      // Stream initial post-login dashboard state into real IndexedDB!
      const mainBundle = createInitialRecordedBundle(sessionId);
      const cssSheet = createCapturedCssomSheet(sessionId);
      const svgAsset = createSampleSvgAsset(sessionId);
      const storageSchema = createSimulatedStorageSchema(sessionId);
      const initialSnap = createSnapshotFromRoute(
        sessionId,
        `/${sandboxView}`,
        'PulseFlow Workflow Studio',
        'initial',
        `<section class="workflow-canvas"><h2>${workflowTitle}</h2><p>3 connected automation nodes active</p></section>`
      );

      await saveScriptChunk(mainBundle);
      await saveStyleSheet(cssSheet);
      await saveAsset(svgAsset);
      await saveStorageSchema(storageSchema);
      await saveSnapshot(initialSnap);

      initialMeta.counters = {
        jsChunks: 1,
        sourceMaps: 0,
        cssSheets: 1,
        cssRules: cssSheet.ruleCount,
        keyframes: cssSheet.keyframes.length,
        cssVariables: Object.keys(cssSheet.customProperties).length,
        assets: 1,
        viewsAndInteractions: 1,
        apiAndWsCalls: 0,
        storageEntries:
          storageSchema.localStorageKeys.length +
          storageSchema.sessionStorageKeys.length +
          storageSchema.indexedDbDatabases.length,
      };

      await saveSessionMetadata(initialMeta);
      setSession({ ...initialMeta });

      pushLog(
        'chunk',
        'Captured main-bundle.8f29d.js (Webpack 5)',
        'Streamed into IndexedDB object store "scripts"'
      );
      pushLog(
        'cssom',
        'Extracted adoptedStyleSheets CSSOM + @keyframes pfPulseGlow',
        '4 CSS-in-JS rules + 4 CSS variables preserved'
      );
      if (options.ignoreThirdPartyNoise) {
        pushLog(
          'blocked',
          'Filtered 4 third-party telemetry beacons',
          'Blocked sentry.io, app.posthog.com, google-analytics.com, /cdn-cgi/rum'
        );
      }
    },
    [isSaaSLoggedIn, pushLog, sandboxView, workflowTitle]
  );

  // ---------------------------------------------------------------------------
  // Interactive SaaS Actions -> Real IndexedDB Capture + Stack Trace Correlation
  // ---------------------------------------------------------------------------
  const recordSaaSActionWithNetwork = useCallback(
    async (spec: {
      selector: string;
      label: string;
      route: string;
      method: string;
      url: string;
      transport?: 'fetch' | 'xhr' | 'websocket' | 'eventsource';
      rawHeaders: Record<string, string>;
      requestBody?: unknown;
      responseBody?: unknown;
      stackTrace: string;
      wsFrames?: Array<{ direction: 'sent' | 'received'; data: string; timestamp: number }>;
    }) => {
      const active = sessionRef.current;
      if (!active || active.status !== 'recording') {
        pushLog(
          'api',
          `${spec.method} ${new URL(spec.url).pathname} (Not Recording)`,
          'Click "I\'m Logged In — Start Recording" in the Side Panel to capture this interaction!'
        );
        return;
      }

      const interaction: UserInteractionEvent = {
        id: `act_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        sessionId: active.sessionId,
        kind: 'click',
        selector: spec.selector,
        label: spec.label,
        tagName: 'button',
        route: spec.route,
        timestamp: Date.now(),
      };
      await saveInteraction(interaction);

      const netCall = buildSimulatedNetworkCall({
        sessionId: active.sessionId,
        transport: spec.transport,
        url: spec.url,
        method: spec.method,
        rawHeaders: spec.rawHeaders,
        requestBody: spec.requestBody,
        responseBody: spec.responseBody,
        stackTrace: spec.stackTrace,
        interaction,
        wsFrames: spec.wsFrames,
      });
      await saveNetworkCall(netCall);

      const updated: RecordingSessionMetadata = {
        ...active,
        counters: {
          ...active.counters,
          viewsAndInteractions: active.counters.viewsAndInteractions + 1,
          apiAndWsCalls: active.counters.apiAndWsCalls + 1,
        },
      };
      await saveSessionMetadata(updated);
      setSession(updated);

      pushLog(
        spec.transport === 'websocket' ? 'ws' : 'api',
        `${spec.method} ${new URL(spec.url).pathname} <- "${spec.label}"`,
        `Auth redacted (${netCall.detectedAuth.type}) • Stack mapped to ${netCall.parsedFrames[0]?.functionName || 'bundle'}`
      );
    },
    [pushLog]
  );

  const handleSaveWorkflowClick = async () => {
    await recordSaaSActionWithNetwork({
      selector: '#save-workflow-btn',
      label: 'Save Workflow',
      route: '/workflows',
      method: 'POST',
      url: 'https://app.pulseflow.io/api/workflows',
      rawHeaders: {
        'Content-Type': 'application/json',
        Authorization:
          'Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJ1c3JfNDIifQ.secret',
      },
      requestBody: {
        project_id: '550e8400-e29b-41d4-a716-446655440000',
        title: workflowTitle,
        is_active: true,
        trigger_type: 'stripe.invoice.paid',
        step_count: 3,
      },
      responseBody: {
        id: '7c9e6679-7425-40de-944b-e07fc1f90ae7',
        project_id: '550e8400-e29b-41d4-a716-446655440000',
        user_id: 'f47ac10b-58cc-4372-a567-0e02b2c3d479',
        title: workflowTitle,
        is_active: true,
        trigger_type: 'stripe.invoice.paid',
        step_count: 3,
        created_at: '2025-03-10T14:22:00Z',
      },
      // Exact column 165 inside Module 101 of SAMPLE_MINIFIED_WEBPACK_BUNDLE!
      stackTrace: `Error\n    at __webappReconstructorFetch (chrome-extension://id/injected-main.js:12:4)\n    at r (https://app.pulseflow.io/assets/main-bundle.8f29d.js:1:215)\n    at HTMLButtonElement.onClick (https://app.pulseflow.io/assets/main-bundle.8f29d.js:1:985)`,
    });
  };

  const handleLoadProject = async (projectId: string) => {
    await recordSaaSActionWithNetwork({
      selector: `button[data-testid="load-project-${projectId}"]`,
      label: `Inspect Project #${projectId.slice(0, 4)}`,
      route: '/projects',
      method: 'GET',
      url: `https://app.pulseflow.io/api/projects/${projectId}`,
      rawHeaders: {
        Authorization:
          'Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJ1c3JfNDIifQ.secret',
      },
      responseBody: {
        id: projectId,
        user_id: 'f47ac10b-58cc-4372-a567-0e02b2c3d479',
        name:
          projectId.startsWith('550e')
            ? 'Core Revenue Automations'
            : 'Enterprise AI Triage Pipeline',
        plan_tier: 'pro',
        monthly_quota: 50000,
        created_at: '2025-02-18T09:00:00Z',
      },
      stackTrace: `Error\n    at a (https://app.pulseflow.io/assets/main-bundle.8f29d.js:1:480)`,
    });
  };

  const handleExecuteWorkflowRpc = async () => {
    await recordSaaSActionWithNetwork({
      selector: '#execute-ai-rpc-btn',
      label: 'Execute Workflow Dry-Run',
      route: '/workflows',
      method: 'POST',
      url: 'https://app.pulseflow.io/api/workflows/7c9e6679-7425-40de-944b-e07fc1f90ae7/execute',
      rawHeaders: {
        'Content-Type': 'application/json',
        'X-Api-Key': 'pf_live_9988776655443322',
      },
      requestBody: {
        dryRun: true,
        sampleEvent: { customerEmail: 'ops@acme.io', amountCents: 4900 },
      },
      responseBody: {
        executionId: 'exec_90128',
        status: 'succeeded',
        durationMs: 184,
        logs: ['Validated webhook HMAC', 'Dispatched Slack notification'],
      },
      stackTrace: `Error\n    at i (https://app.pulseflow.io/assets/main-bundle.8f29d.js:1:710)`,
    });
  };

  const handleOpenAnalyticsLazyTab = async () => {
    setSandboxView('analytics');
    const active = sessionRef.current;
    if (active && active.status === 'recording' && !loadedLazyAnalytics) {
      setLoadedLazyAnalytics(true);
      const lazyChunk = createLazyChunkWithAuthenticSourceMap(active.sessionId);
      await saveScriptChunk(lazyChunk);

      if (active.options.autoSnapshotOnNavigation) {
        await saveSnapshot(
          createSnapshotFromRoute(
            active.sessionId,
            '/analytics',
            'PulseFlow — Latency Analytics',
            'route-change',
            '<section class="analytics-grid"><h2>P95 Execution Telemetry</h2></section>'
          )
        );
      }

      const nextMeta: RecordingSessionMetadata = {
        ...active,
        counters: {
          ...active.counters,
          jsChunks: active.counters.jsChunks + 1,
          sourceMaps: active.counters.sourceMaps + 1,
          viewsAndInteractions:
            active.counters.viewsAndInteractions +
            (active.options.autoSnapshotOnNavigation ? 1 : 0),
        },
      };
      await saveSessionMetadata(nextMeta);
      setSession(nextMeta);
      sessionRef.current = nextMeta;

      pushLog(
        'chunk',
        'Lazy import() captured: AnalyticsPanel-c81f2a.js + .js.map!',
        'Original TypeScript JSX recovered: src/views/AnalyticsPanel.tsx'
      );
    }

    await recordSaaSActionWithNetwork({
      selector: '#tab-analytics',
      label: 'Open Analytics View',
      route: '/analytics',
      method: 'GET',
      url: 'https://app.pulseflow.io/api/analytics_metrics?project_id=550e8400-e29b-41d4-a716-446655440000',
      rawHeaders: { Accept: 'application/json' },
      responseBody: {
        data: [
          {
            id: 'a11bc220-1111-4222-8333-444455556666',
            project_id: '550e8400-e29b-41d4-a716-446655440000',
            metric_key: 'workflow_execution_p95',
            p95_latency_ms: 142,
            success_rate: 99.8,
            recorded_at: '2025-03-10T14:20:00Z',
          },
        ],
      },
      // Maps via VLQ source map directly to AnalyticsPanel.tsx line 13!
      stackTrace: `Error\n    at loadWorkspaceAnalytics (https://app.pulseflow.io/assets/AnalyticsPanel-c81f2a.js:2:16)`,
    });
  };

  const handleConnectLiveSocket = async () => {
    await recordSaaSActionWithNetwork({
      selector: '#connect-ws-btn',
      label: 'Stream Realtime Runs (WebSocket)',
      route: `/${sandboxView}`,
      transport: 'websocket',
      method: 'WS',
      url: 'wss://app.pulseflow.io/realtime/workflow-runs',
      rawHeaders: {},
      wsFrames: [
        {
          direction: 'sent',
          data: JSON.stringify({ action: 'subscribe', channel: 'runs:live' }),
          timestamp: Date.now(),
        },
        {
          direction: 'received',
          data: JSON.stringify({
            event: 'run.completed',
            workflowId: '7c9e6679-7425-40de-944b-e07fc1f90ae7',
            durationMs: 118,
          }),
          timestamp: Date.now() + 20,
        },
      ],
      stackTrace: `Error\n    at connectStream (https://app.pulseflow.io/assets/main-bundle.8f29d.js:1:215)`,
    });
  };

  const handleManualSnapshot = useCallback(async () => {
    const active = sessionRef.current;
    if (!active || active.status !== 'recording') return;
    const snap = createSnapshotFromRoute(
      active.sessionId,
      `/${sandboxView}`,
      `PulseFlow — ${sandboxView.toUpperCase()} Snapshot`,
      'manual',
      `<div class="snapshot-view" data-view="${sandboxView}"><h3>${workflowTitle}</h3></div>`
    );
    await saveSnapshot(snap);
    const updated: RecordingSessionMetadata = {
      ...active,
      counters: {
        ...active.counters,
        viewsAndInteractions: active.counters.viewsAndInteractions + 1,
      },
    };
    await saveSessionMetadata(updated);
    setSession(updated);
    pushLog(
      'snapshot',
      `Manual DOM + CSSOM Snapshot saved (/${sandboxView})`,
      'Stored clean HTML + runtime adoptedStyleSheets in IndexedDB'
    );
  }, [pushLog, sandboxView, workflowTitle]);

  // ---------------------------------------------------------------------------
  // Stop & Build Clean ZIP (Executes inside Real Web Worker!)
  // ---------------------------------------------------------------------------
  const handleStopAndBuildZip = useCallback(async () => {
    const active = sessionRef.current;
    if (!active) return;
    setErrorMsg(null);

    // Ensure rich demo data if user clicked Start -> Stop immediately without clicking buttons
    if (active.counters.apiAndWsCalls === 0) {
      await handleSaveWorkflowClick();
      await handleLoadProject('550e8400-e29b-41d4-a716-446655440000');
      await handleLoadProject('6ba7b810-9dad-11d1-80b4-00c04fd430c8');
      await handleExecuteWorkflowRpc();
      await handleOpenAnalyticsLazyTab();
    }

    const latestMeta = sessionRef.current!;
    const processingMeta: RecordingSessionMetadata = {
      ...latestMeta,
      status: 'processing',
      stoppedAt: Date.now(),
    };
    await saveSessionMetadata(processingMeta);
    setSession(processingMeta);

    await new Promise<void>((resolve, reject) => {
      const requestId = `studio_${Date.now()}`;
      const worker = new Worker(
        new URL('./worker/pipeline.worker.ts', import.meta.url),
        { type: 'module' }
      );

      worker.addEventListener(
        'message',
        (ev: MessageEvent<WorkerResponseMessage>) => {
          const msg = ev.data;
          if (!msg || msg.requestId !== requestId) return;
          if (msg.type === 'PIPELINE_PROGRESS') {
            setProgress(msg.progress);
          } else if (msg.type === 'PIPELINE_COMPLETE') {
            worker.terminate();
            if (lastZipBlobUrl) URL.revokeObjectURL(lastZipBlobUrl);
            const blob = new Blob([msg.zipBuffer], { type: 'application/zip' });
            const url = URL.createObjectURL(blob);
            setLastZipBlobUrl(url);
            const completedSummary: BuildSummaryView = {
              zipFileName: msg.zipFileName,
              summary: msg.summary,
              textFilesPreview: msg.textFilesPreview,
            };
            setLastBuildSummary(completedSummary);
            setSession((prev) =>
              prev ? { ...prev, status: 'complete' } : null
            );
            setSelectedZipFile('README_FOR_AI_AGENT.md');
            triggerBrowserDownload(url, msg.zipFileName);
            resolve();
          } else if (msg.type === 'PIPELINE_ERROR') {
            worker.terminate();
            setSession((prev) => (prev ? { ...prev, status: 'error' } : null));
            setErrorMsg(msg.error);
            reject(new Error(msg.error));
          }
        }
      );

      worker.addEventListener('error', (err) => {
        worker.terminate();
        setErrorMsg(err.message || 'Worker error');
        reject(err);
      });

      worker.postMessage({
        type: 'BUILD_FROM_IDB',
        requestId,
        sessionId: processingMeta.sessionId,
      } satisfies WorkerRequestMessage);
    });
  }, [lastZipBlobUrl]);

  const handleResetSession = useCallback(async () => {
    setSession(null);
    setProgress(null);
    setLastBuildSummary(null);
    setErrorMsg(null);
    setLoadedLazyAnalytics(false);
  }, []);

  // ---------------------------------------------------------------------------
  // AST Unminifier Lab Runner
  // ---------------------------------------------------------------------------
  const handleRunAstLab = async () => {
    setLabRunning(true);
    try {
      const unpacked = await runStage2BundleUnpacking(
        [
          {
            id: 'lab_1',
            sessionId: 'lab',
            url: 'https://target.app/assets/bundle.min.js',
            inline: false,
            source: labInputBundle,
            discoveredVia: 'initial-dom',
            timestamp: Date.now(),
          },
        ],
        new Set()
      );
      setLabUnpackedModules(
        unpacked.map((m) => ({
          path: m.outputPath,
          bundlerType: m.bundlerType,
          category: m.category,
          code: m.code,
        }))
      );
    } finally {
      setLabRunning(false);
    }
  };

  const zipFileEntries = useMemo(() => {
    const map = lastBuildSummary?.textFilesPreview || {};
    return Object.keys(map).sort((a, b) => {
      if (a === 'README_FOR_AI_AGENT.md') return -1;
      if (b === 'README_FOR_AI_AGENT.md') return 1;
      return a.localeCompare(b);
    });
  }, [lastBuildSummary]);

  const selectedFileContent =
    lastBuildSummary?.textFilesPreview?.[selectedZipFile] ?? '';

  const copySelectedFile = async () => {
    if (!selectedFileContent) return;
    await navigator.clipboard.writeText(selectedFileContent);
    setCopiedFile(true);
    setTimeout(() => setCopiedFile(false), 1400);
  };

  return (
    <div className="flex h-screen w-full overflow-hidden bg-slate-950 text-slate-100">
      {/* LEFT WORKSPACE: Interactive Sandbox, Reconstructed .zip Inspector, AST Lab, MV3 Extension Installer */}
      <div className="flex min-w-0 flex-1 flex-col">
        {/* Top Navigation Bar */}
        <header className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800/90 bg-slate-950/90 px-5 py-3">
          <div className="flex items-center gap-3">
            <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-emerald-500/15 ring-1 ring-emerald-500/35">
              <Layers className="h-4 w-4 text-emerald-400" />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <span className="text-sm font-semibold tracking-tight text-white">
                  WebApp Reconstructor Workbench
                </span>
                <span className="rounded-full border border-emerald-500/30 bg-emerald-500/10 px-2 py-0.5 text-[10px] font-medium text-emerald-300">
                  100% Local MV3 Extension + Live Simulator
                </span>
              </div>
              <p className="text-xs text-slate-400">
                Test the anti-Cloudflare post-login capture flow &amp; Web Worker pipeline live, or load <code className="text-slate-300">dist/</code> unpacked in Chrome.
              </p>
            </div>
          </div>

          <nav className="flex items-center gap-1 rounded-xl border border-slate-800 bg-slate-900/70 p-1">
            <button
              type="button"
              onClick={() => setActiveTab('sandbox')}
              className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition ${
                activeTab === 'sandbox'
                  ? 'bg-slate-800 text-white shadow-sm'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              <Globe className="h-3.5 w-3.5 text-emerald-400" />
              1. Live SaaS Target
            </button>

            <button
              type="button"
              onClick={() => setActiveTab('explorer')}
              className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition ${
                activeTab === 'explorer'
                  ? 'bg-slate-800 text-white shadow-sm'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              <FolderTree className="h-3.5 w-3.5 text-sky-400" />
              2. ZIP Output Explorer
              {zipFileEntries.length > 0 && (
                <span className="rounded bg-emerald-500/20 px-1.5 py-0.2 font-mono text-[10px] text-emerald-300">
                  {zipFileEntries.length}
                </span>
              )}
            </button>

            <button
              type="button"
              onClick={() => setActiveTab('ast-lab')}
              className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition ${
                activeTab === 'ast-lab'
                  ? 'bg-slate-800 text-white shadow-sm'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              <Wand2 className="h-3.5 w-3.5 text-amber-400" />
              3. AST Unminifier Lab
            </button>

            <button
              type="button"
              onClick={() => setActiveTab('extension-install')}
              className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition ${
                activeTab === 'extension-install'
                  ? 'bg-slate-800 text-white shadow-sm'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              <PackageCheck className="h-3.5 w-3.5 text-indigo-400" />
              4. Chrome MV3 dist/
            </button>
          </nav>
        </header>

        {/* TAB 1: INTERACTIVE TARGET WEB APP SANDBOX */}
        {activeTab === 'sandbox' && (
          <div className="flex flex-1 flex-col overflow-y-auto p-5">
            {/* Simulated Browser Address Bar */}
            <div className="mx-auto flex w-full max-w-5xl flex-1 flex-col overflow-hidden rounded-2xl border border-slate-800 bg-slate-900/60 shadow-2xl">
              <div className="flex items-center gap-3 border-b border-slate-800 bg-slate-900 px-4 py-2.5">
                <div className="flex items-center gap-1.5">
                  <span className="h-2.5 w-2.5 rounded-full bg-slate-700" />
                  <span className="h-2.5 w-2.5 rounded-full bg-slate-700" />
                  <span className="h-2.5 w-2.5 rounded-full bg-slate-700" />
                </div>
                <div className="flex flex-1 items-center justify-between rounded-lg border border-slate-800 bg-slate-950 px-3 py-1 font-mono text-xs text-slate-300">
                  <span className="flex items-center gap-2">
                    <Lock className="h-3 w-3 text-emerald-400" />
                    {isSaaSLoggedIn
                      ? `https://app.pulseflow.io/${sandboxView}`
                      : 'https://app.pulseflow.io/login'}
                  </span>
                  <span className="text-[10px] text-slate-500">
                    {session?.status === 'recording'
                      ? 'MAIN + ISOLATED Hooks Active'
                      : 'Zero Injected Scripts (Native Session)'}
                  </span>
                </div>
              </div>

              {/* Login Screen (Demonstrates Zero Cloudflare Interference) */}
              {!isSaaSLoggedIn ? (
                <div className="flex flex-1 flex-col items-center justify-center p-8">
                  <div className="w-full max-w-md rounded-2xl border border-slate-800 bg-slate-950/90 p-6 shadow-xl">
                    <div className="flex items-center gap-2.5">
                      <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-emerald-500/15 text-emerald-400">
                        <Workflow className="h-5 w-5" />
                      </div>
                      <div>
                        <h2 className="text-base font-semibold text-white">
                          Sign in to PulseFlow Cloud
                        </h2>
                        <p className="text-xs text-slate-400">
                          Protected by Cloudflare Turnstile &amp; Enterprise SSO
                        </p>
                      </div>
                    </div>

                    <div className="mt-5 space-y-3">
                      <div>
                        <label className="block text-xs text-slate-400">
                          Work Email
                        </label>
                        <input
                          type="email"
                          readOnly
                          value="architect@acme-corp.io"
                          className="mt-1 w-full rounded-lg border border-slate-800 bg-slate-900 px-3 py-2 text-xs text-slate-200"
                        />
                      </div>

                      {/* Simulated Cloudflare Turnstile Widget */}
                      <div className="flex items-center justify-between rounded-xl border border-slate-800 bg-slate-900/90 p-3">
                        <label className="flex cursor-pointer items-center gap-2.5 text-xs text-slate-200">
                          <input
                            type="checkbox"
                            checked={turnstileVerified}
                            onChange={(e) => setTurnstileVerified(e.target.checked)}
                            className="h-4 w-4 rounded border-slate-700 accent-emerald-500"
                          />
                          <span>
                            {turnstileVerified
                              ? 'Turnstile Verified (Native Browser Integrity Passed)'
                              : 'Verify you are human (Cloudflare Turnstile)'}
                          </span>
                        </label>
                        <ShieldCheck
                          className={`h-4 w-4 ${
                            turnstileVerified ? 'text-emerald-400' : 'text-slate-600'
                          }`}
                        />
                      </div>

                      <button
                        type="button"
                        onClick={() => {
                          setTurnstileVerified(true);
                          setIsSaaSLoggedIn(true);
                          pushLog(
                            'auth',
                            'Authenticated into PulseFlow Dashboard natively',
                            'Zero extension scripts or CDP banners interfered with Turnstile/OAuth'
                          );
                        }}
                        className="mt-2 flex w-full items-center justify-center gap-2 rounded-xl bg-white px-4 py-2.5 text-xs font-semibold text-slate-950 transition hover:bg-slate-200"
                      >
                        <KeyRound className="h-3.5 w-3.5" />
                        Complete SSO Login &amp; Enter Dashboard
                        <ArrowRight className="h-3.5 w-3.5" />
                      </button>
                    </div>

                    <p className="mt-4 rounded-lg border border-emerald-500/20 bg-emerald-950/20 px-3 py-2 text-[11px] leading-relaxed text-emerald-300/90">
                      Notice the Side Panel on the right is in <strong>Passive State</strong>: zero content scripts, zero <code className="font-mono">chrome.debugger</code> banners, and zero monkey-patched globals during login.
                    </p>
                  </div>
                </div>
              ) : (
                /* Logged-In Complex SaaS Dashboard */
                <div className="flex flex-1 flex-col">
                  {/* SaaS Top Sub-nav */}
                  <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800/80 bg-slate-950/60 px-5 py-3">
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => setSandboxView('workflows')}
                        className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium ${
                          sandboxView === 'workflows'
                            ? 'bg-emerald-500/15 text-emerald-300 ring-1 ring-emerald-500/30'
                            : 'text-slate-400 hover:text-slate-200'
                        }`}
                      >
                        <Workflow className="h-3.5 w-3.5" />
                        Workflow Builder
                      </button>
                      <button
                        type="button"
                        onClick={() => setSandboxView('projects')}
                        className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium ${
                          sandboxView === 'projects'
                            ? 'bg-emerald-500/15 text-emerald-300 ring-1 ring-emerald-500/30'
                            : 'text-slate-400 hover:text-slate-200'
                        }`}
                      >
                        <Blocks className="h-3.5 w-3.5" />
                        Projects (/api/projects/:id)
                      </button>
                      <button
                        id="tab-analytics"
                        type="button"
                        onClick={handleOpenAnalyticsLazyTab}
                        className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium ${
                          sandboxView === 'analytics'
                            ? 'bg-emerald-500/15 text-emerald-300 ring-1 ring-emerald-500/30'
                            : 'text-slate-400 hover:text-slate-200'
                        }`}
                      >
                        <BarChart3 className="h-3.5 w-3.5" />
                        Analytics (Lazy Chunk + .map)
                      </button>
                    </div>

                    <div className="flex items-center gap-2">
                      <button
                        id="connect-ws-btn"
                        type="button"
                        onClick={handleConnectLiveSocket}
                        className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800/80 px-2.5 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-800"
                      >
                        <Radio className="h-3.5 w-3.5 text-sky-400" />
                        Stream WebSocket
                      </button>
                      <button
                        type="button"
                        onClick={() => setIsSaaSLoggedIn(false)}
                        className="text-xs text-slate-500 hover:text-slate-300"
                      >
                        Sign out
                      </button>
                    </div>
                  </div>

                  {/* Callout Banner if Not Yet Recording */}
                  {session?.status !== 'recording' && session?.status !== 'complete' && (
                    <div className="mx-5 mt-4 flex items-center justify-between rounded-xl border border-emerald-500/30 bg-emerald-950/25 px-4 py-2.5 text-xs">
                      <span className="text-emerald-200">
                        <strong>Step 2:</strong> You are now logged in! Click{' '}
                        <strong>&ldquo;I&apos;m Logged In — Start Recording&rdquo;</strong>{' '}
                        in the Chrome Side Panel on the right, then click the dashboard actions below.
                      </span>
                    </div>
                  )}

                  {/* Interactive SaaS View Content */}
                  <div className="grid flex-1 grid-cols-1 gap-4 p-5 lg:grid-cols-5">
                    <div className="space-y-4 lg:col-span-3">
                      {sandboxView === 'workflows' && (
                        <div className="rounded-xl border border-slate-800 bg-slate-950/80 p-4">
                          <div className="flex items-center justify-between">
                            <span className="text-xs font-semibold uppercase tracking-wider text-slate-400">
                              Automation DAG Editor
                            </span>
                            <span className="rounded bg-emerald-500/15 px-2 py-0.5 font-mono text-[10px] text-emerald-300">
                              Bearer JWT + API Key
                            </span>
                          </div>

                          <div className="mt-3">
                            <label className="text-xs text-slate-400">
                              Workflow Name
                            </label>
                            <input
                              type="text"
                              value={workflowTitle}
                              onChange={(e) => setWorkflowTitle(e.target.value)}
                              className="mt-1 w-full rounded-lg border border-slate-800 bg-slate-900 px-3 py-2 text-xs text-white focus:border-emerald-500 focus:outline-none"
                            />
                          </div>

                          <div className="mt-4 grid grid-cols-3 gap-2 text-xs">
                            {[
                              '1. Stripe Invoice Paid',
                              '2. Enrich Clearbit CRM',
                              '3. Post to #rev-ops',
                            ].map((step) => (
                              <div
                                key={step}
                                className="rounded-lg border border-slate-800 bg-slate-900/80 p-2.5 text-slate-200"
                              >
                                {step}
                              </div>
                            ))}
                          </div>

                          <div className="mt-4 flex flex-wrap gap-2.5">
                            <button
                              id="save-workflow-btn"
                              type="button"
                              onClick={handleSaveWorkflowClick}
                              className="inline-flex items-center gap-2 rounded-xl bg-emerald-500 px-3.5 py-2 text-xs font-semibold text-slate-950 hover:bg-emerald-400"
                            >
                              <Save className="h-3.5 w-3.5" />
                              Save Workflow (POST /api/workflows)
                            </button>

                            <button
                              id="execute-ai-rpc-btn"
                              type="button"
                              onClick={handleExecuteWorkflowRpc}
                              className="inline-flex items-center gap-2 rounded-xl border border-indigo-500/40 bg-indigo-500/15 px-3.5 py-2 text-xs font-semibold text-indigo-200 hover:bg-indigo-500/25"
                            >
                              <Play className="h-3.5 w-3.5" />
                              Execute Dry-Run RPC (Edge Function)
                            </button>
                          </div>
                        </div>
                      )}

                      {sandboxView === 'projects' && (
                        <div className="space-y-3 rounded-xl border border-slate-800 bg-slate-950/80 p-4">
                          <div className="text-xs font-semibold text-white">
                            Workspace Projects (Tests Endpoint Deduplication:{' '}
                            <code className="text-emerald-300">/api/projects/:id</code>)
                          </div>
                          <p className="text-xs text-slate-400">
                            Click both projects below—Stage 4 automatically normalizes UUID parameters into a single <code className="text-slate-200">/api/projects/:id</code> OpenAPI path and <code className="text-slate-200">public.projects</code> Postgres table!
                          </p>
                          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                            <button
                              type="button"
                              onClick={() =>
                                handleLoadProject(
                                  '550e8400-e29b-41d4-a716-446655440000'
                                )
                              }
                              className="rounded-xl border border-slate-800 bg-slate-900 p-3 text-left hover:border-emerald-500/50"
                            >
                              <div className="text-xs font-semibold text-white">
                                Core Revenue Automations
                              </div>
                              <div className="mt-1 font-mono text-[10px] text-slate-400">
                                GET /api/projects/550e8400...
                              </div>
                            </button>
                            <button
                              type="button"
                              onClick={() =>
                                handleLoadProject(
                                  '6ba7b810-9dad-11d1-80b4-00c04fd430c8'
                                )
                              }
                              className="rounded-xl border border-slate-800 bg-slate-900 p-3 text-left hover:border-emerald-500/50"
                            >
                              <div className="text-xs font-semibold text-white">
                                Enterprise AI Triage Pipeline
                              </div>
                              <div className="mt-1 font-mono text-[10px] text-slate-400">
                                GET /api/projects/6ba7b810...
                              </div>
                            </button>
                          </div>
                        </div>
                      )}

                      {sandboxView === 'analytics' && (
                        <div className="space-y-3 rounded-xl border border-slate-800 bg-slate-950/80 p-4">
                          <div className="flex items-center justify-between">
                            <span className="text-xs font-semibold text-white">
                              Lazy-Loaded Analytics Chunk + Source Map Recovery
                            </span>
                            <span className="rounded bg-sky-500/20 px-2 py-0.5 font-mono text-[10px] text-sky-300">
                              AnalyticsPanel-c81f2a.js.map
                            </span>
                          </div>
                          <p className="text-xs text-slate-400">
                            Opening this tab dynamically loaded <code className="text-slate-200">AnalyticsPanel-c81f2a.js</code> with an attached VLQ source map. Stage 1 recovers the exact original <code className="text-emerald-300">frontend/src/original/src/views/AnalyticsPanel.tsx</code> and injects <code className="text-amber-300">[SUPABASE_INTEGRATION_POINT]</code> right above line 13!
                          </p>
                        </div>
                      )}
                    </div>

                    {/* Live Capture Event Stream */}
                    <div className="flex flex-col rounded-xl border border-slate-800 bg-slate-950/90 p-3.5 lg:col-span-2">
                      <div className="flex items-center justify-between border-b border-slate-800 pb-2">
                        <span className="flex items-center gap-1.5 text-xs font-semibold text-slate-200">
                          <Activity className="h-3.5 w-3.5 text-emerald-400" />
                          Live Capture Telemetry
                        </span>
                        <span className="font-mono text-[10px] text-slate-500">
                          {activityFeed.length} events
                        </span>
                      </div>
                      <div className="mt-2 max-h-64 flex-1 space-y-2 overflow-y-auto pr-1">
                        {activityFeed.length === 0 ? (
                          <p className="py-6 text-center text-xs text-slate-500">
                            Interact with the app while recording to watch stack-traced API calls &amp; chunks stream into IndexedDB.
                          </p>
                        ) : (
                          activityFeed.map((item) => (
                            <div
                              key={item.id}
                              className="rounded-lg border border-slate-800/80 bg-slate-900/60 p-2 text-[11px]"
                            >
                              <div className="flex items-center justify-between">
                                <span className="font-semibold text-slate-200">
                                  {item.summary}
                                </span>
                                <span className="font-mono text-[10px] text-slate-500">
                                  {item.time}
                                </span>
                              </div>
                              <div className="mt-0.5 text-[10px] text-slate-400">
                                {item.detail}
                              </div>
                            </div>
                          ))
                        )}
                      </div>
                    </div>
                  </div>
                </div>
              )}
            </div>
          </div>
        )}

        {/* TAB 2: RECONSTRUCTED .ZIP ARCHIVE & CODE EXPLORER */}
        {activeTab === 'explorer' && (
          <div className="flex min-h-0 flex-1 overflow-hidden">
            {zipFileEntries.length === 0 ? (
              <div className="flex flex-1 flex-col items-center justify-center p-8 text-center">
                <Archive className="h-10 w-10 text-slate-600" />
                <h3 className="mt-3 text-sm font-semibold text-white">
                  No Reconstructed .zip Built Yet
                </h3>
                <p className="mt-1 max-w-md text-xs text-slate-400">
                  Log into the Live SaaS Target tab, click &ldquo;I&apos;m Logged In — Start Recording&rdquo; in the Side Panel, trigger a few actions, and click &ldquo;Stop &amp; Build Clean ZIP&rdquo; to inspect every generated file here.
                </p>
              </div>
            ) : (
              <>
                <aside className="w-80 shrink-0 overflow-y-auto border-r border-slate-800 bg-slate-950 p-3">
                  <div className="mb-2 flex items-center justify-between px-1">
                    <span className="font-mono text-xs font-semibold text-emerald-300">
                      {lastBuildSummary?.zipFileName}
                    </span>
                    <span className="font-mono text-[10px] text-slate-500">
                      {zipFileEntries.length} files
                    </span>
                  </div>
                  <div className="space-y-0.5">
                    {zipFileEntries.map((path) => (
                      <button
                        key={path}
                        type="button"
                        onClick={() => setSelectedZipFile(path)}
                        className={`flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left font-mono text-[11px] transition ${
                          selectedZipFile === path
                            ? 'bg-emerald-500/15 text-emerald-300 ring-1 ring-emerald-500/30'
                            : 'text-slate-400 hover:bg-slate-900 hover:text-slate-200'
                        }`}
                      >
                        <FileCode2 className="h-3.5 w-3.5 shrink-0 text-slate-500" />
                        <span className="truncate">{path}</span>
                      </button>
                    ))}
                  </div>
                </aside>

                <main className="flex min-w-0 flex-1 flex-col bg-slate-900/40">
                  <div className="flex items-center justify-between border-b border-slate-800 bg-slate-950/80 px-4 py-2.5">
                    <span className="font-mono text-xs font-medium text-slate-200">
                      {selectedZipFile}
                    </span>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={copySelectedFile}
                        className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1 text-xs text-slate-200 hover:bg-slate-800"
                      >
                        <Copy className="h-3 w-3" />
                        {copiedFile ? 'Copied' : 'Copy File'}
                      </button>
                      {lastZipBlobUrl && lastBuildSummary && (
                        <button
                          type="button"
                          onClick={() =>
                            triggerBrowserDownload(
                              lastZipBlobUrl,
                              lastBuildSummary.zipFileName
                            )
                          }
                          className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-500 px-2.5 py-1 text-xs font-semibold text-slate-950 hover:bg-emerald-400"
                        >
                          <Download className="h-3 w-3" />
                          Download .zip
                        </button>
                      )}
                    </div>
                  </div>
                  <pre className="flex-1 overflow-auto p-4 font-mono text-xs leading-relaxed text-slate-200">
                    <code>{selectedFileContent}</code>
                  </pre>
                </main>
              </>
            )}
          </div>
        )}

        {/* TAB 3: LIVE AST UNMINIFIER & WEBPACK/VITE UNPACKER LAB */}
        {activeTab === 'ast-lab' && (
          <div className="grid min-h-0 flex-1 grid-cols-1 gap-4 overflow-y-auto p-5 lg:grid-cols-2">
            <div className="flex flex-col rounded-2xl border border-slate-800 bg-slate-900/60 p-4">
              <div className="flex items-center justify-between">
                <div>
                  <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-300">
                    Minified Webpack / Vite / Parcel Input Bundle
                  </h3>
                  <p className="text-[11px] text-slate-400">
                    Paste any minified JS bundle to test Stage 2 module splitting, AST transforms (<code className="text-slate-300">void 0</code>, <code className="text-slate-300">!0</code>, comma sequences, ternaries) &amp; Prettier formatting.
                  </p>
                </div>
                <button
                  type="button"
                  disabled={labRunning}
                  onClick={handleRunAstLab}
                  className="inline-flex shrink-0 items-center gap-1.5 rounded-xl bg-amber-400 px-3.5 py-2 text-xs font-semibold text-slate-950 hover:bg-amber-300 disabled:opacity-50"
                >
                  <Sparkles className="h-3.5 w-3.5" />
                  {labRunning ? 'Unpacking...' : 'Unpack & Unminify AST'}
                </button>
              </div>
              <textarea
                value={labInputBundle}
                onChange={(e) => setLabInputBundle(e.target.value)}
                spellCheck={false}
                className="mt-3 min-h-[360px] flex-1 rounded-xl border border-slate-800 bg-slate-950 p-3 font-mono text-xs leading-relaxed text-slate-200 focus:border-amber-400 focus:outline-none"
              />
            </div>

            <div className="flex flex-col rounded-2xl border border-slate-800 bg-slate-900/60 p-4">
              <div className="flex items-center justify-between">
                <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-300">
                  Extracted Clean ES Modules ({labUnpackedModules.length})
                </h3>
                <span className="font-mono text-[10px] text-emerald-400">
                  Acorn + ESTree + Astring + Prettier
                </span>
              </div>

              <div className="mt-3 flex-1 space-y-3 overflow-y-auto">
                {labUnpackedModules.length === 0 ? (
                  <div className="flex h-full flex-col items-center justify-center rounded-xl border border-dashed border-slate-800 p-8 text-center">
                    <Code2 className="h-8 w-8 text-slate-600" />
                    <p className="mt-2 text-xs text-slate-400">
                      Click <strong>&ldquo;Unpack &amp; Unminify AST&rdquo;</strong> to split the Webpack 5 chunk into individual formatted ES modules.
                    </p>
                  </div>
                ) : (
                  labUnpackedModules.map((mod) => (
                    <div
                      key={mod.path}
                      className="overflow-hidden rounded-xl border border-slate-800 bg-slate-950"
                    >
                      <div className="flex items-center justify-between border-b border-slate-800 bg-slate-900/80 px-3 py-1.5 font-mono text-[11px]">
                        <span className="text-emerald-300">{mod.path}</span>
                        <span className="rounded bg-slate-800 px-1.5 py-0.5 text-[10px] text-slate-400">
                          {mod.bundlerType} &bull; {mod.category}
                        </span>
                      </div>
                      <pre className="overflow-x-auto p-3 font-mono text-xs leading-relaxed text-slate-200">
                        <code>{mod.code}</code>
                      </pre>
                    </div>
                  ))
                )}
              </div>
            </div>
          </div>
        )}

        {/* TAB 4: CHROME EXTENSION MV3 DIST/ ARCHITECTURE & INSTALLER */}
        {activeTab === 'extension-install' && (
          <div className="flex-1 overflow-y-auto p-6">
            <div className="mx-auto max-w-4xl space-y-6">
              <div className="flex flex-wrap items-center justify-between gap-4 rounded-2xl border border-emerald-500/30 bg-emerald-950/20 p-5">
                <div>
                  <h2 className="text-base font-semibold text-white">
                    Ready-to-Load Manifest V3 Chrome Extension (<code className="text-emerald-300">dist/</code>)
                  </h2>
                  <p className="mt-1 text-xs text-slate-300">
                    Running <code className="font-mono text-emerald-300">npm run build</code> compiles all MV3 extension entries (<code className="font-mono">manifest.json</code>, <code className="font-mono">background.js</code>, <code className="font-mono">sidepanel.html</code>, <code className="font-mono">offscreen.html</code>, <code className="font-mono">injected-main.js</code>, <code className="font-mono">injected-isolated.js</code>, icons, and Web Worker chunks) directly into <code className="font-mono text-emerald-300">dist/</code>.
                  </p>
                </div>
                <a
                  href="/webapp-reconstructor-mv3-dist.zip"
                  download="webapp-reconstructor-mv3-dist.zip"
                  className="inline-flex items-center gap-2 rounded-xl bg-emerald-500 px-4 py-2.5 text-xs font-semibold text-slate-950 shadow-lg shadow-emerald-500/20 hover:bg-emerald-400"
                >
                  <Download className="h-4 w-4" />
                  Download Unpacked Extension (.zip)
                </a>
              </div>

              <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
                <div className="rounded-xl border border-slate-800 bg-slate-900/60 p-4">
                  <div className="flex items-center gap-2 text-xs font-semibold text-white">
                    <ShieldCheck className="h-4 w-4 text-emerald-400" />
                    Zero Pre-Login Injection
                  </div>
                  <p className="mt-1.5 text-xs leading-relaxed text-slate-400">
                    <code className="text-slate-200">manifest.json</code> declares zero <code className="text-slate-200">content_scripts</code>. Turnstile, WAFs, OAuth popups, and password managers execute in an untouched browser context.
                  </p>
                </div>
                <div className="rounded-xl border border-slate-800 bg-slate-900/60 p-4">
                  <div className="flex items-center gap-2 text-xs font-semibold text-white">
                    <Database className="h-4 w-4 text-sky-400" />
                    256 KB Chunked IndexedDB
                  </div>
                  <p className="mt-1.5 text-xs leading-relaxed text-slate-400">
                    Multi-megabyte JS bundles, source maps, and response payloads are sliced into 256 KB segments in <code className="text-slate-200">IndexedDB</code>, bypassing 5–10 MB <code className="text-slate-200">chrome.storage</code> quotas.
                  </p>
                </div>
                <div className="rounded-xl border border-slate-800 bg-slate-900/60 p-4">
                  <div className="flex items-center gap-2 text-xs font-semibold text-white">
                    <Cpu className="h-4 w-4 text-amber-400" />
                    MV3 Offscreen + Web Worker
                  </div>
                  <p className="mt-1.5 text-xs leading-relaxed text-slate-400">
                    <code className="text-slate-200">offscreen.html</code> hosts the AST &amp; Prettier Worker with strict CSP (<code className="text-slate-200">no eval / no new Function</code>) and zero 30s SW idle kills.
                  </p>
                </div>
              </div>

              <div className="rounded-xl border border-slate-800 bg-slate-900/60 p-5">
                <h3 className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-slate-300">
                  <Terminal className="h-4 w-4 text-emerald-400" />
                  How to Load in Google Chrome
                </h3>
                <ol className="mt-3 list-decimal space-y-2 pl-5 text-xs leading-relaxed text-slate-300">
                  <li>
                    Run <code className="rounded bg-slate-950 px-1.5 py-0.5 font-mono text-emerald-300">npm run build</code> locally (or unzip <code className="rounded bg-slate-950 px-1.5 py-0.5 font-mono text-emerald-300">webapp-reconstructor-mv3-dist.zip</code>).
                  </li>
                  <li>
                    Open <code className="rounded bg-slate-950 px-1.5 py-0.5 font-mono text-sky-300">chrome://extensions</code> and enable <strong>Developer mode</strong> in the top-right corner.
                  </li>
                  <li>
                    Click <strong>Load unpacked</strong> and select the <code className="rounded bg-slate-950 px-1.5 py-0.5 font-mono text-emerald-300">dist/</code> directory.
                  </li>
                  <li>
                    Click the <strong>WebApp Reconstructor</strong> toolbar icon to open the native Chrome Side Panel, log into your target SaaS app normally, and click <strong>&ldquo;I&apos;m Logged In — Start Recording&rdquo;</strong>.
                  </li>
                </ol>
              </div>
            </div>
          </div>
        )}
      </div>

      {/* RIGHT DOCKED FRAME: Exact Chrome Extension Side Panel UI */}
      <aside className="flex w-[360px] shrink-0 flex-col border-l border-slate-800 bg-slate-950 xl:w-[390px]">
        <div className="flex items-center justify-between border-b border-slate-800/80 bg-slate-900/90 px-3.5 py-1.5 text-[10px] font-medium uppercase tracking-wider text-slate-400">
          <span className="flex items-center gap-1.5">
            <GitBranch className="h-3 w-3 text-emerald-400" />
            Chrome Side Panel (chrome.sidePanel)
          </span>
          <span className="font-mono text-slate-500">380px Dock</span>
        </div>
        <div className="min-h-0 flex-1">
          <SidePanelApp
            bridge={{
              isSimulated: true,
              session,
              progress,
              lastBuildSummary,
              error: errorMsg,
              onStartRecording: handleStartRecording,
              onSnapshotCurrentView: handleManualSnapshot,
              onStopAndBuildZip: handleStopAndBuildZip,
              onResetSession: handleResetSession,
              onInspectFiles: () => setActiveTab('explorer'),
              onRedownloadLastZip:
                lastZipBlobUrl && lastBuildSummary
                  ? () =>
                      triggerBrowserDownload(
                        lastZipBlobUrl,
                        lastBuildSummary.zipFileName
                      )
                  : undefined,
            }}
          />
        </div>
      </aside>
    </div>
  );
}
