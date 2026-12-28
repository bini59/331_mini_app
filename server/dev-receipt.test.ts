import assert from "node:assert/strict";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import {
  buildRecap,
  computeCalendarStats,
  computeNightPct,
  computePrStats,
  computeStamp,
  computeTopLanguages,
  computeTopRepos,
  type CalendarStats,
  type ContributionSummary,
  type DevReceiptRecap,
  DevReceiptService,
  DevReceiptShareStore,
  ExpiringMap,
  MAX_SHARE_BODY_BYTES,
  normalizeShareSnapshot,
  SHARE_GLOBAL_RATE_LIMIT_MAX,
  SHARE_RATE_LIMIT_MAX,
} from "./apps/dev-receipt.js";
import { createServer, loadConfig, type ServerConfig } from "./index.js";

const APPS_DIR = path.join(process.cwd(), "apps");
const ACCESS_TOKEN = "gho_SECRET_TOKEN_should_never_leak_123";
// 2026-12-28T03:00:00Z (KST 12:00)
const NOW_MS = Date.UTC(2026, 11, 28, 3, 0, 0);

type FetchCall = { url: string; init: RequestInit | undefined };

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function calendarWeeks(days: Array<{ date: string; contributionCount: number }>) {
  const weeks: Array<{ contributionDays: typeof days }> = [];
  for (let i = 0; i < days.length; i += 7) weeks.push({ contributionDays: days.slice(i, i + 7) });
  return weeks;
}

function yearDays(year: number, counts: Record<string, number>, untilDate?: string) {
  const out: Array<{ date: string; contributionCount: number }> = [];
  for (let d = Date.UTC(year, 0, 1); d <= Date.UTC(year, 11, 31); d += 86400000) {
    const date = new Date(d).toISOString().slice(0, 10);
    if (untilDate && date > untilDate) break;
    out.push({ date, contributionCount: counts[date] ?? 0 });
  }
  return out;
}

function sampleViewer() {
  return {
    login: "octo-dev",
    name: "Octo Dev",
    avatarUrl: "https://avatars.githubusercontent.com/u/1?v=4",
    contributionsCollection: {
      totalCommitContributions: 120,
      totalPullRequestContributions: 4,
      totalPullRequestReviewContributions: 2,
      totalIssueContributions: 1,
      restrictedContributionsCount: 7,
      contributionCalendar: {
        totalContributions: 134,
        weeks: calendarWeeks(
          yearDays(2026, { "2026-03-02": 5, "2026-03-03": 10, "2026-03-04": 2, "2026-03-07": 40, "2026-07-01": 1 }),
        ),
      },
      commitContributionsByRepository: [
        {
          contributions: { totalCount: 80 },
          repository: {
            nameWithOwner: "octo-dev/secret-app",
            isPrivate: true,
            primaryLanguage: { name: "Go" },
            languages: { edges: [{ size: 100, node: { name: "Go" } }] },
          },
        },
        {
          contributions: { totalCount: 40 },
          repository: {
            nameWithOwner: "octo-dev/web",
            isPrivate: false,
            primaryLanguage: { name: "TypeScript" },
            languages: {
              edges: [
                { size: 75, node: { name: "TypeScript" } },
                { size: 25, node: { name: "CSS" } },
              ],
            },
          },
        },
      ],
      pullRequestContributions: {
        nodes: [
          // 13:30Z = KST 22:30 (night)
          { pullRequest: { createdAt: "2026-03-02T13:30:00Z", merged: true, repository: { isPrivate: false } } },
          { pullRequest: { createdAt: "2026-03-03T03:00:00Z", merged: true, repository: { isPrivate: false } } },
          { pullRequest: { createdAt: "2026-03-04T03:00:00Z", merged: false, repository: { isPrivate: false } } },
          { pullRequest: { createdAt: "2026-03-05T14:00:00Z", merged: true, repository: { isPrivate: true } } },
        ],
      },
      pullRequestReviewContributions: {
        nodes: [{ occurredAt: "2026-03-06T18:00:00Z", repository: { isPrivate: false } }],
      },
      issueContributions: { nodes: [] },
    },
  };
}

function prNode(i: number) {
  return { pullRequest: { createdAt: `2026-06-01T03:00:${String(i % 60).padStart(2, "0")}Z`, merged: i % 2 === 0, repository: { isPrivate: false } } };
}

function makeGithubFetch(options: { tokenStatus?: number; graphqlStatus?: number; extraPrPages?: number } = {}) {
  const calls: FetchCall[] = [];
  const fetchImpl = async (url: string, init?: RequestInit): Promise<Response> => {
    calls.push({ url, init });
    if (url === "https://github.com/login/oauth/access_token") {
      if (options.tokenStatus && options.tokenStatus !== 200) {
        return jsonResponse({ error: "bad_verification_code" }, options.tokenStatus);
      }
      const body = JSON.parse(String(init?.body)) as { code: string };
      if (body.code !== "good-code") return jsonResponse({ error: "bad_verification_code" });
      return jsonResponse({ access_token: ACCESS_TOKEN, token_type: "bearer", scope: "read:user" });
    }
    if (url === "https://api.github.com/graphql") {
      if (options.graphqlStatus && options.graphqlStatus !== 200) {
        return jsonResponse({ message: "Bad credentials" }, options.graphqlStatus);
      }
      const req = JSON.parse(String(init?.body)) as { query: string; variables: { after?: string } };
      const extra = options.extraPrPages ?? 0;
      if (req.variables.after) {
        const page = Number(req.variables.after.replace("cursor-", ""));
        return jsonResponse({
          data: {
            viewer: {
              contributionsCollection: {
                pullRequestContributions: {
                  pageInfo: { hasNextPage: page < extra, endCursor: `cursor-${page + 1}` },
                  nodes: Array.from({ length: 100 }, (_, i) => prNode(i)),
                },
              },
            },
          },
        });
      }
      const viewer = sampleViewer();
      (viewer.contributionsCollection.pullRequestContributions as Record<string, unknown>).pageInfo = {
        hasNextPage: extra > 0,
        endCursor: "cursor-1",
      };
      return jsonResponse({ data: { viewer } });
    }
    if (url.startsWith("https://api.github.com/applications/")) {
      return new Response(null, { status: 204 });
    }
    throw new Error(`unexpected fetch: ${url}`);
  };
  return { calls, fetchImpl };
}

async function startServer(config: Partial<ServerConfig> & { dataDir: string }) {
  const server = createServer({
    port: 0,
    appsDir: APPS_DIR,
    devReceiptNow: () => NOW_MS,
    ...config,
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}

function cookieFrom(res: Response): string {
  const setCookie = res.headers.get("set-cookie") ?? "";
  return setCookie.split(";")[0] ?? "";
}

/** 콜백 리다이렉트(`/apps/dev-receipt/s/<id>?print=1`)에서 영수증 ID를 꺼낸다. */
function issuedId(res: Response): string {
  const id = /^\/apps\/dev-receipt\/s\/([A-Za-z0-9_-]{8,12})\?print=1$/.exec(res.headers.get("location") ?? "")?.[1];
  assert.ok(id, `unexpected redirect: ${res.headers.get("location")}`);
  return id;
}

const tmpDirs: string[] = [];
function tmpDataDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "miniapp-dev-receipt-"));
  tmpDirs.push(dir);
  return dir;
}
after(() => {
  for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
});

