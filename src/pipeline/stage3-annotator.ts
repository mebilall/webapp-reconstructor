import * as walk from 'acorn-walk';
import type {
  CapturedNetworkCall,
  CapturedScriptChunk,
  IntegrationPointRecord,
} from '../shared/types';
import { parseJsAst } from './ast-unminifier';
import type { SourceMapStageResult } from './stage1-sourcemaps';
import { lineColToOffset, type UnpackedModuleRecord } from './stage2-unbundler';

/* eslint-disable @typescript-eslint/no-explicit-any */
type AstNode = Record<string, any>;

export interface EndpointAssignment {
  apiId: string;
  endpointTemplate: string;
  method: string;
  requestTypeName: string;
  responseTypeName: string;
  targetKind: IntegrationPointRecord['targetKind'];
  targetName: string;
}

export interface ActionTraceRecord {
  timestamp: number;
  userAction: string;
  firedFunction: string;
  sourceLocation: string;
  apiId: string;
  method: string;
  url: string;
  endpointTemplate: string;
  statusCode: number;
}

export interface AnnotationStageResult {
  integrationPoints: IntegrationPointRecord[];
  actionTimeline: ActionTraceRecord[];
}

interface CallSiteCandidate {
  lineNumber: number; // 1-indexed
  functionName: string;
  snippet: string;
}

