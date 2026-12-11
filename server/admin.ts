import fs from "node:fs";
import path from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  AppAccessResolver,
  normalizeAllowedEmails,
  type AppAccessStore,
} from "./access.js";
import { resolveAppFile, type AppManifest, type RegisteredApp } from "./apps.js";
import {
  buildLoginRedirectUrl,
  renderAuthUnavailableHtml,
  renderForbiddenHtml,
  type AuthVerifier,
  type AuthVerifyResult,
} from "./auth.js";

/** /admin 응답은 사용자별 인가 결과에 의존하므로 공유 캐시에 남기지 않는다. */
export const ADMIN_CACHE_HEADERS = { "Cache-Control": "private, no-store" } as const;

export const ADMIN_FORBIDDEN_MESSAGE =
  "관리자 페이지는 321 SSO admin 권한이 있는 계정만 접근할 수 있습니다.";

export interface AdminOptions {
  /** web/admin 빌드 결과(index.html + assets/) 디렉터리. */
  uiDir: string;
  apps: readonly RegisteredApp[];
  authVerifier: AuthVerifier;
  /** `app_access` 저장소. 없으면 읽기 전용(manifest 값)으로 동작하고 변경 API 는 503. */
  accessStore?: AppAccessStore;
}

/** 관리자 API 요청 본문 상한 (이메일 100개 × 254자 + 여유). */
export const MAX_ADMIN_BODY_BYTES = 64 * 1024;

export interface AdminAppSummary {
  name: string;
  title: string;
  description: string;
  icon: string;
  /** 유효 visibility (DB override 우선, 없으면 manifest). */
  visibility: AppManifest["visibility"];
  /** manifest.json 에 선언된 기본 visibility. */
  manifestVisibility: AppManifest["visibility"];
  /** private 앱 접근 허용 이메일 (소문자 정규화). override 가 없으면 []. */
  allowedEmails: string[];
  /** DB override 메타데이터. null 이면 manifest 기본값 사용 중. */
  accessOverride: { updatedAt: number; updatedBy: string | null } | null;
  analytics?: boolean;
  manifestPath: string;
}

export function isAdminPagePath(pathname: string): boolean {
  return pathname === "/admin" || pathname.startsWith("/admin/");
}

export function isAdminApiPath(pathname: string): boolean {
  return pathname === "/api/admin" || pathname.startsWith("/api/admin/");
}

export function summarizeApp(manifest: AppManifest, access: AppAccessResolver): AdminAppSummary {
  const effective = access.getEffective(manifest);
  return {
    ...manifest,
    visibility: effective.visibility,
    manifestVisibility: manifest.visibility,
    allowedEmails: effective.allowedEmails,
    accessOverride: effective.override
      ? { updatedAt: effective.override.updatedAt, updatedBy: effective.override.updatedBy }
      : null,
    manifestPath: `apps/${manifest.name}/manifest.json`,
  };
}

export function summarizeApps(
  apps: readonly RegisteredApp[],
  access: AppAccessResolver = new AppAccessResolver(undefined),
): AdminAppSummary[] {
  return apps.map(({ manifest }) => summarizeApp(manifest, access));
}

/** `/api/admin/apps/<name>/access` 에서 앱 이름을 뽑는다. 형식이 다르면 null. */
function parseAccessPath(pathname: string): string | null | "bad_request" {
  const m = /^\/api\/admin\/apps\/([^/]+)\/access$/.exec(pathname);
  if (!m) return null;
  try {
    return decodeURIComponent(m[1]!);
  } catch {
    return "bad_request";
  }
}

type BodyResult = { status: "ok"; text: string } | { status: "too_large" } | { status: "error" };

function readBody(req: IncomingMessage, maxBytes: number): Promise<BodyResult> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const finish = (result: BodyResult) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    const onData = (chunk: Buffer | string) => {
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      total += buf.byteLength;
      if (total > maxBytes) {
        chunks.length = 0;
        req.off("data", onData);
        req.pause();
        finish({ status: "too_large" });
        return;
      }
      chunks.push(buf);
    };
    req.on("data", onData);
    req.on("end", () => finish({ status: "ok", text: Buffer.concat(chunks).toString("utf8") }));
    req.on("error", () => finish({ status: "error" }));
    req.on("aborted", () => finish({ status: "error" }));
  });
}

