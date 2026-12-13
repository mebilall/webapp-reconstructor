import type { DetectedAuthMechanism, StackFrameLocation } from './types';

const SENSITIVE_KEY_PATTERN =
  /^(authorization|bearer|token|id[-_]?token|auth[-_]?token|access[-_]?token|refresh[-_]?token|api[-_]?token|session[-_]?token|session[-_]?id|csrf[-_]?token|xsrf[-_]?token|secret|client[-_]?secret|api[-_]?key|apikey|private[-_]?key|password|passwd|cookie|set[-_]?cookie|jwt)$/i;

const API_KEY_HEADER_PATTERN =
  /^(x-api-key|api-key|apikey|x-supabase-api-key|x-auth-token|x-access-token|x-functions-key)$/i;

export function toEnvVarName(headerOrKey: string): string {
  const normalized = headerOrKey
    .replace(/[^a-zA-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .toUpperCase();
  return normalized.startsWith('VITE_') ? normalized : `VITE_${normalized}`;
}

export function sanitizeRequestHeaders(
  rawHeaders: Record<string, string>
): {
  sanitizedHeaders: Record<string, string>;
  detectedAuth: DetectedAuthMechanism;
  envVarsDiscovered: Record<string, string>;
} {
  const sanitizedHeaders: Record<string, string> = {};
  const envVarsDiscovered: Record<string, string> = {};
  let detectedAuth: DetectedAuthMechanism = { type: 'none' };

  for (const [rawName, rawValue] of Object.entries(rawHeaders)) {
    const lower = rawName.toLowerCase().trim();
    const val = String(rawValue ?? '');

    if (lower === 'authorization') {
      if (/^bearer\s+/i.test(val)) {
        const envName = 'VITE_API_BEARER_TOKEN';
        sanitizedHeaders[rawName] = `Bearer \${${envName}}`;
        envVarsDiscovered[envName] = 'your-redacted-jwt-or-access-token';
        detectedAuth = {
          type: 'bearer-jwt',
          headerName: rawName,
          envPlaceholder: envName,
        };
      } else if (/^basic\s+/i.test(val)) {
        const envName = 'VITE_API_BASIC_CREDENTIALS';
        sanitizedHeaders[rawName] = `Basic \${${envName}}`;
        envVarsDiscovered[envName] = 'base64-username-password';
        detectedAuth = {
          type: 'basic',
          headerName: rawName,
          envPlaceholder: envName,
        };
      } else {
        const envName = 'VITE_AUTHORIZATION_TOKEN';
        sanitizedHeaders[rawName] = `\${${envName}}`;
        envVarsDiscovered[envName] = 'your-authorization-header-value';
        detectedAuth = {
          type: 'api-key',
          headerName: rawName,
          envPlaceholder: envName,
        };
      }
      continue;
    }

    if (API_KEY_HEADER_PATTERN.test(lower)) {
      const envName = toEnvVarName(rawName);
      sanitizedHeaders[rawName] = `\${${envName}}`;
      envVarsDiscovered[envName] = `your-${lower}-value`;
      if (detectedAuth.type === 'none') {
        detectedAuth = {
          type: 'api-key',
          headerName: rawName,
          envPlaceholder: envName,
        };
      }
      continue;
    }

    if (lower === 'cookie') {
      const cookieNames = val
        .split(';')
        .map((pair) => pair.trim().split('=')[0]?.trim())
        .filter(Boolean);
      sanitizedHeaders[rawName] = cookieNames
        .map((cName) => `${cName}=<REDACTED_COOKIE>`)
        .join('; ');
      if (detectedAuth.type === 'none') {
        detectedAuth = {
          type: 'cookie-session',
          headerName: 'Cookie',
          envPlaceholder: 'SESSION_COOKIE_AUTH',
        };
      }
      continue;
    }

    if (SENSITIVE_KEY_PATTERN.test(lower)) {
      const envName = toEnvVarName(rawName);
      sanitizedHeaders[rawName] = `\${${envName}}`;
      envVarsDiscovered[envName] = 'redacted-header-secret';
      continue;
    }

    sanitizedHeaders[rawName] = val;
  }

  return { sanitizedHeaders, detectedAuth, envVarsDiscovered };
}

export function sanitizeResponseHeaders(
  rawHeaders: Record<string, string>
): Record<string, string> {
  const cleaned: Record<string, string> = {};
  for (const [k, v] of Object.entries(rawHeaders)) {
    if (k.toLowerCase() === 'set-cookie') {
      const cookieName = String(v).split('=')[0]?.trim() || 'session';
      cleaned[k] = `${cookieName}=<REDACTED_SET_COOKIE>; HttpOnly; Secure`;
    } else {
      cleaned[k] = v;
    }
  }
  return cleaned;
}

/**
 * Redacts credentials and JWTs across arbitrarily large JSON structures
 * WITHOUT truncating arrays (preserving full node trees, style blocks, and lists).
 */
export function sanitizeJsonPayload(
  value: unknown,
  depth = 0
): { sanitized: unknown; redactedAny: boolean } {
  if (depth > 64) {
    return { sanitized: '[MAX_DEPTH_EXCEEDED]', redactedAny: true };
  }
  if (value === null || value === undefined) {
    return { sanitized: value, redactedAny: false };
  }
  if (Array.isArray(value)) {
    let redactedAny = false;
    const arr = new Array(value.length);
    for (let i = 0; i < value.length; i++) {
      const res = sanitizeJsonPayload(value[i], depth + 1);
      if (res.redactedAny) redactedAny = true;
      arr[i] = res.sanitized;
    }
    return { sanitized: arr, redactedAny };
  }
  if (typeof value === 'object') {
    let redactedAny = false;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_KEY_PATTERN.test(k) && typeof v === 'string') {
        out[k] = '<REDACTED_SECRET>';
        redactedAny = true;
      } else {
        const res = sanitizeJsonPayload(v, depth + 1);
        if (res.redactedAny) redactedAny = true;
        out[k] = res.sanitized;
      }
    }
    return { sanitized: out, redactedAny };
  }
  if (typeof value === 'string' && /^eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(value)) {
    return { sanitized: '<REDACTED_JWT_TOKEN>', redactedAny: true };
  }
  return { sanitized: value, redactedAny: false };
}

