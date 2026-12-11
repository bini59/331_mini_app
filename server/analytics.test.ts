import assert from "node:assert/strict";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import vm from "node:vm";
import { injectAnalytics, isHtmlContentType, shouldInjectAnalytics } from "./analytics.js";
import { loadApps } from "./apps.js";
import { loadAuthConfig, type AuthConfig, type AuthFetch } from "./auth.js";
import { createServer, loadConfig } from "./index.js";

function extractInjectedScript(html: string): string {
  const match = /<head(?:\s[^>]*)?>\s*<script>([\s\S]*?)<\/script>/i.exec(html);
  assert.ok(match?.[1], "expected injected <script> right after <head>");
  return match[1];
}

function runInjectedScript(
  scriptSource: string,
  search: string,
): {
  appendedScripts: Array<{ async?: boolean; src?: string }>;
  dataLayer: unknown[];
  miniapp: { track?: (name: string, params?: Record<string, unknown>) => void };
} {
  const appendedScripts: Array<{ async?: boolean; src?: string }> = [];
  const win: Record<string, unknown> = {
    location: { search },
  };
  const doc = {
    head: {
      appendChild(node: { async?: boolean; src?: string }) {
        appendedScripts.push(node);
      },
    },
    createElement(tag: string) {
      assert.equal(tag, "script");
      return {};
    },
  };
  const context = vm.createContext({
    window: win,
    document: doc,
    URLSearchParams,
    Date,
    Object,
    encodeURIComponent,
  });
  vm.runInContext(scriptSource, context);

  return {
    appendedScripts,
    dataLayer: (win.dataLayer as unknown[] | undefined) ?? [],
    miniapp: (win.miniapp as { track?: (name: string, params?: Record<string, unknown>) => void }) ?? {},
  };
}

