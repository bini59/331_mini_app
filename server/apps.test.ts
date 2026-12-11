import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it, mock } from "node:test";
import {
  isReservedAppName,
  loadApps,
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
  });
});
