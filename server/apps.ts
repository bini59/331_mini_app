import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export type AppVisibility = "public" | "private";

export interface AppManifest {
  name: string;
  title: string;
  description: string;
  icon: string;
  visibility: AppVisibility;
  analytics?: boolean;
}

export interface RegisteredApp {
  manifest: AppManifest;
  rootDir: string;
}

const APP_NAME_RE = /^[a-z0-9-]+$/;

/** 플랫폼 라우트(`/admin`, `/api`)와 충돌하므로 앱 이름으로 쓸 수 없는 예약어. */
export const RESERVED_APP_NAMES: ReadonlySet<string> = new Set(["admin", "api"]);

export function isReservedAppName(name: string): boolean {
  return RESERVED_APP_NAMES.has(name);
}

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".txt": "text/plain; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".wasm": "application/wasm",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".map": "application/json; charset=utf-8",
};

export function getMimeType(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  return MIME_TYPES[ext] ?? "application/octet-stream";
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function parseManifest(raw: unknown, expectedDirName: string): AppManifest | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return null;
  }

  const record = raw as Record<string, unknown>;
  const { name, title, description, icon, visibility, analytics } = record;

  if (
    !isNonEmptyString(name) ||
    name !== expectedDirName ||
    !APP_NAME_RE.test(name) ||
    isReservedAppName(name)
  ) {
    return null;
  }
  if (!isNonEmptyString(title)) {
    return null;
  }
  if (typeof description !== "string") {
    return null;
  }
  if (!isNonEmptyString(icon)) {
    return null;
  }
  if (visibility !== "public" && visibility !== "private") {
    return null;
  }
  if (analytics !== undefined && typeof analytics !== "boolean") {
    return null;
  }

  const manifest: AppManifest = {
    name,
    title: title.trim(),
    description: description.trim(),
    icon: icon.trim(),
    visibility,
  };
  if (analytics !== undefined) {
    manifest.analytics = analytics;
  }
  return manifest;
}

export function loadApps(appsDir: string): RegisteredApp[] {
  const resolvedAppsDir = path.resolve(appsDir);
  if (!fs.existsSync(resolvedAppsDir)) {
    return [];
  }

  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(resolvedAppsDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const apps: RegisteredApp[] = [];

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (entry.name.startsWith("_")) continue;
    if (!APP_NAME_RE.test(entry.name)) continue;
    if (isReservedAppName(entry.name)) {
      console.warn(
        `[miniapp] skipping app with reserved name "${entry.name}": ${path.join(resolvedAppsDir, entry.name)}`,
      );
      continue;
    }

    const appRoot = path.join(resolvedAppsDir, entry.name);
    const manifestPath = path.join(appRoot, "manifest.json");
    if (!fs.existsSync(manifestPath)) continue;

    try {
      const content = fs.readFileSync(manifestPath, "utf8");
      const parsed: unknown = JSON.parse(content);
      const manifest = parseManifest(parsed, entry.name);
      if (!manifest) {
        console.warn(`[miniapp] skipping invalid manifest: ${manifestPath}`);
        continue;
      }

      const realRoot = fs.realpathSync(appRoot);
      apps.push({ manifest, rootDir: realRoot });
    } catch (err) {
      console.warn(`[miniapp] failed to load manifest ${manifestPath}:`, err);
    }
  }

  apps.sort((a, b) => a.manifest.name.localeCompare(b.manifest.name));
  return apps;
}

export type ResolveAppFileResult =
  | { status: "ok"; filePath: string; contentType: string }
  | { status: "bad_request" }
  | { status: "forbidden" }
  | { status: "not_found" };

