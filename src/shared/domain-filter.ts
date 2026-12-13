export interface TelemetryCategory {
  id: string;
  label: string;
  domains: string[];
  pathPatterns?: RegExp[];
}

export const BUILTIN_TELEMETRY_CATEGORIES: TelemetryCategory[] = [
  {
    id: 'google-analytics',
    label: 'Google Analytics, GTM & Ads',
    domains: [
      'google-analytics.com',
      'googletagmanager.com',
      'doubleclick.net',
      'googlesyndication.com',
      'googleadservices.com',
      'analytics.google.com',
    ],
  },
  {
    id: 'sentry',
    label: 'Sentry Error Telemetry',
    domains: [
      'sentry.io',
      'ingest.sentry.io',
      'browser.sentry-cdn.com',
      'js.sentry-cdn.com',
    ],
  },
  {
    id: 'intercom',
    label: 'Intercom Messenger & Beacons',
    domains: [
      'intercom.io',
      'intercomcdn.com',
      'api-iam.intercom.io',
      'widget.intercom.io',
    ],
  },
  {
    id: 'posthog',
    label: 'PostHog Product Analytics',
    domains: [
      'posthog.com',
      'i.posthog.com',
      'us.i.posthog.com',
      'eu.i.posthog.com',
      'app.posthog.com',
    ],
  },
  {
    id: 'cloudflare-challenge',
    label: 'Cloudflare Challenge, Turnstile & RUM',
    domains: [
      'challenges.cloudflare.com',
      'static.cloudflareinsights.com',
      'cloudflareinsights.com',
    ],
    pathPatterns: [
      /\/cdn-cgi\/challenge-platform/i,
      /\/cdn-cgi\/rum/i,
      /\/cdn-cgi\/bm\/cv/i,
      /\/cdn-cgi\/zaraz/i,
    ],
  },
  {
    id: 'segment-hotjar-product',
    label: 'Segment, Hotjar, Mixpanel, Amplitude & Session Replay',
    domains: [
      'segment.io',
      'segment.com',
      'cdn.segment.com',
      'api.segment.io',
      'hotjar.com',
      'vars.hotjar.com',
      'static.hotjar.com',
      'mixpanel.com',
      'api-js.mixpanel.com',
      'amplitude.com',
      'api2.amplitude.com',
      'fullstory.com',
      'edge.fullstory.com',
      'lr-ingest.io',
      'logrocket.io',
      'clarity.ms',
      'browser-intake-datadoghq.com',
      'hs-analytics.net',
      'hs-scripts.com',
      'connect.facebook.net',
      'snap.licdn.com',
      'analytics.tiktok.com',
    ],
  },
];

export const ALL_DEFAULT_BLOCKED_DOMAINS: string[] =
  BUILTIN_TELEMETRY_CATEGORIES.flatMap((cat) => cat.domains);

function matchesDomain(hostname: string, blockedDomain: string): boolean {
  const cleanHost = hostname.toLowerCase().trim();
  const cleanBlocked = blockedDomain.toLowerCase().trim().replace(/^\*\./, '');
  if (!cleanBlocked) return false;
  return cleanHost === cleanBlocked || cleanHost.endsWith(`.${cleanBlocked}`);
}

export function shouldIgnoreUrl(
  rawUrl: string,
  options: {
    ignoreThirdPartyNoise: boolean;
    customBlockedDomains?: string[];
  }
): boolean {
  if (!rawUrl) return true;
  if (
    rawUrl.startsWith('chrome-extension://') ||
    rawUrl.startsWith('devtools://') ||
    rawUrl.startsWith('chrome://') ||
    rawUrl.startsWith('about:')
  ) {
    return true;
  }

  // Data and blob URLs originate inside the target app and may hold inline SVGs, fonts, or sourcemaps
  if (rawUrl.startsWith('data:') || rawUrl.startsWith('blob:')) {
    return false;
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl, 'https://placeholder.local');
  } catch {
    return false;
  }

  const customDomains = options.customBlockedDomains ?? [];
  for (const domain of customDomains) {
    if (matchesDomain(parsed.hostname, domain)) {
      return true;
    }
  }

  if (!options.ignoreThirdPartyNoise) {
    return false;
  }

  for (const category of BUILTIN_TELEMETRY_CATEGORIES) {
    for (const domain of category.domains) {
      if (matchesDomain(parsed.hostname, domain)) {
        return true;
      }
    }
    if (category.pathPatterns) {
      for (const pattern of category.pathPatterns) {
        if (pattern.test(parsed.pathname)) {
          return true;
        }
      }
    }
  }

  return false;
}

export function deriveAppSlug(urlOrName: string): string {
  const trimmed = urlOrName.trim();
  if (!trimmed) return 'webapp';
  try {
    if (/^https?:\/\//i.test(trimmed)) {
      const parsed = new URL(trimmed);
      const hostParts = parsed.hostname
        .replace(/^www\./i, '')
        .replace(/^app\./i, 'app-')
        .split('.');
      const base = hostParts.length > 1 ? hostParts.slice(0, -1).join('-') : hostParts[0];
      return (
        base
          .toLowerCase()
          .replace(/[^a-z0-9-]+/g, '-')
          .replace(/^-+|-+$/g, '') || 'webapp'
      );
    }
  } catch {
    // Fall through to slugify plain name
  }
  return (
    trimmed
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'webapp'
  );
}