const CONFIGURED = {
  devReceiptGithubClientId: "client-id-123",
  devReceiptGithubClientSecret: "client-secret-xyz",
  devReceiptOrigin: "https://app.example.test",
};

describe("dev-receipt config", () => {
  it("loadConfig reads DEV_RECEIPT_* env and keeps defaults minimal", () => {
    assert.deepEqual(loadConfig({}), { port: 3000, dataDir: "/data" });
    const config = loadConfig({
      DEV_RECEIPT_GITHUB_CLIENT_ID: " cid ",
      DEV_RECEIPT_GITHUB_CLIENT_SECRET: " secret ",
      DEV_RECEIPT_ORIGIN: "https://staging.example.test",
    });
    assert.equal(config.devReceiptGithubClientId, "cid");
    assert.equal(config.devReceiptGithubClientSecret, "secret");
    assert.equal(config.devReceiptOrigin, "https://staging.example.test");
  });

  it("GET /config reports configured flag and current KST year", async () => {
    const unconfigured = await startServer({ dataDir: tmpDataDir() });
    try {
      const res = await fetch(`${unconfigured.baseUrl}/api/apps/dev-receipt/config`);
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), { configured: false, year: 2026 });

      const start = await fetch(`${unconfigured.baseUrl}/api/apps/dev-receipt/oauth/start`, { redirect: "manual" });
      assert.equal(start.status, 302);
      assert.equal(start.headers.get("location"), "/apps/dev-receipt/?error=not_configured");
    } finally {
      await unconfigured.close();
    }

    const onlyId = await startServer({ dataDir: tmpDataDir(), devReceiptGithubClientId: "x" });
    try {
      const res = await fetch(`${onlyId.baseUrl}/api/apps/dev-receipt/config`);
      assert.equal(((await res.json()) as { configured: boolean }).configured, false);
    } finally {
      await onlyId.close();
    }

    const configured = await startServer({ dataDir: tmpDataDir(), ...CONFIGURED });
    try {
      const res = await fetch(`${configured.baseUrl}/api/apps/dev-receipt/config`);
      assert.deepEqual(await res.json(), { configured: true, year: 2026 });
    } finally {
      await configured.close();
    }
  });
});

