import * as walk from 'acorn-walk';
import { generate } from 'astring';
import type { CapturedScriptChunk } from '../shared/types';
import {
  parseJsAst,
  splitLargeModuleByAst,
  unminifyAndFormatJs,
  unminifyJsAstFormattedFast,
} from './ast-unminifier';

/* eslint-disable @typescript-eslint/no-explicit-any */
type AstNode = { type: string; [key: string]: any };

export interface UnpackedModuleRecord {
  moduleId: string;
  outputPath: string; // e.g., frontend/src/modules/api/saveWorkflow.js
  category: 'components' | 'hooks' | 'api' | 'store' | 'utils' | 'core';
  bundlerType: 'webpack' | 'parcel' | 'esbuild' | 'vite-esm' | 'inline-script';
  originChunkUrl: string;
  originStartOffset: number;
  originEndOffset: number;
  originStartLine: number;
  originEndLine: number;
  exportedSymbols: string[];
  importedModuleIds: string[];
  code: string;
}

interface RawExtractedModule {
  rawId: string;
  bundlerType: UnpackedModuleRecord['bundlerType'];
  fnOrBlockNode: AstNode;
  originChunkUrl: string;
  startOffset: number;
  endOffset: number;
  startLine: number;
  endLine: number;
  parcelDepMap?: Record<string, string>;
}

function buildLineStartOffsets(source: string): number[] {
  const offsets = [0];
  for (let i = 0; i < source.length; i++) {
    if (source.charCodeAt(i) === 10) {
      offsets.push(i + 1);
    }
  }
  return offsets;
}

export function lineColToOffset(
  source: string,
  line: number,
  column: number
): number {
  const lineOffsets = buildLineStartOffsets(source);
  const clampedLine = Math.max(1, Math.min(line, lineOffsets.length));
  const base = lineOffsets[clampedLine - 1] ?? 0;
  return Math.min(source.length, base + Math.max(0, column));
}

function isModuleFactoryFunction(node: AstNode | null | undefined): boolean {
  if (!node) return false;
  return (
    node.type === 'FunctionExpression' || node.type === 'ArrowFunctionExpression'
  );
}

function isWebpackModuleMapObject(objExpr: AstNode): boolean {
  if (!objExpr || objExpr.type !== 'ObjectExpression') return false;
  if (!Array.isArray(objExpr.properties) || objExpr.properties.length === 0) {
    return false;
  }
  let fnCount = 0;
  for (const prop of objExpr.properties) {
    if (prop.type !== 'Property') return false;
    if (isModuleFactoryFunction(prop.value)) {
      fnCount++;
    } else {
      return false;
    }
  }
  return fnCount >= 1;
}

function isParcelModuleMapObject(objExpr: AstNode): boolean {
  if (!objExpr || objExpr.type !== 'ObjectExpression') return false;
  if (!Array.isArray(objExpr.properties) || objExpr.properties.length === 0) {
    return false;
  }
  for (const prop of objExpr.properties) {
    if (prop.type !== 'Property') return false;
    const val = prop.value;
    if (
      !val ||
      val.type !== 'ArrayExpression' ||
      val.elements.length !== 2 ||
      !isModuleFactoryFunction(val.elements[0]) ||
      val.elements[1]?.type !== 'ObjectExpression'
    ) {
      return false;
    }
  }
  return true;
}

function getPropertyKeyName(prop: AstNode): string {
  if (prop.key?.type === 'Identifier') return prop.key.name;
  if (prop.key?.type === 'Literal') return String(prop.key.value);
  return 'mod';
}

