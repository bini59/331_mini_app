import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it, mock } from "node:test";
import {
  HUB_CSS_PATH,
  HUB_RECENT_STORAGE_KEY,
  isReservedAppName,
  loadApps,
  loadHubAssets,
  RESERVED_APP_NAMES,
  renderHubHtml,
  resolveAppFile,
} from "./apps.js";

describe("loadApps", () => {
  let tmpDir = "";

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "miniapp-registry-test-"));

    // Valid public app
    fs.mkdirSync(path.join(tmpDir, "zeta"));
    fs.writeFileSync(
      path.join(tmpDir, "zeta", "manifest.json"),
      JSON.stringify({
        name: "zeta",
        title: "Zeta",
        description: "Zeta app",
        icon: "⚡",
        visibility: "public",
      }),
    );

    // Valid private app
    fs.mkdirSync(path.join(tmpDir, "alpha"));
    fs.writeFileSync(
      path.join(tmpDir, "alpha", "manifest.json"),
      JSON.stringify({
        name: "alpha",
        title: "Alpha",
        description: "Alpha app",
        icon: "🔒",
        visibility: "private",
      }),
    );

    // Underscore-prefixed directory (must be excluded)
    fs.mkdirSync(path.join(tmpDir, "_template"));
    fs.writeFileSync(
      path.join(tmpDir, "_template", "manifest.json"),
      JSON.stringify({
        name: "_template",
        title: "Template",
        description: "Should not be loaded",
        icon: "🧩",
        visibility: "public",
      }),
    );

    // Invalid manifest (name mismatch)
    fs.mkdirSync(path.join(tmpDir, "mismatch"));
    fs.writeFileSync(
      path.join(tmpDir, "mismatch", "manifest.json"),
      JSON.stringify({
        name: "other-name",
        title: "Mismatch",
        description: "Bad name",
        icon: "❌",
        visibility: "public",
      }),
    );

    // Invalid visibility
    fs.mkdirSync(path.join(tmpDir, "bad-vis"));
    fs.writeFileSync(
      path.join(tmpDir, "bad-vis", "manifest.json"),
      JSON.stringify({
        name: "bad-vis",
        title: "Bad Vis",
        description: "Invalid visibility",
        icon: "❌",
        visibility: "internal",
      }),
    );

    // Directory without manifest.json
    fs.mkdirSync(path.join(tmpDir, "no-manifest"));
  });

  after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("loads valid apps sorted by name and excludes _-prefixed and invalid directories", () => {
    const apps = loadApps(tmpDir);
    assert.deepEqual(
      apps.map((a) => a.manifest),
      [
        {
          name: "alpha",
          title: "Alpha",
          description: "Alpha app",
          icon: "🔒",
          visibility: "private",
        },
        {
          name: "zeta",
          title: "Zeta",
          description: "Zeta app",
          icon: "⚡",
          visibility: "public",
        },
      ],
    );
  });

  it("rejects reserved app names (admin, api) with a warning and keeps other apps", () => {
    assert.deepEqual([...RESERVED_APP_NAMES].sort(), ["admin", "api"]);
    assert.equal(isReservedAppName("admin"), true);
    assert.equal(isReservedAppName("api"), true);
    assert.equal(isReservedAppName("admin-tools"), false);

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "miniapp-reserved-test-"));
    try {
      for (const name of ["admin", "api", "admin-tools"]) {
        fs.mkdirSync(path.join(dir, name));
        fs.writeFileSync(
          path.join(dir, name, "manifest.json"),
          JSON.stringify({
            name,
            title: name,
            description: "",
            icon: "🧩",
            visibility: "public",
          }),
        );
      }

      const warn = mock.method(console, "warn", () => {});
      let names: string[];
      let warnings: string[];
      try {
        names = loadApps(dir).map((a) => a.manifest.name);
        warnings = warn.mock.calls.map((call) => String(call.arguments[0]));
      } finally {
        warn.mock.restore();
      }

      assert.deepEqual(names, ["admin-tools"]);
      assert.equal(warnings.filter((w) => w.includes("reserved name")).length, 2);
      assert.ok(warnings.some((w) => w.includes('"admin"')));
      assert.ok(warnings.some((w) => w.includes('"api"')));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("returns empty array when appsDir does not exist", () => {
    const apps = loadApps(path.join(tmpDir, "non-existent"));
    assert.deepEqual(apps, []);
  });

  it("loads repo apps/ directory with hello and without _template", () => {
    const apps = loadApps(path.resolve(process.cwd(), "apps"));
    const names = apps.map((a) => a.manifest.name);
    assert.ok(names.includes("hello"));
    assert.ok(!names.includes("_template"));
  });
});

