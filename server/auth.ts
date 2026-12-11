import crypto from "node:crypto";
import type { IncomingMessage } from "node:http";

export const AUTH_USER_AGENT = "miniapp-server";
export const VERIFY_TIMEOUT_MS = 5_000;
export const MAX_VERIFY_BODY_BYTES = 64 * 1024;
export const AUTH_CACHE_TTL_MS = 60_000;
export const AUTH_CACHE_MAX_ENTRIES = 256;
export const MAX_SID_CANDIDATES = 3;

const SID_RE = /^[A-Za-z0-9_-]{1,4096}$/;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const ORIGIN_FORBIDDEN_RE = /[\s\u0000-\u001f\u007f\\?#@]/;
const CLIENT_ID_FORBIDDEN_RE = /[\s\u0000-\u001f\u007f]/;

export type AuthFetch = (url: string, init: RequestInit) => Promise<Response>;

export interface AuthConfig {
  authOrigin: string;
  appOrigin: string;
  clientId: string;
  appSecret: string;
  ownerUserIds: ReadonlySet<string>;
}

/** 321 `/verify` 의 `membership` (321 contracts `Membership` 과 동일 형태). */
export interface AuthMembership {
  role: string;
  status: string;
  joinedAt: string;
}

/** 321 `/verify` 응답에서 뽑아낸 사용자 신원. 인가 판단(owner/admin) 전 단계. */
export interface AuthIdentity {
  userId: string;
  email: string | null;
  emailVerified: boolean;
  /** 321 표시 이름 (없으면 null) */
  name: string | null;
  /** 321 프로필 이미지 URL (없으면 null) */
  avatarUrl: string | null;
  /** 321 membership 원본 (role/status 가 문자열이 아니면 null) */
  membership: AuthMembership | null;
  /** `membership.role` (멤버십이 없으면 null) */
  role: string | null;
  /** `membership.status` (멤버십이 없으면 null) */
  membershipStatus: string | null;
  /** 표시 이름 (응답에 없으면 null). 허브 헤더 표시용, 인가에 쓰지 않는다. */
  name?: string | null;
  /** 아바타 URL (응답에 없으면 null). 허브 헤더 표시용, 인가에 쓰지 않는다. */
  avatarUrl?: string | null;
}

/**
 * 인가 정책. `owner`: AUTH_OWNER_USER_IDS, `admin`: /admin (membership.role === "admin"),
 * 함수: 호출자가 신원으로 직접 판정 (예: private 앱 허용 이메일).
 */
export type AuthPolicy = "owner" | "admin" | ((identity: AuthIdentity) => boolean);

export type AuthVerifyResult =
  | {
      ok: true;
      status: 200;
      userId: string;
      email: string | null;
      emailVerified: boolean;
      role: string | null;
      name: string | null;
      avatarUrl: string | null;
      membership: AuthMembership | null;
    }
  | { ok: false; status: 401; error: "login_required" }
  | { ok: false; status: 403; error: "access_denied" }
  | { ok: false; status: 503; error: "auth_not_configured" | "auth_unavailable" };

export interface AuthVerifierOptions {
  config: AuthConfig | null;
  fetchImpl?: AuthFetch;
  now?: () => number;
  timeoutMs?: number;
  cacheTtlMs?: number;
  maxCacheEntries?: number;
}

export function parseStrictHttpsOrigin(raw: string | undefined): string | null {
  if (typeof raw !== "string" || raw.length === 0) {
    return null;
  }
  if (ORIGIN_FORBIDDEN_RE.test(raw)) {
    return null;
  }
  if (!raw.startsWith("https://")) {
    return null;
  }
  const afterScheme = raw.slice("https://".length);
  if (!afterScheme || afterScheme.includes("/")) {
    return null;
  }

  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }

  if (
    parsed.protocol !== "https:" ||
    parsed.hostname.length === 0 ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.pathname !== "/" ||
    parsed.search !== "" ||
    parsed.hash !== ""
  ) {
    return null;
  }

  return parsed.origin;
}

