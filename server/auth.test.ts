import assert from "node:assert/strict";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import {
  AUTH_USER_AGENT,
  AuthVerifier,
  buildLoginRedirectUrl,
  extractSidCookies,
  loadAuthConfig,
  MAX_VERIFY_BODY_BYTES,
  parseStrictHttpsOrigin,
  sanitizeLocalPath,
  type AuthConfig,
  type AuthFetch,
} from "./auth.js";
import { createServer, loadConfig } from "./index.js";

const VALID_ENV: NodeJS.ProcessEnv = {
  AUTH_ORIGIN: "https://auth.bini59.dev",
  AUTH_APP_ORIGIN: "https://app.bini59.dev",
  AUTH_CLIENT_ID: "miniapp",
  AUTH_APP_SECRET: "super-secret-value-123",
  AUTH_OWNER_USER_IDS: "owner-1, owner-2 , ,",
};

function createTestAppsDir(options: { includePrivate?: boolean } = {}): {
  appsDir: string;
  cleanup: () => void;
} {
  const appsDir = fs.mkdtempSync(path.join(os.tmpdir(), "miniapp-auth-apps-"));

  const pubDir = path.join(appsDir, "public-app");
  fs.mkdirSync(pubDir);
  fs.writeFileSync(
    path.join(pubDir, "manifest.json"),
    JSON.stringify({
      name: "public-app",
      title: "Public App",
      description: "Open to all",
      icon: "🌐",
      visibility: "public",
    }),
  );
  fs.writeFileSync(
    path.join(pubDir, "index.html"),
    "<!doctype html><html><head><title>Public App</title></head><body>public</body></html>",
  );

  if (options.includePrivate !== false) {
    const privDir = path.join(appsDir, "secret-app");
    fs.mkdirSync(privDir);
    fs.writeFileSync(
      path.join(privDir, "manifest.json"),
      JSON.stringify({
        name: "secret-app",
        title: "Secret App",
        description: "Owner only dashboard",
        icon: "📊",
        visibility: "private",
      }),
    );
    fs.writeFileSync(
      path.join(privDir, "index.html"),
      "<!doctype html><html><head><title>Secret App</title></head><body>secret-content</body></html>",
    );
  }

  return {
    appsDir,
    cleanup: () => fs.rmSync(appsDir, { recursive: true, force: true }),
  };
}