export function inferStructuralShape(
  rawValue: unknown,
  keyHint = '',
  depth = 0
): { shape: unknown; redacted: boolean } {
  if (SENSITIVE_KEY_PATTERN.test(keyHint)) {
    return { shape: '<REDACTED_CREDENTIAL_STRING>', redacted: true };
  }
  if (depth > 6) return { shape: typeof rawValue, redacted: false };
  if (rawValue === null) return { shape: 'null', redacted: false };
  if (rawValue === undefined) return { shape: 'undefined', redacted: false };

  if (typeof rawValue === 'string') {
    try {
      const parsed = JSON.parse(rawValue);
      if (typeof parsed === 'object' && parsed !== null) {
        return inferStructuralShape(parsed, keyHint, depth + 1);
      }
    } catch {
      // Plain string
    }
    if (/^eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/.test(rawValue)) {
      return { shape: '<REDACTED_JWT>', redacted: true };
    }
    return { shape: 'string', redacted: false };
  }

  if (typeof rawValue === 'number' || typeof rawValue === 'boolean') {
    return { shape: typeof rawValue, redacted: false };
  }

  if (Array.isArray(rawValue)) {
    if (rawValue.length === 0) return { shape: [], redacted: false };
    const first = inferStructuralShape(rawValue[0], '', depth + 1);
    return { shape: [first.shape], redacted: first.redacted };
  }

  if (typeof rawValue === 'object') {
    let redacted = false;
    const objShape: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(rawValue as Record<string, unknown>)) {
      const child = inferStructuralShape(v, k, depth + 1);
      if (child.redacted) redacted = true;
      objShape[k] = child.shape;
    }
    return { shape: objShape, redacted };
  }

  return { shape: typeof rawValue, redacted: false };
}

const INTERNAL_FRAME_PATTERNS = [
  /__webappReconstructor/i,
  /injected-main\.js/i,
  /injected-isolated\.js/i,
  /chrome-extension:\/\//i,
];

export function parseErrorStack(stackTrace: string): StackFrameLocation[] {
  if (!stackTrace) return [];
  const lines = stackTrace.split('\n').map((l) => l.trim());
  const frames: StackFrameLocation[] = [];

  for (const line of lines) {
    if (!line || line === 'Error' || line.startsWith('Error:')) continue;
    if (INTERNAL_FRAME_PATTERNS.some((re) => re.test(line))) continue;

    // V8 named frame: at saveWorkflow (https://app.acme.io/assets/index-abc.js:14:289)
    const v8Named = /^at\s+(.+?)\s+\((.+?):(\d+):(\d+)\)$/.exec(line);
    if (v8Named) {
      frames.push({
        rawFrame: line,
        functionName: v8Named[1].trim(),
        fileUrl: v8Named[2].trim(),
        lineNumber: Number(v8Named[3]),
        columnNumber: Number(v8Named[4]),
      });
      continue;
    }

    // V8 anonymous frame: at https://app.acme.io/assets/index-abc.js:14:289
    const v8Anon = /^at\s+(.+?):(\d+):(\d+)$/.exec(line);
    if (v8Anon) {
      frames.push({
        rawFrame: line,
        functionName: '<anonymous>',
        fileUrl: v8Anon[1].trim(),
        lineNumber: Number(v8Anon[2]),
        columnNumber: Number(v8Anon[3]),
      });
      continue;
    }

    // SpiderMonkey / Safari style fallback: saveWorkflow@https://app.acme.io/bundle.js:14:289
    const altMatch = /^(.*?)@(.+?):(\d+):(\d+)$/.exec(line);
    if (altMatch) {
      frames.push({
        rawFrame: line,
        functionName: altMatch[1].trim() || '<anonymous>',
        fileUrl: altMatch[2].trim(),
        lineNumber: Number(altMatch[3]),
        columnNumber: Number(altMatch[4]),
      });
    }
  }

  return frames;
}