export function loadAuthConfig(env: NodeJS.ProcessEnv = process.env): AuthConfig | null {
  const authOrigin = parseStrictHttpsOrigin(env.AUTH_ORIGIN);
  const appOrigin = parseStrictHttpsOrigin(env.AUTH_APP_ORIGIN);
  if (!authOrigin || !appOrigin) {
    return null;
  }

  const rawClientId = env.AUTH_CLIENT_ID;
  const clientId = rawClientId?.trim() ?? "";
  if (!clientId || CLIENT_ID_FORBIDDEN_RE.test(clientId)) {
    return null;
  }

  const rawSecret = env.AUTH_APP_SECRET;
  if (
    typeof rawSecret !== "string" ||
    rawSecret.trim().length === 0 ||
    CONTROL_CHAR_RE.test(rawSecret)
  ) {
    return null;
  }

  const rawOwners = env.AUTH_OWNER_USER_IDS ?? "";
  const ownerIds = rawOwners
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);

  if (ownerIds.length === 0 || ownerIds.some((id) => CONTROL_CHAR_RE.test(id))) {
    return null;
  }

  return {
    authOrigin,
    appOrigin,
    clientId,
    appSecret: rawSecret,
    ownerUserIds: new Set(ownerIds),
  };
}

export function extractSidCookies(cookieHeader: string | string[] | undefined): string[] {
  if (cookieHeader === undefined) {
    return [];
  }

  const raw = Array.isArray(cookieHeader) ? cookieHeader.join("; ") : cookieHeader;
  if (!raw) {
    return [];
  }

  const seen = new Set<string>();
  const sids: string[] = [];

  for (const part of raw.split(";")) {
    const eqIdx = part.indexOf("=");
    if (eqIdx === -1) {
      continue;
    }
    const name = part.slice(0, eqIdx).trim();
    if (name !== "sid") {
      continue;
    }
    const value = part.slice(eqIdx + 1).trim();
    if (!SID_RE.test(value) || seen.has(value)) {
      continue;
    }
    seen.add(value);
    sids.push(value);
    if (sids.length >= MAX_SID_CANDIDATES) {
      break;
    }
  }

  return sids;
}

export function sanitizeLocalPath(localPath: string): string {
  if (
    !localPath.startsWith("/") ||
    localPath.startsWith("//") ||
    localPath.includes("\\") ||
    CONTROL_CHAR_RE.test(localPath)
  ) {
    return "/";
  }
  return localPath;
}

export function buildLoginRedirectUrl(config: AuthConfig, localPath: string): string {
  const safePath = sanitizeLocalPath(localPath);
  const returnTo = `${config.appOrigin}${safePath}`;
  return `${config.authOrigin}/login?client_id=${encodeURIComponent(config.clientId)}&return_to=${encodeURIComponent(returnTo)}`;
}

function renderAuthStatusPage(options: {
  title: string;
  heading: string;
  message: string;
  code?: string;
}): string {
  const codeLine = options.code
    ? `<p class="code"><code>${options.code}</code></p>`
    : "";
  return `<!doctype html>
<html lang="ko">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>${options.title} — app.bini59.dev</title>
    <style>
      :root {
        color-scheme: light dark;
        --bg: #f8fafc;
        --surface: #ffffff;
        --border: #e2e8f0;
        --text: #0f172a;
        --muted: #475569;
        --accent: #4f46e5;
      }
      @media (prefers-color-scheme: dark) {
        :root {
          --bg: #0b1120;
          --surface: #111827;
          --border: #1f2937;
          --text: #f8fafc;
          --muted: #94a3b8;
          --accent: #818cf8;
        }
      }
      * { box-sizing: border-box; }
      body {
        margin: 0;
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Noto Sans KR", sans-serif;
        background: var(--bg);
        color: var(--text);
        min-height: 100vh;
        display: flex;
        align-items: center;
        justify-content: center;
        padding: 24px;
      }
      .panel {
        max-width: 440px;
        width: 100%;
        padding: 28px 24px;
        border-radius: 14px;
        background: var(--surface);
        border: 1px solid var(--border);
      }
      h1 {
        margin: 0 0 10px;
        font-size: 1.25rem;
      }
      p {
        margin: 0 0 14px;
        color: var(--muted);
        line-height: 1.5;
      }
      .code {
        font-size: 0.85rem;
      }
      a {
        display: inline-block;
        color: var(--accent);
        text-decoration: none;
        font-weight: 600;
      }
      a:hover {
        text-decoration: underline;
      }
    </style>
  </head>
  <body>
    <main class="panel">
      <h1>${options.heading}</h1>
      <p>${options.message}</p>
      ${codeLine}
      <a href="/apps">앱 목록으로 돌아가기</a>
    </main>
  </body>
</html>
`;
}

