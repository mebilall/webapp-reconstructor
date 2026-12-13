import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  Archive,
  Camera,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Code2,
  Cpu,
  Database,
  Download,
  EyeOff,
  FileCode2,
  Filter,
  Globe,
  Layers,
  Lock,
  Network,
  Play,
  Plus,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  Square,
  X,
} from 'lucide-react';
import { BUILTIN_TELEMETRY_CATEGORIES } from '../shared/domain-filter';
import {
  DEFAULT_RECORDING_OPTIONS,
  EMPTY_COUNTERS,
  type CaptureMode,
  type PipelineProgressUpdate,
  type RecordingOptions,
  type RecordingSessionMetadata,
} from '../shared/types';
import type {
  WorkerRequestMessage,
  WorkerResponseMessage,
} from '../worker/pipeline.worker';

export interface BuildSummaryView {
  zipFileName: string;
  summary: {
    fileCount?: number;
    zipByteSize?: number;
    recoveredOriginalFiles?: number;
    unpackedModules?: number;
    integrationPointsCount?: number;
    normalizedEndpointsCount?: number;
    inferredTablesCount?: number;
    edgeFunctionsCount?: number;
  };
  textFilesPreview?: Record<string, string>;
}

export interface SidePanelRuntimeBridge {
  isSimulated?: boolean;
  session: RecordingSessionMetadata | null;
  progress: PipelineProgressUpdate | null;
  lastBuildSummary: BuildSummaryView | null;
  error: string | null;
  onStartRecording: (options: RecordingOptions) => Promise<void>;
  onSnapshotCurrentView: () => Promise<void>;
  onStopAndBuildZip: () => Promise<void>;
  onResetSession: () => Promise<void>;
  onRedownloadLastZip?: () => void;
  onInspectFiles?: () => void;
}

interface SidePanelAppProps {
  bridge?: SidePanelRuntimeBridge;
}

function formatElapsed(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const mins = String(Math.floor(totalSec / 60)).padStart(2, '0');
  const secs = String(totalSec % 60).padStart(2, '0');
  return `${mins}:${secs}`;
}

function formatBytes(bytes = 0): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function triggerAnchorFallbackDownload(blobUrl: string, fileName: string) {
  const a = document.createElement('a');
  a.href = blobUrl;
  a.download = fileName;
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  window.setTimeout(() => a.remove(), 500);
}

async function triggerReliableExtensionDownload(
  blobUrl: string,
  fileName: string,
  saveAs = false
): Promise<void> {
  if (typeof chrome !== 'undefined' && chrome.downloads?.download) {
    try {
      const downloadId = await chrome.downloads.download({
        url: blobUrl,
        filename: fileName,
        saveAs,
        conflictAction: 'uniquify',
      });
      if (typeof downloadId === 'number' && downloadId >= 0) {
        return;
      }
    } catch {
      // Fall back to direct anchor download inside sidepanel.html
    }
  }
  triggerAnchorFallbackDownload(blobUrl, fileName);
}