function isWithinRoot(rootDir: string, candidatePath: string): boolean {
  const relative = path.relative(rootDir, candidatePath);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function resolveExistingFileSafely(rootDir: string, candidatePath: string): string | null {
  if (!isWithinRoot(rootDir, candidatePath)) {
    return null;
  }

  let stat: fs.Stats;
  try {
    stat = fs.statSync(candidatePath);
  } catch {
    return null;
  }

  if (!stat.isFile()) {
    return null;
  }

  let realPath: string;
  try {
    realPath = fs.realpathSync(candidatePath);
  } catch {
    return null;
  }

  if (!isWithinRoot(rootDir, realPath)) {
    return null;
  }

  return realPath;
}

export function resolveAppFile(appRootDir: string, rawSubpath: string): ResolveAppFileResult {
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawSubpath);
  } catch {
    return { status: "bad_request" };
  }

  if (decoded.includes("\0") || decoded.includes("\\")) {
    return { status: "forbidden" };
  }

  const trimmed = decoded.replace(/^\/+/, "");
  const segments = trimmed === "" ? [] : trimmed.split("/");

  for (const segment of segments) {
    if (segment === "..") {
      return { status: "forbidden" };
    }
  }

  let realRoot: string;
  try {
    realRoot = fs.realpathSync(appRootDir);
  } catch {
    return { status: "not_found" };
  }
  const candidate = path.resolve(realRoot, trimmed);
  if (!isWithinRoot(realRoot, candidate)) {
    return { status: "forbidden" };
  }

  // Direct file match (or directory index.html)
  if (trimmed !== "") {
    let lstat: fs.Stats | null = null;
    try {
      lstat = fs.lstatSync(candidate);
    } catch {
      lstat = null;
    }

    if (lstat) {
      // If it's a symlink, verify its target stays within realRoot
      let realCandidate: string | null = null;
      try {
        realCandidate = fs.realpathSync(candidate);
      } catch {
        realCandidate = null;
      }

      if (realCandidate && !isWithinRoot(realRoot, realCandidate)) {
        return { status: "forbidden" };
      }

      if (realCandidate) {
        let targetStat: fs.Stats;
        try {
          targetStat = fs.statSync(realCandidate);
        } catch {
          return { status: "not_found" };
        }

        if (targetStat.isFile()) {
          return {
            status: "ok",
            filePath: realCandidate,
            contentType: getMimeType(realCandidate),
          };
        }

        if (targetStat.isDirectory()) {
          const dirIndex = resolveExistingFileSafely(realRoot, path.join(realCandidate, "index.html"));
          if (dirIndex) {
            return {
              status: "ok",
              filePath: dirIndex,
              contentType: getMimeType(dirIndex),
            };
          }
        }
      }
    }
  }

  // Fallback to app root index.html (for /apps/<name>/ and SPA subpaths)
  const fallbackIndex = resolveExistingFileSafely(realRoot, path.join(realRoot, "index.html"));
  if (fallbackIndex) {
    return {
      status: "ok",
      filePath: fallbackIndex,
      contentType: getMimeType(fallbackIndex),
    };
  }

  return { status: "not_found" };
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

/** `web/admin/scripts/build-hub.mjs` 가 만든 허브 정적 산출물 (`static/hub/`). */
export interface HubAssets {
  /** 빌드된 hub.css 내용 (없으면 null: 스타일 없이 SSR 만 동작). */
  css: string | null;
  /** hub.css 내용 해시. `<link href="...?v=<hash>">` 캐시 무효화용. */
  cssHash: string | null;
  /** @bini59/design THEME_SCRIPT (첫 로드 테마 깜빡임 방지용 인라인 스크립트). */
  themeScript: string | null;
}

export const HUB_CSS_PATH = "/static/hub/hub.css";

function readOptionalFile(filePath: string): string | null {
  try {
    return fs.readFileSync(filePath, "utf8");
  } catch {
    return null;
  }
}

export function loadHubAssets(hubDir: string): HubAssets {
  const css = readOptionalFile(path.join(hubDir, "hub.css"));
  const rawScript = readOptionalFile(path.join(hubDir, "theme-script.js"))?.trim() ?? "";
  // <script> 안에 인라인하므로 태그를 닫을 수 있는 내용은 거부한다.
  const themeScript = rawScript && !/<\/?script|<!--/i.test(rawScript) ? rawScript : null;
  if (css === null) {
    console.warn(`[miniapp] hub.css not found in ${hubDir}; /apps hub renders without styles`);
  }
  return {
    css,
    cssHash: css === null ? null : crypto.createHash("sha256").update(css).digest("hex").slice(0, 12),
    themeScript,
  };
}

/** 허브 헤더에 표시할 로그인 사용자 (321 `/verify` 신원에서 만든다). */
export interface HubUser {
  /** 표시 이름 (name → email → userId 순). */
  label: string;
  /** https 아바타 URL (없으면 이니셜). */
  avatarUrl: string | null;
  /** 321 admin role (active) 이면 `/admin` 링크를 보여 준다. */
  isAdmin: boolean;
}

export interface RenderHubOptions {
  /** true 면 목록의 private 앱은 접근 가능한 앱이다 (잠금 해제 표시). */
  authenticated?: boolean;
  /** 로그인 사용자. 있으면 헤더에 아바타(+admin 이면 `/admin`), 없으면 로그인 링크. */
  user?: HubUser | null;
  /** 321 로그인 URL (`return_to=/apps`). 인증 미설정이면 null → 로그인 링크 숨김. */
  loginUrl?: string | null;
  assets?: HubAssets | null;
}

