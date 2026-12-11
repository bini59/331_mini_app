import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { AuthVerifier, loadAuthConfig, type AuthConfig, type AuthFetch } from "./auth.js";
import { createServer } from "./index.js";

const AUTH_ENV: NodeJS.ProcessEnv = {
  AUTH_ORIGIN: "https://auth.bini59.dev",
  AUTH_APP_ORIGIN: "https://app.bini59.dev",
  AUTH_CLIENT_ID: "miniapp",
  AUTH_APP_SECRET: "super-secret-value-123",
  AUTH_OWNER_USER_IDS: "owner-1",
};

const ADMIN_INDEX_HTML =
  '<!doctype html><html><head><title>Admin</title></head><body><div id="root"></div></body></html>';

type VerifyBody = Record<string, unknown>;

// sid → /verify 응답
const SESSIONS: Record<string, VerifyBody | number> = {
  admin_sid: {
    userId: "admin-user",
    email: "admin@example.com",
    emailVerified: true,
    name: "Admin User",
    avatarUrl: "https://avatars.example.com/admin.png",
    membership: { role: "admin", status: "active", joinedAt: "2026-01-01T00:00:00.000Z" },
  },
  // 로그아웃 테스트 전용 (폐기되면 이후 /verify 가 401)
  logout_admin_sid: {
    userId: "admin-logout",
    email: "logout@example.com",
    emailVerified: true,
    membership: { role: "admin", status: "active", joinedAt: "2026-01-01T00:00:00.000Z" },
  },
  member_sid: {
    userId: "member-user",
    email: "member@example.com",
    membership: { role: "member", status: "active" },
  },
  // 기존 private 앱 owner 지만 admin role 은 아님
  owner_sid: {
    userId: "owner-1",
    email: "owner@example.com",
    membership: { role: "member", status: "active" },
  },
  inactive_admin_sid: {
    userId: "admin-2",
    email: "admin2@example.com",
    membership: { role: "admin", status: "pending" },
  },
  no_membership_sid: { userId: "nobody", email: null, membership: null },
  upstream_403_sid: 403,
  upstream_500_sid: 500,
};

// 321 POST /logout 호출 기록 (sid, csrf 쿠키, x-csrf-token 헤더, URL)
const LOGOUT_CALLS: { url: string; sid: string; csrfCookie: string | null; csrfHeader: string | null; origin: string | null }[] = [];
const REVOKED = new Set<string>();
const LOGOUT_FAIL_SIDS = new Set(["logout_fail_sid"]);

const verifyFetch: AuthFetch = async (url, init) => {
  const headers = new Headers(init.headers);
  const cookie = headers.get("cookie") ?? "";
  if (init.method === "POST" && new URL(url).pathname === "/logout") {
    const jar = Object.fromEntries(cookie.split(/;\s*/).map((part) => part.split("=") as [string, string]));
    const sid = jar.sid ?? "";
    LOGOUT_CALLS.push({
      url,
      sid,
      csrfCookie: jar.csrf ?? null,
      csrfHeader: headers.get("x-csrf-token"),
      origin: headers.get("origin"),
    });
    if (LOGOUT_FAIL_SIDS.has(sid)) return new Response(null, { status: 500 });
    REVOKED.add(sid);
    return new Response(null, { status: 302, headers: { Location: "https://auth.bini59.dev/client" } });
  }
  const sid = cookie.replace(/^sid=/, "");
  if (REVOKED.has(sid)) return new Response(null, { status: 401 });
  const session = SESSIONS[sid];
  if (session === undefined) return new Response(null, { status: 401 });
  if (typeof session === "number") return new Response(null, { status: session });
  return new Response(JSON.stringify(session), { status: 200 });
};

function rawGet(
  baseUrl: string,
  rawPath: string,
  headers: Record<string, string>,
): Promise<{ status: number; cacheControl: string | undefined }> {
  const { hostname, port } = new URL(baseUrl);
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname, port, path: rawPath, method: "GET", headers }, (res) => {
      res.resume();
      resolve({ status: res.statusCode ?? 0, cacheControl: res.headers["cache-control"] });
    });
    req.on("error", reject);
    req.end();
  });
}

