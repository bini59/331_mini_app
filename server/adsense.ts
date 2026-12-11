import type { AnalyticsManifestLike } from "./analytics.js";
import { shouldInjectAnalytics } from "./analytics.js";

/** Google's certification authority ID for ads.txt records. */
export const GOOGLE_ADS_TXT_CERT_ID = "f08c47fec0942fa0";

export const DEFAULT_ROOT_REDIRECT_HOSTS: readonly string[] = ["bini59.dev", "www.bini59.dev"];

/** Canonical origin that root-domain requests are redirected to. */
export const CANONICAL_APP_ORIGIN = "https://app.bini59.dev";

const PUBLISHER_ID_RE = /^pub-\d{10,20}$/;

/**
 * Validates an AdSense publisher ID (`pub-<digits>`).
 * Returns the trimmed ID, or undefined when unset/blank/invalid.
 */
export function parseAdsensePublisherId(
  raw: string | undefined,
  warn: (message: string) => void = console.warn,
): string | undefined {
  const value = raw?.trim();
  if (!value) {
    return undefined;
  }
  if (!PUBLISHER_ID_RE.test(value)) {
    warn(
      `[miniapp] ignoring invalid ADSENSE_PUBLISHER_ID (expected pub-<10-20 digits>): "${value}"`,
    );
    return undefined;
  }
  return value;
}

/**
 * Parses a comma-separated host list (`ROOT_REDIRECT_HOSTS`).
 * Returns undefined when unset or blank so callers fall back to the default list.
 */
export function parseRootRedirectHosts(raw: string | undefined): string[] | undefined {
  if (raw === undefined || raw.trim() === "") {
    return undefined;
  }
  const hosts = raw
    .split(",")
    .map((host) => normalizeHost(host))
    .filter((host): host is string => Boolean(host));
  return hosts.length > 0 ? hosts : undefined;
}

/**
 * Normalizes a Host header value: lowercases, strips the port and any trailing dot.
 * Returns undefined for a missing/empty host.
 */
export function normalizeHost(rawHost: string | undefined): string | undefined {
  let host = rawHost?.trim().toLowerCase();
  if (!host) {
    return undefined;
  }
  if (host.startsWith("[")) {
    const end = host.indexOf("]");
    host = end === -1 ? host : host.slice(0, end + 1);
  } else {
    const colon = host.indexOf(":");
    if (colon !== -1) {
      host = host.slice(0, colon);
    }
  }
  if (host.endsWith(".")) {
    host = host.slice(0, -1);
  }
  return host || undefined;
}

export function buildAdsTxt(publisherId: string): string {
  return `google.com, ${publisherId}, DIRECT, ${GOOGLE_ADS_TXT_CERT_ID}\n`;
}

/**
 * AdSense ownership meta goes only to public apps that also receive GA
 * (so `"analytics": false` responses and private apps are excluded).
 */
export function shouldInjectAdsense(manifest: AnalyticsManifestLike): boolean {
  return manifest.visibility === "public" && shouldInjectAnalytics(manifest);
}

const HEAD_OPEN_RE = /<head(?:\s[^>]*)?>/i;

/**
 * Inserts `<meta name="google-adsense-account" content="ca-<pub-id>">` right after `<head>`.
 * Returns `html` unchanged when the publisher ID is missing or `<head>` is absent.
 * Only the site-verification meta is added; no ad script is injected.
 */
export function injectAdsenseMeta(html: string, publisherId: string | undefined): string {
  if (!publisherId || !PUBLISHER_ID_RE.test(publisherId)) {
    return html;
  }
  if (!HEAD_OPEN_RE.test(html)) {
    return html;
  }
  const meta = `<meta name="google-adsense-account" content="ca-${publisherId}">`;
  return html.replace(HEAD_OPEN_RE, (match) => `${match}\n${meta}`);
}