export function renderForbiddenHtml(
  message = "이 미니앱은 관리자가 허용한 계정만 접근할 수 있습니다.",
): string {
  return renderAuthStatusPage({
    title: "접근 권한 없음",
    heading: "접근 권한이 없습니다",
    message,
  });
}

export function renderAuthUnavailableHtml(
  errorCode: "auth_not_configured" | "auth_unavailable",
): string {
  const message =
    errorCode === "auth_not_configured"
      ? "인증 설정이 완료되지 않아 비공개 앱에 접근할 수 없습니다."
      : "인증 서버와 통신할 수 없어 잠시 후 다시 시도해 주세요.";
  return renderAuthStatusPage({
    title: "인증 확인 불가",
    heading: "인증을 확인할 수 없습니다",
    message,
    code: errorCode,
  });
}

async function cancelBody(res: Response): Promise<void> {
  try {
    await res.body?.cancel();
  } catch {
    // Ignore cancellation errors
  }
}

async function readResponseTextWithLimit(
  res: Response,
  maxBytes: number,
): Promise<string | null> {
  const contentLengthHeader = res.headers.get("content-length");
  if (contentLengthHeader !== null) {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      await cancelBody(res);
      return null;
    }
  }

  if (res.body) {
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          await reader.cancel().catch(() => {});
          return null;
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    return Buffer.concat(chunks).toString("utf8");
  }

  const text = await res.text();
  return Buffer.byteLength(text, "utf8") > maxBytes ? null : text;
}

export type IdentityResult =
  | { ok: true; identity: AuthIdentity }
  | Extract<AuthVerifyResult, { ok: false }>;

interface CacheEntry {
  identity: AuthIdentity;
  expiresAt: number;
}

export function isActiveOwner(config: AuthConfig, identity: AuthIdentity): boolean {
  return identity.membershipStatus === "active" && config.ownerUserIds.has(identity.userId);
}

export function isActiveAdmin(identity: AuthIdentity): boolean {
  return identity.membershipStatus === "active" && identity.role === "admin";
}

function evaluatePolicy(config: AuthConfig, policy: AuthPolicy, identity: AuthIdentity): boolean {
  if (typeof policy === "function") return policy(identity);
  return policy === "admin" ? isActiveAdmin(identity) : isActiveOwner(config, identity);
}

function parseIdentity(raw: unknown): AuthIdentity | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return null;
  }
  const record = raw as Record<string, unknown>;
  const { userId, email, emailVerified, membership, name, avatarUrl } = record;
  if (typeof userId !== "string" || userId.length === 0) {
    return null;
  }

  let role: string | null = null;
  let membershipStatus: string | null = null;
  let parsedMembership: AuthMembership | null = null;
  if (membership !== null && typeof membership === "object" && !Array.isArray(membership)) {
    const m = membership as Record<string, unknown>;
    role = typeof m.role === "string" ? m.role : null;
    membershipStatus = typeof m.status === "string" ? m.status : null;
    if (role !== null && membershipStatus !== null) {
      parsedMembership = {
        role,
        status: membershipStatus,
        joinedAt: typeof m.joinedAt === "string" ? m.joinedAt : "",
      };
    }
  }

  return {
    userId,
    email: typeof email === "string" && email.length > 0 ? email : null,
    emailVerified: emailVerified === true,
    name: typeof record.name === "string" && record.name.length > 0 ? record.name : null,
    avatarUrl:
      typeof record.avatarUrl === "string" && record.avatarUrl.length > 0 ? record.avatarUrl : null,
    membership: parsedMembership,
    role,
    membershipStatus,
    name: typeof name === "string" && name.trim().length > 0 ? name.trim() : null,
    avatarUrl: typeof avatarUrl === "string" && avatarUrl.length > 0 ? avatarUrl : null,
  };
}

export class AuthVerifier {
  private readonly config: AuthConfig | null;
  private readonly fetchImpl: AuthFetch;
  private readonly now: () => number;
  private readonly timeoutMs: number;
  private readonly cacheTtlMs: number;
  private readonly maxCacheEntries: number;
  private readonly cache = new Map<string, CacheEntry>();

