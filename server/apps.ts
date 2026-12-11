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

const SEARCH_ICON = `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>`;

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
      ? `<a href="/admin" class="inline-flex h-8 items-center rounded-pill px-3 text-[13px] font-medium text-fg-2 no-underline hover:bg-panel-2 hover:text-fg hover:no-underline">관리자</a>`
      : "";
    return `<div class="flex items-center gap-1.5" data-hub-account="user">
          ${adminLink}
          <span class="grid size-8 flex-none place-items-center overflow-hidden rounded-full bg-panel-2 text-[12px] font-semibold text-fg-2" title="${label}" role="img" aria-label="${label} 로그인됨">${avatar}</span>
        </div>`;
  }
  if (loginUrl) {
    return `<a href="${escapeHtml(loginUrl)}" class="inline-flex h-8 items-center rounded-pill bg-panel-2 px-3.5 text-[13px] font-medium text-fg-2 no-underline hover:text-fg hover:no-underline" data-hub-account="login">로그인</a>`;
  }
  return "";
}

/** 검색 대상 문자열 (title/description/name, 소문자). 클라이언트 부분일치 필터용. */
function hubSearchText(app: AppManifest): string {
  return `${app.title} ${app.description} ${app.name}`.toLowerCase();
}

function renderHubCard(app: AppManifest, authenticated: boolean): string {
  const href = `/apps/${encodeURIComponent(app.name)}/`;
  const isPrivate = app.visibility === "private";
  // 잠긴 private 앱: 링크는 그대로 두면 서버가 321 로그인으로 보낸 뒤 앱으로 돌아온다.
  const isLocked = isPrivate && !authenticated;
  const lockedAttr = isPrivate ? ` data-locked="${isLocked ? "true" : "false"}"` : "";
  const label = isPrivate ? `${app.title} (비공개${isLocked ? ", 로그인 필요" : ""})` : app.title;
  const privateMeta = isPrivate ? `<span class="font-semibold text-warn">비공개</span>` : "";
  return `<li class="min-w-0" data-hub-q="${escapeHtml(hubSearchText(app))}">
          <a href="${href}" data-app-name="${escapeHtml(app.name)}"${lockedAttr} aria-label="${escapeHtml(label)}" class="group block h-full overflow-hidden rounded-[4px] border border-line bg-panel text-fg no-underline transition-colors hover:border-line-strong hover:no-underline max-[560px]:grid max-[560px]:grid-cols-[96px_minmax(0,1fr)] ${isLocked ? "opacity-50" : ""}">
            <span data-hub-thumb class="grid aspect-video place-items-center border-b border-line bg-panel-2 text-[56px] leading-none transition-colors group-hover:bg-[color-mix(in_srgb,var(--panel-2),var(--fg)_6%)] max-[560px]:aspect-auto max-[560px]:h-full max-[560px]:min-h-24 max-[560px]:border-r max-[560px]:border-b-0 max-[560px]:text-[36px]" aria-hidden="true">${escapeHtml(app.icon)}</span>
            <div class="min-w-0 px-4 pt-3.5 pb-[18px] max-[560px]:px-3 max-[560px]:pt-2.5 max-[560px]:pb-3">
              <span class="flex items-center gap-2 text-[12px] text-fg-3">${privateMeta}<span class="truncate">${escapeHtml(app.name)}</span></span>
              <h3 class="mt-1.5 mb-0 text-[18px] font-bold tracking-[-0.01em] text-fg underline-offset-[3px] group-hover:underline max-[560px]:mt-0.5 max-[560px]:text-[16px]">${escapeHtml(app.title)}</h3>
              <p class="mt-1.5 mb-0 line-clamp-2 text-[14px] leading-[1.55] text-fg-2 max-[560px]:mt-1 max-[560px]:text-[13px]">${escapeHtml(app.description)}</p>
            </div>
          </a>
        </li>`;
}

