import assert from "node:assert/strict";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import {
  AppAccessResolver,
  AppAccessStore,
  canAccessPrivateApp,
  MAX_ALLOWED_EMAILS,
  normalizeAllowedEmails,
  resolveEffectiveAccess,
} from "./access.js";
import type { AppManifest } from "./apps.js";
import { loadAuthConfig, type AuthFetch, type AuthIdentity } from "./auth.js";
import { createServer } from "./index.js";

const AUTH_ENV: NodeJS.ProcessEnv = {
  AUTH_ORIGIN: "https://auth.bini59.dev",
  AUTH_APP_ORIGIN: "https://app.bini59.dev",
  AUTH_CLIENT_ID: "miniapp",
  AUTH_APP_SECRET: "super-secret-value-123",
  AUTH_OWNER_USER_IDS: "owner-1",
};
const AUTH_CONFIG = loadAuthConfig(AUTH_ENV)!;

// sid → /verify 응답
const SESSIONS: Record<string, Record<string, unknown>> = {
  admin_sid: {
    userId: "admin-user",
    email: "admin@example.com",
    emailVerified: true,
    membership: { role: "admin", status: "active" },
  },
  owner_sid: {
    userId: "owner-1",
    email: "owner@example.com",
    emailVerified: true,
    membership: { role: "member", status: "active" },
  },
  friend_sid: {
    userId: "friend",
    email: "Friend@Example.com",
    emailVerified: true,
    membership: { role: "member", status: "active" },
  },
  // auto_provision 이 아닌 클라이언트: 멤버십 없이 /verify 200
  friend_no_membership_sid: {
    userId: "friend-2",
    email: "friend2@example.com",
    emailVerified: true,
    membership: null,
  },
  unverified_sid: {
    userId: "unverified",
    email: "unverified@example.com",
    emailVerified: false,
    membership: { role: "member", status: "active" },
  },
  suspended_sid: {
    userId: "suspended",
    email: "suspended@example.com",
    emailVerified: true,
    membership: { role: "member", status: "suspended" },
  },
  stranger_sid: {
    userId: "stranger",
    email: "stranger@example.com",
    emailVerified: true,
    membership: { role: "member", status: "active" },
  },
};

const verifyFetch: AuthFetch = async (_url, init) => {
  const cookie = new Headers(init.headers).get("cookie") ?? "";
  const session = SESSIONS[cookie.replace(/^sid=/, "")];
  if (!session) return new Response(null, { status: 401 });
  return new Response(JSON.stringify(session), { status: 200 });
};

function identity(overrides: Partial<AuthIdentity>): AuthIdentity {
  return {
    userId: "u",
    email: "user@example.com",
    emailVerified: true,
    name: null,
    avatarUrl: null,
    membership: null,
    role: "member",
    membershipStatus: "active",
    ...overrides,
  };
}

const PUBLIC_MANIFEST: AppManifest = {
  name: "open-app",
  title: "Open",
  description: "",
  icon: "🌐",
  visibility: "public",
};

describe("normalizeAllowedEmails", () => {
  it("trims, lowercases, dedupes (keeping order) and validates", () => {
    assert.deepEqual(
      normalizeAllowedEmails([" A@Example.com ", "b@example.co.kr", "a@example.com", "B@EXAMPLE.CO.KR"]),
      { ok: true, emails: ["a@example.com", "b@example.co.kr"] },
    );
    assert.deepEqual(normalizeAllowedEmails([]), { ok: true, emails: [] });
  });

  it("rejects malformed emails and non-strings", () => {
    const result = normalizeAllowedEmails(["ok@example.com", "nope", "a b@example.com", "x@localhost", 3, ""]);
    assert.equal(result.ok, false);
    if (!result.ok && result.error === "invalid_email") {
      assert.deepEqual(result.invalid, ["nope", "a b@example.com", "x@localhost", "3", ""]);
    } else {
      assert.fail("expected invalid_email");
    }
    assert.equal(normalizeAllowedEmails([`${"a".repeat(250)}@example.com`]).ok, false);
  });

  it(`caps the list at ${MAX_ALLOWED_EMAILS} unique emails`, () => {
    const max = Array.from({ length: MAX_ALLOWED_EMAILS }, (_, i) => `u${i}@example.com`);
    assert.equal(normalizeAllowedEmails([...max, ...max]).ok, true);
    assert.deepEqual(normalizeAllowedEmails([...max, "extra@example.com"]), {
      ok: false,
      error: "too_many_emails",
      max: MAX_ALLOWED_EMAILS,
    });
  });
});

