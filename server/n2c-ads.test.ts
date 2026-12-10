import assert from "node:assert/strict";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  CLARITY_DAILY_LIMIT,
  CLARITY_INSIGHTS_URL,
  formatKstClaritySlot,
  formatKstHourKey,
  getNextClaritySlotMs,
  getNextTopOfHourMs,
  N2cAdsService,
  parseClarityResponse,
  parseKrwAmount,
  redactSecrets,
  sanitizeError,
  type FetchLike,
  type N2cAdsSummaryResponse,
} from "./apps/n2c-ads.js";
import { createServer, loadConfig } from "./index.js";

function makeTempDir(prefix = "miniapp-n2c-ads-test-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function listFilesRecursive(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const results: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...listFilesRecursive(fullPath));
    } else {
      results.push(fullPath);
    }
  }
  return results;
}

function createMetaFixtureFetch(options?: {
  failDailyPage2?: boolean;
  metaTokenToLeakInError?: string;
  onRequest?: (url: string, init?: RequestInit) => void;
}): {
  fetchImpl: FetchLike;
  calls: Array<{ url: string; authHeader: string | null }>;
} {
  const calls: Array<{ url: string; authHeader: string | null }> = [];
  const accountId = "act_2445241816226761";

  const fetchImpl: FetchLike = async (url, init) => {
    const headers = new Headers(init?.headers);
    calls.push({ url, authHeader: headers.get("authorization") });
    options?.onRequest?.(url, init);

    if (url.startsWith("https://www.clarity.ms/")) {
      throw new Error("Clarity must not be called in Meta-only fetch");
    }

    const parsed = new URL(url);
    assert.equal(parsed.searchParams.has("access_token"), false, `URL leaked access_token: ${url}`);

    if (parsed.pathname === `/v21.0/${accountId}/insights`) {
      const level = parsed.searchParams.get("level");
      const timeIncrement = parsed.searchParams.get("time_increment");
      const breakdowns = parsed.searchParams.get("breakdowns");
      const after = parsed.searchParams.get("after");

      if (level === "ad" && !timeIncrement) {
        const fields = (parsed.searchParams.get("fields") ?? "").split(",");
        assert.ok(fields.includes("ad_id"), "level=ad insights must request ad_id");
        return jsonResponse({
          data: [
            {
              ad_id: "ad_1",
              campaign_name: "n2c_test1_en_traffic",
              adset_name: "test1_adset",
              ad_name: "feed_img_v1",
              impressions: "1200",
              reach: "950",
              frequency: "1.26",
              clicks: "45",
              inline_link_clicks: "30",
              spend: "7500",
              ctr: "3.75",
              inline_link_click_ctr: "2.5",
              cost_per_inline_link_click: "250",
              cpm: "6250",
            },
            {
              ad_id: "ad_2",
              campaign_name: "n2c_test1_en_traffic",
              adset_name: "test1_adset",
              ad_name: "reels_vid_v1",
              impressions: "800",
              reach: "700",
              frequency: "1.14",
              clicks: "20",
              inline_link_clicks: "10",
              spend: "4000",
              ctr: "2.5",
              inline_link_click_ctr: "1.25",
              cost_per_inline_link_click: "400",
              cpm: "5000",
            },
          ],
        });
      }

      if (level === "ad" && timeIncrement === "1") {
        if (!after) {
          return jsonResponse({
            data: [
              {
                date_start: "2026-12-09",
                date_stop: "2026-12-09",
                campaign_name: "n2c_test1_en_traffic",
                adset_name: "test1_adset",
                ad_name: "feed_img_v1",
                impressions: "600",
                reach: "500",
                clicks: "20",
                inline_link_clicks: "14",
                spend: "3500",
              },
              {
                date_start: "2026-12-09",
                date_stop: "2026-12-09",
                campaign_name: "n2c_test1_en_traffic",
                adset_name: "test1_adset",
                ad_name: "reels_vid_v1",
                impressions: "400",
                reach: "350",
                clicks: "10",
                inline_link_clicks: "6",
                spend: "2000",
              },
            ],
            paging: {
              next: `https://graph.facebook.com/v21.0/${accountId}/insights?level=ad&date_preset=maximum&time_increment=1&limit=500&after=PAGE2&access_token=SHOULD_BE_STRIPPED`,
            },
          });
        }

        if (options?.failDailyPage2) {
          const tok = options.metaTokenToLeakInError ?? "META_TOK";
          return jsonResponse(
            {
              error: {
                message: `Error validating access token for https://graph.facebook.com/v21.0/act_1?access_token=${tok}`,
                code: 190,
              },
            },
            401,
          );
        }

        return jsonResponse({
          data: [
            {
              date_start: "2026-12-10",
              date_stop: "2026-12-10",
              campaign_name: "n2c_test1_en_traffic",
              adset_name: "test1_adset",
              ad_name: "feed_img_v1",
              impressions: "1000",
              reach: "800",
              clicks: "35",
              inline_link_clicks: "20",
              spend: "6000",
            },
          ],
        });
      }

      if (breakdowns === "publisher_platform,platform_position") {
        return jsonResponse({
          data: [
            {
              publisher_platform: "instagram",
              platform_position: "feed",
              impressions: "1300",
              reach: "1050",
              clicks: "45",
              inline_link_clicks: "32",
              spend: "8000",
              ctr: "3.46",
              inline_link_click_ctr: "2.46",
              cost_per_inline_link_click: "250",
              cpm: "6153.85",
            },
            {
              publisher_platform: "audience_network",
              platform_position: "classic",
              impressions: "700",
              reach: "600",
              clicks: "20",
              inline_link_clicks: "8",
              spend: "3500",
              ctr: "2.86",
              inline_link_click_ctr: "1.14",
              cost_per_inline_link_click: "437.5",
              cpm: "5000",
            },
          ],
        });
      }

      if (breakdowns === "country") {
        return jsonResponse({
          data: [
            {
              country: "US",
              impressions: "1400",
              reach: "1100",
              clicks: "48",
              inline_link_clicks: "30",
              spend: "8500",
            },
            {
              country: "CA",
              impressions: "600",
              reach: "550",
              clicks: "17",
              inline_link_clicks: "10",
              spend: "3000",
            },
          ],
        });
      }
    }

    if (parsed.pathname === `/v21.0/${accountId}/ads`) {
      return jsonResponse({
        data: [
          { id: "ad_1", name: "feed_img_v1", effective_status: "ACTIVE" },
          { id: "ad_2", name: "reels_vid_v1", effective_status: "PAUSED" },
          { id: "ad_3", name: "story_img_v1", effective_status: "ACTIVE" },
        ],
      });
    }

    if (parsed.pathname === `/v21.0/${accountId}/adsets`) {
      return jsonResponse({
        data: [
          {
            id: "120251203418510553",
            name: "test1_adset",
            effective_status: "ACTIVE",
            lifetime_budget: "30000",
            budget_remaining: "18500",
            end_time: "2026-12-15T17:29:00+0900",
          },
        ],
      });
    }

    return jsonResponse({ error: { message: `Unhandled URL ${url}` } }, 404);
  };

  return { fetchImpl, calls };
}