function isJsonContentType(header: string | undefined): boolean {
  return typeof header === "string" && /^application\/json(?:\s*;|$)/i.test(header.trim());
}

function writeJson(
  res: ServerResponse,
  statusCode: number,
  payload: unknown,
  headOnly: boolean,
  extraHeaders?: Record<string, string>,
): void {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "X-Content-Type-Options": "nosniff",
    ...ADMIN_CACHE_HEADERS,
    ...extraHeaders,
  });
  res.end(headOnly ? undefined : body);
}

function writeHtml(res: ServerResponse, statusCode: number, html: string, headOnly: boolean): void {
  res.writeHead(statusCode, {
    "Content-Type": "text/html; charset=utf-8",
    "Content-Length": Buffer.byteLength(html),
    "X-Content-Type-Options": "nosniff",
    ...ADMIN_CACHE_HEADERS,
  });
  res.end(headOnly ? undefined : html);
}

const AUTH_UNAVAILABLE: AuthVerifyResult = {
  ok: false,
  status: 503,
  error: "auth_unavailable",
};

function verifyAdmin(req: IncomingMessage, verifier: AuthVerifier): Promise<AuthVerifyResult> {
  return verifier.verifyAdminRequest(req).catch(() => AUTH_UNAVAILABLE);
}

/**
 * `/admin`, `/admin/*`, `/api/admin`, `/api/admin/*` 를 처리한다. 처리했으면 true.
 * 인가: 321 `/verify` 의 membership.status === "active" && membership.role === "admin".
 */
export function handleAdminRequest(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  method: string,
  headOnly: boolean,
  options: AdminOptions,
): boolean {
  const pathname = url.pathname;
  if (isAdminApiPath(pathname)) {
    handleAdminApi(req, res, pathname, method, headOnly, options);
    return true;
  }
  if (isAdminPagePath(pathname)) {
    handleAdminPage(req, res, url, method, headOnly, options);
    return true;
  }
  return false;
}

function handleAdminApi(
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
  method: string,
  headOnly: boolean,
  options: AdminOptions,
): void {
  if (pathname === "/api/admin/logout") {
    handleLogout(req, res, method, headOnly, options);
    return;
  }

  void verifyAdmin(req, options.authVerifier).then((auth) => {
    if (res.writableEnded) return;
    if (!auth.ok) {
      writeJson(res, auth.status, { error: auth.error }, headOnly);
      return;
    }

    const isRead = method === "GET" || method === "HEAD";

    if (pathname === "/api/admin/me") {
      if (!isRead) {
        writeJson(res, 405, { error: "Method Not Allowed" }, headOnly, { Allow: "GET, HEAD" });
        return;
      }
      writeJson(
        res,
        200,
        {
          userId: auth.userId,
          email: auth.email,
          emailVerified: auth.emailVerified,
          role: auth.role,
          // 321 `/verify` 프로필 그대로 (@bini59/design AuthenticatedUser 형태).
          name: auth.name,
          avatarUrl: auth.avatarUrl,
          membership: auth.membership,
        },
        headOnly,
      );
      return;
    }

    // 관리자 화면은 DB 조회 실패를 숨기지 않는다 (manifest 값을 보고 저장해 override 를 덮어쓰지 않도록).
    const access = new AppAccessResolver(options.accessStore, { strict: true });

    if (pathname === "/api/admin/apps") {
      if (!isRead) {
        writeJson(res, 405, { error: "Method Not Allowed" }, headOnly, { Allow: "GET, HEAD" });
        return;
      }
      let apps: AdminAppSummary[];
      try {
        apps = summarizeApps(options.apps, access);
      } catch (err) {
        console.error("[miniapp] app_access list failed:", err);
        writeJson(res, 500, { error: "Internal Server Error" }, headOnly);
        return;
      }
      writeJson(res, 200, { apps }, headOnly);
      return;
    }

    const accessAppName = parseAccessPath(pathname);
    if (accessAppName === "bad_request") {
      writeJson(res, 400, { error: "Bad Request" }, headOnly);
      return;
    }
    if (accessAppName !== null) {
      handleAccessUpdate(req, res, accessAppName, method, headOnly, options, access, auth);
      return;
    }

    writeJson(res, 404, { error: "Not Found" }, headOnly);
  });
}