describe("AppAccessStore & effective visibility", () => {
  let dataDir: string;
  beforeEach(() => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "miniapp-access-"));
  });

  it("DB override takes precedence over manifest; without override the manifest value is used", () => {
    const store = new AppAccessStore(dataDir);
    try {
      assert.equal(store.dbPath, path.join(dataDir, "miniapp.db"));
      assert.deepEqual(resolveEffectiveAccess(PUBLIC_MANIFEST, store.get("open-app")), {
        visibility: "public",
        allowedEmails: [],
        override: null,
      });

      store.set("open-app", "private", ["a@example.com"], "admin@example.com");
      const effective = resolveEffectiveAccess(PUBLIC_MANIFEST, store.get("open-app"));
      assert.equal(effective.visibility, "private");
      assert.deepEqual(effective.allowedEmails, ["a@example.com"]);
      assert.equal(effective.override?.updatedBy, "admin@example.com");
      assert.equal(typeof effective.override?.updatedAt, "number");

      // private manifest 도 DB 에서 public 으로 내릴 수 있다
      const privateManifest: AppManifest = { ...PUBLIC_MANIFEST, name: "closed", visibility: "private" };
      store.set("closed", "public", [], null);
      assert.equal(resolveEffectiveAccess(privateManifest, store.get("closed")).visibility, "public");

      assert.equal(store.list().size, 2);
      assert.equal(store.delete("closed"), true);
      assert.equal(store.delete("closed"), false);
      assert.equal(resolveEffectiveAccess(privateManifest, store.get("closed")).visibility, "private");
    } finally {
      store.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("fails closed (private, no allowlist) when the DB read fails; strict mode throws", () => {
    const store = new AppAccessStore(dataDir);
    store.close(); // 이후 조회는 예외
    const quietError = console.error;
    console.error = () => {};
    try {
      const resolver = new AppAccessResolver(store);
      assert.deepEqual(resolver.getEffective(PUBLIC_MANIFEST), {
        visibility: "private",
        allowedEmails: [],
        override: null,
      });
      const all = resolver.getEffectiveAll([{ manifest: PUBLIC_MANIFEST, rootDir: dataDir }]);
      assert.equal(all.get("open-app")?.visibility, "private");
      assert.throws(() => new AppAccessResolver(store, { strict: true }).getEffective(PUBLIC_MANIFEST));
      // 저장소 자체가 없으면 manifest 값
      assert.equal(new AppAccessResolver(undefined).getEffectiveVisibility(PUBLIC_MANIFEST), "public");
    } finally {
      console.error = quietError;
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("persists across store instances (same miniapp.db as KV)", () => {
    const a = new AppAccessStore(dataDir);
    a.set("open-app", "private", ["x@example.com"], "admin");
    a.close();
    const b = new AppAccessStore(dataDir);
    try {
      assert.deepEqual(b.get("open-app")?.allowedEmails, ["x@example.com"]);
    } finally {
      b.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
});

describe("canAccessPrivateApp", () => {
  const allowed = ["friend@example.com"];

  it("allows active admins and AUTH_OWNER_USER_IDS owners regardless of the allowlist", () => {
    assert.equal(canAccessPrivateApp(AUTH_CONFIG, identity({ role: "admin", email: null }), []), true);
    assert.equal(canAccessPrivateApp(AUTH_CONFIG, identity({ userId: "owner-1", email: null }), []), true);
    assert.equal(
      canAccessPrivateApp(AUTH_CONFIG, identity({ role: "admin", membershipStatus: "pending" }), []),
      false,
    );
  });

  it("allows verified emails on the allowlist (case-insensitive), including membership null", () => {
    assert.equal(canAccessPrivateApp(AUTH_CONFIG, identity({ email: "Friend@Example.COM" }), allowed), true);
    assert.equal(
      canAccessPrivateApp(
        AUTH_CONFIG,
        identity({ email: "friend@example.com", role: null, membershipStatus: null }),
        allowed,
      ),
      true,
    );
  });

  it("denies unverified, missing, unlisted emails and non-active memberships", () => {
    assert.equal(
      canAccessPrivateApp(AUTH_CONFIG, identity({ email: "friend@example.com", emailVerified: false }), allowed),
      false,
    );
    assert.equal(canAccessPrivateApp(AUTH_CONFIG, identity({ email: null }), allowed), false);
    assert.equal(canAccessPrivateApp(AUTH_CONFIG, identity({ email: "other@example.com" }), allowed), false);
    assert.equal(
      canAccessPrivateApp(
        AUTH_CONFIG,
        identity({ email: "friend@example.com", membershipStatus: "suspended" }),
        allowed,
      ),
      false,
    );
    // auth 미설정이어도 owner 판정만 빠질 뿐 이메일 규칙은 동일
    assert.equal(canAccessPrivateApp(null, identity({ userId: "owner-1", email: null }), []), false);
  });
});

describe("admin access API + private app enforcement (integration)", () => {
  let root: string;
  let dataDir: string;
  let baseUrl: string;
  let close: () => Promise<void>;
  const admin = { Cookie: "sid=admin_sid" };

  before(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "miniapp-access-int-"));
    const appsDir = path.join(root, "apps");
    dataDir = path.join(root, "data");
    const uiDir = path.join(root, "ui");
    fs.mkdirSync(uiDir, { recursive: true });
    fs.writeFileSync(path.join(uiDir, "index.html"), "<!doctype html><html><head></head><body></body></html>");
    for (const app of [
      { name: "open-app", title: "Open App", visibility: "public" },
      { name: "secret-app", title: "Secret App", visibility: "private" },
    ]) {
      const dir = path.join(appsDir, app.name);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(
        path.join(dir, "manifest.json"),
        JSON.stringify({ ...app, description: "d", icon: "🧩" }),
      );
      fs.writeFileSync(path.join(dir, "index.html"), `<html><head></head><body>${app.name}</body></html>`);
    }

    const server = createServer({
      port: 0,
      dataDir,
      appsDir,
      adminUiDir: uiDir,
      auth: AUTH_CONFIG,
      authFetch: verifyFetch,
      ga4MeasurementId: "G-ACCESS1",
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    close = () => new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
  });

  after(async () => {
    await close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  async function putAccess(name: string, body: unknown, headers: Record<string, string> = admin) {
    return fetch(`${baseUrl}/api/admin/apps/${name}/access`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
  }

  async function status(pathname: string, sid?: string): Promise<number> {
    const res = await fetch(`${baseUrl}${pathname}`, {
      redirect: "manual",
      headers: sid ? { Cookie: `sid=${sid}` } : {},
    });
    await res.arrayBuffer();
    return res.status;
  }

  async function hubAppNames(sid?: string): Promise<string[]> {
    const res = await fetch(`${baseUrl}/apps`, { headers: sid ? { Cookie: `sid=${sid}` } : {} });
    const html = await res.text();
    return [...html.matchAll(/data-app-name="([^"]+)"/g)].map((m) => m[1]!);
  }

  it("rejects non-admins, wrong methods, unknown apps and invalid bodies", async () => {
    assert.equal((await putAccess("secret-app", { visibility: "public", allowedEmails: [] }, {})).status, 401);
    assert.equal(
      (await putAccess("secret-app", { visibility: "public", allowedEmails: [] }, { Cookie: "sid=owner_sid" }))
        .status,
      403,
    );
    assert.equal((await putAccess("nope", { visibility: "public", allowedEmails: [] })).status, 404);
    assert.equal((await putAccess("_template", { visibility: "public", allowedEmails: [] })).status, 404);

    const get = await fetch(`${baseUrl}/api/admin/apps/secret-app/access`, { headers: admin });
    assert.equal(get.status, 405);
    assert.equal(get.headers.get("allow"), "PUT, DELETE");

    const form = await fetch(`${baseUrl}/api/admin/apps/secret-app/access`, {
      method: "PUT",
      headers: { ...admin, "Content-Type": "text/plain" },
      body: JSON.stringify({ visibility: "public", allowedEmails: [] }),
    });
    assert.equal(form.status, 415);

    const crossSite = await fetch(`${baseUrl}/api/admin/apps/secret-app/access`, {
      method: "DELETE",
      headers: { ...admin, "Sec-Fetch-Site": "same-site" },
    });
    assert.equal(crossSite.status, 403);
    assert.equal(
      (await putAccess("secret-app", { visibility: "public", allowedEmails: [] }, { ...admin, "Sec-Fetch-Site": "cross-site" }))
        .status,
      403,
    );

    const badJson = await fetch(`${baseUrl}/api/admin/apps/secret-app/access`, {
      method: "PUT",
      headers: { ...admin, "Content-Type": "application/json" },
      body: "{",
    });
    assert.equal(badJson.status, 400);

    assert.equal((await putAccess("secret-app", { visibility: "hidden", allowedEmails: [] })).status, 400);
    assert.equal((await putAccess("secret-app", { visibility: "private" })).status, 400);
    assert.equal((await putAccess("secret-app", { visibility: "private", allowedEmails: "a@b.co" })).status, 400);

    const invalid = await putAccess("secret-app", { visibility: "private", allowedEmails: ["ok@example.com", "bad"] });
    assert.equal(invalid.status, 400);
    assert.deepEqual(await invalid.json(), { ok: false, error: "invalid_email", invalid: ["bad"] });

    const tooMany = await putAccess("secret-app", {
      visibility: "private",
      allowedEmails: Array.from({ length: MAX_ALLOWED_EMAILS + 1 }, (_, i) => `u${i}@example.com`),
    });
    assert.equal(tooMany.status, 400);
    assert.equal(((await tooMany.json()) as { error: string }).error, "too_many_emails");

    // 실패한 요청은 아무것도 저장하지 않는다
    const list = await fetch(`${baseUrl}/api/admin/apps`, { headers: admin });
    const apps = ((await list.json()) as { apps: Array<{ name: string; accessOverride: unknown }> }).apps;
    assert.ok(apps.every((app) => app.accessOverride === null));
  });

  it("email allowlist: allows listed verified emails (incl. membership null), denies others, admin bypasses", async () => {
    // 기본(manifest private, override 없음): owner/admin 만
    assert.equal(await status("/apps/secret-app/"), 302);
    assert.equal(await status("/apps/secret-app/", "admin_sid"), 200);
    assert.equal(await status("/apps/secret-app/", "owner_sid"), 200);
    assert.equal(await status("/apps/secret-app/", "friend_sid"), 403);

    const put = await putAccess("secret-app", {
      visibility: "private",
      allowedEmails: [" FRIEND@example.com", "friend2@example.com", "friend@example.com", "unverified@example.com", "suspended@example.com"],
    });
    assert.equal(put.status, 200);
    assert.equal(put.headers.get("cache-control"), "private, no-store");
    const body = (await put.json()) as { app: Record<string, unknown> };
    assert.equal(body.app.visibility, "private");
    assert.equal(body.app.manifestVisibility, "private");
    assert.deepEqual(body.app.allowedEmails, [
      "friend@example.com",
      "friend2@example.com",
      "unverified@example.com",
      "suspended@example.com",
    ]);
    assert.equal((body.app.accessOverride as { updatedBy: string }).updatedBy, "admin@example.com");

    // 재배포 없이 즉시 반영
    assert.equal(await status("/apps/secret-app/", "friend_sid"), 200);
    assert.equal(await status("/apps/secret-app/", "friend_no_membership_sid"), 200);
    assert.equal(await status("/api/apps/secret-app/kv", "friend_sid"), 200);
    assert.equal(await status("/apps/secret-app/", "unverified_sid"), 403);
    assert.equal(await status("/apps/secret-app/", "suspended_sid"), 403);
    assert.equal(await status("/apps/secret-app/", "stranger_sid"), 403);
    assert.equal(await status("/api/apps/secret-app/kv", "stranger_sid"), 403);
    assert.equal(await status("/api/apps/secret-app/kv"), 401);
    assert.equal(await status("/apps/secret-app/", "admin_sid"), 200);
    assert.equal(await status("/apps/secret-app/", "owner_sid"), 200);

    // 허브: private 앱은 접근 가능한 사용자에게만 노출
    assert.deepEqual(await hubAppNames(), ["open-app"]);
    assert.deepEqual(await hubAppNames("stranger_sid"), ["open-app"]);
    assert.deepEqual(await hubAppNames("friend_sid"), ["open-app", "secret-app"]);
    assert.deepEqual(await hubAppNames("admin_sid"), ["open-app", "secret-app"]);

    // 허용 목록에서 빼면 (신원이 캐시되어 있어도) 즉시 거부
    assert.equal(
      (await putAccess("secret-app", { visibility: "private", allowedEmails: ["friend2@example.com"] })).status,
      200,
    );
    assert.equal(await status("/apps/secret-app/", "friend_sid"), 403);
    assert.deepEqual(await hubAppNames("friend_sid"), ["open-app"]);
  });

  it("switching to public allows anonymous access; private override on a public app requires login", async () => {
    assert.equal((await putAccess("secret-app", { visibility: "public", allowedEmails: ["keep@example.com"] })).status, 200);
    assert.equal(await status("/apps/secret-app/"), 200);
    assert.equal(await status("/apps/secret-app"), 302);
    assert.equal(await status("/api/apps/secret-app/kv"), 200);
    assert.deepEqual(await hubAppNames(), ["open-app", "secret-app"]);

    // public 이 되면 GA4 기본 주입 대상 (private 기본 opt-out 해제)
    const page = await fetch(`${baseUrl}/apps/secret-app/`);
    assert.ok((await page.text()).includes("G-ACCESS1"));
    const apiApps = await fetch(`${baseUrl}/api/apps`);
    const listed = ((await apiApps.json()) as { apps: Array<{ name: string; visibility: string }> }).apps;
    assert.equal(listed.find((a) => a.name === "secret-app")?.visibility, "public");

    // public 앱을 private 으로
    assert.equal((await putAccess("open-app", { visibility: "private", allowedEmails: [] })).status, 200);
    assert.equal(await status("/apps/open-app/"), 302);
    assert.equal(await status("/apps/open-app/", "friend_sid"), 403);
    const adminPage = await fetch(`${baseUrl}/apps/open-app/`, { headers: admin });
    assert.equal(adminPage.status, 200);
    assert.equal(adminPage.headers.get("cache-control"), "private, no-store");
    assert.ok(!(await adminPage.text()).includes("G-ACCESS1"));

    // GET /api/admin/apps 는 유효 값 + manifest 값 + 허용 이메일을 함께 준다
    const list = await fetch(`${baseUrl}/api/admin/apps`, { headers: admin });
    const apps = ((await list.json()) as { apps: Array<Record<string, unknown>> }).apps;
    const secret = apps.find((a) => a.name === "secret-app")!;
    assert.equal(secret.visibility, "public");
    assert.equal(secret.manifestVisibility, "private");
    assert.deepEqual(secret.allowedEmails, ["keep@example.com"]);
    const open = apps.find((a) => a.name === "open-app")!;
    assert.equal(open.visibility, "private");
    assert.equal(open.manifestVisibility, "public");

    // DELETE 는 override 를 지우고 manifest 기본값으로 되돌린다
    const reset = await fetch(`${baseUrl}/api/admin/apps/secret-app/access`, { method: "DELETE", headers: admin });
    assert.equal(reset.status, 200);
    const resetBody = (await reset.json()) as { app: Record<string, unknown> };
    assert.equal(resetBody.app.visibility, "private");
    assert.equal(resetBody.app.accessOverride, null);
    assert.equal(await status("/apps/secret-app/"), 302);
    assert.equal(
      (await fetch(`${baseUrl}/api/admin/apps/open-app/access`, { method: "DELETE", headers: admin })).status,
      200,
    );
    assert.equal(await status("/apps/open-app/"), 200);
  });
});
