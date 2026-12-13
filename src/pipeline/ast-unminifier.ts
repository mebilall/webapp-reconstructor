import * as acorn from 'acorn';
import { generate } from 'astring';
import * as prettier from 'prettier/standalone';
import babelPlugin from 'prettier/plugins/babel';
import estreePlugin from 'prettier/plugins/estree';
import postcssPlugin from 'prettier/plugins/postcss';
import htmlPlugin from 'prettier/plugins/html';
import typescriptPlugin from 'prettier/plugins/typescript';

/* eslint-disable @typescript-eslint/no-explicit-any */
type AstNode = { type: string; [key: string]: any };

const VALID_IDENTIFIER_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const JS_RESERVED_WORDS = new Set([
  'break', 'case', 'catch', 'class', 'const', 'continue', 'debugger', 'default',
  'delete', 'do', 'else', 'enum', 'export', 'extends', 'false', 'finally', 'for',
  'function', 'if', 'import', 'in', 'instanceof', 'new', 'null', 'return', 'super',
  'switch', 'this', 'throw', 'true', 'try', 'typeof', 'var', 'void', 'while',
  'with', 'yield', 'let', 'static', 'implements', 'interface', 'package', 'private',
  'protected', 'public', 'await', 'async',
]);

function isValidIdentifier(name: string): boolean {
  return VALID_IDENTIFIER_RE.test(name) && !JS_RESERVED_WORDS.has(name);
}

export function parseJsAst(code: string): AstNode | null {
  try {
    return acorn.parse(code, {
      ecmaVersion: 'latest',
      sourceType: 'module',
      locations: true,
      allowReturnOutsideFunction: true,
      allowImportExportEverywhere: true,
    }) as unknown as AstNode;
  } catch {
    try {
      return acorn.parse(code, {
        ecmaVersion: 'latest',
        sourceType: 'script',
        locations: true,
        allowReturnOutsideFunction: true,
      }) as unknown as AstNode;
    } catch {
      return null;
    }
  }
}

function makeBlock(statements: AstNode[]): AstNode {
  return {
    type: 'BlockStatement',
    body: statements,
  };
}

function ternaryToIfStatement(
  condExpr: AstNode,
  mode: 'statement' | 'return'
): AstNode {
  const wrapBranch = (branch: AstNode): AstNode => {
    if (branch.type === 'ConditionalExpression') {
      return ternaryToIfStatement(branch, mode);
    }
    if (mode === 'return') {
      return makeBlock([{ type: 'ReturnStatement', argument: branch }]);
    }
    if (branch.type === 'SequenceExpression') {
      return makeBlock(
        branch.expressions.map((expr: AstNode) => ({
          type: 'ExpressionStatement',
          expression: expr,
        }))
      );
    }
    return makeBlock([{ type: 'ExpressionStatement', expression: branch }]);
  };

  return {
    type: 'IfStatement',
    test: condExpr.test,
    consequent: wrapBranch(condExpr.consequent),
    alternate: condExpr.alternate ? wrapBranch(condExpr.alternate) : null,
  };
}

function collectScopeIdentifiers(node: AstNode, out: Set<string>): void {
  if (!node || typeof node !== 'object') return;
  if (node.type === 'Identifier' && typeof node.name === 'string') {
    out.add(node.name);
  }
  for (const key of Object.keys(node)) {
    if (key === 'loc' || key === 'start' || key === 'end') continue;
    const val = node[key];
    if (Array.isArray(val)) {
      for (const child of val) {
        if (child && typeof child === 'object') {
          collectScopeIdentifiers(child, out);
        }
      }
    } else if (val && typeof val === 'object') {
      collectScopeIdentifiers(val, out);
    }
  }
}

