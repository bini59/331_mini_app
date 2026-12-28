import fs from "node:fs";
import http, { type IncomingMessage, type Server, type ServerResponse } from "node:http";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { AppAccessResolver, AppAccessStore, canAccessPrivateApp } from "./access.js";
import { ADMIN_CACHE_HEADERS, handleAdminRequest, type AdminOptions } from "./admin.js";
import { injectAnalytics, isHtmlContentType, shouldInjectAnalytics } from "./analytics.js";
import {
  buildAdsTxt,
  CANONICAL_APP_ORIGIN,
  DEFAULT_ROOT_REDIRECT_HOSTS,
  injectAdsenseMeta,
  normalizeHost,
  parseAdsensePublisherId,
  parseRootRedirectHosts,
  shouldInjectAdsense,
} from "./adsense.js";
import {
  HUB_CSS_PATH,
  loadApps,
  loadHubAssets,
  renderHubHtml,
  resolveAppFile,
  type HubAssets,
  type HubUser,
  type RegisteredApp,
} from "./apps.js";
import {
  handleN2cAdsRequest,
  N2cAdsService,
  type FetchLike as N2cAdsFetchLike,
} from "./apps/n2c-ads.js";
import {
  AuthVerifier,
  buildLoginRedirectUrl,
  extractSidCookies,
  isActiveAdmin,
  loadAuthConfig,
  renderAuthUnavailableHtml,
  renderForbiddenHtml,
  type AuthConfig,
  type AuthFetch,
  type AuthIdentity,
} from "./auth.js";
import {
  DevReceiptService,
  handleDevReceiptRequest,
  type DevReceiptOptions,
  type FetchLike as DevReceiptFetchLike,
} from "./apps/dev-receipt.js";
import {
  DEFAULT_PEPERO_TREE_SITE,
  handlePeperoTreeRequest,
  PeperoTreeStore,
  type PeperoTreeOptions,
} from "./apps/pepero-tree.js";
import { handleVarchiveCardRequest } from "./apps/varchive-card.js";
import { handleYtGrowthRequest, type YtGrowthOptions } from "./apps/yt-growth.js";
import {
  isValidKvKey,
  KvInvalidKeyError,
  KvStore,
  KvValueTooLargeError,
  MAX_KV_VALUE_BYTES,
} from "./kv.js";

const MAX_KV_REQUEST_BODY_BYTES = MAX_KV_VALUE_BYTES + 64 * 1024;

export interface ServerConfig {
  port: number;
  dataDir: string;
  appsDir?: string;
  /** web/admin 빌드 결과 디렉터리 (기본 `<cwd>/static/admin`). */
  adminUiDir?: string;
  /** /apps 허브 CSS·테마 스크립트 디렉터리 (기본 `<cwd>/static/hub`). */
  hubAssetsDir?: string;
  ytGrowthIngestToken?: string;
  peperoTreeSite?: string;
  peperoTreeNow?: () => number;
  ga4MeasurementId?: string;
  adsensePublisherId?: string;
  rootRedirectHosts?: string[];
  n2cMetaAccessToken?: string;
  n2cMetaAdAccountId?: string;
  n2cClarityToken?: string;
  startN2cAdsScheduler?: boolean;
  n2cAdsFetch?: N2cAdsFetchLike;
  n2cAdsNow?: () => number;
  n2cAdsRefreshCooldownMs?: number;
  auth?: AuthConfig | null;
  authFetch?: AuthFetch;
  authNow?: () => number;
  devReceiptGithubClientId?: string;
  devReceiptGithubClientSecret?: string;
  /** OAuth redirect_uri·공유 URL 기준 origin (미설정 시 `DEFAULT_DEV_RECEIPT_ORIGIN`). */
  devReceiptOrigin?: string;
  devReceiptFetch?: DevReceiptFetchLike;
  devReceiptNow?: () => number;
}

export interface AppRegistry {
  apps: RegisteredApp[];
  byName: Map<string, RegisteredApp>;
}