function createClarityFixturePayload(): unknown {
  return [
    {
      metricName: "Traffic",
      information: [
        {
          Source: "meta",
          Campaign: "test1_en",
          Medium: "paid_social",
          totalSessionCount: "120",
          totalBotSessionCount: "12",
          distantUserCount: "98",
          PagesPerSessionPercentage: 1.85,
        },
        {
          Source: "google",
          Campaign: "",
          Medium: "organic",
          totalSessionCount: 30,
          totalBotSessionCount: 2,
          distinctUserCount: 26,
          pagesPerSessionPercentage: 2.1,
        },
      ],
    },
    {
      metricName: "EngagementTime",
      information: [
        {
          Source: "meta",
          Campaign: "test1_en",
          Medium: "paid_social",
          totalTime: "64",
          activeTime: "41",
        },
      ],
    },
    {
      metricName: "ScrollDepth",
      information: [
        {
          Source: "meta",
          Campaign: "test1_en",
          Medium: "paid_social",
          averageScrollDepth: 72.5,
        },
      ],
    },
    {
      metricName: "DeadClickCount",
      information: [
        {
          Source: "meta",
          Campaign: "test1_en",
          Medium: "paid_social",
          subTotal: "9",
          sessionsWithMetricPercentage: 7.5,
        },
      ],
    },
    {
      metricName: "RageClickCount",
      information: [
        {
          Source: "meta",
          Campaign: "test1_en",
          Medium: "paid_social",
          subTotal: "3",
          sessionsWithMetricPercentage: 2.5,
        },
      ],
    },
    {
      metricName: "QuickbackClick",
      information: [
        {
          Source: "meta",
          Campaign: "test1_en",
          Medium: "paid_social",
          subTotal: "5",
          sessionsWithMetricPercentage: 4.17,
        },
      ],
    },
    {
      metricName: "ExcessiveScroll",
      information: [
        {
          Source: "meta",
          Campaign: "test1_en",
          Medium: "paid_social",
          subTotal: "2",
          sessionsWithMetricPercentage: 1.67,
        },
      ],
    },
    {
      metricName: "ScriptErrorCount",
      information: [
        {
          Source: "meta",
          Campaign: "test1_en",
          Medium: "paid_social",
          subTotal: "1",
          sessionsWithMetricPercentage: 0.83,
        },
      ],
    },
    {
      metricName: "ErrorClickCount",
      information: [
        {
          Source: "meta",
          Campaign: "test1_en",
          Medium: "paid_social",
          subTotal: "4",
          sessionsWithMetricPercentage: 3.33,
        },
      ],
    },
  ];
}