function renameIdentifierInScope(
  node: AstNode,
  oldName: string,
  newName: string,
  isRootScope = false
): void {
  if (!node || typeof node !== 'object') return;

  // Stop if a nested function or catch shadows oldName
  if (!isRootScope) {
    if (
      node.type === 'FunctionDeclaration' ||
      node.type === 'FunctionExpression' ||
      node.type === 'ArrowFunctionExpression'
    ) {
      const shadows = (node.params || []).some(
        (p: AstNode) => p.type === 'Identifier' && p.name === oldName
      );
      if (shadows) return;
    }
    if (
      node.type === 'CatchClause' &&
      node.param?.type === 'Identifier' &&
      node.param.name === oldName
    ) {
      return;
    }
  }

  if (node.type === 'Identifier' && node.name === oldName) {
    node.name = newName;
    return;
  }

  if (node.type === 'MemberExpression') {
    renameIdentifierInScope(node.object, oldName, newName, false);
    if (node.computed) {
      renameIdentifierInScope(node.property, oldName, newName, false);
    }
    return;
  }

  if (node.type === 'Property') {
    if (node.shorthand && node.key?.type === 'Identifier' && node.key.name === oldName) {
      node.shorthand = false;
      renameIdentifierInScope(node.value, oldName, newName, false);
      return;
    }
    if (node.computed) {
      renameIdentifierInScope(node.key, oldName, newName, false);
    }
    renameIdentifierInScope(node.value, oldName, newName, false);
    return;
  }

  for (const key of Object.keys(node)) {
    if (key === 'loc' || key === 'start' || key === 'end') continue;
    const val = node[key];
    if (Array.isArray(val)) {
      for (const child of val) {
        if (child && typeof child === 'object') {
          renameIdentifierInScope(child, oldName, newName, false);
        }
      }
    } else if (val && typeof val === 'object') {
      renameIdentifierInScope(val, oldName, newName, false);
    }
  }
}

function safeRenameParam(
  fnOrCatchNode: AstNode,
  paramNode: AstNode,
  desiredName: string
): void {
  if (!paramNode || paramNode.type !== 'Identifier') return;
  if (paramNode.name.length > 1) return; // Keep existing descriptive names
  const used = new Set<string>();
  collectScopeIdentifiers(fnOrCatchNode, used);
  let candidate = desiredName;
  if (used.has(candidate)) {
    candidate = `${desiredName}Val`;
    if (used.has(candidate)) return;
  }
  renameIdentifierInScope(fnOrCatchNode, paramNode.name, candidate, true);
}

function isConstantLike(node: AstNode): boolean {
  if (!node) return false;
  if (node.type === 'Literal') return true;
  if (node.type === 'Identifier' && node.name === 'undefined') return true;
  return false;
}

function transformExpression(node: AstNode | null): AstNode | null {
  if (!node || typeof node !== 'object') return node;

  // Recurse children first (post-order expression normalization)
  for (const key of Object.keys(node)) {
    if (key === 'loc' || key === 'start' || key === 'end') continue;
    const val = node[key];
    if (Array.isArray(val)) {
      if (key === 'body' && (node.type === 'BlockStatement' || node.type === 'Program')) {
        node[key] = transformStatementList(val);
      } else {
        node[key] = val.map((item) =>
          item && typeof item === 'object' ? transformNode(item) : item
        );
      }
    } else if (val && typeof val === 'object') {
      node[key] = transformNode(val);
    }
  }

  // 1. void 0 -> undefined
  if (node.type === 'UnaryExpression' && node.operator === 'void') {
    if (node.argument?.type === 'Literal') {
      return { type: 'Identifier', name: 'undefined' };
    }
  }

  // 2. !0 -> true, !1 -> false
  if (node.type === 'UnaryExpression' && node.operator === '!') {
    if (node.argument?.type === 'Literal') {
      if (node.argument.value === 0) {
        return { type: 'Literal', value: true, raw: 'true' };
      }
      if (node.argument.value === 1) {
        return { type: 'Literal', value: false, raw: 'false' };
      }
    }
  }

  // 3. Yoda conditions: null === x -> x === null, "string" === typeof x -> typeof x === "string"
  if (
    node.type === 'BinaryExpression' &&
    ['===', '!==', '==', '!='].includes(node.operator) &&
    isConstantLike(node.left) &&
    !isConstantLike(node.right)
  ) {
    return {
      ...node,
      left: node.right,
      right: node.left,
    };
  }

  // 4. Static bracket property access: obj["saveWorkflow"] -> obj.saveWorkflow
  if (
    node.type === 'MemberExpression' &&
    node.computed &&
    node.property?.type === 'Literal' &&
    typeof node.property.value === 'string' &&
    isValidIdentifier(node.property.value)
  ) {
    return {
      ...node,
      computed: false,
      property: { type: 'Identifier', name: node.property.value },
    };
  }

  // 5. Contextual callback parameter unmangling on array/promise/DOM methods
  if (
    node.type === 'CallExpression' &&
    node.callee?.type === 'MemberExpression' &&
    node.callee.property?.type === 'Identifier'
  ) {
    const method = node.callee.property.name;
    const firstArg = node.arguments?.[0];
    const isCallback =
      firstArg &&
      (firstArg.type === 'ArrowFunctionExpression' ||
        firstArg.type === 'FunctionExpression');

    if (isCallback) {
      if (['map', 'filter', 'forEach', 'find', 'findIndex', 'some', 'every'].includes(method)) {
        if (firstArg.params[0]) safeRenameParam(firstArg, firstArg.params[0], 'item');
        if (firstArg.params[1]) safeRenameParam(firstArg, firstArg.params[1], 'index');
      } else if (method === 'reduce') {
        if (firstArg.params[0]) safeRenameParam(firstArg, firstArg.params[0], 'acc');
        if (firstArg.params[1]) safeRenameParam(firstArg, firstArg.params[1], 'item');
      } else if (method === 'then') {
        if (firstArg.params[0]) safeRenameParam(firstArg, firstArg.params[0], 'res');
      } else if (method === 'catch') {
        if (firstArg.params[0]) safeRenameParam(firstArg, firstArg.params[0], 'err');
      }
    }

    if (method === 'addEventListener' && node.arguments?.length >= 2) {
      const handler = node.arguments[1];
      if (
        handler &&
        (handler.type === 'ArrowFunctionExpression' ||
          handler.type === 'FunctionExpression') &&
        handler.params[0]
      ) {
        safeRenameParam(handler, handler.params[0], 'event');
      }
    }
  }

  return node;
}