async function startServer(options: {
  dataDir: string;
  appsDir?: string;
  ga4MeasurementId?: string;
  auth?: AuthConfig | null;
  authFetch?: AuthFetch;
}): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const server = createServer({
    port: 0,
    dataDir: options.dataDir,
    ...(options.appsDir !== undefined ? { appsDir: options.appsDir } : {}),
    ...(options.ga4MeasurementId !== undefined
      ? { ga4MeasurementId: options.ga4MeasurementId }
      : {}),
    ...(options.auth !== undefined ? { auth: options.auth } : {}),
    ...(options.authFetch !== undefined ? { authFetch: options.authFetch } : {}),
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

describe("analytics helpers & config", () => {
  it("loadConfig omits ga4MeasurementId when unset or blank and trims valid values", () => {
    assert.deepEqual(loadConfig({}), { port: 3000, dataDir: "/data" });
    assert.deepEqual(loadConfig({ GA4_MEASUREMENT_ID: "   " }), {
      port: 3000,
      dataDir: "/data",
    });
    assert.equal(
      loadConfig({ GA4_MEASUREMENT_ID: "  G-06XB9470HC  " }).ga4MeasurementId,
      "G-06XB9470HC",
    );
  });

  it("isHtmlContentType matches text/html variants only", () => {
    assert.equal(isHtmlContentType("text/html; charset=utf-8"), true);
    assert.equal(isHtmlContentType("TEXT/HTML"), true);
    assert.equal(isHtmlContentType("text/css; charset=utf-8"), false);
    assert.equal(isHtmlContentType("application/json"), false);
  });

  it("shouldInjectAnalytics enforces public opt-out and private opt-in rules", () => {
    assert.equal(shouldInjectAnalytics({ visibility: "public" }), true);
    assert.equal(shouldInjectAnalytics({ visibility: "public", analytics: true }), true);
    assert.equal(shouldInjectAnalytics({ visibility: "public", analytics: false }), false);
    assert.equal(shouldInjectAnalytics({ visibility: "private" }), false);
    assert.equal(shouldInjectAnalytics({ visibility: "private", analytics: false }), false);
    assert.equal(shouldInjectAnalytics({ visibility: "private", analytics: true }), true);
  });

  it("injectAnalytics returns HTML unchanged when measurementId is missing or <head> is absent", () => {
    const html = "<!doctype html><html><head><title>x</title></head><body>hi</body></html>";
    assert.equal(injectAnalytics(html, { measurementId: undefined, appName: "demo" }), html);
    assert.equal(injectAnalytics(html, { measurementId: "   ", appName: "demo" }), html);

    const noHead = "<div>plain fragment</div>";
    assert.equal(injectAnalytics(noHead, { measurementId: "G-06XB9470HC", appName: "demo" }), noHead);
  });

  it("injectAnalytics inserts immediately after <head> (case/attrs) and escapes script-breaking chars", () => {
    const html = '<!doctype html><html><HEAD lang="ko"><title>Test</title></HEAD><body></body></html>';
    const injected = injectAnalytics(html, {
      measurementId: "G-06XB9470HC",
      appName: "</script><script>alert(1)&",
    });
    assert.ok(injected.startsWith('<!doctype html><html><HEAD lang="ko">\n<script>'));
    assert.ok(!injected.includes("</script><script>alert(1)"));
    assert.ok(injected.includes("\\u003c/script\\u003e\\u003cscript\\u003ealert(1)\\u0026"));
  });

  it("injected snippet loads gtag and sends app_name normally, and is a no-op under ?auto", () => {
    const html = injectAnalytics("<html><head><title>x</title></head></html>", {
      measurementId: "G-06XB9470HC",
      appName: "yumemita-call",
    });
    const script = extractInjectedScript(html);

    // Normal browser visit
    const normal = runInjectedScript(script, "");
    assert.equal(normal.appendedScripts.length, 1);
    assert.equal(normal.appendedScripts[0]?.async, true);
    assert.equal(
      normal.appendedScripts[0]?.src,
      "https://www.googletagmanager.com/gtag/js?id=G-06XB9470HC",
    );
    assert.equal(normal.dataLayer.length, 2);
    assert.equal(
      Object.prototype.toString.call(normal.dataLayer[1]),
      "[object Arguments]",
    );
    assert.deepEqual(
      JSON.parse(JSON.stringify(Array.from(normal.dataLayer[1] as ArrayLike<unknown>))),
      ["config", "G-06XB9470HC", { app_name: "yumemita-call" }],
    );

    normal.miniapp.track?.("video_play", { song_id: "song-1" });
    assert.equal(normal.dataLayer.length, 3);
    assert.equal(
      Object.prototype.toString.call(normal.dataLayer[2]),
      "[object Arguments]",
    );
    assert.deepEqual(
      JSON.parse(JSON.stringify(Array.from(normal.dataLayer[2] as ArrayLike<unknown>))),
      ["event", "video_play", { app_name: "yumemita-call", song_id: "song-1" }],
    );

    // ?autoplay=1 must NOT trigger ?auto bot suppression
    const autoplay = runInjectedScript(script, "?autoplay=1");
    assert.equal(autoplay.appendedScripts.length, 1);
    assert.equal(autoplay.dataLayer.length, 2);

    // ?auto variants must suppress gtag loader and turn track into a no-op
    for (const search of ["?auto", "?auto=1", "?foo=bar&auto"]) {
      const bot = runInjectedScript(script, search);
      assert.equal(bot.appendedScripts.length, 0, `expected no script for ${search}`);
      assert.equal(bot.dataLayer.length, 0, `expected empty dataLayer for ${search}`);
      assert.doesNotThrow(() => bot.miniapp.track?.("game_start", { score: 10 }));
      assert.equal(bot.dataLayer.length, 0);
    }
  });
});

describe("analytics manifest loading", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "miniapp-analytics-manifest-"));

  after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("parses optional boolean analytics field and skips invalid non-boolean values", () => {
    fs.mkdirSync(path.join(tmpDir, "opt-out"));
    fs.writeFileSync(
      path.join(tmpDir, "opt-out", "manifest.json"),
      JSON.stringify({
        name: "opt-out",
        title: "Opt Out",
        description: "desc",
        icon: "🔕",
        visibility: "public",
        analytics: false,
      }),
    );

    fs.mkdirSync(path.join(tmpDir, "priv-on"));
    fs.writeFileSync(
      path.join(tmpDir, "priv-on", "manifest.json"),
      JSON.stringify({
        name: "priv-on",
        title: "Private On",
        description: "desc",
        icon: "🔐",
        visibility: "private",
        analytics: true,
      }),
    );

    fs.mkdirSync(path.join(tmpDir, "bad-analytics"));
    fs.writeFileSync(
      path.join(tmpDir, "bad-analytics", "manifest.json"),
      JSON.stringify({
        name: "bad-analytics",
        title: "Bad Analytics",
        description: "desc",
        icon: "❌",
        visibility: "public",
        analytics: "false",
      }),
    );

    const apps = loadApps(tmpDir);
    assert.deepEqual(
      apps.map((a) => a.manifest),
      [
        {
          name: "opt-out",
          title: "Opt Out",
          description: "desc",
          icon: "🔕",
          visibility: "public",
          analytics: false,
        },
        {
          name: "priv-on",
          title: "Private On",
          description: "desc",
          icon: "🔐",
          visibility: "private",
          analytics: true,
        },
      ],
    );
  });
});