export const HUB_LOGO_URL = "https://static.bini59.dev/logo/logo-32.png";
/** 최근 연 앱 이름 배열 (최신순). 허브 전용 localStorage 키. */
export const HUB_RECENT_STORAGE_KEY = "app:hub:recent";
const HUB_RECENT_LIMIT = 4;

const LOCK_ICON = `<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/></svg>`;

function isHttpsUrl(value: string | null): value is string {
  if (!value) return false;
  try {
    return new URL(value).protocol === "https:";
  } catch {
    return false;
  }
}

function initials(label: string): string {
  return (Array.from(label.trim())[0] ?? "?").toUpperCase();
}

function renderHubAccount(user: HubUser | null, loginUrl: string | null): string {
  if (user) {
    const label = escapeHtml(user.label);
    const avatar = isHttpsUrl(user.avatarUrl)
      ? `<img src="${escapeHtml(user.avatarUrl)}" alt="" referrerpolicy="no-referrer" class="block size-full object-cover" />`
      : `<span aria-hidden="true">${escapeHtml(initials(user.label))}</span>`;
    const adminLink = user.isAdmin
      ? `<a href="/admin" class="inline-flex h-8 items-center rounded-pill px-3 text-[13px] font-medium text-fg-2 no-underline hover:bg-panel hover:text-fg hover:no-underline">관리자</a>`
      : "";
    return `<div class="flex items-center gap-1.5" data-hub-account="user">
          ${adminLink}
          <span class="grid size-8 flex-none place-items-center overflow-hidden rounded-full border border-line bg-panel-2 text-[12px] font-semibold text-fg-2" title="${label}" role="img" aria-label="${label} 로그인됨">${avatar}</span>
        </div>`;
  }
  if (loginUrl) {
    return `<a href="${escapeHtml(loginUrl)}" class="inline-flex h-8 items-center rounded-pill border border-line bg-panel px-3.5 text-[13px] font-semibold text-fg no-underline hover:bg-panel-2 hover:no-underline" data-hub-account="login">로그인</a>`;
  }
  return "";
}

function renderHubTile(app: AppManifest, authenticated: boolean): string {
  const href = `/apps/${encodeURIComponent(app.name)}/`;
  const isPrivate = app.visibility === "private";
  // 잠긴 private 앱: 링크는 그대로 두면 서버가 321 로그인으로 보낸 뒤 앱으로 돌아온다.
  const isLocked = isPrivate && !authenticated;
  const lockedAttr = isPrivate ? ` data-locked="${isLocked ? "true" : "false"}"` : "";
  const label = isPrivate ? `${app.title} (비공개${isLocked ? ", 로그인 필요" : ""})` : app.title;
  const lockBadge = isPrivate
    ? `<span class="absolute -right-1 -bottom-1 grid size-5 place-items-center rounded-full border border-line bg-panel text-fg-2" title="비공개">${LOCK_ICON}</span>`
    : "";
  return `<li class="min-w-0">
          <a href="${href}" data-app-name="${escapeHtml(app.name)}"${lockedAttr} aria-label="${escapeHtml(label)}" class="flex h-full flex-col items-center rounded-xl px-1.5 pt-3 pb-2.5 text-center text-fg no-underline transition-colors hover:bg-panel hover:no-underline sm:px-2${isLocked ? " opacity-50" : ""}">
            <span data-hub-icon class="relative grid size-[68px] flex-none place-items-center rounded-[20px] border border-line bg-panel-2 text-[34px] leading-none sm:size-[76px] sm:text-[38px]" aria-hidden="true">${escapeHtml(app.icon)}${lockBadge}</span>
            <span class="mt-2.5 w-full truncate text-[13.5px] font-semibold tracking-[-0.01em] sm:text-[14px]">${escapeHtml(app.title)}</span>
            <span class="mt-0.5 line-clamp-2 w-full text-[12px] leading-snug text-fg-3 sm:text-[12.5px]" data-hub-desc>${escapeHtml(app.description)}</span>
          </a>
        </li>`;
}