function createFixtures(): { appsDir: string; uiDir: string; cleanup: () => void } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "miniapp-admin-"));
  const appsDir = path.join(root, "apps");
  const uiDir = path.join(root, "admin-ui");
  fs.mkdirSync(appsDir);
  fs.mkdirSync(path.join(uiDir, "assets"), { recursive: true });
  fs.writeFileSync(path.join(uiDir, "index.html"), ADMIN_INDEX_HTML);
  fs.writeFileSync(path.join(uiDir, "assets", "app.js"), "console.log('admin');");

  const apps = [
    { name: "public-app", title: "Public App", icon: "🌐", visibility: "public" },
    { name: "secret-app", title: "Secret App", icon: "🔒", visibility: "private" },
    // 예약어 — 레지스트리에서 제외되어야 한다
    { name: "admin", title: "Fake Admin", icon: "💀", visibility: "public" },
  ];
  for (const app of apps) {
    const dir = path.join(appsDir, app.name);
    fs.mkdirSync(dir);
    fs.writeFileSync(
      path.join(dir, "manifest.json"),
      JSON.stringify({ ...app, description: `${app.title} desc` }),
    );
    fs.writeFileSync(path.join(dir, "index.html"), `<html><body>${app.name}</body></html>`);
  }

  return { appsDir, uiDir, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

async function startServer(options: {
  appsDir: string;
  uiDir: string;
  auth: AuthConfig | null;
  ga4MeasurementId?: string;
}): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "miniapp-admin-data-"));
  const server = createServer({
    port: 0,
    dataDir,
    appsDir: options.appsDir,
    adminUiDir: options.uiDir,
    auth: options.auth,
    authFetch: verifyFetch,
    ...(options.ga4MeasurementId ? { ga4MeasurementId: options.ga4MeasurementId } : {}),
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: async () => {
      await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
      fs.rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

describe("AuthVerifier admin policy & identity", () => {
  it("returns email/emailVerified/role for admins and caches identity across policies", async () => {
    let calls = 0;
    const verifier = new AuthVerifier({
      config: loadAuthConfig(AUTH_ENV),
      fetchImpl: async (url, init) => {
        calls++;
        return verifyFetch(url, init);
      },
    });

    const admin = await verifier.verifyCookieHeader("sid=admin_sid", "admin");
    assert.deepEqual(admin, {
      ok: true,
      status: 200,
      userId: "admin-user",
      email: "admin@example.com",
      emailVerified: true,
      role: "admin",
      name: "Admin User",
      avatarUrl: "https://avatars.example.com/admin.png",
      membership: { role: "admin", status: "active", joinedAt: "2026-01-01T00:00:00.000Z" },
    });
    assert.equal(calls, 1);

    // 같은 sid 는 캐시된 신원으로 owner 정책 평가 (admin 이지만 owner 목록에 없음 → 403)
    const asOwner = await verifier.verifyCookieHeader("sid=admin_sid", "owner");
    assert.deepEqual(asOwner, { ok: false, status: 403, error: "access_denied" });
    assert.equal(calls, 1);

    // 기존 owner 정책은 그대로: owner-1 + active 는 통과, admin 정책은 role 이 member 라 403
    const owner = await verifier.verifyCookieHeader("sid=owner_sid");
    assert.equal(owner.ok, true);
    if (owner.ok) {
      assert.equal(owner.userId, "owner-1");
      assert.equal(owner.email, "owner@example.com");
      assert.equal(owner.emailVerified, false);
      assert.equal(owner.role, "member");
    }
    const ownerAsAdmin = await verifier.verifyCookieHeader("sid=owner_sid", "admin");
    assert.equal(ownerAsAdmin.ok, false);
    assert.equal(ownerAsAdmin.status, 403);

    // 어떤 정책도 통과 못 하는 신원(member, 비활성 admin)은 캐시하지 않아 권한 변경이 즉시 반영된다
    const before = calls;
    await verifier.verifyCookieHeader("sid=member_sid", "admin");
    await verifier.verifyCookieHeader("sid=member_sid", "admin");
    await verifier.verifyCookieHeader("sid=inactive_admin_sid", "admin");
    await verifier.verifyCookieHeader("sid=inactive_admin_sid", "admin");
    assert.equal(calls, before + 4);
  });
});

describe("AuthVerifier.logout", () => {
  it("drops an identity re-cached by a /verify that raced with the 321 logout", async () => {
    let verifyCalls = 0;
    let releaseLogout!: () => void;
    const logoutGate = new Promise<void>((resolve) => (releaseLogout = resolve));
    let logoutStarted!: () => void;
    const logoutStartedP = new Promise<void>((resolve) => (logoutStarted = resolve));
    const verifier = new AuthVerifier({
      config: loadAuthConfig(AUTH_ENV),
      fetchImpl: async (url, init) => {
        if (init.method === "POST") {
          logoutStarted();
          await logoutGate;
          return new Response(null, { status: 302 });
        }
        verifyCalls++;
        return verifyFetch(url, init);
      },
    });

    const pending = verifier.logout("sid=admin_sid");
    await logoutStartedP;
    // 321 이 아직 폐기 응답을 주기 전에 다른 요청이 /verify 로 신원을 캐시한다
    assert.equal((await verifier.verifyCookieHeader("sid=admin_sid", "admin")).ok, true);
    assert.equal(verifyCalls, 1);
    releaseLogout();
    assert.deepEqual(await pending, { ok: true });

    // 캐시가 비워졌으므로 다음 요청은 321 에 다시 확인한다
    await verifier.verifyCookieHeader("sid=admin_sid", "admin");
    assert.equal(verifyCalls, 2);
  });
});

describe("/admin and /api/admin/* authorization", () => {
  let fixtures: ReturnType<typeof createFixtures>;
  let srv: Awaited<ReturnType<typeof startServer>>;

  before(async () => {
    fixtures = createFixtures();
    srv = await startServer({
      appsDir: fixtures.appsDir,
      uiDir: fixtures.uiDir,
      auth: loadAuthConfig(AUTH_ENV),
      ga4MeasurementId: "G-TEST123",
    });
  });

  after(async () => {
    await srv.close();
    fixtures.cleanup();
  });

  it("redirects unauthenticated /admin page requests to 321 login and returns 401 for the API", async () => {
    for (const pagePath of ["/admin", "/admin/", "/admin/apps?tab=1"]) {
      const res = await fetch(`${srv.baseUrl}${pagePath}`, { redirect: "manual" });
      assert.equal(res.status, 302, pagePath);
      assert.equal(res.headers.get("cache-control"), "private, no-store");
      assert.equal(
        res.headers.get("location"),
        `https://auth.bini59.dev/login?client_id=miniapp&return_to=${encodeURIComponent(`https://app.bini59.dev${pagePath}`)}`,
      );
    }

    // 만료/무효 세션도 동일
    const expired = await fetch(`${srv.baseUrl}/admin`, {
      redirect: "manual",
      headers: { Cookie: "sid=unknown_sid" },
    });
    assert.equal(expired.status, 302);

    for (const apiPath of ["/api/admin/apps", "/api/admin/me", "/api/admin/unknown"]) {
      const res = await fetch(`${srv.baseUrl}${apiPath}`);
      assert.equal(res.status, 401, apiPath);
      assert.equal(res.headers.get("cache-control"), "private, no-store");
      assert.deepEqual(await res.json(), { error: "login_required" });
    }
  });

  it("returns 403 for logged-in users without an active admin membership (incl. private-app owners)", async () => {
    for (const sid of [
      "member_sid",
      "owner_sid",
      "inactive_admin_sid",
      "no_membership_sid",
      "upstream_403_sid",
    ]) {
      const page = await fetch(`${srv.baseUrl}/admin`, {
        redirect: "manual",
        headers: { Cookie: `sid=${sid}` },
      });
      assert.equal(page.status, 403, sid);
      assert.equal(page.headers.get("location"), null);
      assert.equal(page.headers.get("cache-control"), "private, no-store");
      const html = await page.text();
      assert.ok(html.includes("접근 권한이 없습니다"));
      assert.ok(html.includes("admin 권한"));
      assert.ok(!html.includes("<div id=\"root\">"));

      const api = await fetch(`${srv.baseUrl}/api/admin/apps`, { headers: { Cookie: `sid=${sid}` } });
      assert.equal(api.status, 403, sid);
      assert.equal(api.headers.get("cache-control"), "private, no-store");
      assert.deepEqual(await api.json(), { error: "access_denied" });
    }

    // 인가 실패한 비-admin 요청도 API 는 메서드와 무관하게 401/403 이 먼저 (405 아님)
    const anonPost = await fetch(`${srv.baseUrl}/api/admin/apps`, { method: "POST" });
    assert.equal(anonPost.status, 401);

    // private 앱: AUTH_OWNER_USER_IDS 는 호환 유지, 321 admin 은 우회 허용 (MINIAPP-49)
    const ownerApp = await fetch(`${srv.baseUrl}/apps/secret-app/`, { headers: { Cookie: "sid=owner_sid" } });
    assert.equal(ownerApp.status, 200);
    const adminOnPrivateApp = await fetch(`${srv.baseUrl}/apps/secret-app/`, {
      headers: { Cookie: "sid=admin_sid" },
    });
    assert.equal(adminOnPrivateApp.status, 200);
  });

  it("returns 503 fail-closed when /verify is unavailable", async () => {
    const page = await fetch(`${srv.baseUrl}/admin`, { headers: { Cookie: "sid=upstream_500_sid" } });
    assert.equal(page.status, 503);
    assert.ok((await page.text()).includes("auth_unavailable"));
    const api = await fetch(`${srv.baseUrl}/api/admin/apps`, { headers: { Cookie: "sid=upstream_500_sid" } });
    assert.equal(api.status, 503);
    assert.deepEqual(await api.json(), { error: "auth_unavailable" });
  });

  it("serves the admin SPA (with sub-path fallback) to admins without GA4 and with private, no-store", async () => {
    const headers = { Cookie: "sid=admin_sid" };
    for (const pagePath of ["/admin", "/admin/", "/admin/apps/detail"]) {
      const res = await fetch(`${srv.baseUrl}${pagePath}`, { headers, redirect: "manual" });
      assert.equal(res.status, 200, pagePath);
      assert.equal(res.headers.get("content-type"), "text/html; charset=utf-8");
      assert.equal(res.headers.get("cache-control"), "private, no-store");
      const html = await res.text();
      assert.equal(html, ADMIN_INDEX_HTML);
      assert.ok(!html.includes("googletagmanager"));
      assert.ok(!html.includes("G-TEST123"));
    }

    const asset = await fetch(`${srv.baseUrl}/admin/assets/app.js`, { headers });
    assert.equal(asset.status, 200);
    assert.equal(asset.headers.get("content-type"), "text/javascript; charset=utf-8");
    assert.equal(await asset.text(), "console.log('admin');");

    // fetch()는 ".."를 정규화하므로 raw 경로로 보낸다
    for (const rawPath of ["/admin/../apps/public-app/manifest.json", "/admin/%2e%2e/%2e%2e/package.json"]) {
      const raw = await rawGet(srv.baseUrl, rawPath, headers);
      assert.equal(raw.status, 403, rawPath);
      assert.equal(raw.cacheControl, "private, no-store", rawPath);
    }

    const missingAsset = await fetch(`${srv.baseUrl}/admin/assets/index-OLD.js`, { headers });
    assert.equal(missingAsset.status, 404);
    assert.equal(missingAsset.headers.get("cache-control"), "private, no-store");

    const post = await fetch(`${srv.baseUrl}/admin`, { method: "POST", headers });
    assert.equal(post.status, 405);

    // 다른 HTML 에는 여전히 GA4 가 주입된다 (회귀 방지)
    const hub = await fetch(`${srv.baseUrl}/apps`);
    assert.ok((await hub.text()).includes("G-TEST123"));
  });

  it("GET /api/admin/apps lists registered apps (excluding reserved names) and /api/admin/me returns the identity", async () => {
    const headers = { Cookie: "sid=admin_sid" };
    const res = await fetch(`${srv.baseUrl}/api/admin/apps`, { headers });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("cache-control"), "private, no-store");
    assert.deepEqual(await res.json(), {
      apps: [
        {
          name: "public-app",
          title: "Public App",
          description: "Public App desc",
          icon: "🌐",
          visibility: "public",
          manifestVisibility: "public",
          allowedEmails: [],
          accessOverride: null,
          manifestPath: "apps/public-app/manifest.json",
        },
        {
          name: "secret-app",
          title: "Secret App",
          description: "Secret App desc",
          icon: "🔒",
          visibility: "private",
          manifestVisibility: "private",
          allowedEmails: [],
          accessOverride: null,
          manifestPath: "apps/secret-app/manifest.json",
        },
      ],
    });

    const me = await fetch(`${srv.baseUrl}/api/admin/me`, { headers });
    assert.equal(me.status, 200);
    assert.deepEqual(await me.json(), {
      userId: "admin-user",
      email: "admin@example.com",
      emailVerified: true,
      role: "admin",
      name: "Admin User",
      avatarUrl: "https://avatars.example.com/admin.png",
      membership: { role: "admin", status: "active", joinedAt: "2026-01-01T00:00:00.000Z" },
    });

    // name/avatarUrl/membership 이 없는 신원은 null 로 내려준다
    const owner = await fetch(`${srv.baseUrl}/api/admin/me`, { headers: { Cookie: "sid=logout_admin_sid" } });
    assert.deepEqual(await owner.json(), {
      userId: "admin-logout",
      email: "logout@example.com",
      emailVerified: true,
      role: "admin",
      name: null,
      avatarUrl: null,
      membership: { role: "admin", status: "active", joinedAt: "2026-01-01T00:00:00.000Z" },
    });

    const put = await fetch(`${srv.baseUrl}/api/admin/apps`, { method: "PUT", headers });
    assert.equal(put.status, 405);
    const unknown = await fetch(`${srv.baseUrl}/api/admin/nope`, { headers });
    assert.equal(unknown.status, 404);

    // 예약어 디렉터리는 /apps/admin/ 로도 서빙되지 않는다
    const reserved = await fetch(`${srv.baseUrl}/apps/admin/`, { headers });
    assert.equal(reserved.status, 404);
  });

  it("POST /api/admin/logout revokes the 321 session server-to-server and returns the 321 login URL", async () => {
    // 로그인 상태 확인 + 신원 캐시 적재
    const before = await fetch(`${srv.baseUrl}/api/admin/me`, { headers: { Cookie: "sid=logout_admin_sid" } });
    assert.equal(before.status, 200);

    LOGOUT_CALLS.length = 0;
    const res = await fetch(`${srv.baseUrl}/api/admin/logout`, {
      method: "POST",
      headers: { Cookie: "sid=logout_admin_sid", Origin: "https://app.bini59.dev", "Sec-Fetch-Site": "same-origin" },
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("cache-control"), "private, no-store");
    assert.deepEqual(await res.json(), {
      ok: true,
      redirectTo: `https://auth.bini59.dev/login?client_id=miniapp&return_to=${encodeURIComponent("https://app.bini59.dev/admin/")}`,
    });
    assert.equal(LOGOUT_CALLS.length, 1);
    const call = LOGOUT_CALLS[0]!;
    assert.equal(call.url, "https://auth.bini59.dev/logout?client_id=miniapp");
    assert.equal(call.sid, "logout_admin_sid");
    assert.ok(call.csrfCookie && call.csrfCookie.length >= 16);
    assert.equal(call.csrfHeader, call.csrfCookie);
    assert.equal(call.origin, null);

    // 캐시가 비워져 폐기된 세션은 바로 401
    const after = await fetch(`${srv.baseUrl}/api/admin/me`, { headers: { Cookie: "sid=logout_admin_sid" } });
    assert.equal(after.status, 401);
  });

  it("POST /api/admin/logout rejects other methods, cross-site requests and reports 321 failures", async () => {
    LOGOUT_CALLS.length = 0;
    const get = await fetch(`${srv.baseUrl}/api/admin/logout`, { headers: { Cookie: "sid=admin_sid" } });
    assert.equal(get.status, 405);
    assert.equal(get.headers.get("allow"), "POST");

    for (const headers of <Record<string, string>[]>[
      { Origin: "https://evil.example.com" },
      { Origin: "https://tp.bini59.dev" },
      { "Sec-Fetch-Site": "same-site" },
      { "Sec-Fetch-Site": "cross-site" },
    ]) {
      const res = await fetch(`${srv.baseUrl}/api/admin/logout`, {
        method: "POST",
        headers: { Cookie: "sid=admin_sid", ...headers },
      });
      assert.equal(res.status, 403, JSON.stringify(headers));
      assert.deepEqual(await res.json(), { error: "cross_site_request" });
    }
    assert.equal(LOGOUT_CALLS.length, 0);

    // 세션 쿠키가 없으면 321 호출 없이 로그인 URL 만 돌려준다
    const anon = await fetch(`${srv.baseUrl}/api/admin/logout`, { method: "POST" });
    assert.equal(anon.status, 200);
    assert.equal(LOGOUT_CALLS.length, 0);

    const failed = await fetch(`${srv.baseUrl}/api/admin/logout`, {
      method: "POST",
      headers: { Cookie: "sid=logout_fail_sid" },
    });
    assert.equal(failed.status, 503);
    assert.deepEqual(await failed.json(), { error: "auth_unavailable" });
  });

  it("returns 404 when the admin UI build is missing but still enforces auth first", async () => {
    const emptyUi = fs.mkdtempSync(path.join(os.tmpdir(), "miniapp-admin-empty-"));
    const other = await startServer({
      appsDir: fixtures.appsDir,
      uiDir: emptyUi,
      auth: loadAuthConfig(AUTH_ENV),
    });
    try {
      const anon = await fetch(`${other.baseUrl}/admin`, { redirect: "manual" });
      assert.equal(anon.status, 302);
      const admin = await fetch(`${other.baseUrl}/admin`, { headers: { Cookie: "sid=admin_sid" } });
      assert.equal(admin.status, 404);
    } finally {
      await other.close();
      fs.rmSync(emptyUi, { recursive: true, force: true });
    }
  });

  it("fails closed with 503 when auth is not configured", async () => {
    const other = await startServer({ appsDir: fixtures.appsDir, uiDir: fixtures.uiDir, auth: null });
    try {
      const page = await fetch(`${other.baseUrl}/admin`, { redirect: "manual" });
      assert.equal(page.status, 503);
      assert.ok((await page.text()).includes("auth_not_configured"));
      const api = await fetch(`${other.baseUrl}/api/admin/apps`, { headers: { Cookie: "sid=admin_sid" } });
      assert.equal(api.status, 503);
      assert.deepEqual(await api.json(), { error: "auth_not_configured" });
      const logout = await fetch(`${other.baseUrl}/api/admin/logout`, { method: "POST", headers: { Cookie: "sid=admin_sid" } });
      assert.equal(logout.status, 503);
      assert.deepEqual(await logout.json(), { error: "auth_not_configured" });
    } finally {
      await other.close();
    }
  });
});