export function createAppRegistry(appsDir: string): AppRegistry {
  const apps = loadApps(appsDir);
  return {
    apps,
    byName: new Map(apps.map((app) => [app.manifest.name, app])),
  };
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  const rawPort = env.PORT?.trim();
  const parsedPort = rawPort ? Number(rawPort) : 3000;
  if (!Number.isInteger(parsedPort) || parsedPort < 0 || parsedPort > 65535) {
    throw new Error(`Invalid PORT value: "${rawPort}"`);
  }

  const dataDir = env.DATA_DIR?.trim() || "/data";
  const appsDir = env.APPS_DIR?.trim();
  const ytGrowthIngestToken = env.YT_GROWTH_INGEST_TOKEN || env.INGEST_TOKEN;
  const peperoTreeSite = env.PEPERO_TREE_SITE?.trim();
  const ga4MeasurementId = env.GA4_MEASUREMENT_ID?.trim();
  const adsensePublisherId = parseAdsensePublisherId(env.ADSENSE_PUBLISHER_ID);
  const rootRedirectHosts = parseRootRedirectHosts(env.ROOT_REDIRECT_HOSTS);
  const n2cMetaAccessToken = env.N2C_META_ACCESS_TOKEN?.trim();
  const n2cMetaAdAccountId = env.N2C_META_AD_ACCOUNT_ID?.trim();
  const n2cClarityToken = env.N2C_CLARITY_TOKEN?.trim();
  const auth = loadAuthConfig(env);
  const devReceiptGithubClientId = env.DEV_RECEIPT_GITHUB_CLIENT_ID?.trim();
  const devReceiptGithubClientSecret = env.DEV_RECEIPT_GITHUB_CLIENT_SECRET?.trim();
  const devReceiptOrigin = env.DEV_RECEIPT_ORIGIN?.trim();

  const config: ServerConfig = { port: parsedPort, dataDir };
  if (appsDir) {
    config.appsDir = appsDir;
  }
  if (ytGrowthIngestToken) {
    config.ytGrowthIngestToken = ytGrowthIngestToken;
  }
  if (peperoTreeSite) {
    config.peperoTreeSite = peperoTreeSite;
  }
  if (ga4MeasurementId) {
    config.ga4MeasurementId = ga4MeasurementId;
  }
  if (adsensePublisherId) {
    config.adsensePublisherId = adsensePublisherId;
  }
  if (rootRedirectHosts) {
    config.rootRedirectHosts = rootRedirectHosts;
  }
  if (n2cMetaAccessToken) {
    config.n2cMetaAccessToken = n2cMetaAccessToken;
  }
  if (n2cMetaAdAccountId) {
    config.n2cMetaAdAccountId = n2cMetaAdAccountId;
  }
  if (n2cClarityToken) {
    config.n2cClarityToken = n2cClarityToken;
  }
  if (auth) {
    config.auth = auth;
  }
  if (devReceiptGithubClientId) {
    config.devReceiptGithubClientId = devReceiptGithubClientId;
  }
  if (devReceiptGithubClientSecret) {
    config.devReceiptGithubClientSecret = devReceiptGithubClientSecret;
  }
  if (devReceiptOrigin) {
    config.devReceiptOrigin = devReceiptOrigin;
  }
  return config;
}

function sendJson(
  res: ServerResponse,
  statusCode: number,
  payload: unknown,
  headOnly = false,
  extraHeaders?: Record<string, string>,
): void {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "X-Content-Type-Options": "nosniff",
    ...extraHeaders,
  });
  res.end(headOnly ? undefined : body);
}

function sendHtml(
  res: ServerResponse,
  statusCode: number,
  html: string,
  headOnly = false,
  extraHeaders?: Record<string, string>,
): void {
  res.writeHead(statusCode, {
    "Content-Type": "text/html; charset=utf-8",
    "Content-Length": Buffer.byteLength(html),
    "X-Content-Type-Options": "nosniff",
    ...extraHeaders,
  });
  res.end(headOnly ? undefined : html);
}

function sendRedirect(
  res: ServerResponse,
  location: string,
  extraHeaders?: Record<string, string>,
): void {
  res.writeHead(302, {
    Location: location,
    "Content-Length": 0,
    ...extraHeaders,
  });
  res.end();
}

/**
 * Parses a single `bytes=` Range header (Safari needs 206 responses to play <video>).
 * Returns null when absent/unsupported (serve the full file), "unsatisfiable" for 416.
 */
export function parseByteRange(
  header: string | undefined,
  total: number,
): { start: number; end: number } | "unsatisfiable" | null {
  if (!header) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m || (m[1] === "" && m[2] === "")) return null;
  let start: number;
  let end: number;
  if (m[1] === "") {
    const suffix = Number(m[2]);
    if (suffix === 0) return "unsatisfiable";
    start = Math.max(0, total - suffix);
    end = total - 1;
  } else {
    start = Number(m[1]);
    end = m[2] === "" ? total - 1 : Math.min(Number(m[2]), total - 1);
  }
  if (start >= total || start > end) return "unsatisfiable";
  return { start, end };
}