  constructor(options: AuthVerifierOptions) {
    this.config = options.config;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.now = options.now ?? Date.now;
    this.timeoutMs = options.timeoutMs ?? VERIFY_TIMEOUT_MS;
    this.cacheTtlMs = options.cacheTtlMs ?? AUTH_CACHE_TTL_MS;
    this.maxCacheEntries = options.maxCacheEntries ?? AUTH_CACHE_MAX_ENTRIES;
  }

  getConfig(): AuthConfig | null {
    return this.config;
  }

  /** 기존 private 앱 인가 (AUTH_OWNER_USER_IDS + membership active). */
  verifyRequest(req: IncomingMessage): Promise<AuthVerifyResult> {
    return this.verifyCookieHeader(req.headers.cookie, "owner");
  }

  /** /admin 인가 (membership.status === "active" && membership.role === "admin"). */
  verifyAdminRequest(req: IncomingMessage): Promise<AuthVerifyResult> {
    return this.verifyCookieHeader(req.headers.cookie, "admin");
  }

  async verifyCookieHeader(
    cookieHeader: string | string[] | undefined,
    policy: AuthPolicy = "owner",
  ): Promise<AuthVerifyResult> {
    const config = this.config;
    const resolved = await this.resolveIdentity(cookieHeader, (identity) =>
      config !== null && evaluatePolicy(config, policy, identity),
    );
    if (!resolved.ok) {
      return resolved;
    }

    const { identity } = resolved;
    const allowed = config !== null && evaluatePolicy(config, policy, identity);
    if (!allowed) {
      return { ok: false, status: 403, error: "access_denied" };
    }

    return {
      ok: true,
      status: 200,
      userId: identity.userId,
      email: identity.email,
      emailVerified: identity.emailVerified,
      role: identity.role,
      name: identity.name,
      avatarUrl: identity.avatarUrl,
      membership: identity.membership,
    };
  }

