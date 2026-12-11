import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import {
  buildAdsTxt,
  injectAdsenseMeta,
  normalizeHost,
  parseAdsensePublisherId,
  parseRootRedirectHosts,
  shouldInjectAdsense,
} from "./adsense.js";
import { loadAuthConfig } from "./auth.js";
import { AppAccessStore } from "./access.js";
import { createServer, loadConfig, type ServerConfig } from "./index.js";

const PUB_ID = "pub-9834637008761353";
const META = `<meta name="google-adsense-account" content="ca-${PUB_ID}">`;
const ADS_TXT_LINE = `google.com, ${PUB_ID}, DIRECT, f08c47fec0942fa0\n`;

interface RawResponse {
  statusCode: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

function request(
  port: number,
  rawPath: string,
  options: { host?: string; method?: string; headers?: Record<string, string> } = {},
): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        method: options.method ?? "GET",
        path: rawPath,
        headers: {
          ...(options.host !== undefined ? { Host: options.host } : {}),
          ...options.headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          resolve({
            statusCode: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.on("error", reject);
    req.end();
  });
}

async function startServer(
  config: Omit<ServerConfig, "port">,
): Promise<{ port: number; close: () => Promise<void> }> {
  const server = createServer({ port: 0, ...config });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as AddressInfo).port;
  return {
    port,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

describe("adsense helpers & config", () => {
  it("parseAdsensePublisherId accepts pub-<10-20 digits> and warns on invalid values", () => {
    const warnings: string[] = [];
    const warn = (m: string) => warnings.push(m);
    assert.equal(parseAdsensePublisherId(undefined, warn), undefined);
    assert.equal(parseAdsensePublisherId("   ", warn), undefined);
    assert.equal(warnings.length, 0);
    assert.equal(parseAdsensePublisherId(` ${PUB_ID} `, warn), PUB_ID);
    for (const bad of ["ca-pub-9834637008761353", "pub-123", "pub-123456789012345678901", "9834637008761353", "pub-98346370087613x3"]) {
      assert.equal(parseAdsensePublisherId(bad, warn), undefined, bad);
    }
    assert.equal(warnings.length, 5);
    assert.match(warnings[0]!, /ADSENSE_PUBLISHER_ID/);
  });

  it("loadConfig reads ADSENSE_PUBLISHER_ID and ROOT_REDIRECT_HOSTS", () => {
    assert.deepEqual(loadConfig({}), { port: 3000, dataDir: "/data" });
    const config = loadConfig({
      ADSENSE_PUBLISHER_ID: PUB_ID,
      ROOT_REDIRECT_HOSTS: " Example.com , www.example.com:443,, ",
    });
    assert.equal(config.adsensePublisherId, PUB_ID);
    assert.deepEqual(config.rootRedirectHosts, ["example.com", "www.example.com"]);

    const originalWarn = console.warn;
    console.warn = () => {};
    try {
      assert.equal(loadConfig({ ADSENSE_PUBLISHER_ID: "bogus" }).adsensePublisherId, undefined);
    } finally {
      console.warn = originalWarn;
    }
  });

  it("parseRootRedirectHosts falls back to default (undefined) when unset or blank", () => {
    assert.equal(parseRootRedirectHosts(undefined), undefined);
    assert.equal(parseRootRedirectHosts(" "), undefined);
    assert.equal(parseRootRedirectHosts(" , "), undefined);
  });

  it("normalizeHost lowercases and strips port / trailing dot", () => {
    assert.equal(normalizeHost("BINI59.dev:443"), "bini59.dev");
    assert.equal(normalizeHost("bini59.dev."), "bini59.dev");
    assert.equal(normalizeHost("[::1]:3000"), "[::1]");
    assert.equal(normalizeHost(""), undefined);
    assert.equal(normalizeHost(undefined), undefined);
  });

  it("buildAdsTxt / injectAdsenseMeta / shouldInjectAdsense", () => {
    assert.equal(buildAdsTxt(PUB_ID), ADS_TXT_LINE);
    assert.equal(
      injectAdsenseMeta('<html><HEAD lang="ko"><title>x</title></HEAD></html>', PUB_ID),
      `<html><HEAD lang="ko">\n${META}<title>x</title></HEAD></html>`,
    );
    assert.equal(injectAdsenseMeta("<html><head></head></html>", undefined), "<html><head></head></html>");
    assert.equal(injectAdsenseMeta("<p>no head</p>", PUB_ID), "<p>no head</p>");
    assert.equal(shouldInjectAdsense({ visibility: "public" }), true);
    assert.equal(shouldInjectAdsense({ visibility: "public", analytics: false }), false);
    assert.equal(shouldInjectAdsense({ visibility: "private" }), false);
    assert.equal(shouldInjectAdsense({ visibility: "private", analytics: true }), false);
  });
});

describe("adsense HTTP: /ads.txt, root redirect, meta", () => {
  const dataDirOn = fs.mkdtempSync(path.join(os.tmpdir(), "miniapp-ads-on-"));
  const dataDirOff = fs.mkdtempSync(path.join(os.tmpdir(), "miniapp-ads-off-"));
  const customAppsDir = fs.mkdtempSync(path.join(os.tmpdir(), "miniapp-ads-apps-"));
  const dataDirCustom = fs.mkdtempSync(path.join(os.tmpdir(), "miniapp-ads-custom-"));
  let on: { port: number; close: () => Promise<void> };
  let off: { port: number; close: () => Promise<void> };

  before(async () => {
    on = await startServer({ dataDir: dataDirOn, adsensePublisherId: PUB_ID });
    off = await startServer({ dataDir: dataDirOff });
  });

  after(async () => {
    await on.close();
    await off.close();
    for (const dir of [dataDirOn, dataDirOff, customAppsDir, dataDirCustom]) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("serves /ads.txt on any host when configured (GET and HEAD)", async () => {
    for (const host of ["bini59.dev", "app.bini59.dev", "www.bini59.dev:443", undefined]) {
      const res = await request(on.port, "/ads.txt", { host });
      assert.equal(res.statusCode, 200, String(host));
      assert.equal(res.headers["content-type"], "text/plain; charset=utf-8");
      assert.equal(res.headers["cache-control"], "public, max-age=3600");
      assert.equal(res.body, ADS_TXT_LINE);
    }
    const head = await request(on.port, "/ads.txt", { host: "bini59.dev", method: "HEAD" });
    assert.equal(head.statusCode, 200);
    assert.equal(Number(head.headers["content-length"]), Buffer.byteLength(ADS_TXT_LINE));
    assert.equal(head.body, "");
  });

  it("returns 404 for /ads.txt when ADSENSE_PUBLISHER_ID is not configured (root host too)", async () => {
    for (const host of ["bini59.dev", "app.bini59.dev"]) {
      const res = await request(off.port, "/ads.txt", { host });
      assert.equal(res.statusCode, 404);
    }
  });

  it("301-redirects root-domain hosts to app.bini59.dev preserving path and query", async () => {
    const cases: Array<[string, string, string]> = [
      ["bini59.dev", "/", "https://app.bini59.dev/apps"],
      ["bini59.dev", "/?utm=x", "https://app.bini59.dev/apps?utm=x"],
      ["BINI59.DEV:443", "/apps", "https://app.bini59.dev/apps"],
      ["www.bini59.dev", "/apps/hello/?a=1&b=two", "https://app.bini59.dev/apps/hello/?a=1&b=two"],
      ["bini59.dev", "/api/apps", "https://app.bini59.dev/api/apps"],
      ["bini59.dev", "/robots.txt", "https://app.bini59.dev/robots.txt"],
    ];
    for (const srv of [on, off]) {
      for (const [host, reqPath, location] of cases) {
        const res = await request(srv.port, reqPath, { host });
        assert.equal(res.statusCode, 301, `${host}${reqPath}`);
        assert.equal(res.headers.location, location, `${host}${reqPath}`);
      }
    }
    const post = await request(on.port, "/api/apps/hello/kv/x", { host: "bini59.dev", method: "PUT" });
    assert.equal(post.statusCode, 301);
    assert.equal(post.headers.location, "https://app.bini59.dev/api/apps/hello/kv/x");
  });

  it("keeps /healthz and /ads.txt on root-domain hosts", async () => {
    const health = await request(on.port, "/healthz", { host: "bini59.dev" });
    assert.equal(health.statusCode, 200);
    assert.deepEqual(JSON.parse(health.body), { ok: true });
    const ads = await request(on.port, "/ads.txt", { host: "www.bini59.dev" });
    assert.equal(ads.statusCode, 200);
  });

  it("leaves app.bini59.dev (and other hosts) behavior unchanged", async () => {
    for (const host of ["app.bini59.dev", "localhost:3000", undefined]) {
      const root = await request(on.port, "/", { host });
      assert.equal(root.statusCode, 302);
      assert.equal(root.headers.location, "/apps");
      const hub = await request(on.port, "/apps", { host });
      assert.equal(hub.statusCode, 200);
    }
  });

  it("honors a custom ROOT_REDIRECT_HOSTS list", async () => {
    const srv = await startServer({
      dataDir: dataDirCustom,
      rootRedirectHosts: ["example.com", "app.bini59.dev"],
    });
    try {
      const custom = await request(srv.port, "/x?y=1", { host: "example.com" });
      assert.equal(custom.statusCode, 301);
      assert.equal(custom.headers.location, "https://app.bini59.dev/x?y=1");
      const canonical = await request(srv.port, "/", { host: "app.bini59.dev" });
      assert.equal(canonical.statusCode, 302, "canonical host must never self-redirect");
      const notListed = await request(srv.port, "/", { host: "bini59.dev" });
      assert.equal(notListed.statusCode, 302);
      assert.equal(notListed.headers.location, "/apps");
    } finally {
      await srv.close();
    }
  });

  it("injects the ownership meta into hub and public app HTML only when configured", async () => {
    const hub = await request(on.port, "/apps", { host: "app.bini59.dev" });
    assert.ok(hub.body.includes(META));
    assert.equal(Number(hub.headers["content-length"]), Buffer.byteLength(hub.body));

    const hello = await request(on.port, "/apps/hello/", { host: "app.bini59.dev" });
    assert.equal(hello.statusCode, 200);
    assert.match(hello.body, /<head(?:\s[^>]*)?>\n<meta name="google-adsense-account"/i);
    assert.equal(Number(hello.headers["content-length"]), Buffer.byteLength(hello.body));
    assert.ok(!hello.body.includes("adsbygoogle"), "must not inject ad script");

    const jpeg = `data:image/jpeg;base64,${Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00]).toString("base64")}`;
    const created = await fetch(`http://127.0.0.1:${on.port}/api/apps/pepero-tree/trees`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ score: 7, image: jpeg, og: jpeg }),
    });
    assert.equal(created.status, 200);
    const { id } = (await created.json()) as { id: string };
    const share = await request(on.port, `/apps/pepero-tree/t/${id}`);
    assert.equal(share.statusCode, 200);
    assert.ok(share.body.includes(META), "pepero-tree share page should carry the meta");

    const offHub = await request(off.port, "/apps");
    assert.ok(!offHub.body.includes("google-adsense-account"));
    const offHello = await request(off.port, "/apps/hello/");
    const diskHello = fs.readFileSync(path.resolve(process.cwd(), "apps/hello/index.html"), "utf8");
    assert.equal(offHello.body, diskHello);
  });

  it("skips the meta for analytics:false and private apps", async () => {
    const specs = [
      { name: "pub-on", visibility: "public" },
      { name: "pub-off", visibility: "public", analytics: false },
      { name: "priv-default", visibility: "private" },
      { name: "priv-on", visibility: "private", analytics: true },
    ];
    for (const spec of specs) {
      const dir = path.join(customAppsDir, spec.name);
      fs.mkdirSync(dir);
      fs.writeFileSync(
        path.join(dir, "manifest.json"),
        JSON.stringify({ title: spec.name, description: "t", icon: "🧪", ...spec }),
      );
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
    const customData = fs.mkdtempSync(path.join(os.tmpdir(), "miniapp-ads-custom2-"));
    const srv = await startServer({
      dataDir: customData,
      appsDir: customAppsDir,
      adsensePublisherId: PUB_ID,
      ga4MeasurementId: "G-06XB9470HC",
      auth,
      authFetch: async () =>
        new Response(
          JSON.stringify({ userId: "owner-1", name: "Owner", membership: { status: "active" } }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
    });
    try {
      const expectations: Record<string, boolean> = {
        "pub-on": true,
        "pub-off": false,
        "priv-default": false,
        "priv-on": false,
      };
      for (const [name, expected] of Object.entries(expectations)) {
        const res = await request(srv.port, `/apps/${name}/`, {
          headers: { Cookie: "sid=valid-owner-sid" },
        });
        assert.equal(res.statusCode, 200, name);
        assert.equal(res.body.includes(META), expected, name);
        assert.equal(Number(res.headers["content-length"]), Buffer.byteLength(res.body), name);
      }
      // GA still injected for pub-on alongside the meta
      const pubOn = await request(srv.port, "/apps/pub-on/");
      assert.ok(pubOn.body.includes("G-06XB9470HC"));
    } finally {
      await srv.close();
      fs.rmSync(customData, { recursive: true, force: true });
    }
  });

  it("follows the admin visibility override (app_access) instead of the manifest", async () => {
    const appsDir = fs.mkdtempSync(path.join(os.tmpdir(), "miniapp-ads-override-apps-"));
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "miniapp-ads-override-data-"));
    for (const [name, visibility] of [
      ["to-private", "public"],
      ["to-public", "private"],
    ] as const) {
      const dir = path.join(appsDir, name);
      fs.mkdirSync(dir);
      fs.writeFileSync(
        path.join(dir, "manifest.json"),
        JSON.stringify({ name, title: name, description: "t", icon: "🧪", visibility }),
      );
      fs.writeFileSync(
        path.join(dir, "index.html"),
        `<!doctype html><html><head><title>${name}</title></head><body>ok</body></html>`,
      );
    }
    const store = new AppAccessStore(dataDir);
    store.set("to-private", "private", [], "admin");
    store.set("to-public", "public", [], "admin");
    store.close();

    const srv = await startServer({
      dataDir,
      appsDir,
      adsensePublisherId: PUB_ID,
      auth: loadAuthConfig({
        AUTH_ORIGIN: "https://auth.bini59.dev",
        AUTH_APP_ORIGIN: "https://app.bini59.dev",
        AUTH_CLIENT_ID: "miniapp",
        AUTH_APP_SECRET: "test-secret",
        AUTH_OWNER_USER_IDS: "owner-1",
      }),
      authFetch: async () =>
        new Response(
          JSON.stringify({ userId: "owner-1", name: "Owner", membership: { status: "active" } }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
    });
    try {
      const toPrivate = await request(srv.port, "/apps/to-private/", {
        headers: { Cookie: "sid=valid-owner-sid" },
      });
      assert.equal(toPrivate.statusCode, 200);
      assert.ok(!toPrivate.body.includes(META), "overridden-to-private app must not carry the meta");
      const toPublic = await request(srv.port, "/apps/to-public/");
      assert.equal(toPublic.statusCode, 200);
      assert.ok(toPublic.body.includes(META), "overridden-to-public app should carry the meta");
    } finally {
      await srv.close();
      fs.rmSync(appsDir, { recursive: true, force: true });
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