function checkRawAppsPath(rawUrl: string): "ok" | "bad_request" | "forbidden" {
  const pathOnly = rawUrl.split(/[?#]/, 1)[0] ?? "";
  if (!pathOnly.startsWith("/apps/") && !pathOnly.startsWith("/admin/")) return "ok";

  if (
    pathOnly.includes("\0") ||
    pathOnly.includes("\\") ||
    pathOnly.split("/").some((segment) => segment === "..")
  ) {
    return "forbidden";
  }

  let decoded: string;
  try {
    decoded = decodeURIComponent(pathOnly);
  } catch {
    return "bad_request";
  }

  if (
    decoded.includes("\0") ||
    decoded.includes("\\") ||
    decoded.split("/").some((segment) => segment === "..")
  ) {
    return "forbidden";
  }

  return "ok";
}

type ReadBodyResult =
  | { status: "ok"; text: string }
  | { status: "too_large" }
  | { status: "error" };

function readRequestBody(req: IncomingMessage, maxBytes: number): Promise<ReadBodyResult> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    const finish = (result: ReadBodyResult) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    const onData = (chunk: Buffer | string) => {
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      totalBytes += buf.byteLength;
      if (totalBytes > maxBytes) {
        chunks.length = 0;
        req.off("data", onData);
        req.pause();
        finish({ status: "too_large" });
        return;
      }
      chunks.push(buf);
    };

    req.on("data", onData);

    req.on("end", () => {
      finish({ status: "ok", text: Buffer.concat(chunks).toString("utf8") });
    });

    req.on("error", () => {
      finish({ status: "error" });
    });

    req.on("aborted", () => {
      finish({ status: "error" });
    });
  });
}

function handleKvRequest(
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
  method: string,
  headOnly: boolean,
  registry: AppRegistry,
  kvStore?: KvStore,
): boolean {
  if (!pathname.startsWith("/api/apps/")) {
    return false;
  }

  const rest = pathname.slice("/api/apps/".length);
  const segments = rest.split("/");
  if (segments.length < 2 || segments[1] !== "kv") {
    return false;
  }

  const noStore = { "Cache-Control": "no-store" };

  let appName: string;
  try {
    appName = decodeURIComponent(segments[0] ?? "");
  } catch {
    sendJson(res, 400, { error: "Bad Request" }, headOnly, noStore);
    return true;
  }

  if (!appName || appName.startsWith("_") || !registry.byName.has(appName)) {
    sendJson(res, 404, { error: "App not found" }, headOnly, noStore);
    return true;
  }

  if (!kvStore) {
    sendJson(res, 503, { error: "KV store unavailable" }, headOnly, noStore);
    return true;
  }

  // Collection endpoint: /api/apps/:name/kv
  if (segments.length === 2) {
    if (method === "GET" || method === "HEAD") {
      try {
        const items = kvStore.list(appName);
        sendJson(res, 200, { app: appName, items }, headOnly, noStore);
      } catch (err) {
        console.error("[miniapp] KV list failed:", err);
        sendJson(res, 500, { error: "Internal Server Error" }, headOnly, noStore);
      }
      return true;
    }
    sendJson(res, 405, { error: "Method Not Allowed" }, headOnly, {
      ...noStore,
      Allow: "GET, HEAD",
    });
    return true;
  }

  // Item endpoint: /api/apps/:name/kv/:key (must be exactly 3 segments)
  if (segments.length !== 3) {
    sendJson(res, 400, { error: "Invalid key" }, headOnly, noStore);
    return true;
  }

  let key: string;
  try {
    key = decodeURIComponent(segments[2] ?? "");
  } catch {
    sendJson(res, 400, { error: "Invalid key encoding" }, headOnly, noStore);
    return true;
  }

  if (!isValidKvKey(key)) {
    sendJson(res, 400, { error: "Invalid key" }, headOnly, noStore);
    return true;
  }

  if (method === "GET" || method === "HEAD") {
    try {
      const entry = kvStore.get(appName, key);
      if (!entry) {
        sendJson(res, 404, { error: "Key not found" }, headOnly, noStore);
        return true;
      }
      sendJson(res, 200, entry, headOnly, noStore);
    } catch (err) {
      console.error("[miniapp] KV read failed:", err);
      sendJson(res, 500, { error: "Internal Server Error" }, headOnly, noStore);
    }
    return true;
  }

  if (method === "DELETE") {
    try {
      const deleted = kvStore.delete(appName, key);
      if (!deleted) {
        sendJson(res, 404, { error: "Key not found" }, headOnly, noStore);
        return true;
      }
      sendJson(res, 200, { key, deleted: true }, headOnly, noStore);
    } catch (err) {
      console.error("[miniapp] KV delete failed:", err);
      sendJson(res, 500, { error: "Internal Server Error" }, headOnly, noStore);
    }
    return true;
  }

  if (method === "PUT") {
    const contentLengthHeader = req.headers["content-length"];
    if (contentLengthHeader !== undefined) {
      const declaredLength = Number(contentLengthHeader);
      if (Number.isFinite(declaredLength) && declaredLength > MAX_KV_REQUEST_BODY_BYTES) {
        req.pause();
        sendJson(
          res,
          413,
          { error: `Value exceeds maximum size of ${MAX_KV_VALUE_BYTES} bytes` },
          false,
          { ...noStore, Connection: "close" },
        );
        return true;
      }
    }

    void readRequestBody(req, MAX_KV_REQUEST_BODY_BYTES).then((bodyResult) => {
      if (res.writableEnded) return;
      if (bodyResult.status === "too_large") {
        sendJson(
          res,
          413,
          { error: `Value exceeds maximum size of ${MAX_KV_VALUE_BYTES} bytes` },
          false,
          { ...noStore, Connection: "close" },
        );
        return;
      }
      if (bodyResult.status === "error") {
        sendJson(res, 400, { error: "Failed to read request body" }, false, noStore);
        return;
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(bodyResult.text);
      } catch {
        sendJson(res, 400, { error: "Invalid JSON body" }, false, noStore);
        return;
      }

      if (
        !parsed ||
        typeof parsed !== "object" ||
        Array.isArray(parsed) ||
        !Object.prototype.hasOwnProperty.call(parsed, "value")
      ) {
        sendJson(
          res,
          400,
          { error: "Request body must be a JSON object with a 'value' field" },
          false,
          noStore,
        );
        return;
      }

      const value = (parsed as Record<string, unknown>).value;
      try {
        const entry = kvStore.set(appName, key, value);
        sendJson(res, 200, entry, false, noStore);
      } catch (err) {
        if (err instanceof KvValueTooLargeError) {
          sendJson(res, 413, { error: err.message }, false, noStore);
          return;
        }
        if (err instanceof KvInvalidKeyError) {
          sendJson(res, 400, { error: err.message }, false, noStore);
          return;
        }
        console.error("[miniapp] KV write failed:", err);
        sendJson(res, 500, { error: "Internal Server Error" }, false, noStore);
      }
    });
    return true;
  }

  sendJson(res, 405, { error: "Method Not Allowed" }, headOnly, {
    ...noStore,
    Allow: "GET, HEAD, PUT, DELETE",
  });
  return true;
}