  /**
   * 요청 쿠키의 321 세션을 서버 간 호출로 폐기한다 (321 `POST /logout`).
   * 321 은 app.bini59.dev 의 브라우저 교차 출처 호출을 받지 않으므로 서버가 대신 호출한다.
   * `/logout` 의 double-submit CSRF 는 서버가 같은 임의 값을 쿠키·헤더로 보내 맞춘다 (Origin 없음).
   * 세션이 없으면 아무것도 하지 않고 성공. 폐기한 sid 는 로컬 신원 캐시에서도 지운다.
   */
  async logout(
    cookieHeader: string | string[] | undefined,
  ): Promise<{ ok: true } | { ok: false; status: 503; error: "auth_not_configured" | "auth_unavailable" }> {
    const config = this.config;
    if (!config) {
      return { ok: false, status: 503, error: "auth_not_configured" };
    }
    for (const sid of extractSidCookies(cookieHeader)) {
      const sidHash = crypto.createHash("sha256").update(sid).digest("hex");
      this.cache.delete(sidHash);
      const csrf = crypto.randomBytes(16).toString("base64url");
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);
      try {
        const res = await this.fetchImpl(
          `${config.authOrigin}/logout?client_id=${encodeURIComponent(config.clientId)}`,
          {
            method: "POST",
            redirect: "manual",
            signal: controller.signal,
            headers: {
              Cookie: `sid=${sid}; csrf=${csrf}`,
              "x-csrf-token": csrf,
              Accept: "application/json",
              "User-Agent": AUTH_USER_AGENT,
            },
          },
        );
        await cancelBody(res);
        // 321 은 성공 시 302 (return_to 또는 포털) 로 응답한다.
        if (res.status < 200 || res.status >= 400) {
          return { ok: false, status: 503, error: "auth_unavailable" };
        }
        // 폐기 직전에 시작된 /verify 가 캐시를 다시 채웠을 수 있으므로 한 번 더 지운다.
        this.cache.delete(sidHash);
      } catch {
        return { ok: false, status: 503, error: "auth_unavailable" };
      } finally {
        clearTimeout(timer);
      }
    }
    return { ok: true };
  }

  /**
   * 정책 판정 없이 요청의 321 신원만 확인한다 (허브처럼 앱마다 판정이 다른 경우).
   * `cacheIf` 가 true 인 신원은 owner/admin 과 마찬가지로 캐시한다.
   */
  resolveRequestIdentity(
    req: IncomingMessage,
    cacheIf?: (identity: AuthIdentity) => boolean,
  ): Promise<IdentityResult> {
    return this.resolveIdentity(req.headers.cookie, cacheIf);
  }

  private async resolveIdentity(
    cookieHeader: string | string[] | undefined,
    cacheIf?: (identity: AuthIdentity) => boolean,
  ): Promise<IdentityResult> {
    if (!this.config) {
      return { ok: false, status: 503, error: "auth_not_configured" };
    }

    const sids = extractSidCookies(cookieHeader);
    if (sids.length === 0) {
      return { ok: false, status: 401, error: "login_required" };
    }

    for (const sid of sids) {
      const sidHash = crypto.createHash("sha256").update(sid).digest("hex");
      const cached = this.getCached(sidHash);
      if (cached) {
        return { ok: true, identity: cached.identity };
      }

      const result = await this.verifySingleSid(this.config, sid);
      if (result.ok) {
        // 어떤 정책(owner/admin/호출자 정책)도 통과하지 못하는 신원은 캐시하지 않는다:
        // 권한이 부여·활성화되면 다음 요청에 바로 반영되도록 (기존 owner 캐시 동작과 동일).
        // 캐시된 신원도 매 요청 정책을 다시 평가하므로 허용 이메일 제거는 즉시 반영된다.
        if (
          isActiveOwner(this.config, result.identity) ||
          isActiveAdmin(result.identity) ||
          cacheIf?.(result.identity) === true
        ) {
          this.setCached(sidHash, result.identity);
        }
        return result;
      }

      if (result.status === 401) {
        continue;
      }

      return result;
    }

    return { ok: false, status: 401, error: "login_required" };
  }

  private getCached(sidHash: string): CacheEntry | null {
    const entry = this.cache.get(sidHash);
    if (!entry) {
      return null;
    }
    if (entry.expiresAt <= this.now()) {
      this.cache.delete(sidHash);
      return null;
    }
    // Refresh insertion order for LRU behavior
    this.cache.delete(sidHash);
    this.cache.set(sidHash, entry);
    return entry;
  }

  private setCached(sidHash: string, identity: AuthIdentity): void {
    if (this.maxCacheEntries <= 0 || this.cacheTtlMs <= 0) {
      return;
    }

    const nowMs = this.now();
    this.cache.delete(sidHash);

    for (const [key, entry] of this.cache) {
      if (entry.expiresAt <= nowMs) {
        this.cache.delete(key);
      }
    }

    while (this.cache.size >= this.maxCacheEntries) {
      const oldestKey = this.cache.keys().next().value;
      if (oldestKey === undefined) break;
      this.cache.delete(oldestKey);
    }

    this.cache.set(sidHash, {
      identity,
      expiresAt: nowMs + this.cacheTtlMs,
    });
  }

  private async verifySingleSid(
    config: AuthConfig,
    sid: string,
  ): Promise<IdentityResult> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      const verifyUrl = `${config.authOrigin}/verify?client_id=${encodeURIComponent(config.clientId)}`;
      const res = await this.fetchImpl(verifyUrl, {
        method: "GET",
        redirect: "manual",
        signal: controller.signal,
        headers: {
          Cookie: `sid=${sid}`,
          "x-app-secret": config.appSecret,
          Accept: "application/json",
          "User-Agent": AUTH_USER_AGENT,
        },
      });

      if (res.status === 401) {
        await cancelBody(res);
        return { ok: false, status: 401, error: "login_required" };
      }

      if (res.status === 403) {
        await cancelBody(res);
        return { ok: false, status: 403, error: "access_denied" };
      }

      if (res.status !== 200) {
        await cancelBody(res);
        return { ok: false, status: 503, error: "auth_unavailable" };
      }

      const rawText = await readResponseTextWithLimit(res, MAX_VERIFY_BODY_BYTES);
      if (rawText === null) {
        return { ok: false, status: 503, error: "auth_unavailable" };
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(rawText);
      } catch {
        return { ok: false, status: 503, error: "auth_unavailable" };
      }

      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return { ok: false, status: 503, error: "auth_unavailable" };
      }

      const identity = parseIdentity(parsed);
      if (!identity) {
        return { ok: false, status: 403, error: "access_denied" };
      }
      return { ok: true, identity };
    } catch {
      return { ok: false, status: 503, error: "auth_unavailable" };
    } finally {
      clearTimeout(timer);
    }
  }
}