function transformNode(node: AstNode): AstNode {
  if (!node || typeof node !== 'object') return node;

  if (node.type === 'CatchClause' && node.param?.type === 'Identifier') {
    safeRenameParam(node, node.param, 'error');
  }

  // Heuristic: function(e) { e.preventDefault() } -> function(event)
  if (
    (node.type === 'FunctionDeclaration' ||
      node.type === 'FunctionExpression' ||
      node.type === 'ArrowFunctionExpression') &&
    node.params?.length === 1 &&
    node.params[0]?.type === 'Identifier' &&
    node.params[0].name.length === 1
  ) {
    const pName = node.params[0].name;
    const codePreview = (() => {
      try {
        return generate(node.body);
      } catch {
        return '';
      }
    })();
    if (
      codePreview.includes(`${pName}.preventDefault`) ||
      codePreview.includes(`${pName}.stopPropagation`) ||
      codePreview.includes(`${pName}.currentTarget`)
    ) {
      safeRenameParam(node, node.params[0], 'event');
    }
  }

  // Ensure IfStatement branches are always BlockStatements for clarity
  if (node.type === 'IfStatement') {
    node.test = transformExpression(node.test);
    node.consequent = transformNode(node.consequent);
    if (node.consequent && node.consequent.type !== 'BlockStatement') {
      node.consequent = makeBlock(transformStatementList([node.consequent]));
    }
    if (node.alternate) {
      node.alternate = transformNode(node.alternate);
      if (
        node.alternate.type !== 'BlockStatement' &&
        node.alternate.type !== 'IfStatement'
      ) {
        node.alternate = makeBlock(transformStatementList([node.alternate]));
      }
    }
    return node;
  }

  // Convert concise arrow functions whose body is a comma sequence into block statements
  if (
    node.type === 'ArrowFunctionExpression' &&
    node.body &&
    node.body.type === 'SequenceExpression'
  ) {
    const exprs = node.body.expressions.map((e: AstNode) => transformExpression(e));
    const leading = exprs.slice(0, -1).map((e: AstNode) => ({
      type: 'ExpressionStatement',
      expression: e,
    }));
    const last = exprs[exprs.length - 1];
    node.expression = false;
    node.body = makeBlock([
      ...transformStatementList(leading),
      { type: 'ReturnStatement', argument: last },
    ]);
    return node;
  }

  return transformExpression(node) ?? node;
}