type PrivateAppTarget =
  | { kind: "api"; app: RegisteredApp; allowedEmails: string[] }
  | { kind: "page"; app: RegisteredApp; allowedEmails: string[]; missingTrailingSlash: boolean };

function resolvePrivateAppTarget(
  pathname: string,
  registry: AppRegistry,
  access: AppAccessResolver,
): PrivateAppTarget | null {
  if (pathname.startsWith("/api/apps/")) {
    const rest = pathname.slice("/api/apps/".length);
    const slashIndex = rest.indexOf("/");
    const rawAppName = slashIndex === -1 ? rest : rest.slice(0, slashIndex);
    if (!rawAppName) {
      return null;
    }
    let appName: string;
    try {
      appName = decodeURIComponent(rawAppName);
    } catch {
      return null;
    }
    if (!appName || appName.startsWith("_")) {
      return null;
    }
    const app = registry.byName.get(appName);
    if (!app) return null;
    const effective = access.getEffective(app);
    if (effective.visibility === "private") {
      return { kind: "api", app, allowedEmails: effective.allowedEmails };
    }
    return null;
  }

  if (pathname.startsWith("/apps/")) {
    const rest = pathname.slice("/apps/".length);
    const slashIndex = rest.indexOf("/");
    const rawAppName = slashIndex === -1 ? rest : rest.slice(0, slashIndex);
    if (!rawAppName) {
      return null;
    }
    let appName: string;
    try {
      appName = decodeURIComponent(rawAppName);
    } catch {
      return null;
    }
    if (!appName || appName.startsWith("_")) {
      return null;
    }
    const app = registry.byName.get(appName);
    if (!app) return null;
    const effective = access.getEffective(app);
    if (effective.visibility === "private") {
      return {
        kind: "page",
        app,
        allowedEmails: effective.allowedEmails,
        missingTrailingSlash: slashIndex === -1,
      };
    }
  }

  return null;
}

