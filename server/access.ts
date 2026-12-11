import fs from "node:fs";
import path from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import type { AppManifest, AppVisibility, RegisteredApp } from "./apps.js";
import { isActiveAdmin, isActiveOwner, type AuthConfig, type AuthIdentity } from "./auth.js";

/** private 앱 하나에 등록할 수 있는 허용 이메일 최대 개수. */
export const MAX_ALLOWED_EMAILS = 100;
/** RFC 5321 경로 길이 상한. */
export const MAX_EMAIL_LENGTH = 254;

// 실용적 검증: 공백/제어문자 없음, local@domain.tld, 도메인 라벨은 영숫자·하이픈.
const EMAIL_RE =
  /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

/** DB(`app_access`)에 저장된 관리자 override. 없으면 manifest 값이 기본. */
export interface AppAccessOverride {
  appName: string;
  visibility: AppVisibility;
  allowedEmails: string[];
  updatedAt: number;
  updatedBy: string | null;
}

/** 이메일을 비교용 형태(trim + 소문자)로 바꾼다. */
export function normalizeEmail(raw: string): string {
  return raw.trim().toLowerCase();
}

export function isValidEmail(normalized: string): boolean {
  return normalized.length > 0 && normalized.length <= MAX_EMAIL_LENGTH && EMAIL_RE.test(normalized);
}

export type NormalizeEmailsResult =
  | { ok: true; emails: string[] }
  | { ok: false; error: "invalid_email"; invalid: string[] }
  | { ok: false; error: "too_many_emails"; max: number };

/** 형식 검증 → 소문자 정규화 → 중복 제거(입력 순서 유지) → 상한 검사. */
export function normalizeAllowedEmails(input: readonly unknown[]): NormalizeEmailsResult {
  const invalid: string[] = [];
  const seen = new Set<string>();
  const emails: string[] = [];
  for (const raw of input) {
    if (typeof raw !== "string") {
      invalid.push(String(raw));
      continue;
    }
    const email = normalizeEmail(raw);
    if (!isValidEmail(email)) {
      invalid.push(raw);
      continue;
    }
    if (seen.has(email)) continue;
    seen.add(email);
    emails.push(email);
  }
  if (invalid.length > 0) {
    return { ok: false, error: "invalid_email", invalid: invalid.slice(0, 20) };
  }
  if (emails.length > MAX_ALLOWED_EMAILS) {
    return { ok: false, error: "too_many_emails", max: MAX_ALLOWED_EMAILS };
  }
  return { ok: true, emails };
}

interface AccessRow {
  app_name: string;
  visibility: string;
  allowed_emails: string;
  updated_at: number;
  updated_by: string | null;
}

function parseStoredEmails(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((e): e is string => typeof e === "string").map(normalizeEmail);
  } catch {
    return [];
  }
}

function rowToOverride(row: AccessRow): AppAccessOverride | null {
  const visibility = String(row.visibility);
  if (visibility !== "public" && visibility !== "private") {
    // 알 수 없는 값은 무시하고 manifest 기본값을 쓴다.
    return null;
  }
  return {
    appName: String(row.app_name),
    visibility,
    allowedEmails: parseStoredEmails(String(row.allowed_emails)),
    updatedAt: Number(row.updated_at),
    updatedBy: row.updated_by === null ? null : String(row.updated_by),
  };
}

/**
 * `${DATA_DIR}/miniapp.db` 의 `app_access` 테이블. 단일 레플리카 전제이므로 매 요청 SQLite 를 직접 조회해
 * 관리자 변경이 재배포 없이 즉시 반영된다.
 */
export class AppAccessStore {
  readonly dbPath: string;
  private readonly db: DatabaseSync;
  private readonly getStmt: StatementSync;
  private readonly listStmt: StatementSync;
  private readonly upsertStmt: StatementSync;
  private readonly deleteStmt: StatementSync;
  private closed = false;