function transformStatementList(statements: AstNode[]): AstNode[] {
  const output: AstNode[] = [];

  for (const rawStmt of statements) {
    const stmt = transformNode(rawStmt);
    if (!stmt) continue;

    // Split ExpressionStatement comma sequences: (a(), b(), c()); -> a(); b(); c();
    if (stmt.type === 'ExpressionStatement' && stmt.expression) {
      const expr = stmt.expression;

      if (expr.type === 'SequenceExpression' && Array.isArray(expr.expressions)) {
        const expanded = expr.expressions.map((sub: AstNode) => ({
          type: 'ExpressionStatement',
          expression: sub,
        }));
        output.push(...transformStatementList(expanded));
        continue;
      }

      // Minified ternary statement -> if / else if / else
      if (expr.type === 'ConditionalExpression') {
        output.push(transformNode(ternaryToIfStatement(expr, 'statement')));
        continue;
      }

      // Short-circuit && / || used as statement -> explicit if (...)
      if (
        expr.type === 'LogicalExpression' &&
        (expr.operator === '&&' || expr.operator === '||')
      ) {
        const test =
          expr.operator === '&&'
            ? expr.left
            : { type: 'UnaryExpression', operator: '!', prefix: true, argument: expr.left };
        const ifStmt = {
          type: 'IfStatement',
          test,
          consequent: makeBlock(
            transformStatementList([
              { type: 'ExpressionStatement', expression: expr.right },
            ])
          ),
          alternate: null,
        };
        output.push(ifStmt);
        continue;
      }
    }

    // Split ReturnStatement comma sequences: return (a(), b(), res); -> a(); b(); return res;
    if (stmt.type === 'ReturnStatement' && stmt.argument) {
      if (
        stmt.argument.type === 'SequenceExpression' &&
        stmt.argument.expressions.length > 1
      ) {
        const exprs: AstNode[] = stmt.argument.expressions;
        const leading = exprs.slice(0, -1).map((e) => ({
          type: 'ExpressionStatement',
          expression: e,
        }));
        output.push(...transformStatementList(leading));
        const finalArg = exprs[exprs.length - 1];
        output.push(
          ...transformStatementList([{ type: 'ReturnStatement', argument: finalArg }])
        );
        continue;
      }

      // Nested ternary in return -> readable if / else if / else returns
      if (
        stmt.argument.type === 'ConditionalExpression' &&
        (stmt.argument.consequent?.type === 'ConditionalExpression' ||
          stmt.argument.alternate?.type === 'ConditionalExpression')
      ) {
        output.push(transformNode(ternaryToIfStatement(stmt.argument, 'return')));
        continue;
      }
    }

    // Split IfStatement comma sequence in test: if ((a(), b)) -> a(); if (b)
    if (
      stmt.type === 'IfStatement' &&
      stmt.test?.type === 'SequenceExpression' &&
      stmt.test.expressions.length > 1
    ) {
      const exprs: AstNode[] = stmt.test.expressions;
      const leading = exprs.slice(0, -1).map((e) => ({
        type: 'ExpressionStatement',
        expression: e,
      }));
      output.push(...transformStatementList(leading));
      stmt.test = exprs[exprs.length - 1];
      output.push(stmt);
      continue;
    }

    // Split multi-declarator var a=1, b=2, c=3 into individual declarations
    if (
      stmt.type === 'VariableDeclaration' &&
      Array.isArray(stmt.declarations) &&
      stmt.declarations.length > 1
    ) {
      for (const decl of stmt.declarations) {
        output.push({
          type: 'VariableDeclaration',
          kind: stmt.kind === 'var' ? 'let' : stmt.kind,
          declarations: [decl],
        });
      }
      continue;
    }

    output.push(stmt);
  }

  return output;
}

export function unminifyJsAst(code: string): string {
  const ast = parseJsAst(code);
  if (!ast) return code;
  try {
    ast.body = transformStatementList(ast.body || []);
    return generate(ast);
  } catch {
    return code;
  }
}

const MAX_PRETTIER_JS_CHARS = 160 * 1024;
const MAX_PRETTIER_CSS_CHARS = 160 * 1024;
const MAX_PRETTIER_HTML_CHARS = 140 * 1024;