async function startAuthServer(options: {
  appsDir: string;
  auth?: AuthConfig | null;
  authFetch?: AuthFetch;
  authNow?: () => number;
}): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "miniapp-auth-data-"));
  const server = createServer({
    port: 0,
    dataDir,
    appsDir: options.appsDir,
    ...(options.auth !== undefined ? { auth: options.auth } : {}),
    ...(options.authFetch !== undefined ? { authFetch: options.authFetch } : {}),
    ...(options.authNow !== undefined ? { authNow: options.authNow } : {}),
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address() as AddressInfo;

  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: async () => {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
      fs.rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

describe("auth config and helpers", () => {
  it("parseStrictHttpsOrigin accepts strict https origins and rejects invalid inputs", () => {
    assert.equal(parseStrictHttpsOrigin("https://auth.bini59.dev"), "https://auth.bini59.dev");
    assert.equal(
      parseStrictHttpsOrigin("https://app.bini59.dev:8443"),
      "https://app.bini59.dev:8443",
    );

    const invalid = [
      undefined,
      "",
      "http://auth.bini59.dev",
      "https://auth.bini59.dev/",
      "https://auth.bini59.dev/path",
      "https://auth.bini59.dev?a=1",
      "https://auth.bini59.dev#frag",
      "https://user:pass@auth.bini59.dev",
      "https://user@auth.bini59.dev",
      " https://auth.bini59.dev",
      "https://auth.bini59.dev ",
      "https://auth.bini59.dev\n",
      "https://auth.bini59.dev\\foo",
      "not-a-url",
    ];
    for (const candidate of invalid) {
      assert.equal(parseStrictHttpsOrigin(candidate), null, `expected null for ${String(candidate)}`);
    }
  });

  it("loadAuthConfig fails closed when required env vars are missing or malformed", () => {
    const valid = loadAuthConfig(VALID_ENV);
    assert.ok(valid);
    assert.equal(valid.authOrigin, "https://auth.bini59.dev");
    assert.equal(valid.appOrigin, "https://app.bini59.dev");
    assert.equal(valid.clientId, "miniapp");
    assert.equal(valid.appSecret, "super-secret-value-123");
    assert.deepEqual([...valid.ownerUserIds], ["owner-1", "owner-2"]);

    assert.equal(loadAuthConfig({}), null);
    assert.equal(loadAuthConfig({ ...VALID_ENV, AUTH_ORIGIN: "http://auth.bini59.dev" }), null);
    assert.equal(loadAuthConfig({ ...VALID_ENV, AUTH_APP_ORIGIN: "https://app.bini59.dev/" }), null);
    assert.equal(loadAuthConfig({ ...VALID_ENV, AUTH_CLIENT_ID: "   " }), null);
    assert.equal(loadAuthConfig({ ...VALID_ENV, AUTH_APP_SECRET: "" }), null);
    assert.equal(loadAuthConfig({ ...VALID_ENV, AUTH_APP_SECRET: "abc\r\n" }), null);
    assert.equal(loadAuthConfig({ ...VALID_ENV, AUTH_APP_SECRET: "abc\ndef" }), null);
    assert.equal(loadAuthConfig({ ...VALID_ENV, AUTH_OWNER_USER_IDS: " , , " }), null);
    assert.equal(loadConfig({ ...VALID_ENV, AUTH_DISABLED: "1" }).auth?.clientId, "miniapp");
  });

  it("extractSidCookies parses multiple sid values past malformed cookies, deduplicates, and caps at 3", () => {
    const header =
      'broken_no_eq; bad="unclosed; sid=bad!val; sid=first_1; foo=a=b; sid=second-2; sid=first_1; sid=third_3; sid=fourth_4';
    assert.deepEqual(extractSidCookies(header), ["first_1", "second-2", "third_3"]);
    assert.deepEqual(extractSidCookies(undefined), []);
    assert.deepEqual(extractSidCookies(["sid=arr_1", "other=x; sid=arr_2"]), ["arr_1", "arr_2"]);
  });

  it("sanitizeLocalPath and buildLoginRedirectUrl prevent open redirects", () => {
    const config = loadAuthConfig(VALID_ENV)!;
    assert.equal(sanitizeLocalPath("/apps/secret-app/?x=1"), "/apps/secret-app/?x=1");
    assert.equal(sanitizeLocalPath("//evil.com"), "/");
    assert.equal(sanitizeLocalPath("/\\evil.com"), "/");
    assert.equal(sanitizeLocalPath("https://evil.com/apps"), "/");
    assert.equal(sanitizeLocalPath("/apps\r\nLocation: evil"), "/");

    assert.equal(
      buildLoginRedirectUrl(config, "/apps/secret-app/dashboard?tab=2"),
      "https://auth.bini59.dev/login?client_id=miniapp&return_to=https%3A%2F%2Fapp.bini59.dev%2Fapps%2Fsecret-app%2Fdashboard%3Ftab%3D2",
    );
    assert.equal(
      buildLoginRedirectUrl(config, "//evil.com"),
      "https://auth.bini59.dev/login?client_id=miniapp&return_to=https%3A%2F%2Fapp.bini59.dev%2F",
    );
  });
});

describe("private app & API 321 SSO protection", () => {
  const cleanups: Array<() => void> = [];

  after(() => {
    for (const fn of cleanups) {
      fn();
    }
  });

  it("1) fails closed with 503 for private apps when auth is unconfigured/invalid, while public routes stay 200", async () => {
    const { appsDir, cleanup } = createTestAppsDir();
    cleanups.push(cleanup);

    const srv = await startAuthServer({ appsDir, auth: null });
    try {
      const healthRes = await fetch(`${srv.baseUrl}/healthz`);
      assert.equal(healthRes.status, 200);

      const rootRes = await fetch(`${srv.baseUrl}/`, { redirect: "manual" });
      assert.equal(rootRes.status, 302);
      assert.equal(rootRes.headers.get("location"), "/apps");

      const apiAppsRes = await fetch(`${srv.baseUrl}/api/apps`);
      assert.equal(apiAppsRes.status, 200);

      const pubPageRes = await fetch(`${srv.baseUrl}/apps/public-app/`);
      assert.equal(pubPageRes.status, 200);

      const pubKvRes = await fetch(`${srv.baseUrl}/api/apps/public-app/kv`);
      assert.equal(pubKvRes.status, 200);

      for (const pathItem of ["/apps/secret-app", "/apps/secret-app/", "/apps/secret-app/sub"]) {
        const res = await fetch(`${srv.baseUrl}${pathItem}`, { redirect: "manual" });
        assert.equal(res.status, 503);
        assert.equal(res.headers.get("cache-control"), "no-store");
        const html = await res.text();
        assert.ok(html.includes("auth_not_configured"));
        assert.ok(!html.includes("secret-content"));
      }

      for (const apiPath of ["/api/apps/secret-app", "/api/apps/secret-app/kv", "/api/apps/secret-app/kv/k1"]) {
        const res = await fetch(`${srv.baseUrl}${apiPath}`);
        assert.equal(res.status, 503);
        assert.equal(res.headers.get("cache-control"), "no-store");
        assert.deepEqual(await res.json(), { error: "auth_not_configured" });
      }
    } finally {
      await srv.close();
    }
  });

  it("2) redirects unauthenticated/expired page requests to 321 login (ignoring Host headers) and returns 401 JSON for APIs", async () => {
    const { appsDir, cleanup } = createTestAppsDir();
    cleanups.push(cleanup);
    const auth = loadAuthConfig(VALID_ENV)!;

    let calls = 0;
    const srv = await startAuthServer({
      appsDir,
      auth,
      authFetch: async () => {
        calls++;
        return new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 });
      },
    });

    try {
      // No cookie -> 0 upstream verify calls, direct 302 to /login
      const noCookieSlash = await fetch(`${srv.baseUrl}/apps/secret-app?foo=bar`, {
        redirect: "manual",
        headers: {
          Host: "evil.example",
          "X-Forwarded-Host": "evil.example",
          "X-Forwarded-Proto": "http",
        },
      });
      assert.equal(noCookieSlash.status, 302);
      assert.equal(noCookieSlash.headers.get("cache-control"), "no-store");
      assert.equal(
        noCookieSlash.headers.get("location"),
        "https://auth.bini59.dev/login?client_id=miniapp&return_to=https%3A%2F%2Fapp.bini59.dev%2Fapps%2Fsecret-app%2F%3Ffoo%3Dbar",
      );
      assert.equal(calls, 0);

      // Expired sid -> /verify returns 401 -> 302 login with full subpath + query
      const expiredPage = await fetch(`${srv.baseUrl}/apps/secret-app/dashboard?tab=2`, {
        redirect: "manual",
        headers: { Cookie: "sid=expired_sid_1" },
      });
      assert.equal(expiredPage.status, 302);
      assert.equal(expiredPage.headers.get("cache-control"), "no-store");
      assert.equal(
        expiredPage.headers.get("location"),
        "https://auth.bini59.dev/login?client_id=miniapp&return_to=https%3A%2F%2Fapp.bini59.dev%2Fapps%2Fsecret-app%2Fdashboard%3Ftab%3D2",
      );
      assert.equal(calls, 1);

      // API requests (GET, PUT, DELETE) -> 401 JSON
      for (const method of ["GET", "PUT", "DELETE"]) {
        const apiRes = await fetch(`${srv.baseUrl}/api/apps/secret-app/kv/key1`, {
          method,
          ...(method === "PUT"
            ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify({ value: 1 }) }
            : {}),
        });
        assert.equal(apiRes.status, 401);
        assert.equal(apiRes.headers.get("cache-control"), "no-store");
        assert.deepEqual(await apiRes.json(), { error: "login_required" });
      }
    } finally {
      await srv.close();
    }
  });

  it("3) tries multiple sid cookies past malformed sibling cookies and succeeds when second sid is valid", async () => {
    const { appsDir, cleanup } = createTestAppsDir();
    cleanups.push(cleanup);
    const auth = loadAuthConfig(VALID_ENV)!;

    const seenCookies: string[] = [];
    const srv = await startAuthServer({
      appsDir,
      auth,
      authFetch: async (_url, init) => {
        await new Promise((r) => setTimeout(r, 10));
        const headers = new Headers(init.headers);
        const cookie = headers.get("cookie") ?? "";
        seenCookies.push(cookie);
        if (cookie === "sid=valid_sid_2") {
          return new Response(
            JSON.stringify({
              userId: "owner-2",
              name: "Owner Two",
              membership: { status: "active" },
            }),
            { status: 200 },
          );
        }
        return new Response(null, { status: 401 });
      },
    });

    try {
      const mixedCookieHeader =
        'broken; bad="unclosed; sid=invalid!chars; sid=stale_1; foo=1=2; sid=valid_sid_2; sid=extra_3; sid=extra_4';

      const pageRes = await fetch(`${srv.baseUrl}/apps/secret-app/`, {
        headers: { Cookie: mixedCookieHeader },
      });
      assert.equal(pageRes.status, 200);
      assert.equal(pageRes.headers.get("cache-control"), "private, no-store");
      assert.ok((await pageRes.text()).includes("secret-content"));
      assert.deepEqual(seenCookies, ["sid=stale_1", "sid=valid_sid_2"]);

      // Also test PUT/GET KV with async authFetch to verify body streaming survives async auth
      const putRes = await fetch(`${srv.baseUrl}/api/apps/secret-app/kv/note`, {
        method: "PUT",
        headers: {
          Cookie: "sid=valid_sid_2",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ value: { hello: "private-kv" } }),
      });
      assert.equal(putRes.status, 200);
      assert.equal(putRes.headers.get("cache-control"), "no-store");

      const getRes = await fetch(`${srv.baseUrl}/api/apps/secret-app/kv/note`, {
        headers: { Cookie: "sid=valid_sid_2" },
      });
      assert.equal(getRes.status, 200);
      const kvBody = (await getRes.json()) as { value: { hello: string } };
      assert.deepEqual(kvBody.value, { hello: "private-kv" });
    } finally {
      await srv.close();
    }
  });

  it("4) returns 403 HTML without redirect loop and 403 JSON for unauthorized user, missing/inactive membership, or upstream 403", async () => {
    const { appsDir, cleanup } = createTestAppsDir();
    cleanups.push(cleanup);
    const auth = loadAuthConfig(VALID_ENV)!;

    let scenario = 0;
    const responses = [
      // 0: non-owner userId
      () => new Response(JSON.stringify({ userId: "stranger", membership: { status: "active" } }), { status: 200 }),
      // 1: membership: null
      () => new Response(JSON.stringify({ userId: "owner-1", membership: null }), { status: 200 }),
      // 2: membership.status !== "active"
      () => new Response(JSON.stringify({ userId: "owner-1", membership: { status: "pending" } }), { status: 200 }),
      // 3: upstream 403
      () => new Response(JSON.stringify({ error: "suspended" }), { status: 403 }),
    ];

    const srv = await startAuthServer({
      appsDir,
      auth,
      authFetch: async () => responses[scenario]!(),
    });

    try {
      for (let i = 0; i < responses.length; i++) {
        scenario = i;
        const pageRes = await fetch(`${srv.baseUrl}/apps/secret-app/`, {
          redirect: "manual",
          headers: { Cookie: `sid=user_sid_${i}` },
        });
        assert.equal(pageRes.status, 403);
        assert.equal(pageRes.headers.get("location"), null);
        assert.equal(pageRes.headers.get("cache-control"), "no-store");
        const html = await pageRes.text();
        assert.ok(html.includes("접근 권한이 없습니다"));
        assert.ok(html.includes('href="/apps"'));
        assert.ok(!html.includes("super-secret-value-123"));
        assert.ok(!html.includes(`user_sid_${i}`));

        const apiRes = await fetch(`${srv.baseUrl}/api/apps/secret-app/kv`, {
          headers: { Cookie: `sid=user_sid_${i}` },
        });
        assert.equal(apiRes.status, 403);
        assert.equal(apiRes.headers.get("cache-control"), "no-store");
        assert.deepEqual(await apiRes.json(), { error: "access_denied" });
      }
    } finally {
      await srv.close();
    }
  });

  it("5) returns 503 fail closed on /verify 500, 302 redirect, invalid JSON, oversized body, or network failure", async () => {
    const { appsDir, cleanup } = createTestAppsDir();
    cleanups.push(cleanup);
    const auth = loadAuthConfig(VALID_ENV)!;

    let mode: "500" | "302" | "bad-json" | "oversized" | "network" = "500";
    const srv = await startAuthServer({
      appsDir,
      auth,
      authFetch: async () => {
        if (mode === "500") return new Response("err", { status: 500 });
        if (mode === "302") return new Response(null, { status: 302, headers: { Location: "https://auth.bini59.dev/login" } });
        if (mode === "bad-json") return new Response("{not-json", { status: 200 });
        if (mode === "oversized") {
          return new Response("x".repeat(MAX_VERIFY_BODY_BYTES + 100), { status: 200 });
        }
        throw new Error("ECONNREFUSED");
      },
    });

    try {
      for (const nextMode of ["500", "302", "bad-json", "oversized", "network"] as const) {
        mode = nextMode;
        const pageRes = await fetch(`${srv.baseUrl}/apps/secret-app/`, {
          headers: { Cookie: "sid=any_sid" },
        });
        assert.equal(pageRes.status, 503, `expected 503 page for ${nextMode}`);
        assert.equal(pageRes.headers.get("cache-control"), "no-store");
        const html = await pageRes.text();
        assert.ok(html.includes("auth_unavailable"));

        const apiRes = await fetch(`${srv.baseUrl}/api/apps/secret-app/kv`, {
          headers: { Cookie: "sid=any_sid" },
        });
        assert.equal(apiRes.status, 503, `expected 503 api for ${nextMode}`);
        assert.equal(apiRes.headers.get("cache-control"), "no-store");
        assert.deepEqual(await apiRes.json(), { error: "auth_unavailable" });
      }
    } finally {
      await srv.close();
    }
  });

  it("6 & 7) caches 200 results for 60s by sid SHA-256, never caches 401/503, and sends required /verify headers", async () => {
    const { appsDir, cleanup } = createTestAppsDir();
    cleanups.push(cleanup);
    const auth = loadAuthConfig(VALID_ENV)!;

    let nowMs = 1_000_000;
    let upstreamStatus = 401;
    const calls: Array<{ url: string; init: RequestInit }> = [];

    const srv = await startAuthServer({
      appsDir,
      auth,
      authNow: () => nowMs,
      authFetch: async (url, init) => {
        calls.push({ url, init });
        if (upstreamStatus === 200) {
          return new Response(
            JSON.stringify({ userId: "owner-1", membership: { status: "active" } }),
            { status: 200 },
          );
        }
        return new Response(null, { status: upstreamStatus });
      },
    });

    try {
      // 401 is NOT cached -> once session becomes valid, next request succeeds immediately
      const res401 = await fetch(`${srv.baseUrl}/api/apps/secret-app/kv`, {
        headers: { Cookie: "sid=fresh_sid" },
      });
      assert.equal(res401.status, 401);
      assert.equal(calls.length, 1);

      // 503 is NOT cached either
      upstreamStatus = 500;
      const res503 = await fetch(`${srv.baseUrl}/api/apps/secret-app/kv`, {
        headers: { Cookie: "sid=fresh_sid" },
      });
      assert.equal(res503.status, 503);
      assert.equal(calls.length, 2);

      // Now /verify returns 200 -> succeeds and caches for 60s
      upstreamStatus = 200;
      const res200First = await fetch(`${srv.baseUrl}/api/apps/secret-app/kv`, {
        headers: { Cookie: "sid=fresh_sid" },
      });
      assert.equal(res200First.status, 200);
      assert.equal(calls.length, 3);

      // Verify outgoing /verify request headers and options
      const sent = calls[2]!;
      assert.equal(sent.url, "https://auth.bini59.dev/verify?client_id=miniapp");
      assert.equal(sent.init.method, "GET");
      assert.equal(sent.init.redirect, "manual");
      const sentHeaders = new Headers(sent.init.headers);
      assert.equal(sentHeaders.get("user-agent"), AUTH_USER_AGENT);
      assert.equal(sentHeaders.get("x-app-secret"), "super-secret-value-123");
      assert.equal(sentHeaders.get("accept"), "application/json");
      assert.equal(sentHeaders.get("cookie"), "sid=fresh_sid");

      // Within 60s TTL -> cache hit, no additional /verify call
      nowMs += 59_999;
      const res200Cached = await fetch(`${srv.baseUrl}/apps/secret-app/`, {
        headers: { Cookie: "sid=fresh_sid" },
      });
      assert.equal(res200Cached.status, 200);
      assert.equal(calls.length, 3);

      // Past 60s TTL -> re-verifies upstream
      nowMs += 2;
      const res200Expired = await fetch(`${srv.baseUrl}/api/apps/secret-app/kv`, {
        headers: { Cookie: "sid=fresh_sid" },
      });
      assert.equal(res200Expired.status, 200);
      assert.equal(calls.length, 4);
    } finally {
      await srv.close();
    }
  });

  it("evicts oldest cache entries past maxCacheEntries (256)", async () => {
    const config = loadAuthConfig(VALID_ENV)!;
    let verifyCount = 0;
    const verifier = new AuthVerifier({
      config,
      maxCacheEntries: 2,
      fetchImpl: async () => {
        verifyCount++;
        return new Response(
          JSON.stringify({ userId: "owner-1", membership: { status: "active" } }),
          { status: 200 },
        );
      },
    });

    await verifier.verifyCookieHeader("sid=s1");
    await verifier.verifyCookieHeader("sid=s2");
    await verifier.verifyCookieHeader("sid=s1"); // touch s1 so s2 is LRU
    await verifier.verifyCookieHeader("sid=s3"); // evicts s2
    assert.equal(verifyCount, 3);

    await verifier.verifyCookieHeader("sid=s1"); // still cached
    assert.equal(verifyCount, 3);

    await verifier.verifyCookieHeader("sid=s2"); // evicted, re-fetches
    assert.equal(verifyCount, 4);
  });

  it("8) hides private apps on /apps hub when unauthenticated, shows them to the owner, and skips auth when there is nothing user-specific", async () => {
    const withPriv = createTestAppsDir({ includePrivate: true });
    const pubOnly = createTestAppsDir({ includePrivate: false });
    cleanups.push(withPriv.cleanup, pubOnly.cleanup);
    const auth = loadAuthConfig(VALID_ENV)!;

    let privVerifyCalls = 0;
    const srvWithPriv = await startAuthServer({
      appsDir: withPriv.appsDir,
      auth,
      authFetch: async (_url, init) => {
        privVerifyCalls++;
        const cookie = new Headers(init.headers).get("cookie");
        if (cookie === "sid=owner_sid") {
          return new Response(
            JSON.stringify({
              userId: "owner-1",
              name: "Owner <One>",
              avatarUrl: "https://cdn.example.com/a.png?x=1&y=2",
              membership: { status: "active" },
            }),
            { status: 200 },
          );
        }
        return new Response(null, { status: 401 });
      },
    });

    let pubOnlyVerifyCalls = 0;
    const srvPubOnly = await startAuthServer({
      appsDir: pubOnly.appsDir,
      auth,
      authFetch: async (_url, init) => {
        pubOnlyVerifyCalls++;
        const cookie = new Headers(init.headers).get("cookie");
        if (cookie === "sid=admin_sid") {
          return new Response(
            JSON.stringify({ userId: "admin-1", email: "admin@example.com", membership: { status: "active", role: "admin" } }),
            { status: 200 },
          );
        }
        return new Response(null, { status: 500 });
      },
    });

    try {
      // Unauthenticated on hub with private app -> 200, private app hidden, private, no-store
      const hubLocked = await fetch(`${srvWithPriv.baseUrl}/apps`);
      assert.equal(hubLocked.status, 200);
      assert.equal(hubLocked.headers.get("cache-control"), "private, no-store");
      const lockedHtml = await hubLocked.text();
      assert.ok(!lockedHtml.includes('href="/apps/secret-app/"'));
      assert.ok(!lockedHtml.includes("data-locked"));
      assert.ok(lockedHtml.includes('data-hub-account="login"'));
      assert.ok(lockedHtml.includes(`${VALID_ENV.AUTH_ORIGIN}/login?client_id=`));
      assert.ok(lockedHtml.includes(encodeURIComponent(`${VALID_ENV.AUTH_APP_ORIGIN}/apps`)));
      assert.equal(privVerifyCalls, 0);

      // Authenticated owner on hub -> unlocked private card
      const hubUnlocked = await fetch(`${srvWithPriv.baseUrl}/apps`, {
        headers: { Cookie: "sid=owner_sid" },
      });
      assert.equal(hubUnlocked.status, 200);
      assert.equal(hubUnlocked.headers.get("cache-control"), "private, no-store");
      const unlockedHtml = await hubUnlocked.text();
      assert.ok(!unlockedHtml.includes("로그인 필요"));
      assert.ok(!unlockedHtml.includes('data-locked="true"'));
      assert.ok(unlockedHtml.includes('data-app-name="secret-app" data-locked="false"'));
      // 헤더: 아바타(이스케이프) + 로그인 링크 없음, admin role 아님 -> /admin 링크 없음
      assert.ok(unlockedHtml.includes('data-hub-account="user"'));
      assert.ok(unlockedHtml.includes('title="Owner &lt;One&gt;"'));
      assert.ok(unlockedHtml.includes('src="https://cdn.example.com/a.png?x=1&amp;y=2"'));
      assert.ok(!unlockedHtml.includes('data-hub-account="login"'));
      assert.ok(!unlockedHtml.includes('href="/admin"'));
      assert.equal(privVerifyCalls, 1);

      // Hub without any private apps and without a session makes zero auth calls
      const hubPubAnon = await fetch(`${srvPubOnly.baseUrl}/apps`);
      assert.equal(hubPubAnon.status, 200);
      assert.equal(hubPubAnon.headers.get("cache-control"), null);
      assert.equal(hubPubAnon.headers.get("vary"), "Cookie");
      assert.ok((await hubPubAnon.text()).includes('data-hub-account="login"'));
      assert.equal(pubOnlyVerifyCalls, 0);

      // With a session cookie the header is personalized (admin -> /admin link), so no-store
      const hubPubAdmin = await fetch(`${srvPubOnly.baseUrl}/apps`, {
        headers: { Cookie: "sid=admin_sid" },
      });
      assert.equal(hubPubAdmin.status, 200);
      assert.equal(hubPubAdmin.headers.get("cache-control"), "private, no-store");
      const adminHubHtml = await hubPubAdmin.text();
      assert.ok(adminHubHtml.includes('href="/admin"'));
      assert.ok(adminHubHtml.includes('title="admin@example.com"'));
      assert.equal(pubOnlyVerifyCalls, 1);

      // Auth upstream failure degrades to the anonymous header (still 200)
      const hubPubBroken = await fetch(`${srvPubOnly.baseUrl}/apps`, {
        headers: { Cookie: "sid=some_sid" },
      });
      assert.equal(hubPubBroken.status, 200);
      assert.equal(hubPubBroken.headers.get("cache-control"), "private, no-store");
      assert.ok((await hubPubBroken.text()).includes('data-hub-account="login"'));
      assert.equal(pubOnlyVerifyCalls, 2);
    } finally {
      await srvWithPriv.close();
      await srvPubOnly.close();
    }
  });

  it("fails closed with 503 when /verify request times out", async () => {
    const config = loadAuthConfig(VALID_ENV)!;
    const verifier = new AuthVerifier({
      config,
      timeoutMs: 30,
      fetchImpl: (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          const signal = init.signal;
          if (!signal) {
            reject(new Error("missing signal"));
            return;
          }
          if (signal.aborted) {
            reject(new Error("Aborted"));
            return;
          }
          signal.addEventListener("abort", () => {
            reject(new Error("Aborted"));
          });
        }),
    });

    const result = await verifier.verifyCookieHeader("sid=slow_sid");
    assert.deepEqual(result, {
      ok: false,
      status: 503,
      error: "auth_unavailable",
    });
  });

  it("protects /api/apps/n2c-ads/* behind 321 SSO gate when n2c-ads manifest is private", async () => {
    const appsDir = fs.mkdtempSync(path.join(os.tmpdir(), "miniapp-auth-n2c-"));
    cleanups.push(() => fs.rmSync(appsDir, { recursive: true, force: true }));

    const n2cDir = path.join(appsDir, "n2c-ads");
    fs.mkdirSync(n2cDir);
    fs.writeFileSync(
      path.join(n2cDir, "manifest.json"),
      JSON.stringify({
        name: "n2c-ads",
        title: "n2c-ads",
        description: "Private n2c ads dashboard",
        icon: "📊",
        visibility: "private",
      }),
    );
    fs.writeFileSync(
      path.join(n2cDir, "index.html"),
      "<!doctype html><html><head><title>n2c-ads</title></head><body>n2c</body></html>",
    );

    const auth = loadAuthConfig(VALID_ENV)!;
    const srv = await startAuthServer({
      appsDir,
      auth,
      authFetch: async (_url, init) => {
        const cookie = new Headers(init.headers).get("cookie");
        if (cookie === "sid=owner_sid") {
          return new Response(
            JSON.stringify({ userId: "owner-1", membership: { status: "active" } }),
            { status: 200 },
          );
        }
        return new Response(null, { status: 401 });
      },
    });

    try {
      const summaryUnauth = await fetch(`${srv.baseUrl}/api/apps/n2c-ads/summary`);
      assert.equal(summaryUnauth.status, 401);
      assert.equal(summaryUnauth.headers.get("cache-control"), "no-store");
      assert.deepEqual(await summaryUnauth.json(), { error: "login_required" });

      const refreshUnauth = await fetch(`${srv.baseUrl}/api/apps/n2c-ads/refresh`, {
        method: "POST",
      });
      assert.equal(refreshUnauth.status, 401);
      assert.equal(refreshUnauth.headers.get("cache-control"), "no-store");
      assert.deepEqual(await refreshUnauth.json(), { error: "login_required" });

      const summaryAuth = await fetch(`${srv.baseUrl}/api/apps/n2c-ads/summary`, {
        headers: { Cookie: "sid=owner_sid" },
      });
      assert.equal(summaryAuth.status, 200);
      const summaryBody = (await summaryAuth.json()) as Record<string, unknown>;
      assert.ok(summaryBody && typeof summaryBody === "object");
    } finally {
      await srv.close();
    }
  });
});
