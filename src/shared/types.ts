export type CaptureMode = 'stealth' | 'deep-cdp';

export type RecordingStatus =
  | 'passive'
  | 'recording'
  | 'processing'
  | 'complete'
  | 'error';

export interface CaptureCounters {
  jsChunks: number;
  sourceMaps: number;
  cssSheets: number;
  cssRules: number;
  keyframes: number;
  cssVariables: number;
  assets: number;
  viewsAndInteractions: number;
  apiAndWsCalls: number;
  storageEntries: number;
}

export interface RecordingOptions {
  mode: CaptureMode;
  autoSnapshotOnNavigation: boolean;
  autoSnapshotOnMajorDomChange: boolean;
  ignoreThirdPartyNoise: boolean;
  customBlockedDomains: string[];
  appNameOverride?: string;
}

export interface CapturedScriptChunk {
  id: string;
  sessionId: string;
  url: string;
  inline: boolean;
  source: string;
  sourceMapUrl?: string;
  sourceMapRaw?: string;
  discoveredVia:
    | 'initial-dom'
    | 'mutation-observer'
    | 'performance-observer'
    | 'cdp-debugger'
    | 'sw-fallback';
  timestamp: number;
}

export interface FontFaceDescriptorRecord {
  family: string;
  srcUrls: string[];
  rawRule: string;
}

export interface CapturedStyleSheet {
  id: string;
  sessionId: string;
  href?: string;
  kind: 'external-link' | 'style-tag' | 'adopted-stylesheet' | 'cdp-stylesheet';
  cssText: string;
  ruleCount: number;
  keyframes: string[];
  customProperties: Record<string, string>;
  fontFaces: FontFaceDescriptorRecord[];
  sourceMapUrl?: string;
  sourceMapRaw?: string;
  timestamp: number;
}

export interface CapturedAsset {
  id: string;
  sessionId: string;
  originalUrl: string;
  localPath: string;
  kind: 'font' | 'svg' | 'image' | 'canvas' | 'icon';
  mimeType: string;
  dataBase64?: string;
  svgText?: string;
  byteSize: number;
  timestamp: number;
}

export interface CapturedSnapshot {
  id: string;
  sessionId: string;
  route: string;
  url: string;
  title: string;
  trigger: 'manual' | 'initial' | 'route-change' | 'dom-mutation';
  html: string;
  scopedCss: string;
  viewport: { width: number; height: number };
  timestamp: number;
}

export interface UserInteractionEvent {
  id: string;
  sessionId: string;
  kind: 'click' | 'submit' | 'input' | 'change' | 'navigation';
  selector: string;
  label: string;
  tagName: string;
  route: string;
  timestamp: number;
}

export interface StackFrameLocation {
  rawFrame: string;
  functionName: string;
  fileUrl: string;
  lineNumber: number;
  columnNumber: number;
}

export interface DetectedAuthMechanism {
  type: 'none' | 'bearer-jwt' | 'api-key' | 'cookie-session' | 'basic';
  headerName?: string;
  envPlaceholder?: string;
}

export interface WebSocketFrameRecord {
  direction: 'sent' | 'received';
  data: string;
  timestamp: number;
}

export interface CapturedNetworkCall {
  id: string;
  sessionId: string;
  transport: 'fetch' | 'xhr' | 'websocket' | 'eventsource';
  url: string;
  method: string;
  queryParams: Record<string, string>;
  requestHeaders: Record<string, string>;
  detectedAuth: DetectedAuthMechanism;
  requestBody?: string;
  statusCode: number;
  responseHeaders: Record<string, string>;
  responseBody?: string;
  wsFrames?: WebSocketFrameRecord[];
  stackTrace: string;
  parsedFrames: StackFrameLocation[];
  correlatedInteractionId?: string;
  correlatedInteractionSummary?: string;
  timestamp: number;
  durationMs: number;
}

export interface StorageKeyRecord {
  key: string;
  inferredType: string;
  sampleShape: unknown;
  redacted: boolean;
}

export interface IndexedDbStoreSchema {
  name: string;
  keyPath: string | string[] | null;
  autoIncrement: boolean;
  indexes: string[];
  sampleRecordShape?: unknown;
}

export interface IndexedDbDatabaseSchema {
  name: string;
  version: number;
  objectStores: IndexedDbStoreSchema[];
}

export interface CapturedStorageSchema {
  sessionId: string;
  origin: string;
  localStorageKeys: StorageKeyRecord[];
  sessionStorageKeys: StorageKeyRecord[];
  indexedDbDatabases: IndexedDbDatabaseSchema[];
  cookiesDetected: string[];
  capturedAt: number;
}

export interface RecordingSessionMetadata {
  sessionId: string;
  tabId: number;
  appName: string;
  origin: string;
  initialUrl: string;
  startedAt: number;
  stoppedAt?: number;
  status: RecordingStatus;
  options: RecordingOptions;
  counters: CaptureCounters;
  blockedNoiseCount: number;
}

export interface FullRecordingDataset {
  metadata: RecordingSessionMetadata;
  scripts: CapturedScriptChunk[];
  stylesheets: CapturedStyleSheet[];
  assets: CapturedAsset[];
  snapshots: CapturedSnapshot[];
  interactions: UserInteractionEvent[];
  networkCalls: CapturedNetworkCall[];
  storageSchema?: CapturedStorageSchema;
}

export type PipelineStage =
  | 'loading-db'
  | 'stage-1-sourcemaps'
  | 'stage-2-unbundling'
  | 'stage-3-annotating'
  | 'stage-4-supabase-blueprint'
  | 'packaging-zip'
  | 'complete'
  | 'error';

export interface PipelineProgressUpdate {
  sessionId: string;
  percent: number;
  stage: PipelineStage;
  message: string;
  detail?: string;
}

export interface IntegrationPointRecord {
  apiId: string;
  endpointTemplate: string;
  method: string;
  transport: CapturedNetworkCall['transport'];
  filePath: string;
  lineNumber: number;
  functionName: string;
  triggerAction: string;
  requestTypeName: string;
  responseTypeName: string;
  targetKind: 'supabase-table' | 'supabase-edge-function' | 'supabase-realtime';
  targetName: string;
  authType: DetectedAuthMechanism['type'];
}

export interface PipelineBuildResult {
  zipFileName: string;
  zipBytes: Uint8Array;
  summary: {
    fileCount: number;
    zipByteSize: number;
    recoveredOriginalFiles: number;
    unpackedModules: number;
    integrationPointsCount: number;
    normalizedEndpointsCount: number;
    inferredTablesCount: number;
    edgeFunctionsCount: number;
  };
  integrationPoints: IntegrationPointRecord[];
  textFilesPreview: Record<string, string>;
}

export const EMPTY_COUNTERS: CaptureCounters = {
  jsChunks: 0,
  sourceMaps: 0,
  cssSheets: 0,
  cssRules: 0,
  keyframes: 0,
  cssVariables: 0,
  assets: 0,
  viewsAndInteractions: 0,
  apiAndWsCalls: 0,
  storageEntries: 0,
};

export const DEFAULT_RECORDING_OPTIONS: RecordingOptions = {
  mode: 'stealth',
  autoSnapshotOnNavigation: true,
  autoSnapshotOnMajorDomChange: false,
  ignoreThirdPartyNoise: true,
  customBlockedDomains: [],
};