export function unminifyJsAstFormattedFast(code: string): string {
  const ast = parseJsAst(code);
  if (!ast) return code;
  try {
    ast.body = transformStatementList(ast.body || []);
    return generate(ast, { indent: '  ', lineEnd: '\n' });
  } catch {
    return code;
  }
}

function formatLargeCssLinear(css: string): string {
  const out: string[] = [];
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  let inComment = false;
  let token = '';

  for (let i = 0; i < css.length; i++) {
    const ch = css[i];
    const next = css[i + 1];

    if (inComment) {
      token += ch;
      if (ch === '*' && next === '/') {
        token += '/';
        i++;
        inComment = false;
      }
      continue;
    }
    if (!inSingle && !inDouble && ch === '/' && next === '*') {
      inComment = true;
      token += '/*';
      i++;
      continue;
    }
    if (!inDouble && ch === "'" && css[i - 1] !== '\\') {
      inSingle = !inSingle;
      token += ch;
      continue;
    }
    if (!inSingle && ch === '"' && css[i - 1] !== '\\') {
      inDouble = !inDouble;
      token += ch;
      continue;
    }
    if (inSingle || inDouble) {
      token += ch;
      continue;
    }

    if (ch === '{') {
      out.push(`${'  '.repeat(depth)}${token.trim()} {`);
      token = '';
      depth++;
    } else if (ch === '}') {
      if (token.trim()) {
        out.push(`${'  '.repeat(depth)}${token.trim()};`);
        token = '';
      }
      depth = Math.max(0, depth - 1);
      out.push(`${'  '.repeat(depth)}}`);
    } else if (ch === ';') {
      if (token.trim()) {
        out.push(`${'  '.repeat(depth)}${token.trim()};`);
      }
      token = '';
    } else {
      token += ch;
    }
  }
  if (token.trim()) {
    out.push(token.trim());
  }
  return out.join('\n') + '\n';
}

export async function formatJsOrTs(
  code: string,
  isTypeScript = false
): Promise<string> {
  if (code.length > MAX_PRETTIER_JS_CHARS) {
    return isTypeScript ? code : unminifyJsAstFormattedFast(code);
  }
  try {
    return await prettier.format(code, {
      parser: isTypeScript ? 'typescript' : 'babel',
      plugins: [isTypeScript ? typescriptPlugin : babelPlugin, estreePlugin],
      printWidth: 96,
      singleQuote: true,
      semi: true,
      trailingComma: 'es5',
    });
  } catch {
    return code;
  }
}

export async function formatCss(css: string): Promise<string> {
  if (!css.trim()) return '';
  if (css.length > MAX_PRETTIER_CSS_CHARS) {
    return formatLargeCssLinear(css);
  }
  try {
    return await prettier.format(css, {
      parser: 'css',
      plugins: [postcssPlugin],
      printWidth: 100,
      singleQuote: true,
    });
  } catch {
    return formatLargeCssLinear(css);
  }
}

export async function formatHtml(html: string): Promise<string> {
  if (!html.trim()) return '';
  // Avoid multi-megabyte Prettier HTML+CSS+JS re-parse stalls on massive SaaS DOM trees (e.g. Webflow/Figma)
  if (html.length > MAX_PRETTIER_HTML_CHARS) {
    return html;
  }
  try {
    return await prettier.format(html, {
      parser: 'html',
      plugins: [htmlPlugin, postcssPlugin, babelPlugin, estreePlugin],
      printWidth: 110,
    });
  } catch {
    return html;
  }
}

export async function unminifyAndFormatJs(code: string): Promise<string> {
  if (code.length > MAX_PRETTIER_JS_CHARS) {
    return unminifyJsAstFormattedFast(code);
  }
  const unminified = unminifyJsAst(code);
  return formatJsOrTs(unminified, false);
}

function getDeclaredNames(stmt: AstNode): string[] {
  const names: string[] = [];
  const target =
    stmt.type === 'ExportNamedDeclaration' && stmt.declaration
      ? stmt.declaration
      : stmt;
  if (
    (target.type === 'FunctionDeclaration' || target.type === 'ClassDeclaration') &&
    target.id?.name
  ) {
    names.push(target.id.name);
  } else if (target.type === 'VariableDeclaration') {
    for (const d of target.declarations || []) {
      if (d.id?.type === 'Identifier') {
        names.push(d.id.name);
      }
    }
  }
  return names;
}