function extractBundlerModulesFromAst(
  ast: AstNode,
  chunkUrl: string
): RawExtractedModule[] {
  const extracted: RawExtractedModule[] = [];
  const visitedNodes = new Set<AstNode>();

  walk.simple(ast as any, {
    CallExpression(node: AstNode) {
      // 1. Webpack 5 chunk push: (self.webpackChunk... = ...).push([[chunkId], { modId: fn }])
      if (
        node.callee?.type === 'MemberExpression' &&
        node.callee.property?.name === 'push' &&
        node.arguments?.[0]?.type === 'ArrayExpression'
      ) {
        const tuple = node.arguments[0];
        const modulesObj = tuple.elements?.[1];
        if (modulesObj && isWebpackModuleMapObject(modulesObj) && !visitedNodes.has(modulesObj)) {
          visitedNodes.add(modulesObj);
          for (const prop of modulesObj.properties) {
            extracted.push({
              rawId: getPropertyKeyName(prop),
              bundlerType: 'webpack',
              fnOrBlockNode: prop.value,
              originChunkUrl: chunkUrl,
              startOffset: prop.value.start ?? 0,
              endOffset: prop.value.end ?? 0,
              startLine: prop.value.loc?.start?.line ?? 1,
              endLine: prop.value.loc?.end?.line ?? 1,
            });
          }
          return;
        }
      }

      // 2. esbuild __commonJS({ "src/foo.js"(exports, module) { ... } })
      if (
        node.callee?.type === 'Identifier' &&
        (node.callee.name === '__commonJS' || node.callee.name === '__esm') &&
        node.arguments?.[0]?.type === 'ObjectExpression' &&
        node.arguments[0].properties.length === 1
      ) {
        const prop = node.arguments[0].properties[0];
        if (prop && isModuleFactoryFunction(prop.value) && !visitedNodes.has(prop.value)) {
          visitedNodes.add(prop.value);
          extracted.push({
            rawId: getPropertyKeyName(prop),
            bundlerType: 'esbuild',
            fnOrBlockNode: prop.value,
            originChunkUrl: chunkUrl,
            startOffset: prop.value.start ?? 0,
            endOffset: prop.value.end ?? 0,
            startLine: prop.value.loc?.start?.line ?? 1,
            endLine: prop.value.loc?.end?.line ?? 1,
          });
          return;
        }
      }

      // 3. Parcel IIFE: (function(modules, cache, entry){...})({ id: [fn, { "./a": "id2" }] })
      if (
        isModuleFactoryFunction(node.callee) &&
        node.arguments?.length >= 1 &&
        isParcelModuleMapObject(node.arguments[0]) &&
        !visitedNodes.has(node.arguments[0])
      ) {
        const mapObj = node.arguments[0];
        visitedNodes.add(mapObj);
        for (const prop of mapObj.properties) {
          const fnNode = prop.value.elements[0];
          const depObj = prop.value.elements[1];
          const depMap: Record<string, string> = {};
          for (const dp of depObj.properties || []) {
            if (dp.type === 'Property') {
              depMap[getPropertyKeyName(dp)] = String(dp.value?.value ?? '');
            }
          }
          extracted.push({
            rawId: getPropertyKeyName(prop),
            bundlerType: 'parcel',
            fnOrBlockNode: fnNode,
            originChunkUrl: chunkUrl,
            startOffset: fnNode.start ?? 0,
            endOffset: fnNode.end ?? 0,
            startLine: fnNode.loc?.start?.line ?? 1,
            endLine: fnNode.loc?.end?.line ?? 1,
            parcelDepMap: depMap,
          });
        }
        return;
      }

      // 4. Webpack IIFE: (function(modules) { ... })({ modId: fn }) or ([fn0, fn1])
      if (isModuleFactoryFunction(node.callee) && node.arguments?.length === 1) {
        const arg = node.arguments[0];
        if (isWebpackModuleMapObject(arg) && !visitedNodes.has(arg)) {
          visitedNodes.add(arg);
          for (const prop of arg.properties) {
            extracted.push({
              rawId: getPropertyKeyName(prop),
              bundlerType: 'webpack',
              fnOrBlockNode: prop.value,
              originChunkUrl: chunkUrl,
              startOffset: prop.value.start ?? 0,
              endOffset: prop.value.end ?? 0,
              startLine: prop.value.loc?.start?.line ?? 1,
              endLine: prop.value.loc?.end?.line ?? 1,
            });
          }
        } else if (
          arg?.type === 'ArrayExpression' &&
          arg.elements.length > 0 &&
          arg.elements.every((el: AstNode) => !el || isModuleFactoryFunction(el)) &&
          !visitedNodes.has(arg)
        ) {
          visitedNodes.add(arg);
          arg.elements.forEach((el: AstNode, idx: number) => {
            if (!el) return;
            extracted.push({
              rawId: String(idx),
              bundlerType: 'webpack',
              fnOrBlockNode: el,
              originChunkUrl: chunkUrl,
              startOffset: el.start ?? 0,
              endOffset: el.end ?? 0,
              startLine: el.loc?.start?.line ?? 1,
              endLine: el.loc?.end?.line ?? 1,
            });
          });
        }
      }
    },
    VariableDeclarator(node: AstNode) {
      // Webpack 5 top-level var __webpack_modules__ = { ... }
      if (
        node.id?.type === 'Identifier' &&
        (node.id.name.includes('webpack_modules') || node.id.name === 'modules') &&
        isWebpackModuleMapObject(node.init) &&
        !visitedNodes.has(node.init)
      ) {
        visitedNodes.add(node.init);
        for (const prop of node.init.properties) {
          extracted.push({
            rawId: getPropertyKeyName(prop),
            bundlerType: 'webpack',
            fnOrBlockNode: prop.value,
            originChunkUrl: chunkUrl,
            startOffset: prop.value.start ?? 0,
            endOffset: prop.value.end ?? 0,
            startLine: prop.value.loc?.start?.line ?? 1,
            endLine: prop.value.loc?.end?.line ?? 1,
          });
        }
      }
    },
  });

  return extracted;
}

