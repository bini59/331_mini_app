import fs from "node:fs";
import path from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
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
}

export interface AdminAppSummary {
  name: string;
  title: string;
  description: string;
  icon: string;
  visibility: AppManifest["visibility"];
  analytics?: boolean;
  manifestPath: string;
}

export function isAdminPagePath(pathname: string): boolean {
  return pathname === "/admin" || pathname.startsWith("/admin/");
}

export function isAdminApiPath(pathname: string): boolean {
  return pathname === "/api/admin" || pathname.startsWith("/api/admin/");
}

export function summarizeApps(apps: readonly RegisteredApp[]): AdminAppSummary[] {
  return apps.map(({ manifest }) => ({
    ...manifest,
    manifestPath: `apps/${manifest.name}/manifest.json`,
  }));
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
        },
        headOnly,
      );
      return;
    }

    if (pathname === "/api/admin/apps") {
      if (!isRead) {
        writeJson(res, 405, { error: "Method Not Allowed" }, headOnly, { Allow: "GET, HEAD" });
        return;
      }
      writeJson(res, 200, { apps: summarizeApps(options.apps) }, headOnly);
      return;
    }

    writeJson(res, 404, { error: "Not Found" }, headOnly);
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