  constructor(dataDir: string) {
    const resolvedDir = path.resolve(dataDir);
    fs.mkdirSync(resolvedDir, { recursive: true });
    this.dbPath = path.join(resolvedDir, "miniapp.db");

    this.db = new DatabaseSync(this.dbPath);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA busy_timeout = 5000;");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS app_access (
        app_name TEXT PRIMARY KEY,
        visibility TEXT NOT NULL CHECK (visibility IN ('public', 'private')),
        allowed_emails TEXT NOT NULL DEFAULT '[]',
        updated_at INTEGER NOT NULL,
        updated_by TEXT
      );
    `);

    this.getStmt = this.db.prepare(
      "SELECT app_name, visibility, allowed_emails, updated_at, updated_by FROM app_access WHERE app_name = ?",
    );
    this.listStmt = this.db.prepare(
      "SELECT app_name, visibility, allowed_emails, updated_at, updated_by FROM app_access",
    );
    this.upsertStmt = this.db.prepare(`
      INSERT INTO app_access (app_name, visibility, allowed_emails, updated_at, updated_by)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(app_name) DO UPDATE SET
        visibility = excluded.visibility,
        allowed_emails = excluded.allowed_emails,
        updated_at = excluded.updated_at,
        updated_by = excluded.updated_by
    `);
    this.deleteStmt = this.db.prepare("DELETE FROM app_access WHERE app_name = ?");
  }

  get(appName: string): AppAccessOverride | null {
    const row = this.getStmt.get(appName) as unknown as AccessRow | undefined;
    return row ? rowToOverride(row) : null;
  }

  list(): Map<string, AppAccessOverride> {
    const rows = this.listStmt.all() as unknown as AccessRow[];
    const map = new Map<string, AppAccessOverride>();
    for (const row of rows) {
      const override = rowToOverride(row);
      if (override) map.set(override.appName, override);
    }
    return map;
  }

  /** `allowedEmails` 는 호출 전에 {@link normalizeAllowedEmails} 로 정규화되어 있어야 한다. */
  set(
    appName: string,
    visibility: AppVisibility,
    allowedEmails: readonly string[],
    updatedBy: string | null,
  ): AppAccessOverride {
    const updatedAt = Date.now();
    this.upsertStmt.run(appName, visibility, JSON.stringify(allowedEmails), updatedAt, updatedBy);
    return { appName, visibility, allowedEmails: [...allowedEmails], updatedAt, updatedBy };
  }

  delete(appName: string): boolean {
    return Number(this.deleteStmt.run(appName).changes) > 0;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }
}

/** DB override → manifest 순으로 결정한 유효 접근 설정. */
export interface EffectiveAccess {
  visibility: AppVisibility;
  allowedEmails: string[];
  override: AppAccessOverride | null;
}

export function resolveEffectiveAccess(
  manifest: AppManifest,
  override: AppAccessOverride | null | undefined,
): EffectiveAccess {
  if (override) {
    return { visibility: override.visibility, allowedEmails: override.allowedEmails, override };
  }
  return { visibility: manifest.visibility, allowedEmails: [], override: null };
}

/** 조회 실패 시 쓰는 fail-closed 값: private + 허용 이메일 없음 (admin/owner 만 접근). */
const FAIL_CLOSED: EffectiveAccess = { visibility: "private", allowedEmails: [], override: null };

/**
 * 앱 이름으로 유효 visibility 를 조회한다. 저장소가 없으면 manifest 값을 쓴다.
 * 조회에 실패하면 (DB 잠금·손상 등) fail closed: private 으로 취급해 관리자가 private 으로 바꾼
 * 앱이 manifest(public) 로 열리는 일이 없게 한다. `strict` 이면 예외를 그대로 던진다 (관리자 API 용).
 */
export class AppAccessResolver {
  constructor(
    private readonly store: AppAccessStore | undefined,
    private readonly options: { strict?: boolean } = {},
  ) {}

  getEffective(app: RegisteredApp | AppManifest): EffectiveAccess {
    const manifest = "manifest" in app ? app.manifest : app;
    if (!this.store) return resolveEffectiveAccess(manifest, null);
    try {
      return resolveEffectiveAccess(manifest, this.store.get(manifest.name));
    } catch (err) {
      if (this.options.strict) throw err;
      console.error("[miniapp] app_access read failed (fail closed):", err);
      return FAIL_CLOSED;
    }
  }

  /** 여러 앱을 한 번에 조회한다 (허브). 실패 시 모든 앱을 fail-closed 로 취급한다. */
  getEffectiveAll(apps: readonly RegisteredApp[]): Map<string, EffectiveAccess> {
    const result = new Map<string, EffectiveAccess>();
    let overrides: Map<string, AppAccessOverride> | null = new Map();
    if (this.store) {
      try {
        overrides = this.store.list();
      } catch (err) {
        if (this.options.strict) throw err;
        console.error("[miniapp] app_access list failed (fail closed):", err);
        overrides = null;
      }
    }
    for (const app of apps) {
      result.set(
        app.manifest.name,
        overrides ? resolveEffectiveAccess(app.manifest, overrides.get(app.manifest.name)) : FAIL_CLOSED,
      );
    }
    return result;
  }

  getEffectiveVisibility(app: RegisteredApp | AppManifest): AppVisibility {
    return this.getEffective(app).visibility;
  }

  /** 유효 visibility 를 반영한 manifest 사본 (허브 렌더·GA4 판정용). */
  effectiveManifest(app: RegisteredApp | AppManifest): AppManifest {
    const manifest = "manifest" in app ? app.manifest : app;
    return { ...manifest, visibility: this.getEffectiveVisibility(manifest) };
  }
}

/**
 * private 앱 접근 규칙 (321 `/verify` 결과 기반):
 * - `membership.role === "admin"`(active) 이면 허용.
 * - `AUTH_OWNER_USER_IDS` 소유자(active)는 호환을 위해 admin 과 동일하게 허용.
 * - `emailVerified === true` && `email` 이 앱의 허용 이메일에 포함되면 허용.
 *   이때 membership 이 null(321 클라이언트가 auto_provision 이 아니어서 멤버십이 없음)이어도 허용한다 —
 *   관리자가 명시적으로 허용한 이메일이기 때문. 단 멤버십이 있는데 active 가 아니면(정지·대기 등) 거부한다.
 */
export function canAccessPrivateApp(
  config: AuthConfig | null,
  identity: AuthIdentity,
  allowedEmails: readonly string[],
): boolean {
  if (isActiveAdmin(identity)) return true;
  if (config && isActiveOwner(config, identity)) return true;
  if (!identity.emailVerified || !identity.email) return false;
  if (identity.membershipStatus !== null && identity.membershipStatus !== "active") return false;
  return allowedEmails.includes(normalizeEmail(identity.email));
}