describe("resolveAppFile", () => {
  let tmpDir = "";
  let appRoot = "";
  let outsideFile = "";

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "miniapp-resolve-test-"));
    appRoot = path.join(tmpDir, "demo");
    fs.mkdirSync(appRoot);
    fs.writeFileSync(path.join(appRoot, "index.html"), "<h1>Demo</h1>");
    fs.writeFileSync(path.join(appRoot, "app.js"), "console.log('hi');");

    outsideFile = path.join(tmpDir, "secret.txt");
    fs.writeFileSync(outsideFile, "top-secret");

    fs.symlinkSync(outsideFile, path.join(appRoot, "escape-link.txt"));
  });

  after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("serves index.html for empty subpath", () => {
    const res = resolveAppFile(appRoot, "");
    assert.equal(res.status, "ok");
    if (res.status === "ok") {
      assert.equal(path.basename(res.filePath), "index.html");
      assert.match(res.contentType, /text\/html/);
    }
  });

  it("serves existing static assets with MIME type", () => {
    const res = resolveAppFile(appRoot, "app.js");
    assert.equal(res.status, "ok");
    if (res.status === "ok") {
      assert.equal(path.basename(res.filePath), "app.js");
      assert.match(res.contentType, /text\/javascript/);
    }
  });

  it("falls back to index.html for missing subpaths", () => {
    const res = resolveAppFile(appRoot, "nested/spa/route");
    assert.equal(res.status, "ok");
    if (res.status === "ok") {
      assert.equal(path.basename(res.filePath), "index.html");
    }
  });

  it("blocks path traversal, null bytes, backslashes, and symlink escapes", () => {
    assert.deepEqual(resolveAppFile(appRoot, "../secret.txt"), { status: "forbidden" });
    assert.deepEqual(resolveAppFile(appRoot, "%2e%2e/secret.txt"), { status: "forbidden" });
    assert.deepEqual(resolveAppFile(appRoot, "sub/../../secret.txt"), { status: "forbidden" });
    assert.deepEqual(resolveAppFile(appRoot, "..%5csecret.txt"), { status: "forbidden" });
    assert.deepEqual(resolveAppFile(appRoot, "index.html%00.png"), { status: "forbidden" });
    assert.deepEqual(resolveAppFile(appRoot, "escape-link.txt"), { status: "forbidden" });
  });

  it("returns bad_request for malformed URI encoding", () => {
    assert.deepEqual(resolveAppFile(appRoot, "%E0%A4%A"), { status: "bad_request" });
  });
});

