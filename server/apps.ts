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

export interface RenderHubOptions {
  authenticated?: boolean;
}

export function renderHubHtml(apps: AppManifest[], options: RenderHubOptions = {}): string {
  const authenticated = options.authenticated === true;
  const cardsHtml =
    apps.length === 0
      ? `<div class="empty">
          <p class="empty-title">등록된 미니앱이 없습니다.</p>
          <p class="empty-desc"><code>apps/_template/</code>을 복사해 새 미니앱을 추가해 보세요.</p>
        </div>`
      : `<div class="grid">
${apps
  .map((app) => {
    const href = `/apps/${encodeURIComponent(app.name)}/`;
    const isPrivate = app.visibility === "private";
    const isLocked = isPrivate && !authenticated;
    const cardClass = isLocked ? "card card-locked" : "card";
    const lockedAttr = isPrivate ? ` data-locked="${isLocked ? "true" : "false"}"` : "";
    const badgesHtml = isPrivate
      ? isLocked
        ? `<span class="card-badges"><span class="badge badge-private">🔒 Private</span><span class="badge badge-locked">로그인 필요</span></span>`
        : `<span class="badge badge-private">🔓 Private</span>`
      : `<span class="badge badge-public">Public</span>`;
    return `          <a class="${cardClass}" href="${href}" data-app-name="${escapeHtml(app.name)}"${lockedAttr}>
            <div class="card-header">
              <span class="icon" aria-hidden="true">${escapeHtml(app.icon)}</span>
              ${badgesHtml}
            </div>
            <h2 class="card-title">${escapeHtml(app.title)}</h2>
            <p class="card-desc">${escapeHtml(app.description)}</p>
            <span class="card-path">/apps/${escapeHtml(app.name)}/</span>
          </a>`;
  })
  .join("\n")}
        </div>`;

  return `<!doctype html>
<html lang="ko">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Apps — app.bini59.dev</title>
    <style>
      :root {
        color-scheme: light dark;
        --bg: #f8fafc;
        --surface: #ffffff;
        --border: #e2e8f0;
        --border-hover: #6366f1;
        --text: #0f172a;
        --muted: #475569;
        --subtle: #64748b;
        --accent: #4f46e5;
        --public-bg: #ecfdf5;
        --public-text: #047857;
        --private-bg: #fef3c7;
        --private-text: #b45309;
        --locked-bg: #f1f5f9;
        --locked-text: #475569;
      }
      @media (prefers-color-scheme: dark) {
        :root {
          --bg: #0b1120;
          --surface: #111827;
          --border: #1f2937;
          --border-hover: #818cf8;
          --text: #f8fafc;
          --muted: #94a3b8;
          --subtle: #64748b;
          --accent: #818cf8;
          --public-bg: rgba(16, 185, 129, 0.16);
          --public-text: #34d399;
          --private-bg: rgba(245, 158, 11, 0.16);
          --private-text: #fbbf24;
          --locked-bg: rgba(148, 163, 184, 0.16);
          --locked-text: #cbd5e1;
        }
      }
      * {
        box-sizing: border-box;
      }
      body {
        margin: 0;
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Noto Sans KR", sans-serif;
        background: var(--bg);
        color: var(--text);
        line-height: 1.5;
      }
      .container {
        max-width: 960px;
        margin: 0 auto;
        padding: 48px 20px 64px;
      }
      header {
        margin-bottom: 32px;
      }
      .eyebrow {
        margin: 0 0 6px;
        font-size: 0.875rem;
        font-weight: 600;
        color: var(--accent);
        letter-spacing: 0.02em;
      }
      h1 {
        margin: 0 0 8px;
        font-size: 2rem;
        line-height: 1.2;
      }
      .subtitle {
        margin: 0;
        color: var(--muted);
        font-size: 1rem;
      }
      .grid {
        display: grid;
        grid-template-columns: repeat(auto-fill, minmax(260px, 1fr));
        gap: 16px;
      }
      .card {
        display: flex;
        flex-direction: column;
        padding: 20px;
        border-radius: 14px;
        background: var(--surface);
        border: 1px solid var(--border);
        color: inherit;
        text-decoration: none;
        transition: border-color 0.15s ease, transform 0.15s ease, box-shadow 0.15s ease;
      }
      .card:hover {
        border-color: var(--border-hover);
        transform: translateY(-2px);
        box-shadow: 0 8px 24px rgba(15, 23, 42, 0.08);
      }
      .card-locked {
        border-style: dashed;
      }
      .card-locked .card-title,
      .card-locked .card-desc {
        opacity: 0.85;
      }
      .card-header {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        margin-bottom: 14px;
      }
      .card-badges {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        flex-wrap: wrap;
        justify-content: flex-end;
      }
      .icon {
        font-size: 2rem;
        line-height: 1;
      }
      .badge {
        font-size: 0.75rem;
        font-weight: 600;
        padding: 2px 8px;
        border-radius: 999px;
      }
      .badge-public {
        background: var(--public-bg);
        color: var(--public-text);
      }
      .badge-private {
        background: var(--private-bg);
        color: var(--private-text);
      }
      .badge-locked {
        background: var(--locked-bg);
        color: var(--locked-text);
      }
      .card-title {
        margin: 0 0 6px;
        font-size: 1.125rem;
      }
      .card-desc {
        margin: 0 0 16px;
        color: var(--muted);
        font-size: 0.925rem;
        flex: 1;
      }
      .card-path {
        font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
        font-size: 0.8rem;
        color: var(--subtle);
      }
      .empty {
        padding: 40px 24px;
        text-align: center;
        border-radius: 14px;
        border: 1px dashed var(--border);
        background: var(--surface);
      }
      .empty-title {
        margin: 0 0 8px;
        font-weight: 600;
      }
      .empty-desc {
        margin: 0;
        color: var(--muted);
        font-size: 0.925rem;
      }
    </style>
  </head>
  <body>
    <main class="container">
      <header>
        <p class="eyebrow">app.bini59.dev</p>
        <h1>Mini Apps</h1>
        <p class="subtitle">등록된 미니앱 목록 (${apps.length})</p>
      </header>
      ${cardsHtml}
    </main>
    <script>
      document.addEventListener("click", (e) => {
        const target = e.target instanceof Element ? e.target : null;
        const card = target?.closest("a.card[data-app-name]");
        if (!card) return;
        window.miniapp?.track("hub_open_app", { target_app: card.dataset.appName });
      });
    </script>
  </body>
</html>
`;
}