describe("analytics HTTP injection", () => {
  const dataDirOff = fs.mkdtempSync(path.join(os.tmpdir(), "miniapp-ga-off-"));
  const dataDirOn = fs.mkdtempSync(path.join(os.tmpdir(), "miniapp-ga-on-"));
  const customAppsDir = fs.mkdtempSync(path.join(os.tmpdir(), "miniapp-ga-custom-apps-"));
  const dataDirCustom = fs.mkdtempSync(path.join(os.tmpdir(), "miniapp-ga-custom-data-"));

  after(() => {
    fs.rmSync(dataDirOff, { recursive: true, force: true });
    fs.rmSync(dataDirOn, { recursive: true, force: true });
    fs.rmSync(customAppsDir, { recursive: true, force: true });
    fs.rmSync(dataDirCustom, { recursive: true, force: true });
  });

  it("does not modify HTML when GA4_MEASUREMENT_ID is not configured", async () => {
    const srv = await startServer({ dataDir: dataDirOff });
    try {
      const hubRes = await fetch(`${srv.baseUrl}/apps`);
      assert.equal(hubRes.status, 200);
      const hubHtml = await hubRes.text();
      assert.ok(!hubHtml.includes("googletagmanager.com"));
      assert.ok(!hubHtml.includes("G-06XB9470HC"));
      assert.equal(Number(hubRes.headers.get("content-length")), Buffer.byteLength(hubHtml, "utf8"));

      const helloRes = await fetch(`${srv.baseUrl}/apps/hello/`);
      assert.equal(helloRes.status, 200);
      const helloHtml = await helloRes.text();
      const diskHello = fs.readFileSync(path.resolve(process.cwd(), "apps/hello/index.html"), "utf8");
      assert.equal(helloHtml, diskHello);

      const treeCreate = await fetch(`${srv.baseUrl}/api/apps/pepero-tree/trees`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          score: 12,
          image: `data:image/jpeg;base64,${Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00]).toString("base64")}`,
          og: `data:image/jpeg;base64,${Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x01]).toString("base64")}`,
        }),
      });
      const created = (await treeCreate.json()) as { id: string };
      const shareRes = await fetch(`${srv.baseUrl}/apps/pepero-tree/t/${created.id}`);
      const shareHtml = await shareRes.text();
      assert.ok(!shareHtml.includes("googletagmanager.com"));
      assert.ok(!shareHtml.includes("G-JVGYB25B25"));
    } finally {
      await srv.close();
    }
  });

  it("injects GA4 with correct app_name and exact Content-Length on GET and HEAD, leaving non-HTML unchanged", async () => {
    const srv = await startServer({
      dataDir: dataDirOn,
      ga4MeasurementId: "G-06XB9470HC",
    });

    try {
      // 1) Hub /apps
      const hubGet = await fetch(`${srv.baseUrl}/apps`);
      const hubHtml = await hubGet.text();
      assert.equal(hubGet.status, 200);
      assert.ok(hubHtml.includes("G-06XB9470HC"));
      assert.ok(hubHtml.includes('"hub"'));
      assert.ok(hubHtml.includes("hub_open_app"));
      assert.equal(Number(hubGet.headers.get("content-length")), Buffer.byteLength(hubHtml, "utf8"));

      const hubHead = await fetch(`${srv.baseUrl}/apps`, { method: "HEAD" });
      assert.equal(hubHead.status, 200);
      assert.equal(Number(hubHead.headers.get("content-length")), Buffer.byteLength(hubHtml, "utf8"));
      assert.equal((await hubHead.arrayBuffer()).byteLength, 0);

      // 2) Normal static apps: hello, yumemita-call, pepero-tree
      for (const appName of ["hello", "yumemita-call", "pepero-tree"]) {
        const resGet = await fetch(`${srv.baseUrl}/apps/${appName}/`);
        const html = await resGet.text();
        assert.equal(resGet.status, 200);
        assert.ok(html.includes("G-06XB9470HC"), `expected GA4 ID in ${appName}`);
        assert.ok(html.includes(JSON.stringify(appName)), `expected app_name ${appName}`);
        assert.equal(Number(resGet.headers.get("content-length")), Buffer.byteLength(html, "utf8"));

        const resHead = await fetch(`${srv.baseUrl}/apps/${appName}/`, { method: "HEAD" });
        assert.equal(resHead.status, 200);
        assert.equal(Number(resHead.headers.get("content-length")), Buffer.byteLength(html, "utf8"));
        assert.equal((await resHead.arrayBuffer()).byteLength, 0);
      }

      // 3) pepero-tree share page /apps/pepero-tree/t/<id>
      const jpgBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a]);
      const createRes = await fetch(`${srv.baseUrl}/api/apps/pepero-tree/trees`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          score: 18,
          image: `data:image/jpeg;base64,${jpgBytes.toString("base64")}`,
          og: `data:image/jpeg;base64,${jpgBytes.toString("base64")}`,
        }),
      });
      const created = (await createRes.json()) as { id: string };

      const shareGet = await fetch(`${srv.baseUrl}/apps/pepero-tree/t/${created.id}`);
      const shareHtml = await shareGet.text();
      assert.equal(shareGet.status, 200);
      assert.ok(shareHtml.includes("G-06XB9470HC"));
      assert.ok(shareHtml.includes('"pepero-tree"'));
      assert.ok(shareHtml.includes(`window.__TREE__={"id":"${created.id}","score":18}`));
      assert.equal(Number(shareGet.headers.get("content-length")), Buffer.byteLength(shareHtml, "utf8"));

      const shareHead = await fetch(`${srv.baseUrl}/apps/pepero-tree/t/${created.id}`, {
        method: "HEAD",
      });
      assert.equal(shareHead.status, 200);
      assert.equal(Number(shareHead.headers.get("content-length")), Buffer.byteLength(shareHtml, "utf8"));
      assert.equal((await shareHead.arrayBuffer()).byteLength, 0);

      // 4) Non-HTML assets remain byte-for-byte unchanged
      const cssDisk = fs.readFileSync(path.resolve(process.cwd(), "apps/hello/style.css"));
      const cssRes = await fetch(`${srv.baseUrl}/apps/hello/style.css`);
      const cssBuf = Buffer.from(await cssRes.arrayBuffer());
      assert.deepEqual(cssBuf, cssDisk);
      assert.ok(!cssBuf.toString("utf8").includes("G-06XB9470HC"));

      const jsDisk = fs.readFileSync(path.resolve(process.cwd(), "apps/yumemita-call/app.js"));
      const jsRes = await fetch(`${srv.baseUrl}/apps/yumemita-call/app.js`);
      const jsBuf = Buffer.from(await jsRes.arrayBuffer());
      assert.deepEqual(jsBuf, jsDisk);

      const shareJpgRes = await fetch(`${srv.baseUrl}/apps/pepero-tree/t/${created.id}.jpg`);
      assert.deepEqual(Buffer.from(await shareJpgRes.arrayBuffer()), jpgBytes);
    } finally {
      await srv.close();
    }
  });

  it("skips apps with analytics:false and private apps unless analytics:true", async () => {
    const specs = [
      { name: "pub-off", visibility: "public", analytics: false },
      { name: "priv-default", visibility: "private" },
      { name: "priv-off", visibility: "private", analytics: false },
      { name: "priv-on", visibility: "private", analytics: true },
    ];
    for (const spec of specs) {
      const dir = path.join(customAppsDir, spec.name);
      fs.mkdirSync(dir);
      fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify({
        name: spec.name,
        title: spec.name,
        description: "test",
        icon: "🧪",
        visibility: spec.visibility,
        ...(spec.analytics !== undefined ? { analytics: spec.analytics } : {}),
      }));
      fs.writeFileSync(
        path.join(dir, "index.html"),
        `<!doctype html><html><head><title>${spec.name}</title></head><body>ok</body></html>`,
      );
    }

    const auth = loadAuthConfig({
      AUTH_ORIGIN: "https://auth.bini59.dev",
      AUTH_APP_ORIGIN: "https://app.bini59.dev",
      AUTH_CLIENT_ID: "miniapp",
      AUTH_APP_SECRET: "test-secret",
      AUTH_OWNER_USER_IDS: "owner-1",
    });

    const srv = await startServer({
      dataDir: dataDirCustom,
      appsDir: customAppsDir,
      ga4MeasurementId: "G-06XB9470HC",
      auth,
      authFetch: async () =>
        new Response(
          JSON.stringify({ userId: "owner-1", name: "Owner", membership: { status: "active" } }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
    });

    try {
      const pubRes = await fetch(`${srv.baseUrl}/apps/pub-off/`);
      const pubHtml = await pubRes.text();
      assert.equal(pubRes.status, 200);
      assert.ok(!pubHtml.includes("G-06XB9470HC"), "expected pub-off to be excluded");

      for (const excluded of ["priv-default", "priv-off"]) {
        const res = await fetch(`${srv.baseUrl}/apps/${excluded}/`, {
          headers: { Cookie: "sid=valid-owner-sid" },
        });
        const html = await res.text();
        assert.equal(res.status, 200);
        assert.ok(!html.includes("G-06XB9470HC"), `expected ${excluded} to be excluded`);
      }

      const includedRes = await fetch(`${srv.baseUrl}/apps/priv-on/`, {
        headers: { Cookie: "sid=valid-owner-sid" },
      });
      const includedHtml = await includedRes.text();
      assert.equal(includedRes.status, 200);
      assert.ok(includedHtml.includes("G-06XB9470HC"));
      assert.ok(includedHtml.includes('"priv-on"'));
    } finally {
      await srv.close();
    }
  });
});

describe("app source analytics integration", () => {
  it("pepero-tree removed legacy G-JVGYB25B25 snippet and delegates track() to window.miniapp.track", () => {
    const html = fs.readFileSync(path.resolve(process.cwd(), "apps/pepero-tree/index.html"), "utf8");
    assert.ok(!html.includes("G-JVGYB25B25"));
    assert.ok(!html.includes("googletagmanager.com"));
    assert.ok(html.includes("window.miniapp?.track"));
    for (const ev of [
      "game_start",
      "game_over",
      "game_retry",
      "score_submit",
      "leaderboard_open",
      "image_save",
      "share",
      "tree_view",
    ]) {
      assert.ok(html.includes(`'${ev}'`), `expected pepero-tree to retain event ${ev}`);
    }
  });

  it("yumemita-call tracks video_play, timestamp_jump, song_check, and tier_filter", () => {
    const js = fs.readFileSync(path.resolve(process.cwd(), "apps/yumemita-call/app.js"), "utf8");
    assert.ok(js.includes("window.miniapp?.track"));
    for (const ev of ["video_play", "timestamp_jump", "song_check", "tier_filter"]) {
      assert.ok(js.includes(`"${ev}"`), `expected yumemita-call to track ${ev}`);
    }
  });
});