function dispatchAppRequest(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  pathname: string,
  method: string,
  isReadMethod: boolean,
  headOnly: boolean,
  registry: AppRegistry,
  kvStore: KvStore | undefined,
  ytGrowthOptions: YtGrowthOptions | undefined,
  peperoTreeOptions: PeperoTreeOptions | undefined,
  ga4MeasurementId: string | undefined,
  privateCacheControl: boolean,
  n2cAdsService: N2cAdsService | undefined,
  adsensePublisherId: string | undefined,
  access: AppAccessResolver,
  devReceiptOptions: DevReceiptOptions | undefined,
): void {
  const privateHeaders = privateCacheControl
    ? { "Cache-Control": "private, no-store" }
    : undefined;

  if (
    ytGrowthOptions &&
    handleYtGrowthRequest(req, res, pathname, method, headOnly, ytGrowthOptions)
  ) {
    return;
  }

  if (
    peperoTreeOptions &&
    handlePeperoTreeRequest(req, res, url, method, headOnly, peperoTreeOptions)
  ) {
    return;
  }

  if (
    devReceiptOptions &&
    handleDevReceiptRequest(req, res, url, method, headOnly, devReceiptOptions)
  ) {
    return;
  }

  if (handleVarchiveCardRequest(res, pathname, method, headOnly)) {
    return;
  }

  if (
    n2cAdsService &&
    handleN2cAdsRequest(req, res, pathname, method, headOnly, n2cAdsService)
  ) {
    return;
  }

  if (handleKvRequest(req, res, pathname, method, headOnly, registry, kvStore)) {
    return;
  }

  if (pathname.startsWith("/apps/") && isReadMethod) {
    const rest = pathname.slice("/apps/".length);
    const slashIndex = rest.indexOf("/");

    if (slashIndex === -1) {
      const appName = rest;
      if (appName.startsWith("_") || !registry.byName.has(appName)) {
        sendJson(res, 404, { error: "Not Found" }, headOnly, privateHeaders);
        return;
      }
      sendRedirect(res, `/apps/${appName}/${url.search}`, privateHeaders);
      return;
    }

    const appName = rest.slice(0, slashIndex);
    const subpath = rest.slice(slashIndex + 1);
    const app = appName.startsWith("_") ? undefined : registry.byName.get(appName);
    if (!app) {
      sendJson(res, 404, { error: "Not Found" }, headOnly, privateHeaders);
      return;
    }

    const resolved = resolveAppFile(app.rootDir, subpath);
    if (resolved.status === "bad_request") {
      sendJson(res, 400, { error: "Bad Request" }, headOnly, privateHeaders);
      return;
    }
    if (resolved.status === "forbidden") {
      sendJson(res, 403, { error: "Forbidden" }, headOnly, privateHeaders);
      return;
    }
    if (resolved.status === "not_found") {
      sendJson(res, 404, { error: "Not Found" }, headOnly, privateHeaders);
      return;
    }

    fs.promises
      .readFile(resolved.filePath)
      .then((content) => {
        let payload: Buffer = content;
        const effectiveManifest = access.effectiveManifest(app);
        const injectGa = Boolean(ga4MeasurementId?.trim()) && shouldInjectAnalytics(effectiveManifest);
        const injectAdsense = Boolean(adsensePublisherId) && shouldInjectAdsense(effectiveManifest);
        if ((injectGa || injectAdsense) && isHtmlContentType(resolved.contentType)) {
          let html = content.toString("utf8");
          if (injectGa) {
            html = injectAnalytics(html, {
              measurementId: ga4MeasurementId,
              appName: app.manifest.name,
            });
          }
          if (injectAdsense) {
            html = injectAdsenseMeta(html, adsensePublisherId);
          }
          payload = Buffer.from(html, "utf8");
        }
        const total = payload.byteLength;
        const range = parseByteRange(req.headers.range, total);
        if (range === "unsatisfiable") {
          res.writeHead(416, {
            "Content-Range": `bytes */${total}`,
            "Content-Length": 0,
            ...privateHeaders,
          });
          res.end();
          return;
        }
        if (range) {
          const body = payload.subarray(range.start, range.end + 1);
          res.writeHead(206, {
            "Content-Type": resolved.contentType,
            "Content-Length": body.byteLength,
            "Content-Range": `bytes ${range.start}-${range.end}/${total}`,
            "Accept-Ranges": "bytes",
            "X-Content-Type-Options": "nosniff",
            ...privateHeaders,
          });
          res.end(headOnly ? undefined : body);
          return;
        }
        res.writeHead(200, {
          "Content-Type": resolved.contentType,
          "Content-Length": total,
          "Accept-Ranges": "bytes",
          "X-Content-Type-Options": "nosniff",
          ...privateHeaders,
        });
        res.end(headOnly ? undefined : payload);
      })
      .catch(() => {
        if (!res.headersSent) {
          sendJson(res, 404, { error: "Not Found" }, headOnly, privateHeaders);
        } else {
          res.end();
        }
      });
    return;
  }

  sendJson(res, 404, { error: "Not Found" }, headOnly, privateHeaders);
}

const DEFAULT_FAIL_CLOSED_VERIFIER = new AuthVerifier({ config: null });

export interface SiteOptions {
  /** Validated AdSense publisher ID (`pub-...`); enables `/ads.txt` and the ownership meta. */
  adsensePublisherId?: string;
  /** Normalized hosts whose requests are 301-redirected to `CANONICAL_APP_ORIGIN`. */
  rootRedirectHosts?: readonly string[];
  /** /apps 허브 스타일 (`static/hub`). 없으면 스타일 없이 렌더한다. */
  hubAssets?: HubAssets;
}

function toHubUser(identity: AuthIdentity): HubUser {
  return {
    label: identity.name ?? identity.email ?? identity.userId,
    avatarUrl: identity.avatarUrl ?? null,
    isAdmin: isActiveAdmin(identity),
  };
}