describe("renderHubHtml", () => {
  it("escapes HTML in manifest fields", () => {
    const html = renderHubHtml([
      {
        name: "xss-test",
        title: "<script>alert(1)</script>",
        description: "a & b",
        icon: "<b>!</b>",
        visibility: "public",
      },
    ]);
    assert.ok(!html.includes("<script>alert(1)</script>"));
    assert.ok(html.includes("&lt;script&gt;alert(1)&lt;/script&gt;"));
    assert.ok(html.includes("a &amp; b"));
    assert.ok(html.includes('href="/apps/xss-test/"'));
  });

  it("renders empty state when no apps are registered", () => {
    const html = renderHubHtml([]);
    assert.ok(html.includes("등록된 미니앱이 없습니다."));
    assert.ok(!html.includes("<ul data-hub-grid"));
  });

  const publicApp = {
    name: "pub",
    title: "Pub",
    description: "public app",
    icon: "🌐",
    visibility: "public" as const,
  };
  const privateApp = { ...publicApp, name: "priv", title: "Priv", visibility: "private" as const };

  it("renders a launcher grid without the old template chrome (eyebrow, count, Public badge, path)", () => {
    const html = renderHubHtml([publicApp, privateApp], { authenticated: true });
    assert.ok(html.includes("data-hub-grid"));
    assert.ok(html.includes('<img src="https://static.bini59.dev/logo/logo-32.png"'));
    assert.ok(html.includes(">app.bini59.dev</span>"));
    assert.ok(!html.includes("Mini Apps"));
    assert.ok(!html.includes("등록된 미니앱 목록"));
    assert.ok(!html.includes("Public"));
    assert.ok(!html.includes(">/apps/pub/<"));
    assert.ok(!/translate|box-shadow|indigo|#4f46e5/.test(html));
    // public 앱은 자물쇠 없음, private 앱만 자물쇠 + 접근 가능 표시
    assert.ok(html.includes('data-app-name="pub" aria-label="Pub"'));
    assert.ok(html.includes('data-app-name="priv" data-locked="false" aria-label="Priv (비공개)"'));
    assert.equal(html.match(/title="비공개"/g)?.length, 1);
    // hub_open_app 트래킹 + 최근 연 앱 기록
    assert.ok(html.includes('window.miniapp?.track("hub_open_app", { target_app: name })'));
    assert.ok(html.includes(JSON.stringify(HUB_RECENT_STORAGE_KEY)));
    assert.equal(HUB_RECENT_STORAGE_KEY, "app:hub:recent");
    assert.ok(html.includes("data-hub-recent hidden"));
  });

  it("dims locked private apps and keeps their link so the server sends users to login", () => {
    const html = renderHubHtml([privateApp]);
    assert.ok(html.includes('href="/apps/priv/" data-app-name="priv" data-locked="true"'));
    assert.ok(html.includes("로그인 필요"));
    assert.ok(html.includes(" opacity-50"));
  });

  it("renders the header account area: login link, user avatar, admin link", () => {
    const anon = renderHubHtml([publicApp], { loginUrl: "https://auth.example.com/login?a=1&b=2" });
    assert.ok(anon.includes('href="https://auth.example.com/login?a=1&amp;b=2"'));
    assert.ok(anon.includes('data-hub-account="login"'));

    const noAuth = renderHubHtml([publicApp]);
    assert.ok(!noAuth.includes("data-hub-account"));

    const member = renderHubHtml([publicApp], {
      loginUrl: "https://auth.example.com/login",
      user: { label: "kim", avatarUrl: "http://insecure.example.com/a.png", isAdmin: false },
    });
    assert.ok(member.includes('data-hub-account="user"'));
    assert.ok(!member.includes("insecure.example.com"), "non-https avatar falls back to initials");
    assert.ok(member.includes('<span aria-hidden="true">K</span>'));
    assert.ok(!member.includes('href="/admin"'));
    assert.ok(!member.includes('data-hub-account="login"'));

    const admin = renderHubHtml([publicApp], {
      user: { label: "boss", avatarUrl: "https://cdn.example.com/a.png", isAdmin: true },
    });
    assert.ok(admin.includes('href="/admin"'));
    assert.ok(admin.includes('src="https://cdn.example.com/a.png"'));
  });

  it("links the built hub CSS with a content hash and inlines the theme script", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "miniapp-hub-assets-"));
    try {
      const warn = mock.method(console, "warn", () => {});
      try {
        const missing = loadHubAssets(dir);
        assert.deepEqual(missing, { css: null, cssHash: null, themeScript: null });
        assert.ok(!renderHubHtml([], { assets: missing }).includes("<link rel=\"stylesheet\""));
      } finally {
        warn.mock.restore();
      }

      fs.writeFileSync(path.join(dir, "hub.css"), "body{color:red}");
      fs.writeFileSync(path.join(dir, "theme-script.js"), "document.documentElement.dataset.theme='dark'\n");
      const assets = loadHubAssets(dir);
      assert.match(assets.cssHash ?? "", /^[0-9a-f]{12}$/);
      const html = renderHubHtml([], { assets });
      assert.ok(html.includes(`<link rel="stylesheet" href="${HUB_CSS_PATH}?v=${assets.cssHash}" />`));
      assert.ok(html.includes("<script>document.documentElement.dataset.theme='dark'</script>"));

      fs.writeFileSync(path.join(dir, "theme-script.js"), "</script><script>alert(1)");
      assert.equal(loadHubAssets(dir).themeScript, null);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("ships built hub assets in static/hub (web/admin `pnpm build:hub`)", () => {
    const assets = loadHubAssets(path.resolve(process.cwd(), "static", "hub"));
    assert.ok(assets.css && assets.css.includes("--panel-2"), "hub.css should contain @bini59/design tokens");
    assert.ok(assets.css.includes("Pretendard"));
    assert.ok(assets.themeScript?.includes("data") && assets.themeScript.includes("theme"));
  });
});