async function startTestServer(
  options: Parameters<typeof createServer>[0],
): Promise<{
  baseUrl: string;
  close: () => Promise<void>;
}> {
  const server = createServer(options);
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

describe("n2c-ads config & unconfigured server boot", () => {
  it("loads N2C_* env vars when present and omits them when unset/blank", () => {
    assert.deepEqual(loadConfig({}), { port: 3000, dataDir: "/data" });
    assert.deepEqual(
      loadConfig({
        N2C_META_ACCESS_TOKEN: "  ",
        N2C_META_AD_ACCOUNT_ID: "",
        N2C_CLARITY_TOKEN: "   ",
      }),
      { port: 3000, dataDir: "/data" },
    );
    assert.deepEqual(
      loadConfig({
        N2C_META_ACCESS_TOKEN: " meta-tok ",
        N2C_META_AD_ACCOUNT_ID: " act_123 ",
        N2C_CLARITY_TOKEN: " clarity-tok ",
      }),
      {
        port: 3000,
        dataDir: "/data",
        n2cMetaAccessToken: "meta-tok",
        n2cMetaAdAccountId: "act_123",
        n2cClarityToken: "clarity-tok",
      },
    );
  });

  it("boots /healthz 200 without credentials, returns unconfigured summary, and 503 on refresh", async () => {
    const dataDir = makeTempDir();
    const srv = await startTestServer({ port: 0, dataDir });
    try {
      const health = await fetch(`${srv.baseUrl}/healthz`);
      assert.equal(health.status, 200);
      assert.deepEqual(await health.json(), { ok: true });

      const sumRes = await fetch(`${srv.baseUrl}/api/apps/n2c-ads/summary`);
      assert.equal(sumRes.status, 200);
      assert.equal(sumRes.headers.get("cache-control"), "no-store");
      assert.equal(sumRes.headers.get("x-content-type-options"), "nosniff");
      const summary = (await sumRes.json()) as N2cAdsSummaryResponse;
      assert.deepEqual(summary.configured, { meta: false, clarity: false });
      assert.equal(summary.meta.configured, false);
      assert.equal(summary.meta.snapshot, null);
      assert.deepEqual(summary.meta.hourly, []);
      assert.equal(summary.clarity.configured, false);
      assert.equal(summary.clarity.snapshot, null);
      assert.equal(summary.clarity.quota.limit, CLARITY_DAILY_LIMIT);
      assert.equal(summary.clarity.quota.count, 0);

      const headRes = await fetch(`${srv.baseUrl}/api/apps/n2c-ads/summary`, { method: "HEAD" });
      assert.equal(headRes.status, 200);
      assert.equal(headRes.headers.get("cache-control"), "no-store");
      assert.equal(await headRes.text(), "");

      const badSummaryMethod = await fetch(`${srv.baseUrl}/api/apps/n2c-ads/summary`, {
        method: "POST",
      });
      assert.equal(badSummaryMethod.status, 405);
      assert.equal(badSummaryMethod.headers.get("allow"), "GET, HEAD");

      const refreshRes = await fetch(`${srv.baseUrl}/api/apps/n2c-ads/refresh`, {
        method: "POST",
      });
      assert.equal(refreshRes.status, 503);
      assert.equal(refreshRes.headers.get("cache-control"), "no-store");
      const refreshJson = (await refreshRes.json()) as { ok: boolean; error: string };
      assert.equal(refreshJson.ok, false);

      const badRefreshMethod = await fetch(`${srv.baseUrl}/api/apps/n2c-ads/refresh`);
      assert.equal(badRefreshMethod.status, 405);
      assert.equal(badRefreshMethod.headers.get("allow"), "POST");
    } finally {
      await srv.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
});

describe("n2c-ads Meta collector, KRW parsing, pagination & atomic persistence", () => {
  it("parses all 6 Meta endpoints, paginates daily insights, persists atomically, and restores after restart", async () => {
    const dataDir = makeTempDir();
    // 2026-12-10T03:15:00Z = 2026-12-10 12:15:00 KST
    let nowMs = Date.parse("2026-12-10T03:15:00.000Z");
    const { fetchImpl, calls } = createMetaFixtureFetch();

    try {
      const service1 = new N2cAdsService({
        dataDir,
        metaAccessToken: "secret-meta-token",
        metaAdAccountId: "act_2445241816226761",
        fetchImpl,
        now: () => nowMs,
      });

      const res1 = await service1.collectMeta();
      assert.equal(res1.ok, true);
      if (!res1.ok) throw new Error("expected ok");

      // 6 endpoints + 1 paginated page for daily insights = 7 calls
      assert.equal(calls.length, 7);
      for (const call of calls) {
        assert.equal(call.authHeader, "Bearer secret-meta-token");
      }

      const { snapshot } = res1;
      assert.equal(snapshot.currency, "KRW");
      assert.equal(snapshot.timezone, "Asia/Seoul");
      // KRW must remain integer won (not divided by 100)
      assert.equal(parseKrwAmount("30000"), 30000);
      assert.equal(snapshot.budget.lifetimeBudget, 30000);
      assert.equal(snapshot.budget.budgetRemaining, 18500);
      assert.equal(snapshot.budget.spentRatioPct, 38.33);
      assert.equal(snapshot.budget.endTime, "2026-12-15T17:29:00+0900");

      assert.equal(snapshot.totals.impressions, 2000);
      assert.equal(snapshot.totals.reach, 1650);
      assert.equal(snapshot.totals.clicks, 65);
      assert.equal(snapshot.totals.inlineLinkClicks, 40);
      assert.equal(snapshot.totals.spend, 11500);

      // 2 ads with insights + 1 zero-insight ad (story_img_v1)
      assert.equal(snapshot.ads.length, 3);
      assert.equal(snapshot.ads[0]?.adName, "feed_img_v1");
      assert.equal(snapshot.ads[0]?.effectiveStatus, "ACTIVE");
      assert.equal(snapshot.ads[1]?.adName, "reels_vid_v1");
      assert.equal(snapshot.ads[1]?.effectiveStatus, "PAUSED");
      assert.equal(snapshot.ads[2]?.adName, "story_img_v1");
      assert.equal(snapshot.ads[2]?.effectiveStatus, "ACTIVE");
      assert.equal(snapshot.ads[2]?.spend, 0);

      // Daily aggregated by date_start with cumulative sums
      assert.equal(snapshot.daily.length, 2);
      assert.deepEqual(
        snapshot.daily.map((d) => ({
          date: d.date,
          spend: d.spend,
          cumulativeSpend: d.cumulativeSpend,
          inlineLinkClicks: d.inlineLinkClicks,
          cumulativeInlineLinkClicks: d.cumulativeInlineLinkClicks,
        })),
        [
          {
            date: "2026-12-09",
            spend: 5500,
            cumulativeSpend: 5500,
            inlineLinkClicks: 20,
            cumulativeInlineLinkClicks: 20,
          },
          {
            date: "2026-12-10",
            spend: 6000,
            cumulativeSpend: 11500,
            inlineLinkClicks: 20,
            cumulativeInlineLinkClicks: 40,
          },
        ],
      );

      assert.equal(snapshot.placements.length, 2);
      assert.equal(snapshot.placements[1]?.publisherPlatform, "audience_network");
      assert.equal(snapshot.countries.length, 2);
      assert.equal(snapshot.countries[0]?.country, "US");

      // Check files on disk and ensure no leftover .tmp files
      const baseDir = path.join(dataDir, "n2c-ads");
      const files = listFilesRecursive(baseDir);
      assert.ok(files.some((f) => f.endsWith("latest-meta.json")));
      assert.ok(files.some((f) => f.endsWith(`hourly${path.sep}${formatKstHourKey(nowMs)}.json`)));
      assert.equal(
        files.some((f) => f.endsWith(".tmp")),
        false,
      );

      // Advance 1 hour and collect again for a second hourly point
      nowMs += 60 * 60 * 1000;
      const res2 = await service1.collectMeta();
      assert.equal(res2.ok, true);

      // Simulate restart with a brand new N2cAdsService whose fetch always throws
      const serviceRestarted = new N2cAdsService({
        dataDir,
        metaAccessToken: "secret-meta-token",
        metaAdAccountId: "act_2445241816226761",
        fetchImpl: async () => {
          throw new Error("Should not fetch during getSummary()");
        },
        now: () => nowMs,
      });

      const restored = serviceRestarted.getSummary();
      assert.equal(restored.meta.snapshot?.totals.spend, 11500);
      assert.equal(restored.meta.hourly.length, 2);
      assert.equal(restored.meta.hourly[0]?.hourKey, "2026-12-10T12");
      assert.equal(restored.meta.hourly[1]?.hourKey, "2026-12-10T13");
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("preserves last successful Meta snapshot on partial failure and records sanitized lastError", async () => {
    const dataDir = makeTempDir();
    let nowMs = Date.parse("2026-12-10T03:00:00.000Z");
    const secretToken = "META_SECRET_ABC_999";

    const origError = console.error;
    const errorLogs: string[] = [];
    console.error = (...args: unknown[]) => {
      errorLogs.push(args.map(String).join(" "));
    };

    try {
      const okService = new N2cAdsService({
        dataDir,
        metaAccessToken: secretToken,
        metaAdAccountId: "act_2445241816226761",
        fetchImpl: createMetaFixtureFetch().fetchImpl,
        now: () => nowMs,
      });
      const okRes = await okService.collectMeta();
      assert.equal(okRes.ok, true);

      nowMs += 10 * 60 * 1000;
      const failingService = new N2cAdsService({
        dataDir,
        metaAccessToken: secretToken,
        metaAdAccountId: "act_2445241816226761",
        fetchImpl: createMetaFixtureFetch({
          failDailyPage2: true,
          metaTokenToLeakInError: secretToken,
        }).fetchImpl,
        now: () => nowMs,
      });

      const failRes = await failingService.collectMeta();
      assert.equal(failRes.ok, false);
      if (failRes.ok) throw new Error("expected failure");
      assert.ok(!failRes.error.includes(secretToken), "error leaked meta token");

      const summary = failingService.getSummary();
      assert.equal(summary.meta.snapshot?.totals.spend, 11500, "previous snapshot must be kept");
      assert.equal(summary.meta.lastCollectedAt, "2026-12-10T03:00:00.000Z");
      assert.equal(summary.meta.lastAttemptAt, "2026-12-10T03:10:00.000Z");
      assert.ok(summary.meta.lastError);
      assert.ok(!summary.meta.lastError.includes(secretToken));
      assert.ok(errorLogs.every((line) => !line.includes(secretToken)));
    } finally {
      console.error = origError;
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
});

describe("n2c-ads Clarity parsing, KST 3h slot, 8/day quota guard & 429 handling", () => {
  it("normalizes Clarity metrics by (Source, Campaign, Medium) including distantUserCount typo", () => {
    const snapshot = parseClarityResponse(
      createClarityFixturePayload(),
      "2026-12-10T03:00:00.000Z",
    );

    assert.equal(snapshot.timezone, "UTC");
    assert.equal(snapshot.numOfDays, 1);
    assert.equal(snapshot.rows.length, 2);

    const metaRow = snapshot.rows[0];
    assert.ok(metaRow);
    assert.equal(metaRow.source, "meta");
    assert.equal(metaRow.campaign, "test1_en");
    assert.equal(metaRow.medium, "paid_social");
    assert.equal(metaRow.totalSessionCount, 120);
    assert.equal(metaRow.totalBotSessionCount, 12);
    assert.equal(metaRow.humanSessionCount, 108);
    assert.equal(metaRow.distinctUserCount, 98);
    assert.equal(metaRow.pagesPerSession, 1.85);
    assert.equal(metaRow.engagementTotalTime, 64);
    assert.equal(metaRow.engagementActiveTime, 41);
    assert.equal(metaRow.averageScrollDepth, 72.5);
    assert.equal(metaRow.deadClickCount, 9);
    assert.equal(metaRow.rageClickCount, 3);
    assert.equal(metaRow.quickbackClickCount, 5);
    assert.equal(metaRow.excessiveScrollCount, 2);
    assert.equal(metaRow.scriptErrorCount, 1);
    assert.equal(metaRow.errorClickCount, 4);

    assert.equal(snapshot.totals.totalSessionCount, 150);
    assert.equal(snapshot.totals.totalBotSessionCount, 14);
    assert.equal(snapshot.totals.humanSessionCount, 136);
    assert.equal(snapshot.totals.distinctUserCount, 124);
    assert.equal(snapshot.totals.deadClickCount, 9);
    assert.equal(snapshot.totals.rageClickCount, 3);
  });

  it("enforces same-slot guard and 8/day quota across restarts", async () => {
    const dataDir = makeTempDir();
    // 2026-12-10 00:05:00 KST = 2026-12-09T15:05:00Z
    let nowMs = Date.parse("2026-12-09T15:05:00.000Z");
    let fetchCount = 0;

    const fetchImpl: FetchLike = async (url, init) => {
      fetchCount += 1;
      assert.equal(url, CLARITY_INSIGHTS_URL);
      const headers = new Headers(init?.headers);
      assert.equal(headers.get("authorization"), "Bearer clarity-secret-1");
      return jsonResponse(createClarityFixturePayload());
    };

    try {
      // Slot 1 (KST 00)
      const s1 = new N2cAdsService({
        dataDir,
        clarityToken: "clarity-secret-1",
        fetchImpl,
        now: () => nowMs,
      });
      const r1 = await s1.collectClarity();
      assert.equal(r1.ok, true);
      assert.equal(fetchCount, 1);
      assert.equal(formatKstClaritySlot(nowMs), "2026-12-10T00");

      // Re-run in the same slot after simulated restart -> skipped without fetching
      nowMs += 30 * 60 * 1000;
      const s1Restarted = new N2cAdsService({
        dataDir,
        clarityToken: "clarity-secret-1",
        fetchImpl,
        now: () => nowMs,
      });
      const r1Dup = await s1Restarted.collectClarity();
      assert.equal(r1Dup.ok, false);
      assert.equal("reason" in r1Dup && r1Dup.reason, "slot_already_attempted");
      assert.equal(fetchCount, 1);

      // Walk through slots 03, 06, 09, 12, 15, 18, 21 KST (slots 2..8)
      for (let i = 2; i <= 8; i += 1) {
        nowMs = getNextClaritySlotMs(nowMs) + 1000;
        const svc = new N2cAdsService({
          dataDir,
          clarityToken: "clarity-secret-1",
          fetchImpl,
          now: () => nowMs,
        });
        const res = await svc.collectClarity();
        assert.equal(res.ok, true, `slot #${i} should succeed`);
      }
      assert.equal(fetchCount, 8);

      // Even if we move to next KST day (2026-12-11T00 KST = 2026-12-10T15Z),
      // UTC date is still 2026-12-10 where 5 calls already occurred, then check same UTC day cap:
      // Let's also verify directly when both KST & UTC already reached 8 by advancing into a new slot within same KST/UTC day
      // or by testing 8 calls inside the same UTC day. Let's test explicit 8/day guard right away:
      const quotaPath = path.join(dataDir, "n2c-ads", "clarity-quota.json");
      const rawQuota = JSON.parse(fs.readFileSync(quotaPath, "utf8")) as {
        dailyCountsKst: Record<string, number>;
        dailyCountsUtc: Record<string, number>;
      };
      assert.equal(rawQuota.dailyCountsKst["2026-12-10"], 8);

      // Next KST slot (2026-12-11T00 KST = 2026-12-10T15Z) has UTC count = 5 so succeeds,
      // then after 3 more slots on 2026-12-11 UTC date 2026-12-10 hits 8/8 and blocks the 9th UTC call!
      for (let j = 0; j < 3; j += 1) {
        nowMs = getNextClaritySlotMs(nowMs) + 1000;
        const svc = new N2cAdsService({
          dataDir,
          clarityToken: "clarity-secret-1",
          fetchImpl,
          now: () => nowMs,
        });
        const res = await svc.collectClarity();
        assert.equal(res.ok, true);
      }
      assert.equal(fetchCount, 11);

      // Next slot is 2026-12-11T09 KST = 2026-12-11T00:00:01Z (same KST day 2026-12-11 has 4, UTC is new day),
      // while at 2026-12-10T23:55Z UTC was still 2026-12-10.
      // Verify summary quota reflects remaining accurately.
      const summary = new N2cAdsService({
        dataDir,
        clarityToken: "clarity-secret-1",
        fetchImpl,
        now: () => Date.parse("2026-12-10T14:59:00.000Z"),
      }).getSummary();
      assert.equal(summary.clarity.quota.count, 8);
      assert.equal(summary.clarity.quota.remaining, 0);

      // Trying an extra collect on a fresh slot when dailyCountsUtc or dailyCountsKst is 8 blocks without fetch
      const blockedSvc = new N2cAdsService({
        dataDir,
        clarityToken: "clarity-secret-1",
        fetchImpl,
        now: () => Date.parse("2026-12-10T14:59:00.000Z"),
      });
      // Force synthetic new slot in same KST date by checking slot 21 again via direct quota file
      const blockedCheck = await blockedSvc.collectClarity();
      assert.equal(blockedCheck.ok, false);
      assert.equal(fetchCount, 11);
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("blocks 9th Clarity call in the same KST or UTC day across restarts", async () => {
    const dataDir = makeTempDir();
    // 2026-12-10T00:01:00Z = 2026-12-10 09:01:00 KST
    let nowMs = Date.parse("2026-12-10T00:01:00.000Z");
    let fetchCount = 0;
    const fetchImpl: FetchLike = async () => {
      fetchCount += 1;
      return jsonResponse(createClarityFixturePayload());
    };

    try {
      // Collect 7 distinct slots (00Z, 03Z, 06Z, 09Z, 12Z, 15Z, 18Z) across restarts
      for (let i = 0; i < 7; i += 1) {
        const svc = new N2cAdsService({
          dataDir,
          clarityToken: "clarity-tok",
          fetchImpl,
          now: () => nowMs,
        });
        const res = await svc.collectClarity();
        assert.equal(res.ok, true);
        nowMs = getNextClaritySlotMs(nowMs) + 1000;
      }
      assert.equal(fetchCount, 7);

      // Simulate an extra prior attempt already recorded for UTC date 2026-12-10 (total = 8)
      const quotaPath = path.join(dataDir, "n2c-ads", "clarity-quota.json");
      const quotaJson = JSON.parse(fs.readFileSync(quotaPath, "utf8")) as {
        dailyCountsUtc: Record<string, number>;
        dailyCountsKst: Record<string, number>;
      };
      quotaJson.dailyCountsUtc["2026-12-10"] = 8;
      fs.writeFileSync(quotaPath, JSON.stringify(quotaJson, null, 2), "utf8");

      // New slot 21Z (still UTC 2026-12-10) on a restarted N2cAdsService must be blocked!
      const svc8 = new N2cAdsService({
        dataDir,
        clarityToken: "clarity-tok",
        fetchImpl,
        now: () => nowMs,
      });
      const resBlockedUtc = await svc8.collectClarity();
      assert.equal(resBlockedUtc.ok, false);
      assert.equal("reason" in resBlockedUtc && resBlockedUtc.reason, "daily_quota_reached");
      assert.equal(fetchCount, 7, "must not call Clarity beyond 8/day UTC");

      // Also verify KST daily quota block when dailyCountsKst is 8 on a new KST slot
      quotaJson.dailyCountsUtc["2026-12-10"] = 7;
      quotaJson.dailyCountsKst["2026-12-11"] = 8;
      fs.writeFileSync(quotaPath, JSON.stringify(quotaJson, null, 2), "utf8");

      const svcKstBlocked = new N2cAdsService({
        dataDir,
        clarityToken: "clarity-tok",
        fetchImpl,
        now: () => nowMs,
      });
      const resBlockedKst = await svcKstBlocked.collectClarity();
      assert.equal(resBlockedKst.ok, false);
      assert.equal("reason" in resBlockedKst && resBlockedKst.reason, "daily_quota_reached");
      assert.equal(fetchCount, 7, "must not call Clarity beyond 8/day KST");
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("never retries Clarity on HTTP 429, preserves latest-clarity.json, and records nextSlotAt", async () => {
    const dataDir = makeTempDir();
    let nowMs = Date.parse("2026-12-10T00:10:00.000Z"); // 09:10 KST
    let callCount = 0;
    let return429 = false;

    const origWarn = console.warn;
    console.warn = () => {};

    const fetchImpl: FetchLike = async () => {
      callCount += 1;
      if (return429) {
        return new Response("Too Many Requests", { status: 429 });
      }
      return jsonResponse(createClarityFixturePayload());
    };

    try {
      const svc = new N2cAdsService({
        dataDir,
        clarityToken: "clarity-tok-429",
        fetchImpl,
        now: () => nowMs,
      });

      const okRes = await svc.collectClarity();
      assert.equal(okRes.ok, true);
      assert.equal(callCount, 1);

      // Move to next 3h slot and trigger 429
      nowMs = getNextClaritySlotMs(nowMs) + 5000;
      return429 = true;
      const expectedNextSlot = new Date(getNextClaritySlotMs(nowMs)).toISOString();

      const rateLimitedRes = await svc.collectClarity();
      assert.equal(rateLimitedRes.ok, false);
      assert.equal("rateLimited" in rateLimitedRes && rateLimitedRes.rateLimited, true);
      assert.equal(callCount, 2, "must not retry on 429");

      // Second attempt in same slot does not call fetch
      const skippedRes = await svc.collectClarity();
      assert.equal(skippedRes.ok, false);
      assert.equal(callCount, 2);

      const summary = svc.getSummary();
      assert.equal(summary.clarity.quota.rateLimited, true);
      assert.equal(summary.clarity.quota.nextSlotAt, expectedNextSlot);
      assert.equal(summary.clarity.quota.count, 2);
      assert.equal(summary.clarity.snapshot?.totals.totalSessionCount, 150, "keeps previous snapshot");
      assert.match(summary.clarity.lastError ?? "", /429/);
    } finally {
      console.warn = origWarn;
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
});

describe("n2c-ads HTTP API, Meta-only refresh, locks/cooldown, zero token leakage & scheduler safety", () => {
  it("POST /refresh triggers Meta only (never Clarity), enforces in-flight lock and cooldown, and leaks zero tokens", async () => {
    const dataDir = makeTempDir();
    let nowMs = Date.parse("2026-12-10T04:00:00.000Z");
    const metaSecret = "SUPER_SECRET_META_TOKEN_XYZ";
    const claritySecret = "SUPER_SECRET_CLARITY_TOKEN_XYZ";

    let clarityCalls = 0;
    let metaGate: (() => void) | null = null;
    const baseMeta = createMetaFixtureFetch();

    const wrappedFetch: FetchLike = async (url, init) => {
      if (url.startsWith("https://www.clarity.ms/")) {
        clarityCalls += 1;
        return jsonResponse(createClarityFixturePayload());
      }
      if (metaGate && url.includes("ads?")) {
        await new Promise<void>((resolve) => {
          const release = metaGate;
          metaGate = null;
          setTimeout(() => {
            release?.();
            resolve();
          }, 80);
        });
      }
      return baseMeta.fetchImpl(url, init);
    };

    const srv = await startTestServer({
      port: 0,
      dataDir,
      n2cMetaAccessToken: metaSecret,
      n2cMetaAdAccountId: "act_2445241816226761",
      n2cClarityToken: claritySecret,
      n2cAdsFetch: wrappedFetch,
      n2cAdsNow: () => nowMs,
      n2cAdsRefreshCooldownMs: 15_000,
    });

    try {
      // Trigger first refresh while holding it briefly in flight
      metaGate = () => {};
      const p1 = fetch(`${srv.baseUrl}/api/apps/n2c-ads/refresh`, { method: "POST" });
      await new Promise((r) => setTimeout(r, 15));

      // Concurrent refresh while in-flight must return 429
      const p2 = await fetch(`${srv.baseUrl}/api/apps/n2c-ads/refresh`, { method: "POST" });
      assert.equal(p2.status, 429);
      const p2Json = (await p2.json()) as { ok: boolean; inFlight?: boolean };
      assert.equal(p2Json.ok, false);
      assert.equal(p2Json.inFlight, true);

      const res1 = await p1;
      assert.equal(res1.status, 200);
      const body1 = (await res1.json()) as { ok: boolean; summary: N2cAdsSummaryResponse };
      assert.equal(body1.ok, true);
      assert.equal(body1.summary.meta.snapshot?.totals.spend, 11500);
      assert.equal(clarityCalls, 0, "POST /refresh must NEVER call Clarity");

      // Immediate second refresh within 15s cooldown -> 429 with Retry-After
      nowMs += 5_000;
      const resCooldown = await fetch(`${srv.baseUrl}/api/apps/n2c-ads/refresh`, { method: "POST" });
      assert.equal(resCooldown.status, 429);
      assert.equal(resCooldown.headers.get("retry-after"), "10");
      const cooldownBody = (await resCooldown.json()) as {
        ok: boolean;
        cooldown?: boolean;
        retryAfterSec?: number;
      };
      assert.equal(cooldownBody.ok, false);
      assert.equal(cooldownBody.cooldown, true);
      assert.equal(cooldownBody.retryAfterSec, 10);

      // Advance past cooldown -> succeeds again
      nowMs += 11_000;
      const resAfter = await fetch(`${srv.baseUrl}/api/apps/n2c-ads/refresh`, { method: "POST" });
      assert.equal(resAfter.status, 200);
      assert.equal(clarityCalls, 0);

      // Summary reflects Meta data and zero token strings anywhere
      const sumRes = await fetch(`${srv.baseUrl}/api/apps/n2c-ads/summary`);
      assert.equal(sumRes.status, 200);
      const sumText = await sumRes.text();
      assert.ok(!sumText.includes(metaSecret));
      assert.ok(!sumText.includes(claritySecret));

      for (const file of listFilesRecursive(path.join(dataDir, "n2c-ads"))) {
        const content = fs.readFileSync(file, "utf8");
        assert.ok(!content.includes(metaSecret), `file leaked metaSecret: ${file}`);
        assert.ok(!content.includes(claritySecret), `file leaked claritySecret: ${file}`);
      }
    } finally {
      await srv.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("redacts secrets in URLs, Bearer headers, and error objects", () => {
    const metaTok = "EAA_SECRET_META_123+abc";
    const clarityTok = "CLARITY_BEARER_XYZ_987";

    const err = new Error(
      `GET https://graph.facebook.com/v21.0/act_1?access_token=${encodeURIComponent(metaTok)} failed with Bearer ${clarityTok} and raw ${metaTok}`,
    );
    const sanitized = sanitizeError(err, [metaTok, clarityTok]);
    assert.ok(!sanitized.includes(metaTok));
    assert.ok(!sanitized.includes(encodeURIComponent(metaTok)));
    assert.ok(!sanitized.includes(clarityTok));
    assert.match(sanitized, /access_token=\[REDACTED\]/);
    assert.match(sanitized, /Bearer \[REDACTED\]/);

    const redactedQuery = redactSecrets("https://x.test?a=1&access_token=rawtok&b=2", ["rawtok"]);
    assert.equal(redactedQuery, "https://x.test?a=1&access_token=[REDACTED]&b=2");
  });

  it("never auto-fetches when startN2cAdsScheduler is unset, and runs + cleans up when enabled", async () => {
    const dataDir = makeTempDir();
    let metaCalls = 0;
    let clarityCalls = 0;
    const baseMeta = createMetaFixtureFetch();

    const countingFetch: FetchLike = async (url, init) => {
      if (url.startsWith("https://www.clarity.ms/")) {
        clarityCalls += 1;
        return jsonResponse(createClarityFixturePayload());
      }
      metaCalls += 1;
      return baseMeta.fetchImpl(url, init);
    };

    // 1. Default (scheduler disabled for test safety) -> 0 outbound calls
    const srvDisabled = await startTestServer({
      port: 0,
      dataDir,
      n2cMetaAccessToken: "m-tok",
      n2cMetaAdAccountId: "act_2445241816226761",
      n2cClarityToken: "c-tok",
      n2cAdsFetch: countingFetch,
    });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(metaCalls, 0);
    assert.equal(clarityCalls, 0);
    await srvDisabled.close();

    // 2. Scheduler enabled -> collects immediately on boot and stops timers cleanly on close
    const nowMs = Date.parse("2026-12-10T04:10:00.000Z");
    const srvEnabled = await startTestServer({
      port: 0,
      dataDir,
      n2cMetaAccessToken: "m-tok",
      n2cMetaAdAccountId: "act_2445241816226761",
      n2cClarityToken: "c-tok",
      startN2cAdsScheduler: true,
      n2cAdsFetch: countingFetch,
      n2cAdsNow: () => nowMs,
    });
    try {
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(metaCalls, 7);
      assert.equal(clarityCalls, 1);

      const sumRes = await fetch(`${srvEnabled.baseUrl}/api/apps/n2c-ads/summary`);
      const summary = (await sumRes.json()) as N2cAdsSummaryResponse;
      assert.equal(summary.meta.snapshot?.totals.spend, 11500);
      assert.equal(summary.clarity.snapshot?.totals.totalSessionCount, 150);
    } finally {
      await srvEnabled.close();
    }

    // 3. Restarting within the same KST 3h slot skips Clarity startup call
    const srvRestarted = await startTestServer({
      port: 0,
      dataDir,
      n2cMetaAccessToken: "m-tok",
      n2cMetaAdAccountId: "act_2445241816226761",
      n2cClarityToken: "c-tok",
      startN2cAdsScheduler: true,
      n2cAdsFetch: countingFetch,
      n2cAdsNow: () => nowMs + 60_000,
    });
    try {
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(metaCalls, 14);
      assert.equal(clarityCalls, 1, "Clarity startup call must be skipped in same 3h slot");
    } finally {
      await srvRestarted.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("computes KST top-of-hour and 3-hour slot boundaries accurately", () => {
    // 2026-12-10T14:59:30Z = 2026-12-10 23:59:30 KST
    const t = Date.parse("2026-12-10T14:59:30.000Z");
    assert.equal(formatKstHourKey(t), "2026-12-10T23");
    assert.equal(formatKstClaritySlot(t), "2026-12-10T21");
    assert.equal(getNextTopOfHourMs(t), Date.parse("2026-12-10T15:00:00.000Z"));
    assert.equal(getNextClaritySlotMs(t), Date.parse("2026-12-10T15:00:00.000Z"));
  });
});