function findNetworkCallSitesInCode(code: string): CallSiteCandidate[] {
  const ast = parseJsAst(code);
  const candidates: CallSiteCandidate[] = [];
  if (!ast) {
    // Line scan fallback for TypeScript JSX files with complex syntax
    const lines = code.split('\n');
    let currentFn = '<module>';
    lines.forEach((line, idx) => {
      const fnMatch =
        /\b(?:async\s+)?function\s+([A-Za-z_$][A-Za-z0-9_$]*)/.exec(line) ||
        /\b(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*(?:async\s*)?\(/.exec(
          line
        );
      if (fnMatch?.[1]) currentFn = fnMatch[1];
      if (
        /\bfetch\s*\(/.test(line) ||
        /\.open\s*\(/.test(line) ||
        /new\s+WebSocket\s*\(/.test(line) ||
        /new\s+EventSource\s*\(/.test(line) ||
        /\baxios\b/.test(line)
      ) {
        candidates.push({
          lineNumber: idx + 1,
          functionName: currentFn,
          snippet: line.trim(),
        });
      }
    });
    return candidates;
  }

  walk.ancestor(ast as any, {
    CallExpression(node: AstNode, ancestors: AstNode[]) {
      const isFetch =
        (node.callee?.type === 'Identifier' && node.callee.name === 'fetch') ||
        (node.callee?.type === 'MemberExpression' &&
          node.callee.property?.name === 'fetch');
      const isXhrOpenOrSend =
        node.callee?.type === 'MemberExpression' &&
        ['open', 'send', 'post', 'get', 'put', 'patch', 'delete', 'request'].includes(
          node.callee.property?.name
        );
      if (!isFetch && !isXhrOpenOrSend) return;

      const enclosingFn = findEnclosingFunctionName(ancestors);
      const line = node.loc?.start?.line ?? 1;
      const snippet = extractNodeText(code, node);
      candidates.push({
        lineNumber: line,
        functionName: enclosingFn,
        snippet,
      });
    },
    NewExpression(node: AstNode, ancestors: AstNode[]) {
      if (
        node.callee?.type === 'Identifier' &&
        (node.callee.name === 'WebSocket' ||
          node.callee.name === 'EventSource' ||
          node.callee.name === 'XMLHttpRequest')
      ) {
        candidates.push({
          lineNumber: node.loc?.start?.line ?? 1,
          functionName: findEnclosingFunctionName(ancestors),
          snippet: extractNodeText(code, node),
        });
      }
    },
  });

  return candidates;
}

function findEnclosingFunctionName(ancestors: AstNode[]): string {
  for (let i = ancestors.length - 1; i >= 0; i--) {
    const anc = ancestors[i];
    if (anc.type === 'FunctionDeclaration' && anc.id?.name) {
      return anc.id.name;
    }
    if (
      anc.type === 'FunctionExpression' ||
      anc.type === 'ArrowFunctionExpression'
    ) {
      if (anc.id?.name) return anc.id.name;
      const parent = ancestors[i - 1];
      if (parent?.type === 'VariableDeclarator' && parent.id?.name) {
        return parent.id.name;
      }
      if (parent?.type === 'Property' && parent.key?.name) {
        return parent.key.name;
      }
      if (parent?.type === 'MethodDefinition' && parent.key?.name) {
        return parent.key.name;
      }
    }
  }
  return '<module>';
}

function extractNodeText(code: string, node: AstNode): string {
  if (typeof node.start === 'number' && typeof node.end === 'number') {
    return code.slice(node.start, Math.min(node.end, node.start + 240));
  }
  return '';
}

function extractUrlPathHint(rawUrl: string): string {
  try {
    const u = new URL(rawUrl, 'https://placeholder.local');
    const segs = u.pathname.split('/').filter(Boolean);
    // Pick static resource segment (e.g. /api/workflows/123 -> workflows)
    const staticSegs = segs.filter(
      (s) => !/^\d+$/.test(s) && !/^[0-9a-f-]{16,}$/i.test(s)
    );
    return staticSegs[staticSegs.length - 1] || u.pathname;
  } catch {
    return rawUrl;
  }
}

export function runStage3BackendAnnotator(params: {
  networkCalls: CapturedNetworkCall[];
  scripts: CapturedScriptChunk[];
  sourceMapStage: SourceMapStageResult;
  unpackedModules: UnpackedModuleRecord[];
  endpointByCallId: Map<string, EndpointAssignment>;
  mutableFilesByPath: Map<string, string>;
}): AnnotationStageResult {
  const {
    networkCalls,
    scripts,
    sourceMapStage,
    unpackedModules,
    endpointByCallId,
    mutableFilesByPath,
  } = params;

  const scriptSourceByUrl = new Map<string, string>();
  for (const s of scripts) {
    if (s.url) scriptSourceByUrl.set(s.url, s.source);
  }

  // Track pending comment injections per file -> Map<originalLine1Based, Set<commentText>>
  const pendingCommentsByFile = new Map<string, Map<number, string[]>>();
  const rawPoints: Array<{
    record: IntegrationPointRecord;
    preInjectionLine: number;
  }> = [];
  const seenPointKeys = new Set<string>();
  const actionTimeline: ActionTraceRecord[] = [];

  const queueComment = (filePath: string, line1Based: number, comment: string) => {
    let fileMap = pendingCommentsByFile.get(filePath);
    if (!fileMap) {
      fileMap = new Map<number, string[]>();
      pendingCommentsByFile.set(filePath, fileMap);
    }
    const clampedLine = Math.max(1, line1Based);
    const existing = fileMap.get(clampedLine) || [];
    if (!existing.includes(comment)) {
      existing.push(comment);
      fileMap.set(clampedLine, existing);
    }
  };

  for (const call of networkCalls) {
    const assignment = endpointByCallId.get(call.id);
    if (!assignment) continue;

    const triggerText = call.correlatedInteractionSummary
      ? `Triggered by ${call.correlatedInteractionSummary}`
      : `Triggered during initial/background load`;

    const urlHint = extractUrlPathHint(call.url);

    let resolvedFile = '';
    let resolvedLine = 1;
    let resolvedFn = call.parsedFrames[0]?.functionName || '<anonymous>';

    // 1. Try exact source-map resolution across stack frames
    for (const frame of call.parsedFrames) {
      const smResolved = sourceMapStage.resolveFrame(
        frame.fileUrl,
        frame.lineNumber,
        frame.columnNumber
      );
      if (smResolved && mutableFilesByPath.has(smResolved.filePath)) {
        resolvedFile = smResolved.filePath;
        resolvedLine = smResolved.lineNumber;
        resolvedFn =
          smResolved.functionName && smResolved.functionName !== '<anonymous>'
            ? smResolved.functionName
            : frame.functionName;

        // Snap to exact call-site line if source map pointed slightly inside expression
        const fileText = mutableFilesByPath.get(resolvedFile)!;
        const sites = findNetworkCallSitesInCode(fileText);
        const nearby = sites.find(
          (c) => Math.abs(c.lineNumber - resolvedLine) <= 5
        );
        if (nearby) {
          resolvedLine = nearby.lineNumber;
          if (resolvedFn === '<anonymous>' && nearby.functionName !== '<module>') {
            resolvedFn = nearby.functionName;
          }
        }
        break;
      }
    }

    // 2. Try unpacked module byte/line offset resolution when no source map matched
    if (!resolvedFile) {
      for (const frame of call.parsedFrames) {
        const rawBundle = scriptSourceByUrl.get(frame.fileUrl);
        let targetModule: UnpackedModuleRecord | undefined;

        if (rawBundle) {
          const byteOffset = lineColToOffset(
            rawBundle,
            frame.lineNumber,
            frame.columnNumber
          );
          targetModule = unpackedModules.find(
            (m) =>
              m.originChunkUrl === frame.fileUrl &&
              !m.moduleId.includes('#part') &&
              byteOffset >= m.originStartOffset &&
              byteOffset <= m.originEndOffset
          );
        }
        if (!targetModule) {
          targetModule = unpackedModules.find(
            (m) => m.originChunkUrl === frame.fileUrl
          );
        }

        if (targetModule && mutableFilesByPath.has(targetModule.outputPath)) {
          // Also inspect split parts if module was split >800 lines
          const candidatePaths = unpackedModules
            .filter(
              (m) =>
                m.originChunkUrl === targetModule!.originChunkUrl &&
                (m.moduleId === targetModule!.moduleId ||
                  m.moduleId.startsWith(`${targetModule!.moduleId}#part`))
            )
            .map((m) => m.outputPath);

          for (const pathCandidate of candidatePaths) {
            const code = mutableFilesByPath.get(pathCandidate);
            if (!code) continue;
            const sites = findNetworkCallSitesInCode(code);
            if (sites.length === 0) continue;

            const bestSite =
              sites.find((s) => urlHint && s.snippet.includes(urlHint)) ||
              sites.find(
                (s) =>
                  frame.functionName !== '<anonymous>' &&
                  s.functionName === frame.functionName
              ) ||
              sites[0];

            resolvedFile = pathCandidate;
            resolvedLine = bestSite.lineNumber;
            resolvedFn =
              bestSite.functionName !== '<module>'
                ? bestSite.functionName
                : frame.functionName;
            break;
          }
          if (resolvedFile) break;
        }
      }
    }

    // 3. Fallback: scan all unpacked modules for literal endpoint URL match
    if (!resolvedFile) {
      for (const [filePath, code] of mutableFilesByPath.entries()) {
        if (!filePath.startsWith('frontend/src/')) continue;
        if (urlHint && code.includes(urlHint)) {
          const sites = findNetworkCallSitesInCode(code);
          const match =
            sites.find((s) => s.snippet.includes(urlHint)) || sites[0];
          if (match) {
            resolvedFile = filePath;
            resolvedLine = match.lineNumber;
            resolvedFn = match.functionName;
            break;
          }
        }
      }
    }

    if (resolvedFile && mutableFilesByPath.has(resolvedFile)) {
      const commentLine = `// [SUPABASE_INTEGRATION_POINT: ID=${assignment.apiId}] ${triggerText} -> ${assignment.method} ${assignment.endpointTemplate}`;
      queueComment(resolvedFile, resolvedLine, commentLine);

      const dedupKey = `${assignment.apiId}::${resolvedFile}::${resolvedLine}`;
      if (!seenPointKeys.has(dedupKey)) {
        seenPointKeys.add(dedupKey);
        rawPoints.push({
          preInjectionLine: resolvedLine,
          record: {
            apiId: assignment.apiId,
            endpointTemplate: assignment.endpointTemplate,
            method: assignment.method,
            transport: call.transport,
            filePath: resolvedFile,
            lineNumber: resolvedLine,
            functionName: resolvedFn,
            triggerAction: triggerText,
            requestTypeName: assignment.requestTypeName,
            responseTypeName: assignment.responseTypeName,
            targetKind: assignment.targetKind,
            targetName: assignment.targetName,
            authType: call.detectedAuth.type,
          },
        });
      }
    }

    actionTimeline.push({
      timestamp: call.timestamp,
      userAction: call.correlatedInteractionSummary || 'Initial Page / Route Load',
      firedFunction: resolvedFn,
      sourceLocation: resolvedFile
        ? `${resolvedFile}:${resolvedLine}`
        : call.parsedFrames[0]?.rawFrame || 'runtime',
      apiId: assignment.apiId,
      method: call.method,
      url: call.url,
      endpointTemplate: assignment.endpointTemplate,
      statusCode: call.statusCode,
    });
  }

  // Apply queued comments to files from bottom-to-top and compute exact post-injection line numbers
  const lineShiftCalculators = new Map<string, (origLine: number) => number>();

  for (const [filePath, lineMap] of pendingCommentsByFile.entries()) {
    const content = mutableFilesByPath.get(filePath);
    if (!content) continue;
    const lines = content.split('\n');
    const sortedTargetLines = Array.from(lineMap.keys()).sort((a, b) => b - a);

    for (const targetLine of sortedTargetLines) {
      const comments = lineMap.get(targetLine)!;
      const idx = Math.max(0, Math.min(lines.length - 1, targetLine - 1));
      const indentMatch = /^(\s*)/.exec(lines[idx] ?? '');
      const indent = indentMatch?.[1] ?? '';
      const indentedComments = comments.map((c) => `${indent}${c}`);
      lines.splice(idx, 0, ...indentedComments);
    }

    mutableFilesByPath.set(filePath, lines.join('\n'));

    const ascLines = Array.from(lineMap.keys()).sort((a, b) => a - b);
    lineShiftCalculators.set(filePath, (origLine: number) => {
      let addedAbove = 0;
      for (const l of ascLines) {
        if (l <= origLine) {
          addedAbove += lineMap.get(l)!.length;
        }
      }
      return origLine + addedAbove;
    });
  }

  const integrationPoints: IntegrationPointRecord[] = rawPoints.map(
    ({ record, preInjectionLine }) => {
      const calc = lineShiftCalculators.get(record.filePath);
      return {
        ...record,
        lineNumber: calc ? calc(preInjectionLine) : preInjectionLine,
      };
    }
  );

  integrationPoints.sort((a, b) => a.apiId.localeCompare(b.apiId));

  return {
    integrationPoints,
    actionTimeline,
  };
}