export default function SidePanelApp({ bridge }: SidePanelAppProps) {
  const isExtensionRuntime =
    !bridge &&
    typeof chrome !== 'undefined' &&
    Boolean(chrome.runtime?.id && chrome.runtime?.sendMessage);

  const [options, setOptions] = useState<RecordingOptions>(
    DEFAULT_RECORDING_OPTIONS
  );
  const [customDomainDraft, setCustomDomainDraft] = useState('');
  const [showFiltersPanel, setShowFiltersPanel] = useState(false);
  const [extSession, setExtSession] = useState<RecordingSessionMetadata | null>(
    null
  );
  const [extProgress, setExtProgress] = useState<PipelineProgressUpdate | null>(
    null
  );
  const [extBuildSummary, setExtBuildSummary] =
    useState<BuildSummaryView | null>(null);
  const [extZipBlobUrl, setExtZipBlobUrl] = useState<string | null>(null);
  const [extError, setExtError] = useState<string | null>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [snapshotFlash, setSnapshotFlash] = useState(false);
  const [nowTick, setNowTick] = useState(() => Date.now());
  const isLocalWorkerRunningRef = useRef(false);
  const blobUrlRef = useRef<string | null>(null);
  blobUrlRef.current = extZipBlobUrl;

  const session = bridge ? bridge.session : extSession;
  const progress = bridge ? bridge.progress : extProgress;
  const lastBuildSummary = bridge ? bridge.lastBuildSummary : extBuildSummary;
  const activeError = bridge ? bridge.error : extError;
  const status = session?.status ?? 'passive';
  const counters = session?.counters ?? EMPTY_COUNTERS;

  // Cleanup created Blob URL only on unmount
  useEffect(() => {
    return () => {
      if (blobUrlRef.current) {
        URL.revokeObjectURL(blobUrlRef.current);
      }
    };
  }, []);

  // Maintain MV3 Service Worker keepalive port while Side Panel is open
  useEffect(() => {
    if (!isExtensionRuntime || !chrome.runtime?.connect) return;
    let port: chrome.runtime.Port | null = null;
    let pingTimer = 0;
    let disposed = false;

    const connectKeepalive = () => {
      if (disposed) return;
      try {
        port = chrome.runtime.connect({ name: 'webapp-reconstructor-keepalive' });
        port.onDisconnect.addListener(() => {
          port = null;
          if (!disposed) {
            window.setTimeout(connectKeepalive, 1000);
          }
        });
      } catch {
        port = null;
      }
    };

    connectKeepalive();
    pingTimer = window.setInterval(() => {
      try {
        port?.postMessage({ type: 'PING' });
      } catch {
        connectKeepalive();
      }
    }, 20000);

    return () => {
      disposed = true;
      if (pingTimer) window.clearInterval(pingTimer);
      try {
        port?.disconnect();
      } catch {}
    };
  }, [isExtensionRuntime]);

  // Sync state with MV3 Service Worker when running inside Chrome Side Panel
  useEffect(() => {
    if (!isExtensionRuntime) return;

    chrome.runtime
      .sendMessage({
        target: 'webapp-reconstructor-bg',
        command: 'GET_STATE',
      })
      .then((res) => {
        if (res?.ok) {
          setExtSession(res.session ?? null);
          setExtProgress(res.progress ?? null);
          setExtBuildSummary(res.lastBuildSummary ?? null);
        }
      })
      .catch(() => {});

    const listener = (msg: {
      source?: string;
      type?: string;
      session?: RecordingSessionMetadata | null;
      progress?: PipelineProgressUpdate | null;
      lastBuildSummary?: BuildSummaryView | null;
    }) => {
      if (
        msg?.source === 'webapp-reconstructor-bg' &&
        msg.type === 'SESSION_STATE_UPDATE'
      ) {
        setExtSession(msg.session ?? null);
        if (!isLocalWorkerRunningRef.current && msg.progress !== undefined) {
          setExtProgress(msg.progress ?? null);
        }
        if (msg.lastBuildSummary !== undefined && msg.lastBuildSummary !== null) {
          setExtBuildSummary(msg.lastBuildSummary);
        }
      }
    };

    chrome.runtime.onMessage.addListener(listener);
    return () => chrome.runtime.onMessage.removeListener(listener);
  }, [isExtensionRuntime]);

  useEffect(() => {
    if (status !== 'recording') return;
    const timer = window.setInterval(() => setNowTick(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [status]);

  const handleStartRecording = useCallback(async () => {
    setExtError(null);
    setBusyAction('starting');
    try {
      if (bridge) {
        await bridge.onStartRecording(options);
      } else if (isExtensionRuntime) {
        if (extZipBlobUrl) {
          URL.revokeObjectURL(extZipBlobUrl);
          setExtZipBlobUrl(null);
        }
        setExtBuildSummary(null);
        setExtProgress(null);
        const res = await chrome.runtime.sendMessage({
          target: 'webapp-reconstructor-bg',
          command: 'START_RECORDING',
          options,
        });
        if (!res?.ok) {
          setExtError(res?.error || 'Unable to start recording on active tab');
        } else if (res.session) {
          setExtSession(res.session);
        }
      }
    } catch (err) {
      setExtError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  }, [bridge, extZipBlobUrl, isExtensionRuntime, options]);

  const handleSnapshotView = useCallback(async () => {
    setExtError(null);
    try {
      if (bridge) {
        await bridge.onSnapshotCurrentView();
      } else if (isExtensionRuntime) {
        const res = await chrome.runtime.sendMessage({
          target: 'webapp-reconstructor-bg',
          command: 'SNAPSHOT_CURRENT_VIEW',
        });
        if (!res?.ok) {
          setExtError(res?.error || 'Snapshot failed');
          return;
        }
      }
      setSnapshotFlash(true);
      window.setTimeout(() => setSnapshotFlash(false), 1200);
    } catch (err) {
      setExtError(err instanceof Error ? err.message : String(err));
    }
  }, [bridge, isExtensionRuntime]);

  const runExtensionWorkerPipeline = useCallback(
    async (targetSessionId: string) => {
      isLocalWorkerRunningRef.current = true;
      setExtError(null);
      setExtSession((prev) =>
        prev ? { ...prev, status: 'processing' } : prev
      );
      setExtProgress({
        sessionId: targetSessionId,
        percent: 4,
        stage: 'loading-db',
        message: 'Streaming recorded chunks & payloads from local IndexedDB...',
      });

      await new Promise<void>((resolve, reject) => {
        const requestId = `sp_job_${Date.now()}`;
        const worker = new Worker(
          new URL('../worker/pipeline.worker.ts', import.meta.url),
          { type: 'module' }
        );

        worker.addEventListener(
          'message',
          async (ev: MessageEvent<WorkerResponseMessage>) => {
            const data = ev.data;
            if (!data || data.requestId !== requestId) return;

            if (data.type === 'PIPELINE_PROGRESS') {
              setExtProgress(data.progress);
            } else if (data.type === 'PIPELINE_COMPLETE') {
              worker.terminate();
              isLocalWorkerRunningRef.current = false;

              if (blobUrlRef.current) {
                URL.revokeObjectURL(blobUrlRef.current);
              }
              const blob = new Blob([data.zipBuffer], {
                type: 'application/zip',
              });
              const newBlobUrl = URL.createObjectURL(blob);
              setExtZipBlobUrl(newBlobUrl);

              const summaryView: BuildSummaryView = {
                zipFileName: data.zipFileName,
                summary: data.summary,
              };
              setExtBuildSummary(summaryView);
              setExtSession((prev) =>
                prev ? { ...prev, status: 'complete' } : prev
              );

              chrome.runtime
                .sendMessage({
                  target: 'webapp-reconstructor-bg',
                  command: 'MARK_BUILD_STATUS',
                  status: 'complete',
                  lastBuildSummary: summaryView,
                })
                .catch(() => {});

              await triggerReliableExtensionDownload(
                newBlobUrl,
                data.zipFileName,
                false
              );
              resolve();
            } else if (data.type === 'PIPELINE_ERROR') {
              worker.terminate();
              isLocalWorkerRunningRef.current = false;
              reject(new Error(data.error));
            }
          }
        );

        worker.addEventListener('error', (err) => {
          worker.terminate();
          isLocalWorkerRunningRef.current = false;
          reject(
            new Error(err.message || 'Worker failed while building clean ZIP')
          );
        });

        worker.postMessage({
          type: 'BUILD_FROM_IDB',
          requestId,
          sessionId: targetSessionId,
        } satisfies WorkerRequestMessage);
      });
    },
    []
  );

  const handleStopAndBuild = useCallback(async () => {
    setExtError(null);
    setBusyAction('building');
    try {
      if (bridge) {
        await bridge.onStopAndBuildZip();
      } else if (isExtensionRuntime) {
        const stopRes = await chrome.runtime.sendMessage({
          target: 'webapp-reconstructor-bg',
          command: 'STOP_CAPTURE_ONLY',
        });
        const targetSessionId: string | undefined =
          stopRes?.session?.sessionId || extSession?.sessionId;
        if (!targetSessionId) {
          throw new Error(
            stopRes?.error || 'No recorded session found in IndexedDB'
          );
        }
        if (stopRes?.session) {
          setExtSession(stopRes.session);
        }
        await runExtensionWorkerPipeline(targetSessionId);
      }
    } catch (err) {
      isLocalWorkerRunningRef.current = false;
      setExtSession((prev) => (prev ? { ...prev, status: 'error' } : prev));
      chrome.runtime
        ?.sendMessage({
          target: 'webapp-reconstructor-bg',
          command: 'MARK_BUILD_STATUS',
          status: 'error',
        })
        .catch(() => {});
      setExtError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  }, [bridge, extSession?.sessionId, isExtensionRuntime, runExtensionWorkerPipeline]);

  const handleRetryBuild = useCallback(async () => {
    if (!isExtensionRuntime || !extSession?.sessionId) return;
    setBusyAction('building');
    try {
      await runExtensionWorkerPipeline(extSession.sessionId);
    } catch (err) {
      setExtSession((prev) => (prev ? { ...prev, status: 'error' } : prev));
      setExtError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  }, [extSession?.sessionId, isExtensionRuntime, runExtensionWorkerPipeline]);

  const handleReset = useCallback(async () => {
    setExtError(null);
    if (bridge) {
      await bridge.onResetSession();
    } else if (isExtensionRuntime) {
      if (extZipBlobUrl) {
        URL.revokeObjectURL(extZipBlobUrl);
        setExtZipBlobUrl(null);
      }
      setExtSession(null);
      setExtProgress(null);
      setExtBuildSummary(null);
      await chrome.runtime.sendMessage({
        target: 'webapp-reconstructor-bg',
        command: 'RESET_SESSION',
      });
    }
  }, [bridge, extZipBlobUrl, isExtensionRuntime]);

  const addCustomBlockedDomain = () => {
    const cleaned = customDomainDraft
      .trim()
      .toLowerCase()
      .replace(/^https?:\/\//, '')
      .split('/')[0];
    if (!cleaned) return;
    if (!options.customBlockedDomains.includes(cleaned)) {
      setOptions((prev) => ({
        ...prev,
        customBlockedDomains: [...prev.customBlockedDomains, cleaned],
      }));
    }
    setCustomDomainDraft('');
  };

  const removeCustomDomain = (domain: string) => {
    setOptions((prev) => ({
      ...prev,
      customBlockedDomains: prev.customBlockedDomains.filter((d) => d !== domain),
    }));
  };

  const setMode = (mode: CaptureMode) => {
    setOptions((prev) => ({ ...prev, mode }));
  };

  const pipelineSteps = useMemo(
    () => [
      { id: 'stage-1-sourcemaps', label: '1. Source Map Recovery (.js.map / .css.map)', minPct: 10 },
      { id: 'stage-2-unbundling', label: '2. Bundle Unpacking & AST Unminification', minPct: 28 },
      { id: 'stage-4-supabase-blueprint', label: '3. OpenAPI 3.1 & Supabase SQL Inference', minPct: 60 },
      { id: 'stage-3-annotating', label: '4. Call-Stack [SUPABASE_INTEGRATION_POINT] Wiring', minPct: 74 },
      { id: 'packaging-zip', label: '5. Token-Optimized AI .zip Packaging', minPct: 82 },
    ],
    []
  );

  return (
    <div className="flex h-full min-h-full flex-col bg-slate-950 text-slate-100 select-none">
      {/* Side Panel Header */}
      <header className="border-b border-slate-800/90 bg-slate-950/95 px-4 py-3">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2.5">
            <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-emerald-500/15 ring-1 ring-emerald-500/40">
              <Layers className="h-4 w-4 text-emerald-400" />
            </div>
            <div>
              <h1 className="text-sm font-semibold tracking-tight text-white">
                WebApp Reconstructor
              </h1>
              <p className="text-[11px] text-slate-400">
                100% Local MV3 AST &amp; Supabase Blueprint Engine
              </p>
            </div>
          </div>
          <span className="rounded border border-slate-800 bg-slate-900 px-1.5 py-0.5 font-mono text-[10px] text-slate-400">
            MV3 v1.0
          </span>
        </div>

        {/* Live Lifecycle Status Pill */}
        <div className="mt-3">
          {status === 'passive' && (
            <div className="flex items-center justify-between rounded-lg border border-emerald-500/25 bg-emerald-950/30 px-3 py-2">
              <div className="flex items-center gap-2">
                <ShieldCheck className="h-4 w-4 shrink-0 text-emerald-400" />
                <div>
                  <div className="text-[11px] font-semibold uppercase tracking-wider text-emerald-300">
                    Passive / Login Safe
                  </div>
                  <div className="text-[11px] text-slate-400">
                    Zero scripts injected. Turnstile, WAF &amp; OAuth untouched.
                  </div>
                </div>
              </div>
            </div>
          )}

          {status === 'recording' && session && (
            <div className="rounded-lg border border-rose-500/40 bg-rose-950/30 px-3 py-2">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <span className="relative flex h-2.5 w-2.5">
                    <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-rose-400 opacity-75" />
                    <span className="relative inline-flex h-2.5 w-2.5 rounded-full bg-rose-500" />
                  </span>
                  <span className="text-[11px] font-semibold uppercase tracking-wider text-rose-300">
                    Recording Active ({session.options.mode === 'stealth' ? 'Stealth' : 'Deep CDP'})
                  </span>
                </div>
                <span className="font-mono text-xs font-medium text-rose-200">
                  {formatElapsed(nowTick - session.startedAt)}
                </span>
              </div>
              <div className="mt-1 truncate font-mono text-[11px] text-slate-300">
                {session.origin}
              </div>
            </div>
          )}

          {status === 'processing' && (
            <div className="rounded-lg border border-sky-500/40 bg-sky-950/30 px-3 py-2">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <Cpu className="h-4 w-4 animate-spin text-sky-400" />
                  <span className="text-[11px] font-semibold uppercase tracking-wider text-sky-300">
                    Worker Pipeline Running
                  </span>
                </div>
                <span className="font-mono text-xs font-semibold text-sky-200">
                  {progress?.percent ?? 5}%
                </span>
              </div>
            </div>
          )}

          {status === 'complete' && (
            <div className="rounded-lg border border-emerald-500/40 bg-emerald-950/30 px-3 py-2">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <CheckCircle2 className="h-4 w-4 text-emerald-400" />
                  <span className="text-[11px] font-semibold uppercase tracking-wider text-emerald-300">
                    Clean AI Package Ready
                  </span>
                </div>
                <span className="font-mono text-[11px] text-emerald-200">
                  100% Local
                </span>
              </div>
            </div>
          )}
        </div>
      </header>

      {/* Scrollable Body */}
      <div className="flex-1 space-y-4 overflow-y-auto px-4 py-3.5">
        {activeError && (
          <div className="rounded-lg border border-rose-500/40 bg-rose-950/50 p-3 text-xs text-rose-200">
            <div className="font-semibold text-rose-300">Capture / Build Notice</div>
            <p className="mt-1 leading-relaxed">{activeError}</p>
          </div>
        )}

        {/* STEP 1: PRE-RECORDING CONFIGURATION */}
        {status === 'passive' && (
          <>
            <section className="rounded-xl border border-slate-800/90 bg-slate-900/60 p-3.5">
              <div className="flex items-center gap-2 text-xs font-semibold text-slate-200">
                <Lock className="h-3.5 w-3.5 text-emerald-400" />
                Step 1: Log Into Target App Normally
              </div>
              <p className="mt-1.5 text-xs leading-relaxed text-slate-400">
                Complete Cloudflare Turnstile, SSO/OAuth popups, or 2FA in your tab.
                No content scripts or debuggers are attached during login.
              </p>
            </section>

            {/* Dual Capture Mode Selector */}
            <section className="space-y-2">
              <label className="block text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                Capture Engine Mode
              </label>
              <div className="grid grid-cols-1 gap-2">
                <button
                  type="button"
                  onClick={() => setMode('stealth')}
                  className={`rounded-xl border p-3 text-left transition ${
                    options.mode === 'stealth'
                      ? 'border-emerald-500/60 bg-emerald-950/25 ring-1 ring-emerald-500/30'
                      : 'border-slate-800 bg-slate-900/50 hover:border-slate-700'
                  }`}
                >
                  <div className="flex items-center justify-between">
                    <span className="flex items-center gap-1.5 text-xs font-semibold text-white">
                      <EyeOff className="h-3.5 w-3.5 text-emerald-400" />
                      Stealth Mode (Recommended)
                    </span>
                    <span className="rounded bg-emerald-500/20 px-1.5 py-0.5 text-[10px] font-medium text-emerald-300">
                      No Banner
                    </span>
                  </div>
                  <p className="mt-1 text-[11px] leading-relaxed text-slate-400">
                    Post-login <code className="text-slate-300">executeScript</code> hooks,
                    CSSOM extraction, stack-trace network capture &amp; SW asset fallback.
                    Never shows Chrome&apos;s debugger banner.
                  </p>
                </button>

                <button
                  type="button"
                  onClick={() => setMode('deep-cdp')}
                  className={`rounded-xl border p-3 text-left transition ${
                    options.mode === 'deep-cdp'
                      ? 'border-sky-500/60 bg-sky-950/25 ring-1 ring-sky-500/30'
                      : 'border-slate-800 bg-slate-900/50 hover:border-slate-700'
                  }`}
                >
                  <div className="flex items-center justify-between">
                    <span className="flex items-center gap-1.5 text-xs font-semibold text-white">
                      <Cpu className="h-3.5 w-3.5 text-sky-400" />
                      Deep Capture Mode (CDP)
                    </span>
                    <span className="rounded bg-slate-800 px-1.5 py-0.5 text-[10px] font-medium text-slate-300">
                      chrome.debugger
                    </span>
                  </div>
                  <p className="mt-1 text-[11px] leading-relaxed text-slate-400">
                    Attaches CDP <code className="text-slate-300">Debugger</code>,{' '}
                    <code className="text-slate-300">Network</code> &amp;{' '}
                    <code className="text-slate-300">CSS</code> domains after login to
                    extract raw V8 memory script sources &amp; cached bodies.
                  </p>
                </button>
              </div>
            </section>

            {/* Snapshot & Naming Preferences */}
            <section className="space-y-2.5 rounded-xl border border-slate-800/90 bg-slate-900/50 p-3">
              <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                Snapshot &amp; Output Options
              </div>

              <label className="flex cursor-pointer items-center justify-between gap-2 text-xs text-slate-300">
                <span>Auto-snapshot on SPA route / URL change</span>
                <input
                  type="checkbox"
                  checked={options.autoSnapshotOnNavigation}
                  onChange={(e) =>
                    setOptions((prev) => ({
                      ...prev,
                      autoSnapshotOnNavigation: e.target.checked,
                    }))
                  }
                  className="h-4 w-4 rounded border-slate-700 bg-slate-800 accent-emerald-500"
                />
              </label>

              <label className="flex cursor-pointer items-center justify-between gap-2 text-xs text-slate-300">
                <span>Auto-snapshot on major modal / DOM change</span>
                <input
                  type="checkbox"
                  checked={options.autoSnapshotOnMajorDomChange}
                  onChange={(e) =>
                    setOptions((prev) => ({
                      ...prev,
                      autoSnapshotOnMajorDomChange: e.target.checked,
                    }))
                  }
                  className="h-4 w-4 rounded border-slate-700 bg-slate-800 accent-emerald-500"
                />
              </label>

              <div className="pt-1">
                <label className="block text-[11px] text-slate-400">
                  Package Name Override (optional)
                </label>
                <input
                  type="text"
                  value={options.appNameOverride ?? ''}
                  onChange={(e) =>
                    setOptions((prev) => ({
                      ...prev,
                      appNameOverride: e.target.value,
                    }))
                  }
                  placeholder="e.g. workflow-studio"
                  className="mt-1 w-full rounded-lg border border-slate-800 bg-slate-950 px-2.5 py-1.5 font-mono text-xs text-slate-100 placeholder:text-slate-600 focus:border-emerald-500 focus:outline-none"
                />
              </div>
            </section>

            {/* Telemetry & Noise Domain Filters */}
            <section className="rounded-xl border border-slate-800/90 bg-slate-900/50 p-3">
              <div className="flex items-center justify-between">
                <label className="flex cursor-pointer items-center gap-2 text-xs font-semibold text-slate-200">
                  <Filter className="h-3.5 w-3.5 text-amber-400" />
                  Filter 3rd-Party Telemetry &amp; Trackers
                </label>
                <input
                  type="checkbox"
                  checked={options.ignoreThirdPartyNoise}
                  onChange={(e) =>
                    setOptions((prev) => ({
                      ...prev,
                      ignoreThirdPartyNoise: e.target.checked,
                    }))
                  }
                  className="h-4 w-4 rounded border-slate-700 bg-slate-800 accent-emerald-500"
                />
              </div>

              <button
                type="button"
                onClick={() => setShowFiltersPanel((v) => !v)}
                className="mt-2 flex w-full items-center justify-between text-[11px] text-slate-400 hover:text-slate-200"
              >
                <span>
                  {BUILTIN_TELEMETRY_CATEGORIES.length} built-in filter groups +{' '}
                  {options.customBlockedDomains.length} custom
                </span>
                {showFiltersPanel ? (
                  <ChevronDown className="h-3.5 w-3.5" />
                ) : (
                  <ChevronRight className="h-3.5 w-3.5" />
                )}
              </button>

              {showFiltersPanel && (
                <div className="mt-2.5 space-y-2 border-t border-slate-800 pt-2.5">
                  <div className="space-y-1">
                    {BUILTIN_TELEMETRY_CATEGORIES.map((cat) => (
                      <div
                        key={cat.id}
                        className="flex items-center justify-between rounded bg-slate-950/70 px-2 py-1 text-[11px]"
                      >
                        <span className="text-slate-300">{cat.label}</span>
                        <span className="font-mono text-[10px] text-slate-500">
                          {cat.domains.length} hosts
                        </span>
                      </div>
                    ))}
                  </div>

                  <div className="pt-1">
                    <div className="text-[11px] text-slate-400">
                      Custom Ignored Domains
                    </div>
                    <div className="mt-1 flex gap-1.5">
                      <input
                        type="text"
                        value={customDomainDraft}
                        onChange={(e) => setCustomDomainDraft(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            e.preventDefault();
                            addCustomBlockedDomain();
                          }
                        }}
                        placeholder="telemetry.example.com"
                        className="min-w-0 flex-1 rounded-lg border border-slate-800 bg-slate-950 px-2 py-1 font-mono text-xs text-slate-200 placeholder:text-slate-600 focus:border-emerald-500 focus:outline-none"
                      />
                      <button
                        type="button"
                        onClick={addCustomBlockedDomain}
                        className="inline-flex items-center rounded-lg border border-slate-700 bg-slate-800 px-2 py-1 text-xs text-slate-200 hover:bg-slate-700"
                      >
                        <Plus className="h-3.5 w-3.5" />
                      </button>
                    </div>
                    {options.customBlockedDomains.length > 0 && (
                      <div className="mt-2 flex flex-wrap gap-1">
                        {options.customBlockedDomains.map((dom) => (
                          <span
                            key={dom}
                            className="inline-flex items-center gap-1 rounded bg-slate-800 px-2 py-0.5 font-mono text-[10px] text-slate-300"
                          >
                            {dom}
                            <button
                              type="button"
                              onClick={() => removeCustomDomain(dom)}
                              className="text-slate-400 hover:text-rose-400"
                            >
                              <X className="h-3 w-3" />
                            </button>
                          </span>
                        ))}
                      </div>
                    )}
                  </div>
                </div>
              )}
            </section>
          </>
        )}

        {/* STEP 2: ACTIVE RECORDING LIVE COUNTERS */}
        {(status === 'recording' || status === 'processing') && (
          <section className="space-y-2.5">
            <div className="flex items-center justify-between">
              <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                Live IndexedDB Stream Counters
              </span>
              {session && session.blockedNoiseCount > 0 && (
                <span className="rounded bg-amber-500/15 px-1.5 py-0.5 font-mono text-[10px] text-amber-300">
                  {session.blockedNoiseCount} trackers blocked
                </span>
              )}
            </div>

            <div className="grid grid-cols-2 gap-2">
              <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-2.5">
                <div className="flex items-center justify-between text-slate-400">
                  <span className="text-[11px]">JS Chunks</span>
                  <Code2 className="h-3.5 w-3.5 text-sky-400" />
                </div>
                <div className="mt-1 flex items-baseline gap-1.5">
                  <span className="font-mono text-lg font-semibold text-white">
                    {counters.jsChunks}
                  </span>
                  <span className="font-mono text-[10px] text-emerald-400">
                    ({counters.sourceMaps} .map)
                  </span>
                </div>
              </div>

              <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-2.5">
                <div className="flex items-center justify-between text-slate-400">
                  <span className="text-[11px]">CSS Rules / Anim</span>
                  <Sparkles className="h-3.5 w-3.5 text-fuchsia-400" />
                </div>
                <div className="mt-1 flex items-baseline gap-1.5">
                  <span className="font-mono text-lg font-semibold text-white">
                    {counters.cssRules}
                  </span>
                  <span className="font-mono text-[10px] text-fuchsia-300">
                    ({counters.keyframes} @kf)
                  </span>
                </div>
              </div>

              <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-2.5">
                <div className="flex items-center justify-between text-slate-400">
                  <span className="text-[11px]">Assets &amp; Fonts</span>
                  <Globe className="h-3.5 w-3.5 text-amber-400" />
                </div>
                <div className="mt-1 flex items-baseline gap-1.5">
                  <span className="font-mono text-lg font-semibold text-white">
                    {counters.assets}
                  </span>
                  <span className="font-mono text-[10px] text-slate-400">
                    local files
                  </span>
                </div>
              </div>

              <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-2.5">
                <div className="flex items-center justify-between text-slate-400">
                  <span className="text-[11px]">Views &amp; Actions</span>
                  <Activity className="h-3.5 w-3.5 text-emerald-400" />
                </div>
                <div className="mt-1 flex items-baseline gap-1.5">
                  <span className="font-mono text-lg font-semibold text-white">
                    {counters.viewsAndInteractions}
                  </span>
                  <span className="font-mono text-[10px] text-slate-400">
                    correlated
                  </span>
                </div>
              </div>

              <div className="col-span-2 rounded-xl border border-slate-800 bg-slate-900/70 p-2.5">
                <div className="flex items-center justify-between text-slate-400">
                  <span className="text-[11px]">
                    API / GraphQL / WebSocket Calls + Stack Traces
                  </span>
                  <Network className="h-3.5 w-3.5 text-indigo-400" />
                </div>
                <div className="mt-1 flex items-baseline justify-between">
                  <span className="font-mono text-xl font-semibold text-white">
                    {counters.apiAndWsCalls}
                  </span>
                  <span className="font-mono text-[11px] text-slate-400">
                    Storage schemas: {counters.storageEntries}
                  </span>
                </div>
              </div>
            </div>
          </section>
        )}

        {/* WORKER PIPELINE LIVE PROGRESS (0-100%) */}
        {status === 'processing' && (
          <section className="space-y-3 rounded-xl border border-sky-500/30 bg-slate-900/80 p-3.5">
            <div className="flex items-center justify-between text-xs">
              <span className="font-semibold text-sky-300">
                Unbundling &amp; Structuring Pipeline
              </span>
              <span className="font-mono font-semibold text-white">
                {progress?.percent ?? 5}%
              </span>
            </div>

            <div className="h-2 w-full overflow-hidden rounded-full bg-slate-800">
              <div
                className="h-full rounded-full bg-gradient-to-r from-sky-500 to-emerald-400 transition-all duration-300"
                style={{ width: `${Math.max(5, progress?.percent ?? 5)}%` }}
              />
            </div>

            <p className="text-xs text-slate-300">
              {progress?.message || 'Initializing Web Worker...'}
            </p>
            {progress?.detail && (
              <p className="truncate font-mono text-[10px] text-slate-400">
                {progress.detail}
              </p>
            )}

            <div className="space-y-1.5 border-t border-slate-800 pt-2.5">
              {pipelineSteps.map((step) => {
                const pct = progress?.percent ?? 0;
                const done = pct > step.minPct + 14 || pct === 100;
                const current = !done && pct >= step.minPct;
                return (
                  <div
                    key={step.id}
                    className={`flex items-center gap-2 text-[11px] ${
                      done
                        ? 'text-emerald-300'
                        : current
                          ? 'font-medium text-sky-300'
                          : 'text-slate-500'
                    }`}
                  >
                    <span
                      className={`h-1.5 w-1.5 rounded-full ${
                        done
                          ? 'bg-emerald-400'
                          : current
                            ? 'animate-pulse bg-sky-400'
                            : 'bg-slate-700'
                      }`}
                    />
                    <span>{step.label}</span>
                  </div>
                );
              })}
            </div>
          </section>
        )}

        {/* COMPLETED BUILD ARTIFACT SUMMARY */}
        {status === 'complete' && lastBuildSummary && (
          <section className="space-y-3 rounded-xl border border-emerald-500/30 bg-slate-900/80 p-3.5">
            <div className="flex items-center gap-2">
              <Archive className="h-4 w-4 text-emerald-400" />
              <div className="min-w-0 flex-1">
                <div className="truncate font-mono text-xs font-semibold text-white">
                  {lastBuildSummary.zipFileName}
                </div>
                <div className="text-[11px] text-slate-400">
                  {lastBuildSummary.summary.fileCount ?? 0} files &bull;{' '}
                  {formatBytes(lastBuildSummary.summary.zipByteSize)}
                </div>
              </div>
            </div>

            <div className="grid grid-cols-2 gap-1.5 text-[11px]">
              <div className="rounded-lg bg-slate-950/80 px-2.5 py-2">
                <div className="text-slate-400">Recovered .map Files</div>
                <div className="mt-0.5 font-mono text-sm font-semibold text-emerald-300">
                  {lastBuildSummary.summary.recoveredOriginalFiles ?? 0}
                </div>
              </div>
              <div className="rounded-lg bg-slate-950/80 px-2.5 py-2">
                <div className="text-slate-400">AST Unminified Modules</div>
                <div className="mt-0.5 font-mono text-sm font-semibold text-sky-300">
                  {lastBuildSummary.summary.unpackedModules ?? 0}
                </div>
              </div>
              <div className="rounded-lg bg-slate-950/80 px-2.5 py-2">
                <div className="text-slate-400">Integration Markers</div>
                <div className="mt-0.5 font-mono text-sm font-semibold text-amber-300">
                  {lastBuildSummary.summary.integrationPointsCount ?? 0}
                </div>
              </div>
              <div className="rounded-lg bg-slate-950/80 px-2.5 py-2">
                <div className="text-slate-400">Supabase SQL Tables</div>
                <div className="mt-0.5 font-mono text-sm font-semibold text-indigo-300">
                  {lastBuildSummary.summary.inferredTablesCount ?? 0} (+
                  {lastBuildSummary.summary.edgeFunctionsCount ?? 0} Edge)
                </div>
              </div>
            </div>

            <div className="flex flex-col gap-2 pt-1">
              {bridge?.onInspectFiles && (
                <button
                  type="button"
                  onClick={bridge.onInspectFiles}
                  className="inline-flex w-full items-center justify-center gap-2 rounded-lg border border-sky-500/40 bg-sky-500/15 px-3 py-2 text-xs font-semibold text-sky-200 hover:bg-sky-500/25"
                >
                  <FileCode2 className="h-3.5 w-3.5" />
                  Inspect Reconstructed ZIP Tree
                </button>
              )}
              {bridge?.onRedownloadLastZip && (
                <button
                  type="button"
                  onClick={bridge.onRedownloadLastZip}
                  className="inline-flex w-full items-center justify-center gap-2 rounded-lg border border-emerald-500/40 bg-emerald-500/15 px-3 py-2 text-xs font-semibold text-emerald-200 hover:bg-emerald-500/25"
                >
                  <Download className="h-3.5 w-3.5" />
                  Download {lastBuildSummary.zipFileName}
                </button>
              )}
              {isExtensionRuntime && extZipBlobUrl && (
                <>
                  <button
                    type="button"
                    onClick={() =>
                      void triggerReliableExtensionDownload(
                        extZipBlobUrl,
                        lastBuildSummary.zipFileName,
                        false
                      )
                    }
                    className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-emerald-500 px-3 py-2.5 text-xs font-semibold text-slate-950 shadow-md shadow-emerald-500/20 hover:bg-emerald-400"
                  >
                    <Download className="h-3.5 w-3.5" />
                    Download {lastBuildSummary.zipFileName}
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      void triggerReliableExtensionDownload(
                        extZipBlobUrl,
                        lastBuildSummary.zipFileName,
                        true
                      )
                    }
                    className="inline-flex w-full items-center justify-center gap-2 rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs font-medium text-slate-200 hover:bg-slate-800"
                  >
                    <Archive className="h-3.5 w-3.5 text-emerald-400" />
                    Save As... (Choose Folder)
                  </button>
                </>
              )}
            </div>
          </section>
        )}
      </div>

      {/* Sticky Bottom Action Bar */}
      <footer className="border-t border-slate-800/90 bg-slate-950 p-3.5">
        {status === 'passive' && (
          <button
            type="button"
            disabled={busyAction !== null}
            onClick={handleStartRecording}
            className="flex w-full items-center justify-center gap-2 rounded-xl bg-emerald-500 px-4 py-2.5 text-xs font-semibold text-slate-950 shadow-lg shadow-emerald-500/20 transition hover:bg-emerald-400 disabled:opacity-50"
          >
            <Play className="h-4 w-4 fill-current" />
            I&apos;m Logged In — Start Recording
          </button>
        )}

        {status === 'recording' && (
          <div className="space-y-2">
            <button
              type="button"
              onClick={handleSnapshotView}
              className={`flex w-full items-center justify-center gap-2 rounded-xl border px-3 py-2 text-xs font-semibold transition ${
                snapshotFlash
                  ? 'border-emerald-500 bg-emerald-500/20 text-emerald-200'
                  : 'border-slate-700 bg-slate-900 text-slate-200 hover:bg-slate-800'
              }`}
            >
              <Camera className="h-3.5 w-3.5 text-sky-400" />
              {snapshotFlash ? 'Snapshot Saved to IndexedDB' : 'Snapshot Current View'}
            </button>

            <button
              type="button"
              disabled={busyAction !== null}
              onClick={handleStopAndBuild}
              className="flex w-full items-center justify-center gap-2 rounded-xl bg-rose-500 px-4 py-2.5 text-xs font-semibold text-white shadow-lg shadow-rose-500/20 transition hover:bg-rose-400 disabled:opacity-50"
            >
              <Square className="h-3.5 w-3.5 fill-current" />
              Stop &amp; Build Clean ZIP
            </button>
          </div>
        )}

        {(status === 'complete' || status === 'error') && (
          <div className="space-y-2">
            {status === 'error' && isExtensionRuntime && session?.sessionId && (
              <button
                type="button"
                disabled={busyAction !== null}
                onClick={handleRetryBuild}
                className="flex w-full items-center justify-center gap-2 rounded-xl bg-emerald-500 px-4 py-2.5 text-xs font-semibold text-slate-950 shadow-lg shadow-emerald-500/20 transition hover:bg-emerald-400 disabled:opacity-50"
              >
                <Download className="h-3.5 w-3.5" />
                Retry Build &amp; Download Clean ZIP
              </button>
            )}
            <button
              type="button"
              onClick={handleReset}
              className="flex w-full items-center justify-center gap-2 rounded-xl border border-slate-700 bg-slate-900 px-4 py-2.5 text-xs font-semibold text-slate-200 transition hover:bg-slate-800"
              >
              <RefreshCw className="h-3.5 w-3.5" />
              Reset &amp; Start New Recording
            </button>
          </div>
        )}

        <div className="mt-2.5 flex items-center justify-between text-[10px] text-slate-500">
          <span className="inline-flex items-center gap-1">
            <Database className="h-3 w-3" /> IndexedDB Chunk Stream
          </span>
          <span>Zero External Servers</span>
        </div>
      </footer>
    </div>
  );
}