/**
 * `POST /api/admin/logout`: 321 세션을 폐기하고 321 로그인으로 보낼 URL 을 돌려준다.
 * 로그인 리다이렉트와 같은 규칙(`AUTH_APP_ORIGIN` + 로컬 경로 return_to)을 쓴다.
 * 권한이 바뀌어 admin 이 아니게 된 세션도 스스로 로그아웃할 수 있도록 admin 인가 없이 처리한다.
 */
function handleLogout(
  req: IncomingMessage,
  res: ServerResponse,
  method: string,
  headOnly: boolean,
  options: AdminOptions,
): void {
  if (method !== "POST") {
    writeJson(res, 405, { error: "Method Not Allowed" }, headOnly, { Allow: "POST" });
    return;
  }
  const config = options.authVerifier.getConfig();
  if (!config) {
    writeJson(res, 503, { error: "auth_not_configured" }, false);
    return;
  }
  // 강제 로그아웃 CSRF 방지: 다른 사이트(*.bini59.dev 포함)·다른 Origin 에서 온 요청은 거부한다.
  const fetchSite = req.headers["sec-fetch-site"];
  const origin = req.headers.origin;
  if (
    fetchSite === "cross-site" ||
    fetchSite === "same-site" ||
    (origin !== undefined && origin !== config.appOrigin)
  ) {
    writeJson(res, 403, { error: "cross_site_request" }, false);
    return;
  }
  req.resume();

  void options.authVerifier
    .logout(req.headers.cookie)
    .catch(() => ({ ok: false as const, status: 503 as const, error: "auth_unavailable" as const }))
    .then((result) => {
      if (res.writableEnded) return;
      if (!result.ok) {
        writeJson(res, result.status, { error: result.error }, false);
        return;
      }
      writeJson(res, 200, { ok: true, redirectTo: buildLoginRedirectUrl(config, "/admin/") }, false);
    });
}

function handleAccessUpdate(
  req: IncomingMessage,
  res: ServerResponse,
  appName: string,
  method: string,
  headOnly: boolean,
  options: AdminOptions,
  access: AppAccessResolver,
  auth: Extract<AuthVerifyResult, { ok: true }>,
): void {
  const allow = { Allow: "PUT, DELETE" };
  if (method !== "PUT" && method !== "DELETE") {
    writeJson(res, 405, { error: "Method Not Allowed" }, headOnly, allow);
    return;
  }
  const app = options.apps.find((candidate) => candidate.manifest.name === appName);
  if (!app) {
    writeJson(res, 404, { error: "App not found" }, false);
    return;
  }
  const store = options.accessStore;
  if (!store) {
    writeJson(res, 503, { error: "access_store_unavailable" }, false);
    return;
  }

  // 다른 사이트(*.bini59.dev 포함)에서 온 변경 요청은 거부한다 (브라우저가 보내는 Fetch Metadata).
  const fetchSite = req.headers["sec-fetch-site"];
  if (fetchSite === "cross-site" || fetchSite === "same-site") {
    writeJson(res, 403, { error: "cross_site_request" }, false);
    return;
  }

  const respondWithApp = () => {
    try {
      writeJson(res, 200, { app: summarizeApp(app.manifest, access) }, false);
    } catch (err) {
      console.error("[miniapp] app_access read failed:", err);
      writeJson(res, 500, { error: "Internal Server Error" }, false);
    }
  };

  if (method === "DELETE") {
    // override 를 지워 manifest 기본값으로 되돌린다.
    try {
      store.delete(appName);
    } catch (err) {
      console.error("[miniapp] app_access delete failed:", err);
      writeJson(res, 500, { error: "Internal Server Error" }, false);
      return;
    }
    respondWithApp();
    return;
  }

  // 교차 사이트 폼/simple request 로는 application/json 을 보낼 수 없으므로 CSRF 방어선 역할도 한다.
  if (!isJsonContentType(req.headers["content-type"])) {
    writeJson(res, 415, { error: "Content-Type must be application/json" }, false);
    return;
  }

  const declared = Number(req.headers["content-length"]);
  if (Number.isFinite(declared) && declared > MAX_ADMIN_BODY_BYTES) {
    req.pause();
    writeJson(res, 413, { error: "Request body too large" }, false, { Connection: "close" });
    return;
  }

  void readBody(req, MAX_ADMIN_BODY_BYTES).then((body) => {
    if (res.writableEnded) return;
    if (body.status === "too_large") {
      writeJson(res, 413, { error: "Request body too large" }, false, { Connection: "close" });
      return;
    }
    if (body.status === "error") {
      writeJson(res, 400, { error: "Failed to read request body" }, false);
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(body.text);
    } catch {
      writeJson(res, 400, { error: "Invalid JSON body" }, false);
      return;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      writeJson(res, 400, { error: "Request body must be a JSON object" }, false);
      return;
    }
    const { visibility, allowedEmails } = parsed as Record<string, unknown>;
    if (visibility !== "public" && visibility !== "private") {
      writeJson(res, 400, { error: "visibility must be \"public\" or \"private\"" }, false);
      return;
    }
    if (!Array.isArray(allowedEmails)) {
      writeJson(res, 400, { error: "allowedEmails must be an array of strings" }, false);
      return;
    }
    const normalized = normalizeAllowedEmails(allowedEmails);
    if (!normalized.ok) {
      writeJson(res, 400, normalized, false);
      return;
    }

    try {
      store.set(appName, visibility, normalized.emails, auth.email ?? auth.userId);
    } catch (err) {
      console.error("[miniapp] app_access write failed:", err);
      writeJson(res, 500, { error: "Internal Server Error" }, false);
      return;
    }
    respondWithApp();
  });
}