const HUB_SCRIPT = `(() => {
  const KEY = ${JSON.stringify(HUB_RECENT_STORAGE_KEY)};
  const LIMIT = ${HUB_RECENT_LIMIT};
  const readRecent = () => {
    try {
      const v = JSON.parse(localStorage.getItem(KEY) || "[]");
      return Array.isArray(v) ? [...new Set(v.filter((n) => typeof n === "string"))] : [];
    } catch (e) {
      return [];
    }
  };
  const grid = document.querySelector("[data-hub-grid]");
  const recent = document.querySelector("[data-hub-recent]");
  const recentList = document.querySelector("[data-hub-recent-list]");
  if (grid && recent && recentList) {
    const tiles = new Map();
    grid.querySelectorAll("a[data-app-name]").forEach((a) => tiles.set(a.dataset.appName, a.closest("li")));
    // 지금 보이는 앱(가시성 규칙 적용 후)만 최근 행에 올린다.
    readRecent()
      .filter((name) => tiles.has(name))
      .slice(0, LIMIT)
      .forEach((name) => recentList.appendChild(tiles.get(name).cloneNode(true)));
    if (recentList.children.length > 0) recent.hidden = false;
  }
  document.addEventListener("click", (e) => {
    const target = e.target instanceof Element ? e.target : null;
    const tile = target?.closest("a[data-app-name]");
    if (!tile) return;
    const name = tile.dataset.appName;
    try {
      const next = [name, ...readRecent().filter((n) => n !== name)].slice(0, 12);
      localStorage.setItem(KEY, JSON.stringify(next));
    } catch (err) {}
    window.miniapp?.track("hub_open_app", { target_app: name });
  });
})();`;

const GRID_COLS = "grid grid-cols-3 gap-x-2 gap-y-3 sm:grid-cols-4 sm:gap-x-3 lg:grid-cols-5";

export function renderHubHtml(apps: AppManifest[], options: RenderHubOptions = {}): string {
  const authenticated = options.authenticated === true;
  const assets = options.assets ?? null;
  const user = options.user ?? null;
  const loginUrl = options.loginUrl ?? null;

  const themeScriptTag = assets?.themeScript ? `\n    <script>${assets.themeScript}</script>` : "";
  const cssTag =
    assets?.css != null
      ? `\n    <link rel="stylesheet" href="${HUB_CSS_PATH}${assets.cssHash ? `?v=${assets.cssHash}` : ""}" />`
      : "";

  const content =
    apps.length === 0
      ? `<div class="mt-6 rounded-xl border border-dashed border-line bg-panel px-6 py-10 text-center">
          <p class="m-0 text-[15px] font-semibold text-fg">등록된 미니앱이 없습니다.</p>
          <p class="mt-1.5 mb-0 text-[13px] text-fg-3"><code class="font-mono">apps/_template/</code>을 복사해 새 미니앱을 추가해 보세요.</p>
        </div>`
      : `<section data-hub-recent hidden class="mb-4 border-b border-line pb-4">
          <h2 class="mx-1.5 mt-0 mb-1 text-[12px] font-semibold text-fg-3">최근 사용</h2>
          <ul data-hub-recent-list class="m-0 grid list-none grid-cols-4 gap-x-2 p-0 sm:gap-x-3 lg:grid-cols-5 [&_[data-hub-desc]]:hidden max-sm:[&_[data-hub-icon]]:size-14 max-sm:[&_[data-hub-icon]]:text-[28px]"></ul>
        </section>
        <h2 class="sr-only">미니앱</h2>
        <ul data-hub-grid class="m-0 list-none p-0 ${GRID_COLS}">
        ${apps.map((app) => renderHubTile(app, authenticated)).join("\n        ")}
        </ul>`;

  return `<!doctype html>
<html lang="ko">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Apps — app.bini59.dev</title>
    <meta name="description" content="app.bini59.dev 미니앱 모음" />
    <link rel="icon" type="image/png" sizes="32x32" href="${HUB_LOGO_URL}" />${themeScriptTag}${cssTag}
  </head>
  <body class="min-h-dvh">
    <div class="mx-auto max-w-[1040px] px-4 sm:px-8">
      <header class="flex h-16 items-center gap-3">
        <a href="/apps" class="flex min-w-0 items-center gap-2 text-fg no-underline hover:no-underline">
          <img src="${HUB_LOGO_URL}" alt="" width="24" height="24" class="size-6 flex-none rounded-[7px]" />
          <span class="truncate text-[14px] font-semibold tracking-[-0.01em]">app.bini59.dev</span>
        </a>
        <span class="flex-1"></span>
        ${renderHubAccount(user, loginUrl)}
      </header>
      <main class="pt-2 pb-16 sm:pt-6">
        ${content}
      </main>
    </div>
    <script>${HUB_SCRIPT}</script>
  </body>
</html>
`;
}