describe("dev-receipt OAuth flow", () => {
  it("start uses read:user by default and read:user repo with private=1, with a scoped state cookie", async () => {
    const { fetchImpl } = makeGithubFetch();
    const srv = await startServer({ dataDir: tmpDataDir(), ...CONFIGURED, devReceiptFetch: fetchImpl });
    try {
      const pub = await fetch(`${srv.baseUrl}/api/apps/dev-receipt/oauth/start?year=2025`, { redirect: "manual" });
      assert.equal(pub.status, 302);
      const loc = new URL(pub.headers.get("location")!);
      assert.equal(`${loc.origin}${loc.pathname}`, "https://github.com/login/oauth/authorize");
      assert.equal(loc.searchParams.get("client_id"), "client-id-123");
      assert.equal(loc.searchParams.get("scope"), "read:user");
      assert.equal(
        loc.searchParams.get("redirect_uri"),
        "https://app.example.test/api/apps/dev-receipt/oauth/callback",
      );
      const state = loc.searchParams.get("state")!;
      assert.match(state, /^2025\.0\.\d+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/);
      const setCookie = pub.headers.get("set-cookie")!;
      assert.match(setCookie, new RegExp(`^dev_receipt_state=${state};`));
      assert.match(setCookie, /HttpOnly/);
      assert.match(setCookie, /SameSite=Lax/);
      assert.match(setCookie, /Path=\/api\/apps\/dev-receipt\/oauth/);
      assert.match(setCookie, /Max-Age=600/);
      assert.match(setCookie, /Secure/);

      const priv = await fetch(`${srv.baseUrl}/api/apps/dev-receipt/oauth/start?private=1`, { redirect: "manual" });
      assert.equal(new URL(priv.headers.get("location")!).searchParams.get("scope"), "read:user repo");
      assert.match(new URL(priv.headers.get("location")!).searchParams.get("state")!, /^2026\.1\./);

      // HEAD (link previews) must not mint state cookies
      const head = await fetch(`${srv.baseUrl}/api/apps/dev-receipt/oauth/start`, { method: "HEAD", redirect: "manual" });
      assert.equal(head.status, 405);
      assert.equal(head.headers.get("set-cookie"), null);

      const badYear = await fetch(`${srv.baseUrl}/api/apps/dev-receipt/oauth/start?year=2099`, { redirect: "manual" });
      assert.equal(badYear.headers.get("location"), "/apps/dev-receipt/?error=invalid_year");
    } finally {
      await srv.close();
    }
  });

  it("rejects state mismatch, missing cookie, reuse, and user cancel without calling GitHub", async () => {
    const { calls, fetchImpl } = makeGithubFetch();
    let now = NOW_MS;
    const srv = await startServer({
      dataDir: tmpDataDir(),
      ...CONFIGURED,
      devReceiptFetch: fetchImpl,
      devReceiptNow: () => now,
    });
    const begin = async () => {
      const res = await fetch(`${srv.baseUrl}/api/apps/dev-receipt/oauth/start`, { redirect: "manual" });
      return { state: new URL(res.headers.get("location")!).searchParams.get("state")!, cookie: cookieFrom(res) };
    };
    const callback = (query: string, cookie?: string) =>
      fetch(`${srv.baseUrl}/api/apps/dev-receipt/oauth/callback?${query}`, {
        redirect: "manual",
        headers: cookie ? { Cookie: cookie } : {},
      });
    try {
      const a = await begin();
      const mismatch = await callback(`code=good-code&state=${a.state}`, "dev_receipt_state=forged");
      assert.equal(mismatch.headers.get("location"), "/apps/dev-receipt/?error=invalid_state");
      assert.match(mismatch.headers.get("set-cookie") ?? "", /Max-Age=0/);

      // tampered payload (private 0 -> 1) with matching cookie fails the signature check
      const tampered = a.state.replace(/^(\d{4})\.0\./, "$1.1.");
      const tamperRes = await callback(`code=good-code&state=${tampered}`, `dev_receipt_state=${tampered}`);
      assert.equal(tamperRes.headers.get("location"), "/apps/dev-receipt/?error=invalid_state");

      const b = await begin();
      const noCookie = await callback(`code=good-code&state=${b.state}`);
      assert.equal(noCookie.headers.get("location"), "/apps/dev-receipt/?error=invalid_state");

      const c = await begin();
      const cancel = await callback(`error=access_denied&state=${c.state}`, c.cookie);
      assert.equal(cancel.headers.get("location"), "/apps/dev-receipt/?error=access_denied");
      // the state was consumed by the cancel, so it cannot be replayed
      const reuse = await callback(`code=good-code&state=${c.state}`, c.cookie);
      assert.equal(reuse.headers.get("location"), "/apps/dev-receipt/?error=invalid_state");

      const unknownState = await callback("code=good-code&state=unknown-state-value", "dev_receipt_state=unknown-state-value");
      assert.equal(unknownState.headers.get("location"), "/apps/dev-receipt/?error=invalid_state");

      // expired after 10 minutes
      const e = await begin();
      now += 10 * 60 * 1000 + 1;
      const expired = await callback(`code=good-code&state=${e.state}`, e.cookie);
      assert.equal(expired.headers.get("location"), "/apps/dev-receipt/?error=invalid_state");

      // per-IP rate limit on /oauth/start
      let limited: string | null = null;
      for (let i = 0; i < 40 && !limited; i += 1) {
        const res = await fetch(`${srv.baseUrl}/api/apps/dev-receipt/oauth/start`, {
          redirect: "manual",
          headers: { "CF-Connecting-IP": "2001:db8:1:2::abcd" },
        });
        if (res.headers.get("location") === "/apps/dev-receipt/?error=rate_limited") limited = `after ${i}`;
      }
      assert.equal(limited, "after 30");
      // same /64 is limited too, other prefix is not
      const sameNet = await fetch(`${srv.baseUrl}/api/apps/dev-receipt/oauth/start`, {
        redirect: "manual",
        headers: { "CF-Connecting-IP": "2001:db8:1:2:ffff::1" },
      });
      assert.equal(sameNet.headers.get("location"), "/apps/dev-receipt/?error=rate_limited");
      const otherNet = await fetch(`${srv.baseUrl}/api/apps/dev-receipt/oauth/start`, {
        redirect: "manual",
        headers: { "CF-Connecting-IP": "2001:db8:1:3::1" },
      });
      assert.match(otherNet.headers.get("location") ?? "", /^https:\/\/github\.com\//);

      assert.equal(calls.length, 0);
    } finally {
      await srv.close();
    }
  });

  it("exchanges the code, aggregates, revokes the token, and saves a permanent receipt without leaking the token", async () => {
    const dataDir = tmpDataDir();
    const { calls, fetchImpl } = makeGithubFetch();
    const logs: string[] = [];
    const origLog = console.log;
    const origWarn = console.warn;
    const origError = console.error;
    const capture = (...args: unknown[]) => logs.push(args.map(String).join(" "));
    console.log = capture;
    console.warn = capture;
    console.error = capture;
    const srv = await startServer({ dataDir, ...CONFIGURED, devReceiptFetch: fetchImpl });
    try {
      const start = await fetch(`${srv.baseUrl}/api/apps/dev-receipt/oauth/start?private=1&year=2026`, {
        redirect: "manual",
      });
      const state = new URL(start.headers.get("location")!).searchParams.get("state")!;
      const cb = await fetch(`${srv.baseUrl}/api/apps/dev-receipt/oauth/callback?code=good-code&state=${state}`, {
        redirect: "manual",
        headers: { Cookie: cookieFrom(start) },
      });
      assert.equal(cb.status, 302);
      const location = cb.headers.get("location")!;
      assert.match(location, /^\/apps\/dev-receipt\/s\/[A-Za-z0-9_-]{8,12}\?print=1$/);
      assert.match(cb.headers.get("set-cookie") ?? "", /^dev_receipt_state=;.*Max-Age=0/);
      const id = issuedId(cb);

      // token exchange -> GraphQL -> revoke
      assert.deepEqual(
        calls.map((c) => `${c.init?.method ?? "GET"} ${c.url}`),
        [
          "POST https://github.com/login/oauth/access_token",
          "POST https://api.github.com/graphql",
          "DELETE https://api.github.com/applications/client-id-123/token",
        ],
      );
      const tokenBody = JSON.parse(String(calls[0]!.init!.body)) as Record<string, string>;
      assert.equal(tokenBody.redirect_uri, "https://app.example.test/api/apps/dev-receipt/oauth/callback");
      const gqlHeaders = calls[1]!.init!.headers as Record<string, string>;
      assert.equal(gqlHeaders.Authorization, `bearer ${ACCESS_TOKEN}`);
      const gqlBody = JSON.parse(String(calls[1]!.init!.body)) as { variables: { from: string; to: string } };
      assert.deepEqual(gqlBody.variables, { from: "2026-01-01T00:00:00Z", to: "2026-12-31T23:59:59Z" });

      // 저장된 영수증은 여러 번 열어도 그대로다.
      for (let i = 0; i < 3; i += 1) {
        const res = await fetch(`${srv.baseUrl}/api/apps/dev-receipt/shares/${id}`);
        assert.equal(res.status, 200);
        const text = await res.text();
        assert.ok(!text.includes(ACCESS_TOKEN));
        assert.ok(!text.includes("client-secret-xyz"));
        assert.ok(!text.includes("secret-app"));
        const recap = JSON.parse(text) as DevReceiptRecap;
        assert.equal(recap.profile.login, "octo-dev");
        assert.equal(recap.year, 2026);
        assert.equal(recap.includePrivate, true);
        assert.equal(recap.contributions.totalContributions, 134);
        assert.equal(recap.contributions.restrictedContributionsCount, 7);
        assert.equal(recap.topRepos[0]?.nameWithOwner, "Private Repo #1");
        assert.deepEqual(recap.pullRequests, { mergedPrCount: 3, totalPrCount: 4, mergeRatePct: 75 });

        for (const url of [location, `/apps/dev-receipt/s/${id}`]) {
          const page = await fetch(`${srv.baseUrl}${url}`, { redirect: "manual" });
          assert.equal(page.status, 200);
          assert.ok((await page.text()).includes(`/apps/dev-receipt/s/${id}">`));
        }
      }
    } finally {
      await srv.close();
      console.log = origLog;
      console.warn = origWarn;
      console.error = origError;
    }
    assert.ok(fs.existsSync(path.join(dataDir, "dev-receipt.db")));
    for (const file of fs.readdirSync(dataDir, { recursive: true }) as string[]) {
      const full = path.join(dataDir, file);
      if (!fs.statSync(full).isFile()) continue;
      const content = fs.readFileSync(full);
      assert.ok(!content.includes(ACCESS_TOKEN), `token leaked into ${file}`);
      assert.ok(!content.includes("secret-app"), `private repo name leaked into ${file}`);
    }
    assert.ok(logs.every((line) => !line.includes(ACCESS_TOKEN)));
  });

  it("read:user flow drops private repo data even if GitHub returns it", async () => {
    const { fetchImpl } = makeGithubFetch();
    const srv = await startServer({ dataDir: tmpDataDir(), ...CONFIGURED, devReceiptFetch: fetchImpl });
    try {
      const start = await fetch(`${srv.baseUrl}/api/apps/dev-receipt/oauth/start`, { redirect: "manual" });
      const state = new URL(start.headers.get("location")!).searchParams.get("state")!;
      const cb = await fetch(`${srv.baseUrl}/api/apps/dev-receipt/oauth/callback?code=good-code&state=${state}`, {
        redirect: "manual",
        headers: { Cookie: cookieFrom(start) },
      });
      const recap = (await (await fetch(`${srv.baseUrl}/api/apps/dev-receipt/shares/${issuedId(cb)}`)).json()) as DevReceiptRecap;
      assert.equal(recap.includePrivate, false);
      assert.deepEqual(
        recap.topRepos.map((r) => r.nameWithOwner),
        ["octo-dev/web"],
      );
      assert.deepEqual(recap.pullRequests, { mergedPrCount: 2, totalPrCount: 3, mergeRatePct: 67 });
    } finally {
      await srv.close();
    }
  });

  it("paginates PR contributions up to the page cap", async () => {
    const { calls, fetchImpl } = makeGithubFetch({ extraPrPages: 10 });
    const srv = await startServer({ dataDir: tmpDataDir(), ...CONFIGURED, devReceiptFetch: fetchImpl });
    try {
      const start = await fetch(`${srv.baseUrl}/api/apps/dev-receipt/oauth/start?private=1`, { redirect: "manual" });
      const state = new URL(start.headers.get("location")!).searchParams.get("state")!;
      const cb = await fetch(`${srv.baseUrl}/api/apps/dev-receipt/oauth/callback?code=good-code&state=${state}`, {
        redirect: "manual",
        headers: { Cookie: cookieFrom(start) },
      });
      const recap = (await (await fetch(`${srv.baseUrl}/api/apps/dev-receipt/shares/${issuedId(cb)}`)).json()) as DevReceiptRecap;
      // 4 from the first page + 4 extra pages x 100 (MAX_PR_PAGES = 5)
      assert.equal(recap.pullRequests.totalPrCount, 404);
      assert.equal(recap.pullRequests.mergedPrCount, 3 + 200);
      assert.equal(calls.filter((c) => c.url === "https://api.github.com/graphql").length, 5);
    } finally {
      await srv.close();
    }
  });

  it("redirects with error codes when token exchange or GraphQL fails", async () => {
    for (const [opts, code, expected] of [
      [{}, "bad-code", "token_exchange_failed"],
      [{ tokenStatus: 500 }, "good-code", "token_exchange_failed"],
      [{ graphqlStatus: 401 }, "good-code", "github_api_failed"],
    ] as const) {
      const { calls, fetchImpl } = makeGithubFetch(opts);
      const srv = await startServer({ dataDir: tmpDataDir(), ...CONFIGURED, devReceiptFetch: fetchImpl });
      const origWarn = console.warn;
      console.warn = () => undefined;
      try {
        const start = await fetch(`${srv.baseUrl}/api/apps/dev-receipt/oauth/start`, { redirect: "manual" });
        const state = new URL(start.headers.get("location")!).searchParams.get("state")!;
        const cb = await fetch(`${srv.baseUrl}/api/apps/dev-receipt/oauth/callback?code=${code}&state=${state}`, {
          redirect: "manual",
          headers: { Cookie: cookieFrom(start) },
        });
        assert.equal(cb.headers.get("location"), `/apps/dev-receipt/?error=${expected}`);
        if (expected === "github_api_failed") {
          // token was obtained, so it must still be revoked
          assert.ok(calls.some((c) => c.init?.method === "DELETE"));
        }
      } finally {
        console.warn = origWarn;
        await srv.close();
      }
    }
  });
});

describe("dev-receipt issued receipts", () => {
  it("are neither blocked by nor counted toward the POST /shares rate limits", () => {
    const store = new DevReceiptShareStore(tmpDataDir(), () => NOW_MS);
    try {
      const snapshot = normalizeShareSnapshot(sampleRecap(), true);
      for (let i = 0; i < SHARE_GLOBAL_RATE_LIMIT_MAX; i += 1) store.createIssued(snapshot);
      for (let i = 0; i < SHARE_RATE_LIMIT_MAX; i += 1) {
        assert.equal(store.create(snapshot, "198.51.100.1").status, 200);
      }
      assert.equal(store.create(snapshot, "198.51.100.1").status, 429);
      assert.deepEqual(store.get(store.createIssued(snapshot)), snapshot);
    } finally {
      store.close();
    }
  });

  it("report save_failed after revoking the token when the store is unavailable", async () => {
    const { calls, fetchImpl } = makeGithubFetch();
    const service = new DevReceiptService({
      dataDir: tmpDataDir(),
      clientId: "client-id-123",
      clientSecret: "client-secret-xyz",
      fetchImpl,
      now: () => NOW_MS,
    });
    service.close();
    const origError = console.error;
    console.error = () => undefined;
    try {
      const result = await service.exchangeAndAggregate("good-code", { year: 2026, includePrivate: false });
      assert.deepEqual(result, { ok: false, error: "save_failed" });
      assert.equal(calls.at(-1)?.init?.method, "DELETE");
    } finally {
      console.error = origError;
    }
  });
});

describe("dev-receipt aggregation helpers", () => {
  it("computeCalendarStats: streak, monthly sums, weekend days, peak day, future days excluded", () => {
    const days = yearDays(2026, {
      "2026-01-30": 1,
      "2026-01-31": 2, // Sat
      "2026-02-01": 3, // Sun
      "2026-02-02": 1,
      "2026-02-04": 9,
      "2026-12-31": 50, // future relative to today
    }).map((d) => ({ date: d.date, count: d.contributionCount }));
    days.push({ date: "2025-12-31", count: 99 }); // other year ignored

    const stats = computeCalendarStats(days, 2026, "2026-12-28");
    assert.equal(stats.activeDays, 5);
    assert.equal(stats.totalDays, 362);
    assert.equal(stats.longestStreak, 4);
    assert.equal(stats.weekendDays, 2);
    assert.deepEqual(stats.peakDay, { date: "2026-02-04", count: 9 });
    assert.deepEqual(stats.monthly, [3, 13, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);

    const past = computeCalendarStats(days, 2026);
    assert.equal(past.totalDays, 365);
    assert.deepEqual(past.peakDay, { date: "2026-12-31", count: 50 });

    const empty = computeCalendarStats([], 2026);
    assert.deepEqual(empty, {
      activeDays: 0,
      totalDays: 0,
      longestStreak: 0,
      peakDay: null,
      monthly: new Array(12).fill(0),
      weekendDays: 0,
    });
  });

  it("computeTopLanguages weights languages by commit count and byte share", () => {
    const langs = computeTopLanguages([
      { nameWithOwner: "a/x", isPrivate: false, commitCount: 60, primaryLanguage: "TypeScript", languages: [
        { name: "TypeScript", size: 50 },
        { name: "CSS", size: 50 },
      ] },
      { nameWithOwner: "a/y", isPrivate: false, commitCount: 40, primaryLanguage: "Go", languages: [] },
      { nameWithOwner: "a/z", isPrivate: false, commitCount: 0, primaryLanguage: "Rust", languages: [] },
      { nameWithOwner: "a/w", isPrivate: false, commitCount: 10, primaryLanguage: null, languages: [] },
    ]);
    assert.deepEqual(langs, [
      { name: "Go", percentage: 40 },
      { name: "CSS", percentage: 30 },
      { name: "TypeScript", percentage: 30 },
    ]);
    assert.deepEqual(computeTopLanguages([]), []);
  });

  it("computeTopRepos keeps top 5 by commit count", () => {
    const repos = Array.from({ length: 7 }, (_, i) => ({
      nameWithOwner: `o/r${i}`,
      isPrivate: i === 6,
      commitCount: i * 10,
      primaryLanguage: null,
      languages: [],
    }));
    assert.deepEqual(
      computeTopRepos(repos).map((r) => `${r.nameWithOwner}:${r.commitCount}`),
      ["o/r6:60", "o/r5:50", "o/r4:40", "o/r3:30", "o/r2:20"],
    );
  });

  it("computePrStats and computeNightPct", () => {
    assert.deepEqual(computePrStats([]), { mergedPrCount: 0, totalPrCount: 0, mergeRatePct: null });
    assert.deepEqual(computePrStats([{ merged: true }, { merged: true }, { merged: false }]), {
      mergedPrCount: 2,
      totalPrCount: 3,
      mergeRatePct: 67,
    });
    // KST 22:00 (13:00Z) night, KST 03:59 (18:59Z) night, KST 04:00 (19:00Z) day, KST 12:00 day
    assert.equal(
      computeNightPct(["2026-01-01T13:00:00Z", "2026-01-01T18:59:00Z", "2026-01-01T19:00:00Z", "2026-01-01T03:00:00Z"]),
      50,
    );
    assert.equal(computeNightPct([]), null);
    assert.equal(computeNightPct(["garbage"]), null);
  });

  it("computeStamp is deterministic and rule-ordered", () => {
    const contributions: ContributionSummary = {
      totalContributions: 100,
      totalCommitContributions: 80,
      totalPullRequestContributions: 10,
      totalPullRequestReviewContributions: 5,
      totalIssueContributions: 5,
      restrictedContributionsCount: 0,
    };
    const calendar: CalendarStats = {
      activeDays: 50,
      totalDays: 365,
      longestStreak: 5,
      peakDay: { date: "2026-03-01", count: 8 },
      monthly: new Array(12).fill(0),
      weekendDays: 5,
    };
    const pullRequests = { mergedPrCount: 5, totalPrCount: 10, mergeRatePct: 50 };
    const base = { year: 2026, contributions, calendar, pullRequests, nightPct: 10, topLanguages: [] };

    const plain = computeStamp(base);
    assert.deepEqual(plain, { stampLabel: "성실한 커미터", summaryLine: "2026년 50일 동안 100번 기여, 최장 5일 연속" });
    assert.deepEqual(computeStamp(base), plain);

    assert.equal(computeStamp({ ...base, nightPct: 45 }).stampLabel, "올빼미 개발자");
    assert.equal(computeStamp({ ...base, calendar: { ...calendar, longestStreak: 30 } }).stampLabel, "스트릭 장인");
    assert.equal(computeStamp({ ...base, calendar: { ...calendar, activeDays: 250 } }).stampLabel, "개근상 개발자");
    assert.equal(computeStamp({ ...base, calendar: { ...calendar, weekendDays: 25 } }).stampLabel, "주말 전사");
    assert.equal(
      computeStamp({ ...base, contributions: { ...contributions, totalPullRequestReviewContributions: 40 } }).stampLabel,
      "리뷰 요정",
    );
    assert.equal(
      computeStamp({ ...base, pullRequests: { mergedPrCount: 18, totalPrCount: 20, mergeRatePct: 90 } }).stampLabel,
      "머지 마스터",
    );
    const zero = computeStamp({
      ...base,
      contributions: { ...contributions, totalContributions: 0 },
      calendar: { ...calendar, activeDays: 0 },
    });
    assert.deepEqual(zero, { stampLabel: "휴면 개발자", summaryLine: "2026년은 조용히 쉬어간 한 해" });
  });

  it("buildRecap tolerates missing fields", () => {
    const recap = buildRecap({ login: "x" }, { year: 2025, includePrivate: false, nowMs: NOW_MS });
    assert.equal(recap.profile.login, "x");
    assert.equal(recap.calendar.activeDays, 0);
    assert.equal(recap.nightPct, null);
    assert.equal(recap.stampLabel, "휴면 개발자");
  });

  it("ExpiringMap enforces TTL and entry cap", () => {
    let now = 0;
    const map = new ExpiringMap<number>(1000, 2, () => now);
    map.set("a", 1);
    map.set("b", 2);
    map.set("c", 3); // evicts a
    assert.equal(map.size, 2);
    assert.equal(map.peek("a"), undefined);
    assert.equal(map.peek("b"), 2);
    assert.equal(map.peek("b"), 2);
    now = 1000;
    assert.equal(map.peek("c"), undefined);
  });
});

function sampleRecap(): DevReceiptRecap {
  return buildRecap(sampleViewer(), { year: 2026, includePrivate: true, nowMs: NOW_MS });
}

describe("dev-receipt share snapshots", () => {
  it("normalizeShareSnapshot anonymizes private repos and strips unknown fields", () => {
    const recap = { ...sampleRecap(), accessToken: ACCESS_TOKEN, extra: { x: 1 } } as unknown;
    const hidden = normalizeShareSnapshot(recap, true);
    assert.equal(hidden.topRepos[0]?.nameWithOwner, "Private Repo #1");
    assert.equal(hidden.topRepos[1]?.nameWithOwner, "octo-dev/web");
    assert.ok(!JSON.stringify(hidden).includes(ACCESS_TOKEN));
    assert.ok(!("extra" in hidden));

    const shown = normalizeShareSnapshot(recap, false);
    assert.equal(shown.topRepos[0]?.nameWithOwner, "octo-dev/secret-app");

    assert.throws(() => normalizeShareSnapshot({ ...sampleRecap(), year: "2026" }, true));
    assert.throws(() => normalizeShareSnapshot({ ...sampleRecap(), year: 2027 }, true, 2026));
    assert.throws(() => normalizeShareSnapshot({ ...sampleRecap(), nightPct: 150 }, true));
    assert.throws(() =>
      normalizeShareSnapshot({ ...sampleRecap(), calendar: { ...sampleRecap().calendar, activeDays: 400 } }, true),
    );
    assert.throws(() =>
      normalizeShareSnapshot({ ...sampleRecap(), calendar: { ...sampleRecap().calendar, weekendDays: 6 } }, true),
    );
    assert.throws(() => normalizeShareSnapshot({ ...sampleRecap(), profile: { login: "<script>" } }, true));
    // Enterprise Managed User, `-`로 시작하는 오래된 계정
    for (const login of ["octo_corp", "-octo"]) {
      assert.equal(normalizeShareSnapshot({ ...sampleRecap(), profile: { login } }, true).profile.login, login);
    }
    const badAvatar = normalizeShareSnapshot(
      { ...sampleRecap(), profile: { login: "a", avatarUrl: "javascript:alert(1)" } },
      true,
    );
    assert.equal(badAvatar.profile.avatarUrl, null);
  });

  it("creates, reads, enforces size/rate limits, and renders OG meta on the share page", async () => {
    const dataDir = tmpDataDir();
    const srv = await startServer({
      dataDir,
      ...CONFIGURED,
      ga4MeasurementId: "G-TEST123",
      adsensePublisherId: "pub-1234567890123456",
    });
    const post = (body: unknown, ip = "198.51.100.1") =>
      fetch(`${srv.baseUrl}/api/apps/dev-receipt/shares`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "CF-Connecting-IP": ip },
        body: typeof body === "string" ? body : JSON.stringify(body),
      });
    try {
      const created = await post({ snapshot: sampleRecap() });
      assert.equal(created.status, 200);
      const { id, url } = (await created.json()) as { id: string; url: string };
      assert.match(id, /^[A-Za-z0-9_-]{8,12}$/);
      assert.equal(url, `/apps/dev-receipt/s/${id}`);

      const read = await fetch(`${srv.baseUrl}/api/apps/dev-receipt/shares/${id}`);
      assert.equal(read.status, 200);
      const snap = (await read.json()) as DevReceiptRecap;
      assert.equal(snap.topRepos[0]?.nameWithOwner, "Private Repo #1"); // default hide=true
      assert.equal(snap.profile.login, "octo-dev");

      const shownRes = await post({ snapshot: sampleRecap(), hidePrivateRepoNames: false });
      const shownId = ((await shownRes.json()) as { id: string }).id;
      const shown = (await (await fetch(`${srv.baseUrl}/api/apps/dev-receipt/shares/${shownId}`)).json()) as DevReceiptRecap;
      assert.equal(shown.topRepos[0]?.nameWithOwner, "octo-dev/secret-app");

      // flat body form is also accepted
      assert.equal((await post({ ...sampleRecap(), hidePrivateRepoNames: true })).status, 200);

      assert.equal((await fetch(`${srv.baseUrl}/api/apps/dev-receipt/shares/nope1234`)).status, 404);
      assert.equal((await fetch(`${srv.baseUrl}/api/apps/dev-receipt/shares/bad!`)).status, 404);

      assert.equal((await post("not json")).status, 400);
      assert.equal((await post({ snapshot: { year: 2026 } })).status, 400);
      assert.equal((await post({ snapshot: sampleRecap(), hidePrivateRepoNames: "yes" })).status, 400);

      const huge = { snapshot: sampleRecap(), padding: "x".repeat(MAX_SHARE_BODY_BYTES) };
      assert.equal((await post(huge, "198.51.100.2")).status, 413);

      // rate limit: 3 already created from 198.51.100.1
      for (let i = 3; i < SHARE_RATE_LIMIT_MAX; i += 1) {
        assert.equal((await post({ snapshot: sampleRecap() })).status, 200);
      }
      assert.equal((await post({ snapshot: sampleRecap() })).status, 429);
      assert.equal((await post({ snapshot: sampleRecap() }, "198.51.100.3")).status, 200);

      // Share page with OG meta + analytics + adsense
      const page = await fetch(`${srv.baseUrl}/apps/dev-receipt/s/${id}`);
      assert.equal(page.status, 200);
      assert.match(page.headers.get("content-type") ?? "", /text\/html/);
      const html = await page.text();
      assert.match(html, /<title>Octo Dev의 2026 개발자 영수증<\/title>/);
      assert.match(html, /<meta property="og:title" content="Octo Dev의 2026 개발자 영수증">/);
      assert.match(html, /<meta property="og:description" content="2026년 기여 134회 · 활동 5일 · 최장 3일 연속 · [^"]+">/);
      assert.ok(html.includes(`<meta property="og:url" content="https://app.example.test/apps/dev-receipt/s/${id}">`));
      assert.ok(html.includes('<base href="/apps/dev-receipt/">'));
      assert.ok(html.includes("G-TEST123"));
      assert.ok(html.includes('<meta name="google-adsense-account" content="ca-pub-1234567890123456">'));
      assert.equal((html.match(/<title>/g) ?? []).length, 1);

      const missing = await fetch(`${srv.baseUrl}/apps/dev-receipt/s/zzzzzzzz`, { redirect: "manual" });
      assert.equal(missing.status, 302);
      assert.equal(missing.headers.get("location"), "/apps/dev-receipt/?error=share_not_found");
    } finally {
      await srv.close();
    }
  });

  it("escapes user-provided names in the share page", async () => {
    const srv = await startServer({ dataDir: tmpDataDir() });
    try {
      const recap = { ...sampleRecap(), profile: { login: "octo-dev", name: '"><script>alert(1)</script>' } };
      const created = await fetch(`${srv.baseUrl}/api/apps/dev-receipt/shares`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ snapshot: recap }),
      });
      const { id } = (await created.json()) as { id: string };
      const html = await (await fetch(`${srv.baseUrl}/apps/dev-receipt/s/${id}`)).text();
      assert.ok(!html.includes("<script>alert(1)</script>"));
      assert.ok(html.includes("&quot;&gt;&lt;script&gt;"));
    } finally {
      await srv.close();
    }
  });

  it("the app is registered in the hub as a public app", async () => {
    const srv = await startServer({ dataDir: tmpDataDir() });
    try {
      const res = await fetch(`${srv.baseUrl}/api/apps`);
      const { apps } = (await res.json()) as { apps: Array<{ name: string; visibility: string; title: string }> };
      const app = apps.find((a) => a.name === "dev-receipt");
      assert.ok(app);
      assert.equal(app.visibility, "public");
      assert.equal(app.title, "개발자 영수증");
      const index = await fetch(`${srv.baseUrl}/apps/dev-receipt/`);
      assert.equal(index.status, 200);
    } finally {
      await srv.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Frontend helpers (apps/dev-receipt/helpers.js)
// ---------------------------------------------------------------------------

type Row = { t: string; k?: string; v?: string; text?: string; label?: string; value?: string; pct?: number };
type Op = { op: string; x: number; y: number; w?: number; h?: number; text?: string; size?: number; align?: string };
type Measure = (text: string, size: number, bold: boolean) => number;

interface Helpers {
  CHUNK_COUNT: number;
  parseSharePath(pathname: string): string | null;
  parseRoute(pathname: string, search?: string): Record<string, string | boolean>;
  buildOauthStartUrl(year: number, includePrivate: boolean): string;
  yearOptions(year: number): number[];
  describeError(code: string): { code: string; title: string; message: string; notFound: boolean };
  formatNumber(value: number): string;
  formatPct(value: number): string;
  formatPeriod(year: number, generatedAt: string): string;
  formatPeakDay(peak: { date: string; count: number } | null): string;
  issueNumber(recap: DevReceiptRecap): string;
  pngFileName(recap: DevReceiptRecap): string;
  barcodeBars(text: string): { bars: Array<{ x: number; w: number }>; modules: number };
  heatLevels(monthly: number[], rows?: number): number[];
  maskPrivateRepos(repos: DevReceiptRecap["topRepos"], hide: boolean): DevReceiptRecap["topRepos"];
  verdictFor(label: string): string;
  buildReceiptModel(
    recap: DevReceiptRecap,
    options: { hidePrivate: boolean; shareId: string | null; shareUrl: string; sample?: boolean },
  ): Row[][];
  tearProgress(start: number, dx: number, travel: number): number;
  isTorn(progress: number): boolean;
  fitText(text: string, max: number, measure: (s: string) => number): string;
  wrapText(text: string, max: number, measure: (s: string) => number): string[];
  serratedOutline(x: number, y: number, w: number, h: number, tooth?: number): Array<[number, number]>;
  layoutReceipt(
    model: Row[][],
    measure: Measure,
  ): { width: number; height: number; paper: { x: number; y: number; w: number; h: number }; ops: Op[] };
  sampleRecap(year: number): DevReceiptRecap;
}

const helpers = (await import(pathToFileURL(path.join(APPS_DIR, "dev-receipt", "helpers.js")).href)) as Helpers;
/** 한글은 1em, 나머지는 0.6em인 고정폭 가짜 측정기. */
const fakeMeasure: Measure = (text, size) =>
  Array.from(text).reduce((sum, ch) => sum + (ch.charCodeAt(0) > 0x2e80 ? size : size * 0.6), 0);
const MODEL_OPTIONS = { hidePrivate: true, shareId: null, shareUrl: "app.example.test/apps/dev-receipt/" };

describe("dev-receipt frontend helpers", () => {
  it("parses routes and share paths", () => {
    assert.equal(helpers.parseSharePath("/apps/dev-receipt/s/AbC_-123xyz"), "AbC_-123xyz");
    assert.equal(helpers.parseSharePath("/apps/dev-receipt/s/AbC_-123xyz/"), "AbC_-123xyz");
    assert.equal(helpers.parseSharePath("/apps/dev-receipt/s/short"), null);
    assert.equal(helpers.parseSharePath("/apps/dev-receipt/s/abcdefgh/x"), null);
    assert.equal(helpers.parseSharePath("/apps/dev-receipt/"), null);

    assert.deepEqual(helpers.parseRoute("/apps/dev-receipt/"), { view: "start" });
    assert.deepEqual(helpers.parseRoute("/apps/dev-receipt/", "?ready=t1"), {
      view: "error",
      code: "result_expired",
    });
    assert.deepEqual(helpers.parseRoute("/apps/dev-receipt/", "?error=access_denied"), {
      view: "error",
      code: "access_denied",
    });
    for (const [search, autoplay] of [["", false], ["?print=1", true], ["?print=0", false], ["?utm=x&print=1", true]] as const) {
      assert.deepEqual(helpers.parseRoute("/apps/dev-receipt/s/abcdefgh", search), {
        view: "share",
        id: "abcdefgh",
        autoplay,
      });
    }
    assert.deepEqual(helpers.parseRoute("/apps/dev-receipt/s/x", "?print=1"), { view: "error", code: "share_not_found" });
    assert.deepEqual(helpers.parseRoute("/apps/dev-receipt/s/x"), { view: "error", code: "share_not_found" });

    assert.equal(helpers.buildOauthStartUrl(2025, true), "/api/apps/dev-receipt/oauth/start?private=1&year=2025");
    assert.equal(helpers.buildOauthStartUrl(2026, false), "/api/apps/dev-receipt/oauth/start?private=0&year=2026");
    assert.equal(helpers.yearOptions(2026)[0], 2026);
    assert.equal(helpers.yearOptions(2026).at(-1), 2008);
  });

  it("describes every server error code and never echoes unknown ones", () => {
    const server = fs.readFileSync(path.join(process.cwd(), "server", "apps", "dev-receipt.ts"), "utf8");
    const codes = new Set(
      [...server.matchAll(/appErrorUrl\("(\w+)"\)|ok: false(?: as const)?, error: "(\w+)"/g)].map((m) => m[1] ?? m[2] ?? ""),
    );
    assert.ok(codes.size >= 8);
    for (const code of [...codes, "access_denied", "oauth_error"]) {
      assert.notEqual(helpers.describeError(code).code, "UNKNOWN", code);
    }
    assert.equal(helpers.describeError("share_not_found").notFound, true);
    for (const code of ["<img src=x>", "constructor", "__proto__"]) {
      assert.equal(helpers.describeError(code).code, "UNKNOWN");
    }
  });

  it("formats numbers, periods, and dates", () => {
    assert.equal(helpers.formatNumber(1234567), "1,234,567");
    assert.equal(helpers.formatPct(50), "50%");
    assert.equal(helpers.formatPct(12.34), "12.3%");
    // UTC 12-27 20:00 = KST 12-28 05:00
    assert.equal(helpers.formatPeriod(2026, "2026-12-27T20:00:00Z"), "2026.01.01 - 2026.12.28");
    assert.equal(helpers.formatPeriod(2025, "2026-12-27T20:00:00Z"), "2025.01.01 - 2025.12.31");
    assert.equal(helpers.formatPeakDay({ date: "2026-12-28", count: 1200 }), "12.28(월) 1,200건");
    assert.equal(helpers.formatPeakDay(null), "-");
    const recap = sampleRecap();
    assert.match(helpers.issueNumber(recap), /^2026-[0-9A-F]{6}$/);
    assert.equal(helpers.issueNumber(recap), helpers.issueNumber(normalizeShareSnapshot(recap, true)));
    assert.equal(helpers.pngFileName(recap), "dev-receipt-octo-dev-2026.png");
  });

  it("encodes Code 128-B barcodes", () => {
    // 모든 문자: 심볼마다 11 module, 막대 폭 합은 짝수, 패턴은 서로 달라야 한다.
    const patterns = new Set<string>();
    for (let code = 32; code < 127; code += 1) {
      const { bars, modules } = helpers.barcodeBars(String.fromCharCode(code));
      assert.equal(modules, 11 * 3 + 13);
      const symbol = bars.filter((b) => b.x >= 11 && b.x < 22);
      assert.equal(symbol.length, 3);
      assert.equal(symbol.reduce((sum, b) => sum + b.w, 0) % 2, 0);
      patterns.add(symbol.map((b) => `${b.x}:${b.w}`).join(","));
    }
    assert.equal(patterns.size, 95);

    // 알려진 예시: "Wikipedia"의 체크섬 값은 88 (= 문자 "x")
    const wiki = helpers.barcodeBars("Wikipedia");
    const checksum = wiki.bars.filter((b) => b.x >= 110 && b.x < 121).map((b) => b.x - 110);
    const symbol88 = helpers.barcodeBars("x").bars.filter((b) => b.x >= 11 && b.x < 22).map((b) => b.x - 11);
    assert.equal("x".charCodeAt(0) - 32, 88);
    assert.deepEqual(checksum, symbol88);
    assert.throws(() => helpers.barcodeBars("한글"), RangeError);
  });

  it("builds a 4-chunk receipt model", () => {
    const recap = { ...sampleRecap(), nightPct: 30 };
    const model = helpers.buildReceiptModel(recap, MODEL_OPTIONS);
    assert.equal(model.length, helpers.CHUNK_COUNT);
    const json = JSON.stringify(model);
    assert.ok(json.includes("GITHUB MART"));
    assert.ok(json.includes("PUBLIC + PRIVATE"));
    assert.ok(json.includes("야간 할증"));
    assert.ok(json.includes("Private Repo #1"));
    assert.ok(!json.includes("secret-app"));
    assert.ok(!json.includes("SAMPLE"));

    const shown = helpers.buildReceiptModel({ ...recap, nightPct: null, includePrivate: false }, {
      ...MODEL_OPTIONS,
      hidePrivate: false,
      shareId: "abcdefgh123",
    });
    const shownJson = JSON.stringify(shown);
    assert.ok(shownJson.includes("octo-dev/secret-app"));
    assert.ok(!shownJson.includes("야간 할증"));
    assert.ok(shownJson.includes("PUBLIC ONLY"));
    assert.equal(shown.flat().find((row) => row.t === "barcode")?.value, "abcdefgh123");

    // 화면에서 가린 이름은 서버가 공유 스냅샷에 저장하는 이름과 같다.
    assert.deepEqual(
      helpers.maskPrivateRepos(recap.topRepos, true).map((r) => r.nameWithOwner),
      normalizeShareSnapshot(recap, true).topRepos.map((r) => r.nameWithOwner),
    );
  });

  it("has a verdict for every stamp label the server can issue", () => {
    const server = fs.readFileSync(path.join(process.cwd(), "server", "apps", "dev-receipt.ts"), "utf8");
    const labels = [...server.matchAll(/stampLabel = "([^"]+)"/g)].map((m) => m[1] ?? "");
    assert.equal(labels.length, 10);
    const fallback = helpers.verdictFor("없는 유형");
    for (const label of labels) assert.notEqual(helpers.verdictFor(label), fallback, label);
    assert.equal(helpers.verdictFor("constructor"), fallback);
  });

  it("computes heat levels and tear progress", () => {
    assert.deepEqual(helpers.heatLevels([0, 1, 50, 100], 6), [0, 1, 3, 6]);
    assert.deepEqual(helpers.heatLevels([0, 0]), [0, 0]);
    assert.equal(helpers.tearProgress(0, 150, 300), 0.5);
    assert.equal(helpers.tearProgress(0.5, 300, 300), 1);
    assert.equal(helpers.tearProgress(0.2, -300, 300), 0);
    assert.equal(helpers.tearProgress(0.3, 10, 0), 0.3);
    assert.equal(helpers.isTorn(0.84), false);
    assert.equal(helpers.isTorn(0.85), true);
  });

  it("fits and wraps text", () => {
    const width = (s: string) => Array.from(s).length;
    assert.equal(helpers.fitText("abcdef", 6, width), "abcdef");
    assert.equal(helpers.fitText("abcdefg", 6, width), "abcde…");
    assert.deepEqual(helpers.wrapText("aa bb cc", 5, width), ["aa bb", "cc"]);
    assert.deepEqual(helpers.wrapText("a bbbbbbbb", 4, width), ["a", "bbbb", "bbbb"]);
    assert.deepEqual(helpers.wrapText("", 4, width), []);
    const outline = helpers.serratedOutline(10, 20, 160, 300, 8);
    assert.equal(Math.min(...outline.map(([x]) => x)), 10);
    assert.equal(Math.max(...outline.map(([x]) => x)), 170);
    assert.equal(Math.min(...outline.map(([, y]) => y)), 20);
    assert.equal(Math.max(...outline.map(([, y]) => y)), 320);
  });

  it("lays out the PNG inside the paper, even with extreme values", () => {
    const base = helpers.sampleRecap(2026);
    const extreme: DevReceiptRecap = {
      ...base,
      profile: { login: "a".repeat(39), name: null, avatarUrl: null },
      topRepos: base.topRepos.map((r) => ({ ...r, nameWithOwner: `${"o".repeat(100)}/${"r".repeat(100)}` })),
      topLanguages: [{ name: "가".repeat(40), percentage: 100 }],
      stampLabel: "가".repeat(30),
      summaryLine: "가".repeat(120),
    };
    for (const recap of [base, extreme, sampleRecap()]) {
      const model = helpers.buildReceiptModel(recap, { ...MODEL_OPTIONS, hidePrivate: false });
      const { paper, ops, width, height } = helpers.layoutReceipt(model, fakeMeasure);
      assert.ok(paper.x + paper.w < width && paper.y + paper.h < height);
      for (const op of ops) {
        assert.ok(op.y >= paper.y && op.y <= paper.y + paper.h, `${op.op} y`);
        if (op.op !== "text") continue;
        const w = fakeMeasure(op.text ?? "", op.size ?? 0, false);
        const x = op.align === "right" ? op.x - w : op.align === "center" ? op.x - w / 2 : op.x;
        assert.ok(x >= paper.x && x + w <= paper.x + paper.w, `overflow: ${op.text}`);
      }
    }
  });

  it("sample data is internally consistent and accepted by the share validator", () => {
    for (const year of [2024, 2026]) {
      const sample = helpers.sampleRecap(year);
      assert.equal(
        sample.calendar.monthly.reduce((a, b) => a + b, 0),
        sample.contributions.totalContributions,
      );
      assert.doesNotThrow(() => normalizeShareSnapshot(sample, true));
    }
  });

  it("serves assets and keeps the page free of absolute-root assets", async () => {
    const html = fs.readFileSync(path.join(APPS_DIR, "dev-receipt", "index.html"), "utf8");
    assert.ok(!/(?:src|href)="\/(?!apps(?:\/dev-receipt\/)?")/.test(html));
    assert.ok(!html.includes("gtag"));
    const srv = await startServer({ dataDir: tmpDataDir() });
    try {
      for (const file of ["app.js", "helpers.js", "png.js", "sound.js"]) {
        const res = await fetch(`${srv.baseUrl}/apps/dev-receipt/${file}`);
        assert.equal(res.status, 200);
        assert.match(res.headers.get("content-type") ?? "", /javascript/);
      }
      assert.equal((await fetch(`${srv.baseUrl}/apps/dev-receipt/style.css`)).status, 200);
    } finally {
      await srv.close();
    }
  });
});