/**
 * Splits formatted JS files exceeding maxLines (~800) along top-level AST statement
 * boundaries while preserving imports and exporting shared top-level bindings.
 */
export async function splitLargeModuleByAst(
  modulePath: string,
  formattedCode: string,
  maxLines = 800
): Promise<Array<{ path: string; code: string }>> {
  const lineCount = formattedCode.split('\n').length;
  if (lineCount <= maxLines) {
    return [{ path: modulePath, code: formattedCode }];
  }

  const ast = parseJsAst(formattedCode);
  if (!ast || !Array.isArray(ast.body) || ast.body.length < 2) {
    return [{ path: modulePath, code: formattedCode }];
  }

  const importStmts: AstNode[] = [];
  const bodyStmts: AstNode[] = [];
  for (const stmt of ast.body) {
    if (stmt.type === 'ImportDeclaration') {
      importStmts.push(stmt);
    } else {
      bodyStmts.push(stmt);
    }
  }

  if (bodyStmts.length < 2) {
    return [{ path: modulePath, code: formattedCode }];
  }

  const importHeader = importStmts.map((s) => generate(s)).join('\n');
  const buckets: Array<{ stmts: AstNode[]; declared: string[]; lines: number }> = [];
  let current: { stmts: AstNode[]; declared: string[]; lines: number } = {
    stmts: [],
    declared: [],
    lines: 0,
  };

  const budgetLines = Math.max(120, Math.floor(maxLines * 0.72));
  for (const stmt of bodyStmts) {
    const snippet = generate(stmt);
    const declaredHere = getDeclaredNames(stmt);
    const estimatedLines = snippet.split('\n').length + 1 + declaredHere.length;
    if (current.stmts.length > 0 && current.lines + estimatedLines > budgetLines) {
      buckets.push(current);
      current = { stmts: [], declared: [], lines: 0 };
    }
    current.stmts.push(stmt);
    current.declared.push(...declaredHere);
    current.lines += estimatedLines;
  }
  if (current.stmts.length > 0) {
    buckets.push(current);
  }

  if (buckets.length <= 1) {
    return [{ path: modulePath, code: formattedCode }];
  }

  const baseNoExt = modulePath.replace(/\.(m?js|tsx?)$/, '');
  const ext = (/\.(m?js|tsx?)$/.exec(modulePath)?.[0]) || '.js';
  const results: Array<{ path: string; code: string }> = [];
  const barrelReExports: string[] = [];

  for (let i = 0; i < buckets.length; i++) {
    const bucket = buckets[i];
    const partFileName = `${baseNoExt.split('/').pop()}.part${i + 1}${ext}`;
    const partFullPath = `${baseNoExt}.part${i + 1}${ext}`;

    // Import declarations from earlier parts if referenced
    const bodyText = bucket.stmts.map((s) => generate(s)).join('\n\n');
    const crossImports: string[] = [];
    for (let prev = 0; prev < i; prev++) {
      const prevFile = `./${baseNoExt.split('/').pop()}.part${prev + 1}${ext}`;
      const needed = buckets[prev].declared.filter((name) =>
        new RegExp(`\\b${name}\\b`).test(bodyText)
      );
      if (needed.length > 0) {
        crossImports.push(`import { ${needed.join(', ')} } from '${prevFile}';`);
      }
    }

    const exportTail =
      bucket.declared.length > 0
        ? `\nexport { ${Array.from(new Set(bucket.declared)).join(', ')} };\n`
        : '';

    const combined = [importHeader, ...crossImports, bodyText, exportTail]
      .filter(Boolean)
      .join('\n\n');

    results.push({
      path: partFullPath,
      code: await formatJsOrTs(combined, ext.includes('ts')),
    });

    if (bucket.declared.length > 0) {
      barrelReExports.push(`export * from './${partFileName}';`);
    } else {
      barrelReExports.push(`import './${partFileName}';`);
    }
  }

  // Keep original module path as a clean barrel entrypoint so imports never break
  results.unshift({
    path: modulePath,
    code: await formatJsOrTs(barrelReExports.join('\n') + '\n', ext.includes('ts')),
  });

  return results;
}