export function handleRequest(
  req: IncomingMessage,
  res: ServerResponse,
  registry: AppRegistry = { apps: [], byName: new Map() },
  kvStore?: KvStore,
  ytGrowthOptions?: YtGrowthOptions,
  peperoTreeOptions?: PeperoTreeOptions,
  ga4MeasurementId?: string,
  n2cAdsService?: N2cAdsService,
  authVerifier: AuthVerifier = DEFAULT_FAIL_CLOSED_VERIFIER,
  siteOptions: SiteOptions = {},
  adminOptions?: AdminOptions,
  accessStore?: AppAccessStore,
  devReceiptOptions?: DevReceiptOptions,
): void {
  const adsensePublisherId = siteOptions.adsensePublisherId;
  const access = new AppAccessResolver(accessStore ?? adminOptions?.accessStore);
  const method = req.method ?? "GET";
  const isReadMethod = method === "GET" || method === "HEAD";
  const headOnly = method === "HEAD";
  const rawUrl = req.url ?? "/";

  const rawPathStatus = checkRawAppsPath(rawUrl);
  const rawPathHeaders = rawUrl.startsWith("/admin/") ? ADMIN_CACHE_HEADERS : undefined;
  if (rawPathStatus === "forbidden") {
    sendJson(res, 403, { error: "Forbidden" }, headOnly, rawPathHeaders);
    return;
  }
  if (rawPathStatus === "bad_request") {
    sendJson(res, 400, { error: "Bad Request" }, headOnly, rawPathHeaders);
    return;
  }

  let url: URL;
  try {
    url = new URL(rawUrl, "http://localhost");
  } catch {
    sendJson(res, 400, { error: "Bad Request" }, headOnly);
    return;
  }

  const pathname = url.pathname;

  if (pathname === "/healthz" && isReadMethod) {
    sendJson(res, 200, { ok: true }, headOnly);
    return;
  }

  if (pathname === "/ads.txt" && isReadMethod) {
    if (!adsensePublisherId) {
      sendJson(res, 404, { error: "Not Found" }, headOnly);
      return;
    }
    const body = buildAdsTxt(adsensePublisherId);
    res.writeHead(200, {
      "Content-Type": "text/plain; charset=utf-8",
      "Content-Length": Buffer.byteLength(body),
      "Cache-Control": "public, max-age=3600",
      "X-Content-Type-Options": "nosniff",
    });
    res.end(headOnly ? undefined : body);
    return;
  }

  const host = normalizeHost(req.headers.host);
  if (host && siteOptions.rootRedirectHosts?.includes(host)) {
    const targetPath = pathname === "/" ? "/apps" : pathname;
    res.writeHead(301, {
      Location: `${CANONICAL_APP_ORIGIN}${targetPath}${url.search}`,
      "Content-Length": 0,
    });
    res.end();
    return;
  }

  if (pathname === "/" && isReadMethod) {
    sendRedirect(res, "/apps");
    return;
  }

  if (pathname === HUB_CSS_PATH && isReadMethod) {
    const css = siteOptions.hubAssets?.css;
    if (css == null) {
      sendJson(res, 404, { error: "Not Found" }, headOnly);
      return;
    }
    const versioned =
      siteOptions.hubAssets?.cssHash != null && url.searchParams.get("v") === siteOptions.hubAssets.cssHash;
    res.writeHead(200, {
      "Content-Type": "text/css; charset=utf-8",
      "Content-Length": Buffer.byteLength(css),
      "Cache-Control": versioned ? "public, max-age=31536000, immutable" : "public, max-age=300",
      "X-Content-Type-Options": "nosniff",
    });
    res.end(headOnly ? undefined : css);
    return;
  }

  if (pathname === "/apps/" && isReadMethod) {
    sendRedirect(res, "/apps");
    return;
  }

  if (pathname === "/apps" && isReadMethod) {
    const effective = access.getEffectiveAll(registry.apps);
    const entries = registry.apps.map((app) => {
      const { visibility, allowedEmails } = effective.get(app.manifest.name)!;
      return { manifest: { ...app.manifest, visibility }, allowedEmails };
    });
    const authConfig = authVerifier.getConfig();
    const loginUrl = authConfig ? buildLoginRedirectUrl(authConfig, "/apps") : null;
    const renderHub = (
      manifests: Parameters<typeof renderHubHtml>[0],
      user: HubUser | null,
      extraHeaders?: Record<string, string>,
    ) => {
      const rawHtml = renderHubHtml(manifests, {
        authenticated: true,
        user,
        loginUrl,
        assets: siteOptions.hubAssets,
      });
      let html = injectAnalytics(rawHtml, {
        measurementId: ga4MeasurementId,
        appName: "hub",
      });
      html = injectAdsenseMeta(html, adsensePublisherId);
      sendHtml(res, 200, html, headOnly, extraHeaders);
    };

    const hasPrivateApps = entries.some((entry) => entry.manifest.visibility === "private");
    const hasSession = authConfig !== null && extractSidCookies(req.headers.cookie).length > 0;
    if (!hasPrivateApps && !hasSession) {
      // 사용자별 내용이 없는 공개 허브: 인증 호출 없이 렌더 (캐시 헤더도 기존과 동일).
      // 쿠키가 있으면 개인화(no-store)되므로 공유 캐시가 이 응답을 쿠키 있는 요청에 재사용하지 않게 한다.
      renderHub(
        entries.map((entry) => entry.manifest),
        null,
        { Vary: "Cookie" },
      );
      return;
    }

    // private 앱은 접근 가능한 사용자에게만 노출하고, 헤더에 로그인 사용자를 표시한다.
    const privateEntries = entries.filter((entry) => entry.manifest.visibility === "private");
    void authVerifier
      .resolveRequestIdentity(req, (identity) =>
        privateEntries.some((entry) => canAccessPrivateApp(authConfig, identity, entry.allowedEmails)),
      )
      .then((result) => (result.ok ? result.identity : null))
      .catch(() => null)
      .then((identity) => {
        if (res.writableEnded) return;
        const visible = entries.filter(
          (entry) =>
            entry.manifest.visibility !== "private" ||
            (identity !== null && canAccessPrivateApp(authConfig, identity, entry.allowedEmails)),
        );
        renderHub(
          visible.map((entry) => entry.manifest),
          identity ? toHubUser(identity) : null,
          { "Cache-Control": "private, no-store" },
        );
      });
    return;
  }

  if (
    handleAdminRequest(req, res, url, method, headOnly, {
      uiDir: adminOptions?.uiDir ?? path.join(process.cwd(), "static", "admin"),
      apps: adminOptions?.apps ?? registry.apps,
      authVerifier: adminOptions?.authVerifier ?? authVerifier,
      accessStore: adminOptions?.accessStore ?? accessStore,
    })
  ) {
    return;
  }

  if (pathname === "/api/apps" && isReadMethod) {
    sendJson(
      res,
      200,
      { apps: registry.apps.map((app) => access.effectiveManifest(app)) },
      headOnly,
    );
    return;
  }

  const privateTarget = resolvePrivateAppTarget(pathname, registry, access);
  if (privateTarget) {
    const noStore = { "Cache-Control": "no-store" };
    const authConfig = authVerifier.getConfig();
    void authVerifier
      .verifyCookieHeader(req.headers.cookie, (identity) =>
        canAccessPrivateApp(authConfig, identity, privateTarget.allowedEmails),
      )
      .catch(() => ({ ok: false as const, status: 503 as const, error: "auth_unavailable" as const }))
      .then((authResult) => {
        if (res.writableEnded) return;

        if (!authResult.ok) {
          if (privateTarget.kind === "api") {
            sendJson(res, authResult.status, { error: authResult.error }, headOnly, noStore);
            return;
          }

          if (authResult.status === 401) {
            const authConfig = authVerifier.getConfig();
            if (!authConfig) {
              sendHtml(res, 503, renderAuthUnavailableHtml("auth_not_configured"), headOnly, noStore);
              return;
            }
            const localPath = privateTarget.missingTrailingSlash
              ? `/apps/${privateTarget.app.manifest.name}/${url.search}`
              : `${url.pathname}${url.search}`;
            sendRedirect(res, buildLoginRedirectUrl(authConfig, localPath), noStore);
            return;
          }

          if (authResult.status === 403) {
            sendHtml(res, 403, renderForbiddenHtml(), headOnly, noStore);
            return;
          }

          sendHtml(res, 503, renderAuthUnavailableHtml(authResult.error), headOnly, noStore);
          return;
        }

        dispatchAppRequest(
          req,
          res,
          url,
          pathname,
          method,
          isReadMethod,
          headOnly,
          registry,
          kvStore,
          ytGrowthOptions,
          peperoTreeOptions,
          ga4MeasurementId,
          true,
          n2cAdsService,
          adsensePublisherId,
          access,
          devReceiptOptions,
        );
      });
    return;
  }

  dispatchAppRequest(
    req,
    res,
    url,
    pathname,
    method,
    isReadMethod,
    headOnly,
    registry,
    kvStore,
    ytGrowthOptions,
    peperoTreeOptions,
    ga4MeasurementId,
    false,
    n2cAdsService,
    adsensePublisherId,
    access,
    devReceiptOptions,
  );
}

