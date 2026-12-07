export interface AnalyticsInjectionOptions {
  measurementId?: string | null;
  appName: string;
}

export interface AnalyticsManifestLike {
  visibility: "public" | "private";
  analytics?: boolean;
}

/**
 * Checks whether a Content-Type header represents an HTML response.
 */
export function isHtmlContentType(contentType: string): boolean {
  return /^text\/html(?:\s*;|$)/i.test(contentType.trim());
}

/**
 * Determines whether GA4 should be injected for an app based on its manifest.
 * Public apps opt in by default (opt-out with `"analytics": false`).
 * Private apps opt out by default (opt-in with `"analytics": true`).
 */
export function shouldInjectAnalytics(manifest: AnalyticsManifestLike): boolean {
  if (manifest.analytics === false) {
    return false;
  }
  if (manifest.visibility === "private") {
    return manifest.analytics === true;
  }
  return true;
}

/**
 * Serializes a string as a JS string literal safe to embed inside an inline `<script>`.
 */
function safeJsString(value: string): string {
  return JSON.stringify(value)
    .replaceAll("<", "\\u003c")
    .replaceAll(">", "\\u003e")
    .replaceAll("&", "\\u0026")
    .replaceAll("\u2028", "\\u2028")
    .replaceAll("\u2029", "\\u2029");
}

/**
 * Builds the inline GA4 loader + `window.miniapp.track` snippet.
 * Skips loading and sending in `?auto` bot mode while keeping `window.miniapp.track` as a safe no-op.
 */
export function buildAnalyticsSnippet(measurementId: string, appName: string): string {
  const idLiteral = safeJsString(measurementId);
  const appLiteral = safeJsString(appName);

  return `<script>
(function(){
  var id = ${idLiteral};
  var appName = ${appLiteral};
  var ma = window.miniapp = window.miniapp || {};
  var isAuto = false;
  try {
    var search = (window.location && window.location.search) || "";
    isAuto = typeof URLSearchParams === "function"
      ? new URLSearchParams(search).has("auto")
      : /[?&]auto(?:[=&]|$)/.test(search);
  } catch (e) {}
  if (isAuto) {
    ma.track = function(){};
    return;
  }
  window.dataLayer = window.dataLayer || [];
  function gtag(){ window.dataLayer.push(arguments); }
  window.gtag = window.gtag || gtag;
  var gs = document.createElement("script");
  gs.async = true;
  gs.src = "https://www.googletagmanager.com/gtag/js?id=" + encodeURIComponent(id);
  document.head.appendChild(gs);
  window.gtag("js", new Date());
  window.gtag("config", id, { app_name: appName });
  ma.track = function(name, params) {
    try {
      if (!name) return;
      var payload = { app_name: appName };
      if (params && typeof params === "object") {
        for (var k in params) {
          if (Object.prototype.hasOwnProperty.call(params, k)) {
            payload[k] = params[k];
          }
        }
        if (payload.app_name == null) {
          payload.app_name = appName;
        }
      }
      window.gtag("event", name, payload);
    } catch (e) {}
  };
})();
</script>`;
}

const HEAD_OPEN_RE = /<head(?:\s[^>]*)?>/i;

/**
 * Injects the GA4 snippet immediately after `<head>` in HTML documents when `measurementId` is set.
 * Returns `html` unchanged if `measurementId` is empty or `<head>` is not present.
 */
export function injectAnalytics(html: string, options: AnalyticsInjectionOptions): string {
  const measurementId = options.measurementId?.trim();
  if (!measurementId) {
    return html;
  }
  if (!HEAD_OPEN_RE.test(html)) {
    return html;
  }
  const snippet = buildAnalyticsSnippet(measurementId, options.appName);
  return html.replace(HEAD_OPEN_RE, (match) => `${match}\n${snippet}`);
}