const HUB_SCRIPT = `(() => {
  const input = document.querySelector("[data-hub-search]");
  const grid = document.querySelector("[data-hub-grid]");
  const empty = document.querySelector("[data-hub-empty]");
  if (input && grid && empty) {
    const items = Array.from(grid.querySelectorAll("li[data-hub-q]"));
    const filter = () => {
      const q = input.value.trim().toLowerCase();
      let shown = 0;
      items.forEach((li) => {
        const match = !q || li.dataset.hubQ.includes(q);
        li.hidden = !match;
        if (match) shown += 1;
      });
      empty.hidden = shown > 0;
    };
    input.addEventListener("input", filter);
  }
  document.addEventListener("click", (e) => {
    const target = e.target instanceof Element ? e.target : null;
    const card = target?.closest("a[data-app-name]");
    if (!card) return;
    window.miniapp?.track("hub_open_app", { target_app: card.dataset.appName });
  });
})();`;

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
      ? `<div class="mt-10 rounded-xl bg-panel-2 px-6 py-10 text-center">
          <p class="m-0 text-[15px] font-semibold text-fg">등록된 미니앱이 없습니다.</p>
          <p class="mt-1.5 mb-0 text-[13px] text-fg-3"><code class="font-mono">apps/_template/</code>을 복사해 새 미니앱을 추가해 보세요.</p>
        </div>`
      : `<label class="relative mt-7 mb-10 block max-[560px]:mt-5 max-[560px]:mb-6">
          <span class="sr-only">미니앱 검색</span>
          <span class="pointer-events-none absolute top-[17px] left-4 text-fg-2 max-[560px]:top-[15px]">${SEARCH_ICON}</span>
          <input type="search" data-hub-search placeholder="앱 이름이나 설명으로 검색" autocomplete="off" class="h-[52px] w-full rounded-[10px] border-[1.5px] border-fg-3 bg-panel pr-4 pl-[46px] text-[16px] text-fg outline-none transition-[border-color,box-shadow] focus:border-accent focus:ring-[3px] focus:ring-accent/18 focus-visible:outline-none max-[560px]:h-12" />
        </label>
        <h2 class="sr-only">미니앱 목록</h2>
        <ul data-hub-grid class="m-0 grid list-none grid-cols-3 gap-6 p-0 max-[900px]:grid-cols-2 max-[560px]:grid-cols-1 max-[560px]:gap-3">
        ${apps.map((app) => renderHubCard(app, authenticated)).join("\n        ")}
        </ul>
        <p data-hub-empty hidden class="m-0 text-[14px] text-fg-3">검색 결과가 없어요.</p>`;

  return `<!doctype html>
<html lang="ko">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Apps — app.bini59.dev</title>
    <meta name="description" content="app.bini59.dev 미니앱 모음" />
    <link rel="icon" type="image/png" sizes="32x32" href="${HUB_LOGO_URL}" />${themeScriptTag}${cssTag}
  </head>
  <body class="min-h-dvh bg-panel">
    <header class="sticky top-0 z-10 border-b border-line bg-panel">
      <div class="mx-auto flex h-14 max-w-[1120px] items-center gap-3 px-6 max-[560px]:px-[18px]">
        <a href="/apps" class="flex min-w-0 items-center gap-2 text-fg no-underline hover:no-underline">
          <img src="${HUB_LOGO_URL}" alt="" width="22" height="22" class="size-[22px] flex-none rounded-[6px]" />
          <span class="truncate text-[15px] font-bold tracking-[-0.01em]">app.bini59.dev</span>
        </a>
        <span class="flex-1"></span>
        ${renderHubAccount(user, loginUrl)}
      </div>
    </header>
    <main class="mx-auto max-w-[1120px] px-6 pt-12 pb-20 max-[560px]:px-[18px] max-[560px]:pt-7 max-[560px]:pb-15">
      <h1 class="m-0 text-[28px] font-bold tracking-[-0.02em] text-fg">미니앱</h1>
      <p class="mt-2 mb-0 text-[15px] leading-[1.6] text-fg-2">작은 도구와 게임을 모아 둔 곳이에요. 설치 없이 브라우저에서 바로 열어 쓸 수 있어요.</p>
      ${content}
    </main>
    <script>${HUB_SCRIPT}</script>
  </body>
</html>
`;
}