export function createServer(config: ServerConfig = loadConfig()): Server {
  const appsDir = path.resolve(config.appsDir ?? path.join(process.cwd(), "apps"));
  const registry = createAppRegistry(appsDir);
  const kvStore = new KvStore(config.dataDir);
  const accessStore = new AppAccessStore(config.dataDir);
  const access = new AppAccessResolver(accessStore);
  const peperoTreeStore = new PeperoTreeStore(config.dataDir, config.peperoTreeNow);
  const ytGrowthOptions: YtGrowthOptions = {
    dataDir: config.dataDir,
    getIngestToken:
      config.ytGrowthIngestToken !== undefined
        ? () => config.ytGrowthIngestToken
        : () => process.env.YT_GROWTH_INGEST_TOKEN || process.env.INGEST_TOKEN,
  };
  const ga4MeasurementId = config.ga4MeasurementId?.trim() || undefined;
  const siteOptions: SiteOptions = {
    adsensePublisherId: parseAdsensePublisherId(config.adsensePublisherId),
    hubAssets: loadHubAssets(path.resolve(config.hubAssetsDir ?? path.join(process.cwd(), "static", "hub"))),
    rootRedirectHosts: (config.rootRedirectHosts ?? DEFAULT_ROOT_REDIRECT_HOSTS)
      .map((h) => normalizeHost(h))
      // Never redirect the canonical host itself (would loop).
      .filter((h): h is string => Boolean(h) && h !== new URL(CANONICAL_APP_ORIGIN).hostname),
  };
  const peperoTreeApp = registry.byName.get("pepero-tree");
  const peperoTreeOptions: PeperoTreeOptions = {
    store: peperoTreeStore,
    appDir: peperoTreeApp?.rootDir ?? path.join(appsDir, "pepero-tree"),
    getSite:
      config.peperoTreeSite !== undefined
        ? () => config.peperoTreeSite!
        : () => process.env.PEPERO_TREE_SITE || DEFAULT_PEPERO_TREE_SITE,
    ga4MeasurementId,
    analyticsEnabled: peperoTreeApp
      ? () => shouldInjectAnalytics(access.effectiveManifest(peperoTreeApp))
      : true,
    adsensePublisherId: siteOptions.adsensePublisherId,
    adsenseEnabled: peperoTreeApp
      ? () => shouldInjectAdsense(access.effectiveManifest(peperoTreeApp))
      : true,
  };
  const devReceiptApp = registry.byName.get("dev-receipt");
  const devReceiptService = new DevReceiptService({
    dataDir: config.dataDir,
    clientId: config.devReceiptGithubClientId,
    clientSecret: config.devReceiptGithubClientSecret,
    origin: config.devReceiptOrigin,
    fetchImpl: config.devReceiptFetch,
    now: config.devReceiptNow,
  });
  const devReceiptOptions: DevReceiptOptions = {
    service: devReceiptService,
    appDir: devReceiptApp?.rootDir ?? path.join(appsDir, "dev-receipt"),
    ga4MeasurementId,
    analyticsEnabled: devReceiptApp
      ? () => shouldInjectAnalytics(access.effectiveManifest(devReceiptApp))
      : true,
    adsensePublisherId: siteOptions.adsensePublisherId,
    adsenseEnabled: devReceiptApp
      ? () => shouldInjectAdsense(access.effectiveManifest(devReceiptApp))
      : true,
  };
  const authVerifier = new AuthVerifier({
    config: config.auth ?? null,
    fetchImpl: config.authFetch,
    now: config.authNow,
  });

  const adminOptions: AdminOptions = {
    uiDir: path.resolve(config.adminUiDir ?? path.join(process.cwd(), "static", "admin")),
    apps: registry.apps,
    authVerifier,
    accessStore,
  };

  const n2cAdsService = new N2cAdsService({
    dataDir: config.dataDir,
    metaAccessToken: config.n2cMetaAccessToken,
    metaAdAccountId: config.n2cMetaAdAccountId,
    clarityToken: config.n2cClarityToken,
    fetchImpl: config.n2cAdsFetch,
    now: config.n2cAdsNow,
    refreshCooldownMs: config.n2cAdsRefreshCooldownMs,
  });

  if (config.startN2cAdsScheduler === true) {
    n2cAdsService.startScheduler();
  }

  const server = http.createServer((req, res) => {
    handleRequest(
      req,
      res,
      registry,
      kvStore,
      ytGrowthOptions,
      peperoTreeOptions,
      ga4MeasurementId,
      n2cAdsService,
      authVerifier,
      siteOptions,
      adminOptions,
      accessStore,
      devReceiptOptions,
    );
  });

  server.on("close", () => {
    n2cAdsService.stopScheduler();
    kvStore.close();
    accessStore.close();
    peperoTreeStore.close();
    devReceiptService.close();
  });

  return server;
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  return import.meta.url === pathToFileURL(entry).href;
}

if (isMainModule()) {
  const config = loadConfig();
  const server = createServer({ ...config, startN2cAdsScheduler: true });

  server.listen(config.port, "0.0.0.0", () => {
    console.log(
      `[miniapp] listening on http://0.0.0.0:${config.port} (DATA_DIR=${config.dataDir})`,
    );
  });

  let shuttingDown = false;
  const shutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[miniapp] received ${signal}, shutting down...`);
    server.close(() => {
      process.exit(0);
    });
  };

  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}