function inferModuleCategoryAndName(
  rawId: string,
  bodyCode: string,
  exportedSymbols: string[],
  fallbackIndex: number
): {
  category: UnpackedModuleRecord['category'];
  baseName: string;
} {
  let category: UnpackedModuleRecord['category'] = 'core';
  if (
    /\b(fetch|XMLHttpRequest|WebSocket|EventSource)\b/.test(bodyCode) ||
    /['"`]\/api\//.test(bodyCode) ||
    /graphql/i.test(bodyCode)
  ) {
    category = 'api';
  } else if (
    /\b(createElement|jsx|jsxs|Fragment)\b/.test(bodyCode) ||
    /className\s*:/.test(bodyCode)
  ) {
    category = 'components';
  } else if (
    /\b(useState|useEffect|useMemo|useCallback|useRef|useReducer)\b/.test(bodyCode)
  ) {
    category = 'hooks';
  } else if (
    /\b(localStorage|sessionStorage|indexedDB|createStore|dispatch|subscribe)\b/.test(
      bodyCode
    )
  ) {
    category = 'store';
  } else {
    category = 'utils';
  }

  // Prefer path-like rawId if esbuild/webpack named module (e.g. "./src/api/workflows.ts")
  if (/[a-zA-Z]/.test(rawId) && (rawId.includes('/') || rawId.includes('.'))) {
    const cleaned = rawId
      .replace(/^\.?\/+/, '')
      .replace(/^src\//, '')
      .replace(/\.(tsx?|jsx?|mjs|cjs)$/, '')
      .split('/')
      .pop();
    if (cleaned && /^[A-Za-z0-9_-]+$/.test(cleaned) && cleaned !== 'index') {
      return { category, baseName: cleaned };
    }
  }

  // Otherwise prefer primary exported symbol
  const meaningfulExport = exportedSymbols.find(
    (s) => s !== 'default' && s.length > 2
  );
  if (meaningfulExport) {
    return { category, baseName: meaningfulExport };
  }

  // Otherwise inspect declared function/class names
  const fnMatch = /\b(?:async\s+)?function\s+([A-Za-z_$][A-Za-z0-9_$]{2,})\b/.exec(
    bodyCode
  );
  if (fnMatch?.[1]) {
    return { category, baseName: fnMatch[1] };
  }

  const safeId = String(rawId).replace(/[^A-Za-z0-9_]/g, '') || String(fallbackIndex);
  return { category, baseName: `module_${safeId}` };
}

function convertFactoryToEsm(
  rawMod: RawExtractedModule,
  resolveModuleRelPath: (fromId: string, targetId: string) => string
): {
  esmSource: string;
  exportedSymbols: string[];
  importedModuleIds: string[];
} {
  const fn = rawMod.fnOrBlockNode;
  const params: AstNode[] = fn.params || [];

  // Webpack: (module, exports, __webpack_require__)
  // Parcel:  (require, module, exports)
  // esbuild: (exports, module)
  let moduleParam = '';
  let exportsParam = '';
  let requireParam = '';

  if (rawMod.bundlerType === 'parcel') {
    requireParam = params[0]?.name ?? '';
    moduleParam = params[1]?.name ?? '';
    exportsParam = params[2]?.name ?? '';
  } else if (rawMod.bundlerType === 'esbuild') {
    exportsParam = params[0]?.name ?? '';
    moduleParam = params[1]?.name ?? '';
  } else {
    moduleParam = params[0]?.name ?? '';
    exportsParam = params[1]?.name ?? '';
    requireParam = params[2]?.name ?? '';
  }

  let bodyStatements: AstNode[] = [];
  if (fn.body?.type === 'BlockStatement') {
    bodyStatements = [...fn.body.body];
  } else if (fn.body) {
    bodyStatements = [{ type: 'ReturnStatement', argument: fn.body }];
  }

  // Strip leading "use strict" directive
  // Expand top-level minified comma-sequence statements (e.g. `n.r(t), n.d(t, {...});`) first!
  const flattenedBodyStatements: AstNode[] = [];
  for (const s of bodyStatements) {
    if (
      s.type === 'ExpressionStatement' &&
      s.expression?.type === 'Literal' &&
      s.expression.value === 'use strict'
    ) {
      continue;
    }
    if (
      s.type === 'ExpressionStatement' &&
      s.expression?.type === 'SequenceExpression' &&
      Array.isArray(s.expression.expressions)
    ) {
      for (const expr of s.expression.expressions) {
        flattenedBodyStatements.push({
          type: 'ExpressionStatement',
          expression: expr,
        });
      }
    } else {
      flattenedBodyStatements.push(s);
    }
  }
  bodyStatements = flattenedBodyStatements;

  const exportedSymbols: string[] = [];
  const harmonyExportPairs: Array<{ local: string; exported: string }> = [];
  const importedModuleIds: string[] = [];
  const importDecls: string[] = [];
  const importedVarByTarget = new Map<string, string>();

  const registerImport = (rawSpec: string): string => {
    const targetId =
      rawMod.parcelDepMap?.[rawSpec] !== undefined
        ? rawMod.parcelDepMap[rawSpec]
        : rawSpec;
    if (!importedVarByTarget.has(targetId)) {
      const safeVar = `dep_${String(targetId).replace(/[^A-Za-z0-9_]/g, '_')}`;
      importedVarByTarget.set(targetId, safeVar);
      importedModuleIds.push(targetId);
      const relPath = resolveModuleRelPath(rawMod.rawId, targetId);
      importDecls.push(`import * as ${safeVar} from '${relPath}';`);
    }
    return importedVarByTarget.get(targetId)!;
  };

  // Walk and rewrite __webpack_require__ / require calls + harmony exports
  const cleanedStatements: AstNode[] = [];

  for (const stmt of bodyStatements) {
    // Strip __webpack_require__.r(exports) boilerplate
    if (
      requireParam &&
      stmt.type === 'ExpressionStatement' &&
      stmt.expression?.type === 'CallExpression' &&
      stmt.expression.callee?.type === 'MemberExpression' &&
      stmt.expression.callee.object?.name === requireParam &&
      stmt.expression.callee.property?.name === 'r'
    ) {
      continue;
    }

    // Extract __webpack_require__.d(exports, { ExportName: () => localIdent })
    if (
      requireParam &&
      stmt.type === 'ExpressionStatement' &&
      stmt.expression?.type === 'CallExpression' &&
      stmt.expression.callee?.type === 'MemberExpression' &&
      stmt.expression.callee.object?.name === requireParam &&
      stmt.expression.callee.property?.name === 'd' &&
      stmt.expression.arguments?.[1]?.type === 'ObjectExpression'
    ) {
      const defObj = stmt.expression.arguments[1];
      for (const prop of defObj.properties || []) {
        const expName = getPropertyKeyName(prop);
        let localName = expName;
        if (isModuleFactoryFunction(prop.value)) {
          if (prop.value.body?.type === 'Identifier') {
            localName = prop.value.body.name;
          } else if (
            prop.value.body?.type === 'BlockStatement' &&
            prop.value.body.body?.[0]?.type === 'ReturnStatement' &&
            prop.value.body.body[0].argument?.type === 'Identifier'
          ) {
            localName = prop.value.body.body[0].argument.name;
          }
        }
        harmonyExportPairs.push({ local: localName, exported: expName });
        exportedSymbols.push(expName);
      }
      continue;
    }

    // Convert module.exports = expr -> export default expr
    if (
      moduleParam &&
      stmt.type === 'ExpressionStatement' &&
      stmt.expression?.type === 'AssignmentExpression' &&
      stmt.expression.left?.type === 'MemberExpression' &&
      stmt.expression.left.object?.name === moduleParam &&
      stmt.expression.left.property?.name === 'exports'
    ) {
      exportedSymbols.push('default');
      cleanedStatements.push({
        type: 'ExportDefaultDeclaration',
        declaration: stmt.expression.right,
      });
      continue;
    }

    // Convert exports.foo = expr -> export const foo = expr
    if (
      exportsParam &&
      stmt.type === 'ExpressionStatement' &&
      stmt.expression?.type === 'AssignmentExpression' &&
      stmt.expression.left?.type === 'MemberExpression' &&
      stmt.expression.left.object?.name === exportsParam &&
      stmt.expression.left.property?.type === 'Identifier'
    ) {
      const propName = stmt.expression.left.property.name;
      if (propName === '__esModule') continue;
      if (propName === 'default') {
        exportedSymbols.push('default');
        cleanedStatements.push({
          type: 'ExportDefaultDeclaration',
          declaration: stmt.expression.right,
        });
      } else {
        exportedSymbols.push(propName);
        cleanedStatements.push({
          type: 'ExportNamedDeclaration',
          declaration: {
            type: 'VariableDeclaration',
            kind: 'const',
            declarations: [
              {
                type: 'VariableDeclarator',
                id: { type: 'Identifier', name: propName },
                init: stmt.expression.right,
              },
            ],
          },
          specifiers: [],
          source: null,
        });
      }
      continue;
    }

    cleanedStatements.push(stmt);
  }

  // Rewrite remaining requireParam(id) calls inside AST expressions
  const tempProgram: AstNode = { type: 'Program', body: cleanedStatements };
  if (requireParam) {
    walk.simple(tempProgram as any, {
      CallExpression(callNode: AstNode) {
        if (
          callNode.callee?.type === 'Identifier' &&
          callNode.callee.name === requireParam &&
          callNode.arguments?.length === 1 &&
          callNode.arguments[0]?.type === 'Literal'
        ) {
          const spec = String(callNode.arguments[0].value);
          const importedIdent = registerImport(spec);
          callNode.type = 'Identifier';
          callNode.name = importedIdent;
          delete callNode.callee;
          delete callNode.arguments;
        } else if (
          callNode.callee?.type === 'MemberExpression' &&
          callNode.callee.object?.name === requireParam &&
          callNode.callee.property?.name === 'n' &&
          callNode.arguments?.length === 1
        ) {
          // __webpack_require__.n(mod) default interop -> () => mod.default ?? mod
          const inner = callNode.arguments[0];
          Object.assign(callNode, {
            type: 'ArrowFunctionExpression',
            params: [],
            expression: true,
            body: inner,
          });
        }
      },
    });
  }

  let generatedBody = '';
  try {
    generatedBody = generate(tempProgram);
  } catch {
    generatedBody = '';
  }

  const exportTailLines: string[] = [];
  if (harmonyExportPairs.length > 0) {
    const specs = harmonyExportPairs.map((p) =>
      p.local === p.exported ? p.local : `${p.local} as ${p.exported}`
    );
    exportTailLines.push(`export { ${specs.join(', ')} };`);
  }

  const esmSource = [
    ...importDecls,
    generatedBody,
    ...exportTailLines,
  ]
    .filter(Boolean)
    .join('\n\n');

  return { esmSource, exportedSymbols, importedModuleIds };
}

function computeRelativeModuleImport(fromPath: string, toPath: string): string {
  const fromParts = fromPath.split('/').slice(0, -1);
  const toParts = toPath.split('/');
  let common = 0;
  while (
    common < fromParts.length &&
    common < toParts.length &&
    fromParts[common] === toParts[common]
  ) {
    common++;
  }
  const upCount = fromParts.length - common;
  const relPrefix = upCount === 0 ? './' : '../'.repeat(upCount);
  return relPrefix + toParts.slice(common).join('/');
}

function unwrapTopLevelIife(ast: AstNode): AstNode[] {
  if (
    ast.body?.length === 1 &&
    ast.body[0].type === 'ExpressionStatement'
  ) {
    let expr = ast.body[0].expression;
    if (expr.type === 'UnaryExpression' && ['!', '~', '+', '-', 'void'].includes(expr.operator)) {
      expr = expr.argument;
    }
    if (
      expr?.type === 'CallExpression' &&
      isModuleFactoryFunction(expr.callee) &&
      expr.arguments.length === 0 &&
      expr.callee.body?.type === 'BlockStatement'
    ) {
      return expr.callee.body.body;
    }
  }
  return ast.body || [];
}

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function quickContentHash(str: string): string {
  let h = 2166136261;
  const step = Math.max(1, Math.floor(str.length / 4096));
  for (let i = 0; i < str.length; i += step) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return `${str.length}:${(h >>> 0).toString(16)}`;
}

export async function runStage2BundleUnpacking(
  scripts: CapturedScriptChunk[],
  coveredSourceMapUrls: Set<string>,
  onProgress?: (detail: string, ratio?: number) => void
): Promise<UnpackedModuleRecord[]> {
  const results: UnpackedModuleRecord[] = [];
  const usedPaths = new Set<string>();
  const seenChunkKeys = new Set<string>();

  const allocateUniquePath = (
    category: UnpackedModuleRecord['category'],
    baseName: string
  ): string => {
    const cleanBase =
      baseName.replace(/[^A-Za-z0-9_-]/g, '_') || 'module';
    let candidate = `frontend/src/modules/${category}/${cleanBase}.js`;
    let suffix = 2;
    while (usedPaths.has(candidate)) {
      candidate = `frontend/src/modules/${category}/${cleanBase}_${suffix}.js`;
      suffix++;
    }
    usedPaths.add(candidate);
    return candidate;
  };

  // Deduplicate scripts captured by both Stealth hooks and Deep Capture CDP
  const uniqueScripts = scripts.filter((s) => {
    if (!s.source || !s.source.trim()) return false;
    const normUrl = s.url ? s.url.split('#')[0] : '';
    const key =
      normUrl && !s.inline
        ? `url:${normUrl}`
        : `hash:${quickContentHash(s.source)}`;
    if (seenChunkKeys.has(key)) return false;
    seenChunkKeys.add(key);
    return true;
  });

  for (let sIdx = 0; sIdx < uniqueScripts.length; sIdx++) {
    const script = uniqueScripts[sIdx];

    // Even if covered by source map, we still skip redundant unbundling only when first-party sources were recovered
    if (coveredSourceMapUrls.has(script.url)) {
      continue;
    }

    const chunkRatio = (sIdx + 1) / Math.max(1, uniqueScripts.length);
    onProgress?.(
      `Unpacking chunk ${sIdx + 1}/${uniqueScripts.length}: ${
        script.url?.split('/').pop()?.split('?')[0] || `inline-script-${sIdx + 1}`
      }`,
      chunkRatio
    );
    await yieldToEventLoop();

    // Guard gigantic >12 MB monolithic vendor bundles from exhausting Worker AST heap
    if (script.source.length > 12 * 1024 * 1024) {
      const fallbackPath = allocateUniquePath('core', `large_bundle_${sIdx + 1}`);
      results.push({
        moduleId: `large_${sIdx + 1}`,
        outputPath: fallbackPath,
        category: 'core',
        bundlerType: 'vite-esm',
        originChunkUrl: script.url,
        originStartOffset: 0,
        originEndOffset: script.source.length,
        originStartLine: 1,
        originEndLine: script.source.split('\n').length,
        exportedSymbols: [],
        importedModuleIds: [],
        code: script.source,
      });
      continue;
    }

    const ast = parseJsAst(script.source);
    if (!ast) {
      // Fallback formatting for non-standard script text
      const fallbackPath = allocateUniquePath('core', `script_${sIdx + 1}`);
      results.push({
        moduleId: `raw_${sIdx + 1}`,
        outputPath: fallbackPath,
        category: 'core',
        bundlerType: script.inline ? 'inline-script' : 'vite-esm',
        originChunkUrl: script.url,
        originStartOffset: 0,
        originEndOffset: script.source.length,
        originStartLine: 1,
        originEndLine: script.source.split('\n').length,
        exportedSymbols: [],
        importedModuleIds: [],
        code: await unminifyAndFormatJs(script.source),
      });
      continue;
    }

    const bundlerModules = extractBundlerModulesFromAst(ast, script.url);

    if (bundlerModules.length > 0) {
      // Pass 1: Pre-assign deterministic output paths for every module ID in this bundle so cross-module imports resolve accurately!
      const pathByModuleId = new Map<string, { path: string; category: UnpackedModuleRecord['category'] }>();

      bundlerModules.forEach((rawMod, idx) => {
        let previewBody = '';
        try {
          previewBody = generate(rawMod.fnOrBlockNode);
        } catch {
          previewBody = '';
        }
        const { category, baseName } = inferModuleCategoryAndName(
          rawMod.rawId,
          previewBody,
          [],
          idx + 1
        );
        const outPath = allocateUniquePath(category, baseName);
        pathByModuleId.set(rawMod.rawId, { path: outPath, category });
      });

      // Pass 2: Convert each factory to clean ESM, unminify AST, format with Prettier, and split >800 lines
      const isHighModuleCountBundle = bundlerModules.length > 80;
      for (let mIdx = 0; mIdx < bundlerModules.length; mIdx++) {
        if (mIdx > 0 && mIdx % 25 === 0) {
          await yieldToEventLoop();
        }
        const rawMod = bundlerModules[mIdx];
        const assigned = pathByModuleId.get(rawMod.rawId)!;

        const { esmSource, exportedSymbols, importedModuleIds } =
          convertFactoryToEsm(rawMod, (_fromId, targetId) => {
            const targetAssigned = pathByModuleId.get(targetId);
            if (targetAssigned) {
              return computeRelativeModuleImport(assigned.path, targetAssigned.path);
            }
            return `./external_${String(targetId).replace(/[^A-Za-z0-9_-]/g, '_')}.js`;
          });

        // Use full Prettier on API modules and normal bundles; use fast 2-space AST codegen on 80+ module mega-bundles to prevent multi-minute stalls
        const formatted =
          isHighModuleCountBundle && assigned.category !== 'api'
            ? unminifyJsAstFormattedFast(esmSource)
            : await unminifyAndFormatJs(esmSource);
        const splitParts = isHighModuleCountBundle
          ? [{ path: assigned.path, code: formatted }]
          : await splitLargeModuleByAst(assigned.path, formatted, 800);

        for (let pIdx = 0; pIdx < splitParts.length; pIdx++) {
          const part = splitParts[pIdx];
          results.push({
            moduleId:
              pIdx === 0 ? rawMod.rawId : `${rawMod.rawId}#part${pIdx}`,
            outputPath: part.path,
            category: assigned.category,
            bundlerType: rawMod.bundlerType,
            originChunkUrl: rawMod.originChunkUrl,
            originStartOffset: rawMod.startOffset,
            originEndOffset: rawMod.endOffset,
            originStartLine: rawMod.startLine,
            originEndLine: rawMod.endLine,
            exportedSymbols: pIdx === 0 ? exportedSymbols : [],
            importedModuleIds: pIdx === 0 ? importedModuleIds : [],
            code: part.code,
          });
        }
      }
    } else {
      // Vite / Rollup / ESM or IIFE bundle without numeric module map
      const unwrappedStmts = unwrapTopLevelIife(ast);
      const unwrappedProgram: AstNode = {
        type: 'Program',
        body: unwrappedStmts,
      };
      let rawGenerated = script.source;
      try {
        rawGenerated = generate(unwrappedProgram);
      } catch {
        rawGenerated = script.source;
      }

      const urlChunkName = (() => {
        if (!script.url || script.inline) return `inline_${sIdx + 1}`;
        const lastSeg = script.url.split('?')[0]?.split('/').pop() || `chunk_${sIdx + 1}`;
        return lastSeg.replace(/\.(m?js|tsx?)$/i, '');
      })();

      const { category, baseName } = inferModuleCategoryAndName(
        urlChunkName,
        rawGenerated,
        [],
        sIdx + 1
      );
      const outPath = allocateUniquePath(category, baseName);
      const formatted = await unminifyAndFormatJs(rawGenerated);
      const splitParts = await splitLargeModuleByAst(outPath, formatted, 800);

      for (let pIdx = 0; pIdx < splitParts.length; pIdx++) {
        const part = splitParts[pIdx];
        results.push({
          moduleId: pIdx === 0 ? urlChunkName : `${urlChunkName}#part${pIdx}`,
          outputPath: part.path,
          category,
          bundlerType: script.inline ? 'inline-script' : 'vite-esm',
          originChunkUrl: script.url,
          originStartOffset: 0,
          originEndOffset: script.source.length,
          originStartLine: 1,
          originEndLine: script.source.split('\n').length,
          exportedSymbols: [],
          importedModuleIds: [],
          code: part.code,
        });
      }
    }
  }

  return results;
}
