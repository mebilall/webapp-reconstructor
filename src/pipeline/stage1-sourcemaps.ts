import { SourceMapConsumer, type RawSourceMap } from 'source-map-js';
import type { CapturedScriptChunk, CapturedStyleSheet } from '../shared/types';

export interface RecoveredSourceFile {
  outputPath: string; // e.g., frontend/src/original/src/components/WorkflowCanvas.tsx
  originalSourceRef: string;
  originChunkUrl: string;
  content: string;
}

export interface ResolvedOriginalFrame {
  filePath: string;
  lineNumber: number;
  columnNumber: number;
  functionName?: string;
}

export interface SourceMapStageResult {
  recoveredFiles: RecoveredSourceFile[];
  coveredChunkUrls: Set<string>;
  resolveFrame(
    chunkUrl: string,
    line: number,
    column: number
  ): ResolvedOriginalFrame | null;
}

function decodeDataUrlMap(dataUrl: string): string | null {
  try {
    const commaIdx = dataUrl.indexOf(',');
    if (commaIdx === -1) return null;
    const meta = dataUrl.slice(0, commaIdx);
    const payload = dataUrl.slice(commaIdx + 1);
    if (meta.includes(';base64')) {
      const binary = atob(payload.trim());
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) {
        bytes[i] = binary.charCodeAt(i);
      }
      return new TextDecoder('utf-8').decode(bytes);
    }
    return decodeURIComponent(payload);
  } catch {
    return null;
  }
}

export function extractInlineSourceMapComment(source: string): string | null {
  const jsMatch = /\/\/[#@]\s*sourceMappingURL=(\S+)\s*$/m.exec(source);
  if (jsMatch?.[1]) return jsMatch[1].trim();
  const cssMatch = /\/\*[#@]\s*sourceMappingURL=(\S+?)\s*\*\//m.exec(source);
  if (cssMatch?.[1]) return cssMatch[1].trim();
  return null;
}

export function normalizeRecoveredSourcePath(rawSourcePath: string): string {
  let cleaned = rawSourcePath
    .trim()
    .replace(/^webpack:\/\/([^/]*)\//i, '')
    .replace(/^vite:\/\/\//i, '')
    .replace(/^parcel:\/\/([^/]*)\//i, '')
    .replace(/^rollup:\/\/([^/]*)\//i, '')
    .replace(/^file:\/\/\//i, '')
    .replace(/^\.\//, '')
    .replace(/\?.*$/, '');

  // Strip leading ../ traversal segments safely
  while (cleaned.startsWith('../')) {
    cleaned = cleaned.slice(3);
  }
  cleaned = cleaned.replace(/^\/+/, '');

  if (!cleaned) {
    cleaned = 'recovered-module.ts';
  }

  // Separate third-party node_modules cleanly so AI agents focus on first-party sources
  const nmIdx = cleaned.indexOf('node_modules/');
  if (nmIdx !== -1) {
    cleaned = `vendor/${cleaned.slice(nmIdx + 'node_modules/'.length)}`;
  }

  // Sanitize invalid path chars
  cleaned = cleaned
    .split('/')
    .filter((seg) => seg && seg !== '.' && seg !== '..')
    .map((seg) => seg.replace(/[<>:"|?*]/g, '_'))
    .join('/');

  return `frontend/src/original/${cleaned}`;
}

export function runStage1SourceMapRecovery(
  scripts: CapturedScriptChunk[],
  stylesheets: CapturedStyleSheet[]
): SourceMapStageResult {
  const recoveredByPath = new Map<string, RecoveredSourceFile>();
  const consumersByUrl = new Map<
    string,
    { consumer: SourceMapConsumer; sourceToOutputPath: Map<string, string> }
  >();
  const coveredChunkUrls = new Set<string>();

  const processArtifact = (
    artifactUrl: string,
    sourceText: string,
    explicitMapRaw?: string,
    explicitMapUrl?: string
  ) => {
    let rawJson = explicitMapRaw;
    if (!rawJson) {
      const candidateUrl =
        explicitMapUrl || extractInlineSourceMapComment(sourceText);
      if (candidateUrl?.startsWith('data:')) {
        rawJson = decodeDataUrlMap(candidateUrl) ?? undefined;
      }
    }
    if (!rawJson) return;

    let parsedMap: RawSourceMap;
    try {
      parsedMap = JSON.parse(rawJson) as RawSourceMap;
    } catch {
      return;
    }

    if (!parsedMap || !Array.isArray(parsedMap.sources)) {
      return;
    }

    let consumer: SourceMapConsumer;
    try {
      consumer = new SourceMapConsumer(parsedMap);
    } catch {
      return;
    }

    const sourceToOutputPath = new Map<string, string>();
    let extractedAny = false;

    for (let i = 0; i < parsedMap.sources.length; i++) {
      const srcRef = parsedMap.sources[i];
      if (!srcRef) continue;
      let content: string | null = null;
      if (
        Array.isArray(parsedMap.sourcesContent) &&
        typeof parsedMap.sourcesContent[i] === 'string'
      ) {
        content = parsedMap.sourcesContent[i];
      } else {
        try {
          content = consumer.sourceContentFor(srcRef, true);
        } catch {
          content = null;
        }
      }
      if (!content || !content.trim()) continue;

      const outputPath = normalizeRecoveredSourcePath(srcRef);
      sourceToOutputPath.set(srcRef, outputPath);
      // Also map normalized source ref consumer might return
      if (parsedMap.sourceRoot) {
        const joined = `${parsedMap.sourceRoot.replace(/\/+$/, '')}/${srcRef.replace(/^\/+/, '')}`;
        sourceToOutputPath.set(joined, outputPath);
      }

      // Skip huge vendor files unless no other files exist, or store cleanly
      if (!recoveredByPath.has(outputPath)) {
        recoveredByPath.set(outputPath, {
          outputPath,
          originalSourceRef: srcRef,
          originChunkUrl: artifactUrl,
          content,
        });
      }
      extractedAny = true;
    }

    if (extractedAny && artifactUrl) {
      consumersByUrl.set(artifactUrl, { consumer, sourceToOutputPath });
      // Only mark first-party covered if at least one non-vendor source was recovered
      const hasFirstParty = Array.from(sourceToOutputPath.values()).some(
        (p) => !p.includes('/vendor/')
      );
      if (hasFirstParty) {
        coveredChunkUrls.add(artifactUrl);
      }
    }
  };

  for (const script of scripts) {
    processArtifact(
      script.url,
      script.source,
      script.sourceMapRaw,
      script.sourceMapUrl
    );
  }

  for (const sheet of stylesheets) {
    if (sheet.href) {
      processArtifact(
        sheet.href,
        sheet.cssText,
        sheet.sourceMapRaw,
        sheet.sourceMapUrl
      );
    }
  }

  return {
    recoveredFiles: Array.from(recoveredByPath.values()),
    coveredChunkUrls,
    resolveFrame(chunkUrl: string, line: number, column: number) {
      const entry = consumersByUrl.get(chunkUrl);
      if (!entry) return null;
      try {
        const pos = entry.consumer.originalPositionFor({
          line: Math.max(1, line),
          column: Math.max(0, column),
        });
        if (!pos || !pos.source) return null;
        const filePath =
          entry.sourceToOutputPath.get(pos.source) ??
          normalizeRecoveredSourcePath(pos.source);
        return {
          filePath,
          lineNumber: pos.line || 1,
          columnNumber: pos.column || 0,
          functionName: pos.name || undefined,
        };
      } catch {
        return null;
      }
    },
  };
}
