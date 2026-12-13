import { sanitizeJsonPayload } from '../shared/sanitizer';
import type {
  CapturedNetworkCall,
  DetectedAuthMechanism,
} from '../shared/types';
import { formatJsOrTs } from './ast-unminifier';
import type { EndpointAssignment } from './stage3-annotator';

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HEX_OBJECT_ID_RE = /^[0-9a-f]{24}$/i;
const PREFIXED_ID_RE = /^[a-z]{2,6}_[A-Za-z0-9]{6,}$/;
const ISO_DATE_RE =
  /^\d{4}-\d{2}-\d{2}(?:[T\s]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)?$/;

const ACTION_VERBS = new Set([
  'execute',
  'run',
  'trigger',
  'publish',
  'deploy',
  'export',
  'import',
  'webhook',
  'checkout',
  'subscribe',
  'cancel',
  'invite',
  'verify',
  'login',
  'logout',
  'refresh',
  'generate',
  'analyze',
  'sync',
  'search',
  'rpc',
]);

export interface InferredFieldSchema {
  name: string;
  kinds: Set<'string' | 'integer' | 'number' | 'boolean' | 'null' | 'array' | 'object'>;
  isUuid: boolean;
  isIsoDate: boolean;
  optional: boolean;
  arrayItemSchema?: InferredValueSchema;
  objectFields?: Map<string, InferredFieldSchema>;
}

export interface InferredValueSchema {
  kinds: Set<'string' | 'integer' | 'number' | 'boolean' | 'null' | 'array' | 'object'>;
  isUuid: boolean;
  isIsoDate: boolean;
  arrayItemSchema?: InferredValueSchema;
  objectFields?: Map<string, InferredFieldSchema>;
}

export interface NormalizedEndpointGroup {
  apiId: string;
  method: string;
  transport: CapturedNetworkCall['transport'];
  endpointTemplate: string; // e.g., /api/projects/:id or /graphql#GetProjects
  openApiPath: string; // e.g., /api/projects/{id}
  pathParams: string[];
  queryParamNames: Set<string>;
  graphqlOperationName?: string;
  targetKind: 'supabase-table' | 'supabase-edge-function' | 'supabase-realtime';
  targetName: string; // table name or edge function slug
  operationFnName: string;
  requestTypeName: string;
  responseTypeName: string;
  requestSchema: InferredValueSchema | null;
  responseSchema: InferredValueSchema | null;
  statusCodes: Set<number>;
  authMechanisms: DetectedAuthMechanism[];
  sampleRequestJson: unknown;
  sampleResponseJson: unknown;
  calls: CapturedNetworkCall[];
}

export interface BlueprintStageResult {
  endpoints: NormalizedEndpointGroup[];
  endpointByCallId: Map<string, EndpointAssignment>;
  typesTs: string;
  openApiYaml: string;
  apiClientAdapterTs: string;
  inferredSchemaSql: string;
  envExample: string;
  mockFixturesByPath: Record<string, string>;
  edgeFunctionsByPath: Record<string, string>;
  inferredTableNames: string[];
}

function singularize(word: string): string {
  const lower = word.toLowerCase();
  if (lower.endsWith('ies') && lower.length > 4) {
    return `${word.slice(0, -3)}y`;
  }
  if (lower.endsWith('ses') || lower.endsWith('xes') || lower.endsWith('zes')) {
    return word.slice(0, -2);
  }
  if (lower.endsWith('s') && !lower.endsWith('ss') && lower.length > 2) {
    return word.slice(0, -1);
  }
  return word;
}

function pluralize(word: string): string {
  const lower = word.toLowerCase();
  if (lower.endsWith('s')) return lower;
  if (lower.endsWith('y') && !/[aeiou]y$/.test(lower)) {
    return `${lower.slice(0, -1)}ies`;
  }
  return `${lower}s`;
}