function handleAdminPage(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  method: string,
  headOnly: boolean,
  options: AdminOptions,
): void {
  if (method !== "GET" && method !== "HEAD") {
    writeJson(res, 405, { error: "Method Not Allowed" }, headOnly, { Allow: "GET, HEAD" });
    return;
  }

  void verifyAdmin(req, options.authVerifier).then((auth) => {
    if (res.writableEnded) return;

    if (!auth.ok) {
      if (auth.status === 401) {
        const authConfig = options.authVerifier.getConfig();
        if (!authConfig) {
          writeHtml(res, 503, renderAuthUnavailableHtml("auth_not_configured"), headOnly);
          return;
        }
        res.writeHead(302, {
          Location: buildLoginRedirectUrl(authConfig, `${url.pathname}${url.search}`),
          "Content-Length": 0,
          ...ADMIN_CACHE_HEADERS,
        });
        res.end();
        return;
      }
      if (auth.status === 403) {
        writeHtml(res, 403, renderForbiddenHtml(ADMIN_FORBIDDEN_MESSAGE), headOnly);
        return;
      }
      writeHtml(res, 503, renderAuthUnavailableHtml(auth.error), headOnly);
      return;
    }

    // "/admin" 과 "/admin/" 은 SPA 루트, 그 외 하위 경로는 정적 파일 또는 index.html fallback.
    const subpath = url.pathname === "/admin" ? "" : url.pathname.slice("/admin/".length);
    const resolved = resolveAppFile(options.uiDir, subpath);
    // 해시된 빌드 에셋이 없으면 (재배포 후 오래된 탭 등) index.html 대신 404 — 모듈 MIME 오류 방지
    if (
      resolved.status === "ok" &&
      subpath.startsWith("assets/") &&
      resolved.filePath.endsWith(`${path.sep}index.html`)
    ) {
      writeJson(res, 404, { error: "Not Found" }, headOnly);
      return;
    }
    if (resolved.status !== "ok") {
      const statusCode =
        resolved.status === "bad_request" ? 400 : resolved.status === "forbidden" ? 403 : 404;
      const error =
        resolved.status === "not_found" ? "Admin UI not found" : statusCode === 400 ? "Bad Request" : "Forbidden";
      writeJson(res, statusCode, { error }, headOnly);
      return;
    }

    // GA4는 주입하지 않는다 (관리자 페이지는 분석 대상이 아님).
    fs.promises
      .readFile(resolved.filePath)
      .then((content) => {
        if (res.writableEnded) return;
        res.writeHead(200, {
          "Content-Type": resolved.contentType,
          "Content-Length": content.byteLength,
          "X-Content-Type-Options": "nosniff",
          ...ADMIN_CACHE_HEADERS,
        });
        res.end(headOnly ? undefined : content);
      })
      .catch(() => {
        if (!res.headersSent) {
          writeJson(res, 404, { error: "Not Found" }, headOnly);
        } else {
          res.end();
        }
      });
  });
}