function toPascalCase(input: string): string {
  const cleaned = input
    .replace(/[^A-Za-z0-9]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join('');
  return cleaned || 'ApiResource';
}

function toCamelCase(input: string): string {
  const pascal = toPascalCase(input);
  return pascal.charAt(0).toLowerCase() + pascal.slice(1);
}

function toSnakeCase(input: string): string {
  return input
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[^A-Za-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .toLowerCase();
}

function toKebabCase(input: string): string {
  return toSnakeCase(input).replace(/_/g, '-');
}

function isDynamicSegment(segment: string): boolean {
  if (!segment) return false;
  if (/^\d+$/.test(segment)) return true;
  if (UUID_RE.test(segment)) return true;
  if (HEX_OBJECT_ID_RE.test(segment)) return true;
  if (PREFIXED_ID_RE.test(segment)) return true;
  // Mixed alphanumeric hashes >= 16 chars
  if (
    segment.length >= 16 &&
    /[0-9]/.test(segment) &&
    /[a-zA-Z]/.test(segment) &&
    !/^[a-z-]+$/i.test(segment)
  ) {
    return true;
  }
  return false;
}

function tryParseJson(raw?: string): unknown | undefined {
  if (!raw || !raw.trim()) return undefined;
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

export function normalizeEndpointUrl(
  rawUrl: string,
  method: string,
  transport: CapturedNetworkCall['transport'],
  requestBody?: string
): {
  endpointTemplate: string;
  openApiPath: string;
  pathParams: string[];
  graphqlOperationName?: string;
  targetKind: NormalizedEndpointGroup['targetKind'];
  targetName: string;
} {
  let pathname = '/';
  try {
    const u = new URL(rawUrl, 'https://placeholder.local');
    pathname = u.pathname || '/';
  } catch {
    pathname = rawUrl.split('?')[0] || '/';
  }

  if (transport === 'websocket') {
    const channelSlug =
      toKebabCase(pathname.split('/').filter(Boolean).pop() || 'realtime') ||
      'realtime';
    return {
      endpointTemplate: pathname,
      openApiPath: pathname,
      pathParams: [],
      targetKind: 'supabase-realtime',
      targetName: channelSlug,
    };
  }

  // Check GraphQL operation grouping
  if (/\/graphql\/?$/i.test(pathname)) {
    const parsedReq = tryParseJson(requestBody) as
      | { operationName?: string; query?: string }
      | undefined;
    let opName = parsedReq?.operationName;
    if (!opName && typeof parsedReq?.query === 'string') {
      const m = /\b(?:query|mutation|subscription)\s+([A-Za-z0-9_]+)/.exec(
        parsedReq.query
      );
      opName = m?.[1];
    }
    const cleanOp = opName || 'GraphqlOperation';
    const isQuery =
      typeof parsedReq?.query === 'string' &&
      /^\s*query\b/i.test(parsedReq.query);
    return {
      endpointTemplate: `${pathname}#${cleanOp}`,
      openApiPath: `${pathname}/${cleanOp}`,
      pathParams: [],
      graphqlOperationName: cleanOp,
      targetKind: isQuery ? 'supabase-table' : 'supabase-edge-function',
      targetName: isQuery
        ? pluralize(toSnakeCase(cleanOp.replace(/^(get|list|fetch)/i, '') || 'records'))
        : toKebabCase(cleanOp),
    };
  }

  const rawSegments = pathname.split('/').filter(Boolean);
  const templateSegments: string[] = [];
  const openApiSegments: string[] = [];
  const pathParams: string[] = [];

  for (let i = 0; i < rawSegments.length; i++) {
    const seg = rawSegments[i];
    if (isDynamicSegment(seg)) {
      const prevStatic = rawSegments[i - 1];
      const paramBase =
        prevStatic && !isDynamicSegment(prevStatic) && prevStatic !== 'api'
          ? `${singularize(toCamelCase(prevStatic))}Id`
          : 'id';
      const paramName =
        pathParams.length === 0 && paramBase.endsWith('Id') ? 'id' : paramBase;
      pathParams.push(paramName);
      templateSegments.push(`:${paramName}`);
      openApiSegments.push(`{${paramName}}`);
    } else {
      templateSegments.push(seg);
      openApiSegments.push(seg);
    }
  }

  const endpointTemplate = '/' + templateSegments.join('/');
  const openApiPath = '/' + openApiSegments.join('/');

  // Classify CRUD table vs Edge Function
  const staticSegments = templateSegments.filter(
    (s) => !s.startsWith(':') && !['api', 'v1', 'v2', 'v3', 'rest'].includes(s.toLowerCase())
  );
  const lastSegment = templateSegments[templateSegments.length - 1] || '';
  const lastStatic = staticSegments[staticSegments.length - 1] || 'items';

  const isRpcOrAction =
    transport === 'eventsource' ||
    ACTION_VERBS.has(lastStatic.toLowerCase()) ||
    (!lastSegment.startsWith(':') &&
      method.toUpperCase() === 'POST' &&
      templateSegments.some((s) => s.startsWith(':')));

  if (isRpcOrAction) {
    const fnSlug = toKebabCase(staticSegments.slice(-2).join('-')) || 'rpc-action';
    return {
      endpointTemplate,
      openApiPath,
      pathParams,
      targetKind: 'supabase-edge-function',
      targetName: fnSlug,
    };
  }

  const tableName = pluralize(toSnakeCase(lastStatic)) || 'records';
  return {
    endpointTemplate,
    openApiPath,
    pathParams,
    targetKind: 'supabase-table',
    targetName: tableName,
  };
}

function createEmptyValueSchema(): InferredValueSchema {
  return {
    kinds: new Set(),
    isUuid: true,
    isIsoDate: true,
  };
}

function mergeValueIntoSchema(
  target: InferredValueSchema,
  value: unknown
): InferredValueSchema {
  if (value === null || value === undefined) {
    target.kinds.add('null');
    return target;
  }
  if (typeof value === 'boolean') {
    target.kinds.add('boolean');
    target.isUuid = false;
    target.isIsoDate = false;
    return target;
  }
  if (typeof value === 'number') {
    target.kinds.add(Number.isInteger(value) ? 'integer' : 'number');
    target.isUuid = false;
    target.isIsoDate = false;
    return target;
  }
  if (typeof value === 'string') {
    target.kinds.add('string');
    if (!UUID_RE.test(value)) target.isUuid = false;
    if (!ISO_DATE_RE.test(value)) target.isIsoDate = false;
    return target;
  }
  if (Array.isArray(value)) {
    target.kinds.add('array');
    target.isUuid = false;
    target.isIsoDate = false;
    if (!target.arrayItemSchema) {
      target.arrayItemSchema = createEmptyValueSchema();
    }
    for (const item of value) {
      mergeValueIntoSchema(target.arrayItemSchema, item);
    }
    return target;
  }
  if (typeof value === 'object') {
    target.kinds.add('object');
    target.isUuid = false;
    target.isIsoDate = false;
    const record = value as Record<string, unknown>;
    const isFirstObject = !target.objectFields;
    if (!target.objectFields) {
      target.objectFields = new Map();
    }
    const incomingKeys = new Set(Object.keys(record));
    if (!isFirstObject) {
      for (const [existingKey, existingField] of target.objectFields.entries()) {
        if (!incomingKeys.has(existingKey)) {
          existingField.optional = true;
        }
      }
    }
    for (const [k, v] of Object.entries(record)) {
      let field = target.objectFields.get(k);
      if (!field) {
        field = {
          name: k,
          kinds: new Set(),
          isUuid: true,
          isIsoDate: true,
          optional: !isFirstObject,
        };
        target.objectFields.set(k, field);
      }
      mergeValueIntoSchema(field, v);
    }
    return target;
  }
  return target;
}

function renderTsTypeExpr(schema: InferredValueSchema | undefined, indent = 0): string {
  if (!schema || schema.kinds.size === 0) return 'unknown';
  const parts: string[] = [];
  const pad = '  '.repeat(indent);
  const innerPad = '  '.repeat(indent + 1);

  if (schema.kinds.has('string')) parts.push('string');
  if (schema.kinds.has('number') || schema.kinds.has('integer')) {
    parts.push('number');
  }
  if (schema.kinds.has('boolean')) parts.push('boolean');
  if (schema.kinds.has('array')) {
    const itemTs = renderTsTypeExpr(schema.arrayItemSchema, indent);
    parts.push(itemTs.includes(' | ') ? `Array<${itemTs}>` : `${itemTs}[]`);
  }
  if (schema.kinds.has('object')) {
    if (!schema.objectFields || schema.objectFields.size === 0) {
      parts.push('Record<string, unknown>');
    } else {
      const lines: string[] = ['{'];
      for (const [fName, fSchema] of schema.objectFields.entries()) {
        const safeKey = /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(fName)
          ? fName
          : JSON.stringify(fName);
        const opt = fSchema.optional ? '?' : '';
        lines.push(
          `${innerPad}${safeKey}${opt}: ${renderTsTypeExpr(fSchema, indent + 1)};`
        );
      }
      lines.push(`${pad}}`);
      parts.push(lines.join('\n'));
    }
  }
  if (schema.kinds.has('null')) parts.push('null');

  return Array.from(new Set(parts)).join(' | ') || 'unknown';
}

function renderOpenApiYamlSchema(
  schema: InferredValueSchema | undefined,
  indentSpaces: number
): string {
  const pad = ' '.repeat(indentSpaces);
  if (!schema || schema.kinds.size === 0) {
    return `${pad}type: object\n${pad}additionalProperties: true`;
  }

  const nonNullKinds = Array.from(schema.kinds).filter((k) => k !== 'null');
  const isNullable = schema.kinds.has('null');
  const primary = nonNullKinds[0] ?? 'string';

  if (primary === 'object') {
    const lines = [`${pad}type: ${isNullable ? '[object, "null"]' : 'object'}`];
    if (schema.objectFields && schema.objectFields.size > 0) {
      const requiredFields: string[] = [];
      lines.push(`${pad}properties:`);
      for (const [k, f] of schema.objectFields.entries()) {
        if (!f.optional) requiredFields.push(k);
        lines.push(`${pad}  ${JSON.stringify(k)}:`);
        lines.push(renderOpenApiYamlSchema(f, indentSpaces + 4));
      }
      if (requiredFields.length > 0) {
        lines.push(
          `${pad}required: [${requiredFields.map((r) => JSON.stringify(r)).join(', ')}]`
        );
      }
    } else {
      lines.push(`${pad}additionalProperties: true`);
    }
    return lines.join('\n');
  }

  if (primary === 'array') {
    const lines = [`${pad}type: ${isNullable ? '[array, "null"]' : 'array'}`];
    lines.push(`${pad}items:`);
    lines.push(renderOpenApiYamlSchema(schema.arrayItemSchema, indentSpaces + 2));
    return lines.join('\n');
  }

  const lines = [`${pad}type: ${isNullable ? `[${primary}, "null"]` : primary}`];
  if (primary === 'string') {
    if (schema.isUuid) lines.push(`${pad}format: uuid`);
    else if (schema.isIsoDate) lines.push(`${pad}format: date-time`);
  }
  return lines.join('\n');
}

function unwrapEntityObjectSchema(
  schema: InferredValueSchema | null
): InferredValueSchema | null {
  if (!schema) return null;
  if (schema.kinds.has('array') && schema.arrayItemSchema?.kinds.has('object')) {
    return schema.arrayItemSchema;
  }
  if (schema.kinds.has('object') && schema.objectFields) {
    // Unwrap common pagination envelopes { data: [...], items: [...], results: [...] }
    for (const envelopeKey of ['data', 'items', 'results', 'records', 'rows', 'nodes']) {
      const envField = schema.objectFields.get(envelopeKey);
      if (envField?.kinds.has('array') && envField.arrayItemSchema?.kinds.has('object')) {
        return envField.arrayItemSchema;
      }
      if (envField?.kinds.has('object') && envField.objectFields && schema.objectFields.size <= 3) {
        return envField;
      }
    }
    return schema;
  }
  return null;
}

function deriveOperationFnName(
  method: string,
  endpointTemplate: string,
  graphqlOp?: string
): string {
  if (graphqlOp) return toCamelCase(graphqlOp);
  const upper = method.toUpperCase();
  const segs = endpointTemplate
    .split('/')
    .filter(Boolean)
    .filter((s) => !['api', 'v1', 'v2', 'v3'].includes(s.toLowerCase()));
  const hasTrailingParam = segs[segs.length - 1]?.startsWith(':');
  const staticNames = segs
    .filter((s) => !s.startsWith(':'))
    .map((s) => toPascalCase(s));
  const resourceName = staticNames.join('') || 'Resource';

  if (upper === 'GET') {
    return hasTrailingParam
      ? `get${singularize(resourceName)}ById`
      : `list${resourceName}`;
  }
  if (upper === 'POST') {
    return `create${singularize(resourceName)}`;
  }
  if (upper === 'PUT' || upper === 'PATCH') {
    return `update${singularize(resourceName)}`;
  }
  if (upper === 'DELETE') {
    return `delete${singularize(resourceName)}`;
  }
  return toCamelCase(`${method}_${resourceName}`);
}

function buildPostgresMigrationSql(
  endpoints: NormalizedEndpointGroup[]
): { sql: string; tableNames: string[] } {
  // Merge entity schemas per target Supabase table
  const tableSchemas = new Map<
    string,
    {
      fields: Map<string, InferredFieldSchema>;
      filterColumns: Set<string>;
    }
  >();

  for (const ep of endpoints) {
    if (ep.targetKind !== 'supabase-table') continue;
    const entitySchema =
      unwrapEntityObjectSchema(ep.responseSchema) ??
      unwrapEntityObjectSchema(ep.requestSchema);
    if (!entitySchema?.objectFields || entitySchema.objectFields.size === 0) {
      continue;
    }

    let entry = tableSchemas.get(ep.targetName);
    if (!entry) {
      entry = { fields: new Map(), filterColumns: new Set() };
      tableSchemas.set(ep.targetName, entry);
    }
    for (const q of ep.queryParamNames) {
      const col = toSnakeCase(q);
      if (!['page', 'limit', 'offset', 'sort', 'order', 'select'].includes(col)) {
        entry.filterColumns.add(col);
      }
    }

    for (const [rawKey, fieldSchema] of entitySchema.objectFields.entries()) {
      const colName = toSnakeCase(rawKey);
      if (!colName) continue;
      const existing = entry.fields.get(colName);
      if (!existing) {
        entry.fields.set(colName, {
          ...fieldSchema,
          name: colName,
          kinds: new Set(fieldSchema.kinds),
        });
      } else {
        for (const k of fieldSchema.kinds) existing.kinds.add(k);
        existing.optional = existing.optional || fieldSchema.optional;
        existing.isUuid = existing.isUuid && fieldSchema.isUuid;
        existing.isIsoDate = existing.isIsoDate && fieldSchema.isIsoDate;
      }
    }
  }

  const allTables = new Set(tableSchemas.keys());

  // Topological sort so parent FK tables precede child tables
  const orderedTables: string[] = [];
  const visited = new Set<string>();
  const visitTable = (tName: string) => {
    if (visited.has(tName)) return;
    visited.add(tName);
    const entry = tableSchemas.get(tName);
    if (entry) {
      for (const colName of entry.fields.keys()) {
        if (colName.endsWith('_id') && colName !== 'id' && colName !== 'user_id') {
          const refCandidate = pluralize(colName.slice(0, -3));
          if (allTables.has(refCandidate) && refCandidate !== tName) {
            visitTable(refCandidate);
          }
        }
      }
    }
    orderedTables.push(tName);
  };
  for (const tName of allTables) visitTable(tName);

  const lines: string[] = [
    '-- ============================================================================',
    '-- Auto-Inferred Supabase PostgreSQL Schema & Row-Level Security Policies',
    '-- Generated locally by WebApp Reconstructor',
    '-- ============================================================================',
    '',
    'create extension if not exists "pgcrypto";',
    '',
    'create or replace function public.set_updated_at()',
    'returns trigger',
    'language plpgsql',
    'as $$',
    'begin',
    '  new.updated_at = now();',
    '  return new;',
    'end;',
    '$$;',
    '',
  ];

  if (orderedTables.length === 0) {
    lines.push(
      '-- No REST/GraphQL entity collections were observed during recording.',
      '-- Add custom tables below as needed.'
    );
    return { sql: lines.join('\n') + '\n', tableNames: [] };
  }

  for (const tableName of orderedTables) {
    const entry = tableSchemas.get(tableName)!;
    const colDefs: string[] = [];
    const fkIndexes: string[] = [];

    // Ensure primary key column exists
    const idField = entry.fields.get('id');
    const idIsNumeric =
      idField &&
      (idField.kinds.has('integer') || idField.kinds.has('number')) &&
      !idField.kinds.has('string');
    if (idIsNumeric) {
      colDefs.push('  id bigint generated by default as identity primary key');
    } else {
      colDefs.push('  id uuid primary key default gen_random_uuid()');
    }

    let hasUserIdCol = entry.fields.has('user_id') || entry.fields.has('owner_id');
    if (!hasUserIdCol) {
      colDefs.push(
        '  user_id uuid references auth.users(id) on delete set null default auth.uid()'
      );
      fkIndexes.push(
        `create index if not exists idx_${tableName}_user_id on public.${tableName}(user_id);`
      );
      hasUserIdCol = true;
    }

    for (const [colName, f] of entry.fields.entries()) {
      if (colName === 'id') continue;
      if (colName === 'created_at' || colName === 'updated_at') continue;

      let pgType = 'text';
      if (f.kinds.has('boolean') && f.kinds.size <= 2) {
        pgType = 'boolean';
      } else if (f.kinds.has('integer') && !f.kinds.has('number') && !f.kinds.has('string')) {
        pgType = 'integer';
      } else if (f.kinds.has('number') && !f.kinds.has('string')) {
        pgType = 'numeric';
      } else if (f.kinds.has('object')) {
        pgType = "jsonb default '{}'::jsonb";
      } else if (f.kinds.has('array')) {
        if (f.arrayItemSchema?.kinds.has('string') && f.arrayItemSchema.kinds.size === 1) {
          pgType = "text[] default '{}'::text[]";
        } else {
          pgType = "jsonb default '[]'::jsonb";
        }
      } else if (f.kinds.has('string')) {
        if (f.isUuid) pgType = 'uuid';
        else if (f.isIsoDate || colName.endsWith('_at')) pgType = 'timestamptz';
        else pgType = 'text';
      }

      let fkClause = '';
      if (colName === 'user_id' || colName === 'owner_id') {
        pgType = 'uuid';
        fkClause = ' references auth.users(id) on delete cascade default auth.uid()';
        fkIndexes.push(
          `create index if not exists idx_${tableName}_${colName} on public.${tableName}(${colName});`
        );
      } else if (colName.endsWith('_id')) {
        const refTable = pluralize(colName.slice(0, -3));
        if (allTables.has(refTable) && refTable !== tableName) {
          const refIdField = tableSchemas.get(refTable)?.fields.get('id');
          const refIsNumeric =
            refIdField &&
            (refIdField.kinds.has('integer') || refIdField.kinds.has('number')) &&
            !refIdField.kinds.has('string');
          pgType = refIsNumeric ? 'bigint' : 'uuid';
          fkClause = ` references public.${refTable}(id) on delete cascade`;
        }
        fkIndexes.push(
          `create index if not exists idx_${tableName}_${colName} on public.${tableName}(${colName});`
        );
      }

      const nullableClause =
        f.optional || f.kinds.has('null') || pgType.includes('default')
          ? ''
          : ' not null';
      colDefs.push(`  ${colName} ${pgType}${fkClause}${nullableClause}`);
    }

    colDefs.push('  created_at timestamptz not null default now()');
    colDefs.push('  updated_at timestamptz not null default now()');

    lines.push(`create table if not exists public.${tableName} (`);
    lines.push(colDefs.join(',\n'));
    lines.push(');');
    lines.push('');

    // Filter indexes
    for (const filterCol of entry.filterColumns) {
      if (entry.fields.has(filterCol) && !filterCol.endsWith('_id')) {
        fkIndexes.push(
          `create index if not exists idx_${tableName}_${filterCol} on public.${tableName}(${filterCol});`
        );
      }
    }
    for (const idxSql of Array.from(new Set(fkIndexes))) {
      lines.push(idxSql);
    }

    lines.push(
      `drop trigger if exists trg_${tableName}_updated_at on public.${tableName};`,
      `create trigger trg_${tableName}_updated_at`,
      `  before update on public.${tableName}`,
      `  for each row execute function public.set_updated_at();`,
      '',
      `alter table public.${tableName} enable row level security;`,
      ''
    );

    const ownerCol = entry.fields.has('owner_id') ? 'owner_id' : 'user_id';
    lines.push(
      `create policy "${tableName}_select_own" on public.${tableName}`,
      `  for select to authenticated`,
      `  using (auth.uid() = ${ownerCol});`,
      '',
      `create policy "${tableName}_insert_own" on public.${tableName}`,
      `  for insert to authenticated`,
      `  with check (auth.uid() = ${ownerCol});`,
      '',
      `create policy "${tableName}_update_own" on public.${tableName}`,
      `  for update to authenticated`,
      `  using (auth.uid() = ${ownerCol})`,
      `  with check (auth.uid() = ${ownerCol});`,
      '',
      `create policy "${tableName}_delete_own" on public.${tableName}`,
      `  for delete to authenticated`,
      `  using (auth.uid() = ${ownerCol});`,
      ''
    );
  }

  return { sql: lines.join('\n'), tableNames: orderedTables };
}

function buildDenoEdgeFunctionStub(ep: NormalizedEndpointGroup): string {
  return `// Supabase Edge Function stub for [${ep.apiId}] ${ep.method} ${ep.endpointTemplate}
// Deploy via: supabase functions deploy ${ep.targetName}

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

Deno.serve(async (req: Request): Promise<Response> => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
  }

  try {
    const supabaseUrl = Deno.env.get('SUPABASE_URL') ?? '';
    const supabaseAnonKey = Deno.env.get('SUPABASE_ANON_KEY') ?? '';
    const authHeader = req.headers.get('Authorization') ?? '';

    const supabase = createClient(supabaseUrl, supabaseAnonKey, {
      global: { headers: { Authorization: authHeader } },
    });

    const {
      data: { user },
      error: authError,
    } = await supabase.auth.getUser();

    if (authError || !user) {
      return new Response(JSON.stringify({ error: 'Unauthorized' }), {
        status: 401,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    const payload = req.method !== 'GET' ? await req.json().catch(() => ({})) : {};

    // Replace with custom server-side business logic for ${ep.endpointTemplate}
    const result = {
      ok: true,
      userId: user.id,
      endpoint: ${JSON.stringify(ep.endpointTemplate)},
      received: payload,
    };

    return new Response(JSON.stringify(result), {
      status: 200,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Unexpected server error';
    return new Response(JSON.stringify({ error: message }), {
      status: 500,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  }
});
`;
}

export async function runStage4BlueprintGeneration(
  networkCalls: CapturedNetworkCall[],
  appName: string,
  origin: string
): Promise<BlueprintStageResult> {
  const groupMap = new Map<string, NormalizedEndpointGroup>();
  const endpointByCallId = new Map<string, EndpointAssignment>();
  const usedFnNames = new Set<string>();
  const discoveredEnvPlaceholders = new Map<string, string>();

  for (const call of networkCalls) {
    const method = (call.method || 'GET').toUpperCase();
    const norm = normalizeEndpointUrl(
      call.url,
      method,
      call.transport,
      call.requestBody
    );
    const groupKey = `${call.transport}:${method}:${norm.endpointTemplate}`;

    if (call.detectedAuth.envPlaceholder) {
      discoveredEnvPlaceholders.set(
        call.detectedAuth.envPlaceholder,
        `Redacted ${call.detectedAuth.type} credential`
      );
    }

    let group = groupMap.get(groupKey);
    if (!group) {
      const indexNum = groupMap.size + 1;
      const apiId = `API_${String(indexNum).padStart(3, '0')}`;
      let fnName = deriveOperationFnName(
        method,
        norm.endpointTemplate,
        norm.graphqlOperationName
      );
      if (usedFnNames.has(fnName)) {
        fnName = `${fnName}${indexNum}`;
      }
      usedFnNames.add(fnName);

      const pascalBase = toPascalCase(fnName);
      group = {
        apiId,
        method,
        transport: call.transport,
        endpointTemplate: norm.endpointTemplate,
        openApiPath: norm.openApiPath,
        pathParams: norm.pathParams,
        queryParamNames: new Set(Object.keys(call.queryParams || {})),
        graphqlOperationName: norm.graphqlOperationName,
        targetKind: norm.targetKind,
        targetName: norm.targetName,
        operationFnName: fnName,
        requestTypeName: `${pascalBase}Request`,
        responseTypeName: `${pascalBase}Response`,
        requestSchema: null,
        responseSchema: null,
        statusCodes: new Set([call.statusCode || 200]),
        authMechanisms: [call.detectedAuth],
        sampleRequestJson: null,
        sampleResponseJson: null,
        calls: [],
      };
      groupMap.set(groupKey, group);
    }

    group.calls.push(call);
    group.statusCodes.add(call.statusCode || 200);
    for (const qk of Object.keys(call.queryParams || {})) {
      group.queryParamNames.add(qk);
    }
    if (
      call.detectedAuth.type !== 'none' &&
      !group.authMechanisms.some((a) => a.type === call.detectedAuth.type)
    ) {
      group.authMechanisms.push(call.detectedAuth);
    }

    const shouldSampleSchema = group.calls.length <= 25;
    const reqJson = shouldSampleSchema ? tryParseJson(call.requestBody) : undefined;
    if (reqJson !== undefined) {
      const sanitizedReq = sanitizeJsonPayload(reqJson).sanitized;
      if (!group.requestSchema) group.requestSchema = createEmptyValueSchema();
      mergeValueIntoSchema(group.requestSchema, sanitizedReq);
      if (group.sampleRequestJson === null) {
        group.sampleRequestJson = sanitizedReq;
      }
    }

    const resJson = shouldSampleSchema ? tryParseJson(call.responseBody) : undefined;
    if (resJson !== undefined) {
      const sanitizedRes = sanitizeJsonPayload(resJson).sanitized;
      if (!group.responseSchema) group.responseSchema = createEmptyValueSchema();
      mergeValueIntoSchema(group.responseSchema, sanitizedRes);
      if (group.sampleResponseJson === null || (call.statusCode >= 200 && call.statusCode < 300)) {
        group.sampleResponseJson = sanitizedRes;
      }
    } else if (call.wsFrames && call.wsFrames.length > 0) {
      for (const frame of call.wsFrames) {
        const frameJson = tryParseJson(frame.data);
        if (frameJson !== undefined) {
          const cleanFrame = sanitizeJsonPayload(frameJson).sanitized;
          if (!group.responseSchema) group.responseSchema = createEmptyValueSchema();
          mergeValueIntoSchema(group.responseSchema, cleanFrame);
          if (group.sampleResponseJson === null) {
            group.sampleResponseJson = cleanFrame;
          }
        }
      }
    }

    endpointByCallId.set(call.id, {
      apiId: group.apiId,
      endpointTemplate: group.endpointTemplate,
      method: group.method,
      requestTypeName: group.requestTypeName,
      responseTypeName: group.responseTypeName,
      targetKind: group.targetKind,
      targetName: group.targetName,
    });
  }

  const endpoints = Array.from(groupMap.values());

  // 1. Generate backend-blueprint/types.ts
  const typeBlocks: string[] = [
    '// Auto-inferred TypeScript interfaces for captured backend payloads',
    '// Generated locally by WebApp Reconstructor',
    '',
  ];
  for (const ep of endpoints) {
    typeBlocks.push(
      `/** [${ep.apiId}] ${ep.method} ${ep.endpointTemplate} */`
    );
    if (ep.requestSchema) {
      if (ep.requestSchema.kinds.has('object') && ep.requestSchema.kinds.size === 1) {
        typeBlocks.push(
          `export interface ${ep.requestTypeName} ${renderTsTypeExpr(ep.requestSchema)}`
        );
      } else {
        typeBlocks.push(
          `export type ${ep.requestTypeName} = ${renderTsTypeExpr(ep.requestSchema)};`
        );
      }
    } else {
      typeBlocks.push(`export type ${ep.requestTypeName} = void;`);
    }

    if (ep.responseSchema) {
      if (ep.responseSchema.kinds.has('object') && ep.responseSchema.kinds.size === 1) {
        typeBlocks.push(
          `export interface ${ep.responseTypeName} ${renderTsTypeExpr(ep.responseSchema)}`
        );
      } else {
        typeBlocks.push(
          `export type ${ep.responseTypeName} = ${renderTsTypeExpr(ep.responseSchema)};`
        );
      }
    } else {
      typeBlocks.push(`export type ${ep.responseTypeName} = unknown;`);
    }
    typeBlocks.push('');
  }
  const typesTs = await formatJsOrTs(typeBlocks.join('\n'), true);

  // 2. Generate backend-blueprint/openapi.yaml (OpenAPI 3.1.0)
  const openApiLines: string[] = [
    'openapi: 3.1.0',
    'info:',
    `  title: ${JSON.stringify(`${appName} Reconstructed Backend Contract`)}`,
    '  version: "1.0.0"',
    '  description: Auto-generated OpenAPI 3.1 specification from recorded frontend-to-backend traffic.',
    'servers:',
    `  - url: ${JSON.stringify(origin || 'http://localhost:5173')}`,
    'components:',
    '  securitySchemes:',
    '    BearerAuth:',
    '      type: http',
    '      scheme: bearer',
    '      bearerFormat: JWT',
    '    ApiKeyAuth:',
    '      type: apiKey',
    '      in: header',
    '      name: X-API-Key',
    '    CookieAuth:',
    '      type: apiKey',
    '      in: cookie',
    '      name: session',
    '  schemas:',
  ];

  if (endpoints.length === 0) {
    openApiLines.push('    EmptyPayload:\n      type: object');
  } else {
    for (const ep of endpoints) {
      if (ep.requestSchema) {
        openApiLines.push(`    ${ep.requestTypeName}:`);
        openApiLines.push(renderOpenApiYamlSchema(ep.requestSchema, 6));
      }
      openApiLines.push(`    ${ep.responseTypeName}:`);
      openApiLines.push(renderOpenApiYamlSchema(ep.responseSchema ?? undefined, 6));
    }
  }

  openApiLines.push('paths:');
  const byOpenApiPath = new Map<string, NormalizedEndpointGroup[]>();
  for (const ep of endpoints) {
    if (ep.transport === 'websocket') continue;
    const list = byOpenApiPath.get(ep.openApiPath) || [];
    list.push(ep);
    byOpenApiPath.set(ep.openApiPath, list);
  }

  if (byOpenApiPath.size === 0) {
    openApiLines.push('  /health:\n    get:\n      summary: Health check\n      responses:\n        "200":\n          description: OK');
  } else {
    for (const [pathStr, ops] of byOpenApiPath.entries()) {
      openApiLines.push(`  ${JSON.stringify(pathStr)}:`);
      for (const ep of ops) {
        const httpMethod = ep.method.toLowerCase();
        openApiLines.push(`    ${httpMethod}:`);
        openApiLines.push(`      operationId: ${ep.operationFnName}`);
        openApiLines.push(
          `      summary: ${JSON.stringify(`[${ep.apiId}] ${ep.method} ${ep.endpointTemplate}`)}`
        );
        const primaryAuth = ep.authMechanisms.find((a) => a.type !== 'none');
        if (primaryAuth?.type === 'bearer-jwt') {
          openApiLines.push('      security:\n        - BearerAuth: []');
        } else if (primaryAuth?.type === 'api-key') {
          openApiLines.push('      security:\n        - ApiKeyAuth: []');
        } else if (primaryAuth?.type === 'cookie-session') {
          openApiLines.push('      security:\n        - CookieAuth: []');
        }
        if (ep.pathParams.length > 0 || ep.queryParamNames.size > 0) {
          openApiLines.push('      parameters:');
          for (const p of ep.pathParams) {
            openApiLines.push(
              `        - name: ${JSON.stringify(p)}\n          in: path\n          required: true\n          schema:\n            type: string`
            );
          }
          for (const q of ep.queryParamNames) {
            openApiLines.push(
              `        - name: ${JSON.stringify(q)}\n          in: query\n          required: false\n          schema:\n            type: string`
            );
          }
        }
        if (
          ep.requestSchema &&
          ['POST', 'PUT', 'PATCH'].includes(ep.method)
        ) {
          openApiLines.push('      requestBody:');
          openApiLines.push('        required: true');
          openApiLines.push('        content:');
          openApiLines.push('          application/json:');
          openApiLines.push('            schema:');
          openApiLines.push(
            `              $ref: "#/components/schemas/${ep.requestTypeName}"`
          );
        }
        openApiLines.push('      responses:');
        const codes = Array.from(ep.statusCodes).filter((c) => c > 0);
        for (const code of codes.length > 0 ? codes : [200]) {
          openApiLines.push(`        ${JSON.stringify(String(code))}:`);
          openApiLines.push(
            `          description: ${JSON.stringify(`Recorded ${code} response`)}`
          );
          openApiLines.push('          content:');
          openApiLines.push('            application/json:');
          openApiLines.push('              schema:');
          openApiLines.push(
            `                $ref: "#/components/schemas/${ep.responseTypeName}"`
          );
        }
      }
    }
  }
  const openApiYaml = openApiLines.join('\n') + '\n';

  // 3. Generate mock fixtures + api-client-adapter.ts
  const mockFixturesByPath: Record<string, string> = {};
  const fixtureIndexEntries: Array<{
    apiId: string;
    method: string;
    endpointTemplate: string;
    fixtureFile: string;
  }> = [];

  for (const ep of endpoints) {
    const fixtureRel = `mock-fixtures/${ep.apiId.toLowerCase()}-${toKebabCase(
      ep.operationFnName
    )}.json`;
    const fullZipPath = `backend-blueprint/${fixtureRel}`;
    const fixtureContent = JSON.stringify(
      {
        apiId: ep.apiId,
        method: ep.method,
        endpointTemplate: ep.endpointTemplate,
        statusCode: Array.from(ep.statusCodes)[0] ?? 200,
        response: ep.sampleResponseJson ?? { ok: true },
      },
      null,
      2
    );
    mockFixturesByPath[fullZipPath] = fixtureContent;
    fixtureIndexEntries.push({
      apiId: ep.apiId,
      method: ep.method,
      endpointTemplate: ep.endpointTemplate,
      fixtureFile: `./${fixtureRel}`,
    });
  }

  const typeImportNames = endpoints.flatMap((ep) => [
    ep.requestTypeName,
    ep.responseTypeName,
  ]);

  const adapterParts: string[] = [
    '// Drop-in Backend Service Adapter (Offline Mock Replay + Supabase Client Wiring)',
    '// Set MOCK_REPLAY = false once your Supabase tables and Edge Functions are live.',
    '',
    "import { createClient, type SupabaseClient } from '@supabase/supabase-js';",
    typeImportNames.length > 0
      ? `import type { ${typeImportNames.join(', ')} } from './types';`
      : '',
    '',
    'export const MOCK_REPLAY = (import.meta as { env?: Record<string, string> }).env?.VITE_MOCK_REPLAY !== "false";',
    '',
    'const supabaseUrl = (import.meta as { env?: Record<string, string> }).env?.VITE_SUPABASE_URL ?? "";',
    'const supabaseAnonKey = (import.meta as { env?: Record<string, string> }).env?.VITE_SUPABASE_ANON_KEY ?? "";',
    '',
    'export const supabase: SupabaseClient | null =',
    '  supabaseUrl && supabaseAnonKey ? createClient(supabaseUrl, supabaseAnonKey) : null;',
    '',
    'const MOCK_FIXTURE_MAP: Record<string, string> = {',
    ...fixtureIndexEntries.map(
      (f) => `  ${JSON.stringify(`${f.method} ${f.endpointTemplate}`)}: ${JSON.stringify(f.fixtureFile)},`
    ),
    '};',
    '',
    'async function loadMockFixture<T>(method: string, endpointTemplate: string): Promise<T> {',
    '  const relPath = MOCK_FIXTURE_MAP[`${method} ${endpointTemplate}`];',
    '  if (!relPath) throw new Error(`No mock fixture recorded for ${method} ${endpointTemplate}`);',
    '  const res = await fetch(new URL(relPath, import.meta.url).href);',
    '  const envelope = (await res.json()) as { response: T };',
    '  return envelope.response;',
    '}',
    '',
  ];

  for (const ep of endpoints) {
    const paramSigParts: string[] = ep.pathParams.map((p) => `${p}: string`);
    const hasBody =
      ep.requestSchema !== null && ['POST', 'PUT', 'PATCH'].includes(ep.method);
    if (hasBody) {
      paramSigParts.push(`payload: ${ep.requestTypeName}`);
    }

    let supabaseCallBlock = '';
    if (ep.targetKind === 'supabase-edge-function') {
      supabaseCallBlock = `
  if (!supabase) throw new Error('Supabase client is not configured in .env');
  const { data, error } = await supabase.functions.invoke<${ep.responseTypeName}>(${JSON.stringify(ep.targetName)}, {
    body: ${hasBody ? 'payload as Record<string, unknown>' : '{}'},
  });
  if (error) throw error;
  return data as ${ep.responseTypeName};`;
    } else if (ep.targetKind === 'supabase-realtime') {
      supabaseCallBlock = `
  if (!supabase) throw new Error('Supabase client is not configured in .env');
  const channel = supabase.channel(${JSON.stringify(ep.targetName)});
  channel.subscribe();
  return undefined as unknown as ${ep.responseTypeName};`;
    } else {
      // supabase-table CRUD mapping
      const idArg = ep.pathParams[0];
      if (ep.method === 'GET' && idArg) {
        supabaseCallBlock = `
  if (!supabase) throw new Error('Supabase client is not configured in .env');
  const { data, error } = await supabase
    .from(${JSON.stringify(ep.targetName)})
    .select('*')
    .eq('id', ${idArg})
    .single();
  if (error) throw error;
  return data as unknown as ${ep.responseTypeName};`;
      } else if (ep.method === 'GET') {
        supabaseCallBlock = `
  if (!supabase) throw new Error('Supabase client is not configured in .env');
  const { data, error } = await supabase
    .from(${JSON.stringify(ep.targetName)})
    .select('*')
    .order('created_at', { ascending: false });
  if (error) throw error;
  return data as unknown as ${ep.responseTypeName};`;
      } else if (ep.method === 'POST') {
        supabaseCallBlock = `
  if (!supabase) throw new Error('Supabase client is not configured in .env');
  const { data, error } = await supabase
    .from(${JSON.stringify(ep.targetName)})
    .insert(${hasBody ? 'payload as Record<string, unknown>' : '{}'})
    .select()
    .single();
  if (error) throw error;
  return data as unknown as ${ep.responseTypeName};`;
      } else if (ep.method === 'PUT' || ep.method === 'PATCH') {
        supabaseCallBlock = `
  if (!supabase) throw new Error('Supabase client is not configured in .env');
  const { data, error } = await supabase
    .from(${JSON.stringify(ep.targetName)})
    .update(${hasBody ? 'payload as Record<string, unknown>' : '{}'})
    ${idArg ? `.eq('id', ${idArg})` : ''}
    .select()
    .single();
  if (error) throw error;
  return data as unknown as ${ep.responseTypeName};`;
      } else if (ep.method === 'DELETE') {
        supabaseCallBlock = `
  if (!supabase) throw new Error('Supabase client is not configured in .env');
  const { error } = await supabase
    .from(${JSON.stringify(ep.targetName)})
    .delete()
    ${idArg ? `.eq('id', ${idArg})` : `.neq('id', '')`};
  if (error) throw error;
  return undefined as unknown as ${ep.responseTypeName};`;
      } else {
        supabaseCallBlock = `
  if (!supabase) throw new Error('Supabase client is not configured in .env');
  const { data, error } = await supabase.from(${JSON.stringify(ep.targetName)}).select('*');
  if (error) throw error;
  return data as unknown as ${ep.responseTypeName};`;
      }
    }

    adapterParts.push(`/**`);
    adapterParts.push(
      ` * [${ep.apiId}] ${ep.method} ${ep.endpointTemplate} -> ${ep.targetKind}:${ep.targetName}`
    );
    adapterParts.push(` */`);
    adapterParts.push(
      `export async function ${ep.operationFnName}(${paramSigParts.join(', ')}): Promise<${ep.responseTypeName}> {`
    );
    adapterParts.push(`  if (MOCK_REPLAY) {`);
    adapterParts.push(
      `    return loadMockFixture<${ep.responseTypeName}>(${JSON.stringify(ep.method)}, ${JSON.stringify(ep.endpointTemplate)});`
    );
    adapterParts.push(`  }`);
    adapterParts.push(supabaseCallBlock);
    adapterParts.push(`}`);
    adapterParts.push('');
  }

  const apiClientAdapterTs = await formatJsOrTs(adapterParts.join('\n'), true);

  // 4. Generate Supabase PostgreSQL migration
  const { sql: inferredSchemaSql, tableNames: inferredTableNames } =
    buildPostgresMigrationSql(endpoints);

  // 5. Generate Edge Function stubs
  const edgeFunctionsByPath: Record<string, string> = {};
  for (const ep of endpoints) {
    if (ep.targetKind === 'supabase-edge-function') {
      const fnPath = `backend-blueprint/supabase/functions/${ep.targetName}/index.ts`;
      if (!edgeFunctionsByPath[fnPath]) {
        edgeFunctionsByPath[fnPath] = await formatJsOrTs(
          buildDenoEdgeFunctionStub(ep),
          true
        );
      }
    }
  }

  // 6. Generate .env.example
  const envLines = [
    '# Reconstructed Application & Supabase Environment Configuration',
    '# Set VITE_MOCK_REPLAY=false once Supabase migrations and functions are deployed',
    'VITE_MOCK_REPLAY=true',
    'VITE_SUPABASE_URL=https://your-project-ref.supabase.co',
    'VITE_SUPABASE_ANON_KEY=your-supabase-anon-public-key',
    '',
    '# Redacted Auth Headers & Tokens Discovered During Recording',
  ];
  if (discoveredEnvPlaceholders.size === 0) {
    envLines.push('# (No bearer tokens or custom API key headers were sent during recording)');
  } else {
    for (const [envVar, desc] of discoveredEnvPlaceholders.entries()) {
      envLines.push(`# ${desc}`);
      envLines.push(`${envVar}=replace-with-value`);
    }
  }
  const envExample = envLines.join('\n') + '\n';

  return {
    endpoints,
    endpointByCallId,
    typesTs,
    openApiYaml,
    apiClientAdapterTs,
    inferredSchemaSql,
    envExample,
    mockFixturesByPath,
    edgeFunctionsByPath,
    inferredTableNames,
  };
}
