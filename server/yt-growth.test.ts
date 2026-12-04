import assert from "node:assert/strict";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import {
  computeGrowthScore,
  getSnapshotsFilePath,
  pyRound,
  WEIGHTS,
  type YtGrowthSnapshot,
} from "./apps/yt-growth.js";
import { createServer, loadConfig } from "./index.js";

async function startTestServer(
  dataDir: string,
  ytGrowthIngestToken?: string,
): Promise<{
  baseUrl: string;
  close: () => Promise<void>;
}> {
  const server = createServer({
    port: 0,
    dataDir,
    ...(ytGrowthIngestToken !== undefined ? { ytGrowthIngestToken } : {}),
  });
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

describe("pyRound & computeGrowthScore (Python parity)", () => {
  it("matches Python IEEE-754 round-half-to-even edge cases", () => {
    assert.equal(pyRound(0, 1), 0);
    assert.equal(pyRound(1.25, 1), 1.2);
    assert.equal(pyRound(1.35, 1), 1.4);
    assert.equal(pyRound(50.25, 1), 50.2);
    assert.equal(pyRound(50.35, 1), 50.4);
    assert.equal(pyRound(0.15, 1), 0.1);
    assert.equal(pyRound(2.675, 2), 2.67);
    assert.equal(pyRound(12.345, 2), 12.35);
    assert.equal(pyRound(99.95, 1), 100);
  });

  it("matches Python score() on typical channel snapshot", () => {
    const result = computeGrowthScore({
      week_end: "2026-11-30",
      p7: { views: 820, subs: 4, watch_hours: 11.2 },
      p28: { views: 3200, subs: 18, watch_hours: 42.5 },
      p90: { views: 7500, subs: 45, watch_hours: 98.0 },
      total_subs: 120,
      returning_pct: 8.5,
      traffic: { shorts_feed: 62.4, browse: 12.1, suggested: 8.3 },
    });

    assert.deepEqual(result, {
      components: {
        momentum: 73.0,
        subs: 82.4,
        engagement: 79.7,
        loyalty: 28.3,
        discovery: 82.8,
      },
      score: 71.5,
      derived: {
        r28: 1.65,
        r7: 1.02,
        sub_growth_pct: 17.6,
        subs_per_1k: 5.62,
        sec_per_view: 47.8,
      },
    });
  });

  it("matches Python score() on zero/minimal snapshot", () => {
    const result = computeGrowthScore({
      week_end: "2026-11-02",
      p7: { views: 0 },
      p28: { views: 0 },
      p90: { views: 0 },
    });

    assert.deepEqual(result, {
      components: {
        momentum: 50.0,
        subs: 0.0,
        engagement: 0.0,
        loyalty: 0.0,
        discovery: 0.0,
      },
      score: 12.5,
      derived: {
        r28: 1,
        r7: 1,
        sub_growth_pct: 0,
        subs_per_1k: 0,
        sec_per_view: 0,
      },
    });
  });

  it("matches Python score() on clamped maximums and v90 <= v28", () => {
    const result = computeGrowthScore({
      week_end: "2026-12-07",
      p7: { views: 5000, subs: 50 },
      p28: { views: 10000, subs: 80, watch_hours: 250 },
      p90: { views: 10000, subs: 80, watch_hours: 250 },
      total_subs: 100,
      returning_pct: 45,
      traffic: { shorts_feed: 70, browse: 25, suggested: 20 },
    });

    assert.deepEqual(result, {
      components: {
        momentum: 65.0,
        subs: 100.0,
        engagement: 100.0,
        loyalty: 100.0,
        discovery: 100.0,
      },
      score: 91.2,
      derived: {
        r28: 1,
        r7: 2.0,
        sub_growth_pct: 400.0,
        subs_per_1k: 8.0,
        sec_per_view: 90.0,
      },
    });
  });

  it("matches Python score() when base <= 0 (total_subs === p28.subs)", () => {
    const result = computeGrowthScore({
      week_end: "2026-11-09",
      p7: { views: 100, subs: -1 },
      p28: { views: 1000, subs: 10, watch_hours: 5.5 },
      p90: { views: 5000, subs: 20 },
      total_subs: 10,
      returning_pct: 0,
      traffic: { shorts_feed: 10 },
    });

    assert.deepEqual(result, {
      components: {
        momentum: 25.4,
        subs: 40.0,
        engagement: 33.0,
        loyalty: 0.0,
        discovery: 10,
      },
      score: 24.4,
      derived: {
        r28: 0.55,
        r7: 0.4,
        sub_growth_pct: 0,
        subs_per_1k: 10.0,
        sec_per_view: 19.8,
      },
    });
  });

  it("matches Python score() on round-half-to-even tie values", () => {
    const result = computeGrowthScore({
      week_end: "2026-11-16",
      p7: { views: 250 },
      p28: { views: 1000, subs: 3, watch_hours: 10 },
      p90: { views: 3214, subs: 10 },
      total_subs: 103,
      returning_pct: 15.075,
      traffic: { shorts_feed: 50.25 },
    });

    assert.deepEqual(result, {
      components: {
        momentum: 50.0,
        subs: 47.2,
        engagement: 60.0,
        loyalty: 50.2,
        discovery: 50.2,
      },
      score: 51.4,
      derived: {
        r28: 1.0,
        r7: 1.0,
        sub_growth_pct: 3.0,
        subs_per_1k: 3.0,
        sec_per_view: 36.0,
      },
    });
  });
});

describe("yt-growth HTTP API (/api/apps/yt-growth/snapshots)", () => {
  const TOKEN = "yt-growth-secret-token";
  let dataDir = "";
  let baseUrl = "";
  let closeServer: (() => Promise<void>) | undefined;

  beforeEach(async () => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "miniapp-yt-growth-test-"));
    const started = await startTestServer(dataDir, TOKEN);
    baseUrl = started.baseUrl;
    closeServer = started.close;
  });

  after(async () => {
    if (closeServer) {
      await closeServer();
    }
    if (dataDir) {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  async function cleanupAfterEach(): Promise<void> {
    if (closeServer) {
      await closeServer();
      closeServer = undefined;
    }
    if (dataDir) {
      fs.rmSync(dataDir, { recursive: true, force: true });
      dataDir = "";
    }
  }

  it("returns empty snapshots with weights and Cache-Control: no-store initially", async () => {
    try {
      const res = await fetch(`${baseUrl}/api/apps/yt-growth/snapshots`);
      assert.equal(res.status, 200);
      assert.equal(res.headers.get("cache-control"), "no-store");
      assert.match(res.headers.get("content-type") ?? "", /application\/json/);

      const body = (await res.json()) as {
        weights: typeof WEIGHTS;
        snapshots: unknown[];
      };
      assert.deepEqual(body, {
        weights: WEIGHTS,
        snapshots: [],
      });

      const headRes = await fetch(`${baseUrl}/api/apps/yt-growth/snapshots`, {
        method: "HEAD",
      });
      assert.equal(headRes.status, 200);
      assert.equal(headRes.headers.get("cache-control"), "no-store");
      assert.equal(await headRes.text(), "");
    } finally {
      await cleanupAfterEach();
    }
  });

  it("upserts snapshots by week_end, sorts ascending, stores atomically, and preserves extra fields", async () => {
    try {
      const week2 = {
        week_end: "2026-11-30",
        p7: { views: 820, subs: 4, watch_hours: 11.2 },
        p28: { views: 3200, subs: 18, watch_hours: 42.5 },
        p90: { views: 7500, subs: 45, watch_hours: 98.0 },
        total_subs: 120,
        returning_pct: 8.5,
        new_viewer_pct: 91.5,
        monthly_viewers: 2100,
        uploads_7d: 3,
        shorts_48h_avg: 710,
        traffic: { shorts_feed: 62.4, browse: 12.1, suggested: 8.3 },
        uploads: [{ title: "Test Guitar Riff", format: "Shorts", published: "2026-11-28", views: 710 }],
      };
      const week1 = {
        week_end: "2026-11-23",
        p7: { views: 500, subs: 2, watch_hours: 6.0 },
        p28: { views: 2100, subs: 10, watch_hours: 28.0 },
        p90: { views: 6000, subs: 35, watch_hours: 80.0 },
        total_subs: 116,
        returning_pct: 6.0,
        traffic: { shorts_feed: 55.0, browse: 10.0, suggested: 5.0 },
      };

      // Insert newer week first
      const post1 = await fetch(`${baseUrl}/api/apps/yt-growth/snapshots`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${TOKEN}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(week2),
      });
      assert.equal(post1.status, 200);
      assert.equal(post1.headers.get("cache-control"), "no-store");
      const post1Body = (await post1.json()) as {
        ok: boolean;
        week_end: string;
        score: number;
        components: Record<string, number>;
        derived: Record<string, number>;
      };
      assert.equal(post1Body.ok, true);
      assert.equal(post1Body.week_end, "2026-11-30");
      assert.equal(post1Body.score, 71.5);

      // Insert older week second
      const post2 = await fetch(`${baseUrl}/api/apps/yt-growth/snapshots`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${TOKEN}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(week1),
      });
      assert.equal(post2.status, 200);

      // Upsert week2 with updated views
      const updatedWeek2 = {
        ...week2,
        p7: { views: 900, subs: 5, watch_hours: 12.0 },
      };
      const post3 = await fetch(`${baseUrl}/api/apps/yt-growth/snapshots`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${TOKEN}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(updatedWeek2),
      });
      assert.equal(post3.status, 200);

      // Verify GET ordering and deduplication
      const getRes = await fetch(`${baseUrl}/api/apps/yt-growth/snapshots`);
      assert.equal(getRes.status, 200);
      const getBody = (await getRes.json()) as {
        weights: typeof WEIGHTS;
        snapshots: Array<YtGrowthSnapshot & { score: number; components: unknown; derived: unknown }>;
      };

      assert.equal(getBody.snapshots.length, 2);
      assert.deepEqual(
        getBody.snapshots.map((s) => s.week_end),
        ["2026-11-23", "2026-11-30"],
      );
      assert.equal(getBody.snapshots[1]?.p7.views, 900);
      assert.equal(getBody.snapshots[1]?.uploads_7d, 3);
      assert.deepEqual(getBody.snapshots[1]?.uploads, week2.uploads);
      assert.match(getBody.snapshots[1]?.received_at ?? "", /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);

      // Verify file on disk and absence of .tmp file
      const filePath = getSnapshotsFilePath(dataDir);
      assert.ok(fs.existsSync(filePath));
      assert.ok(!fs.existsSync(`${filePath}.tmp`));
      const persisted = JSON.parse(fs.readFileSync(filePath, "utf8")) as YtGrowthSnapshot[];
      assert.deepEqual(
        persisted.map((s) => s.week_end),
        ["2026-11-23", "2026-11-30"],
      );
    } finally {
      await cleanupAfterEach();
    }
  });

  it("reads and sorts pre-existing Python-generated snapshots.json files", async () => {
    try {
      const filePath = getSnapshotsFilePath(dataDir);
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      const legacyRows: YtGrowthSnapshot[] = [
        {
          week_end: "2026-11-30",
          received_at: "2026-12-01T00:00:05+00:00",
          p7: { views: 820, subs: 4, watch_hours: 11.2 },
          p28: { views: 3200, subs: 18, watch_hours: 42.5 },
          p90: { views: 7500, subs: 45, watch_hours: 98.0 },
          total_subs: 120,
          returning_pct: 8.5,
          traffic: { shorts_feed: 62.4, browse: 12.1, suggested: 8.3 },
        },
        {
          week_end: "2026-11-16",
          received_at: "2026-11-17T00:00:05+00:00",
          p7: { views: 400, subs: 1 },
          p28: { views: 1500, subs: 5, watch_hours: 18.0 },
          p90: { views: 4500, subs: 20 },
          total_subs: 102,
          returning_pct: 5.0,
          traffic: { shorts_feed: 40.0 },
        },
      ];
      fs.writeFileSync(filePath, JSON.stringify(legacyRows, null, 1), "utf8");

      const res = await fetch(`${baseUrl}/api/apps/yt-growth/snapshots`);
      assert.equal(res.status, 200);
      const body = (await res.json()) as {
        snapshots: Array<YtGrowthSnapshot & { score: number }>;
      };
      assert.deepEqual(
        body.snapshots.map((s) => s.week_end),
        ["2026-11-16", "2026-11-30"],
      );
      assert.equal(body.snapshots[0]?.received_at, "2026-11-17T00:00:05+00:00");
      assert.equal(body.snapshots[1]?.score, 71.5);
    } finally {
      await cleanupAfterEach();
    }
  });

  it("returns 401 when bearer token is missing or mismatched", async () => {
    try {
      const validPayload = {
        week_end: "2026-11-30",
        p7: { views: 100 },
        p28: { views: 400 },
        p90: { views: 1200 },
      };

      const noHeader = await fetch(`${baseUrl}/api/apps/yt-growth/snapshots`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(validPayload),
      });
      assert.equal(noHeader.status, 401);
      assert.equal(noHeader.headers.get("cache-control"), "no-store");

      const wrongToken = await fetch(`${baseUrl}/api/apps/yt-growth/snapshots`, {
        method: "POST",
        headers: {
          Authorization: "Bearer wrong-token",
          "Content-Type": "application/json",
        },
        body: JSON.stringify(validPayload),
      });
      assert.equal(wrongToken.status, 401);

      const prefixMismatch = await fetch(`${baseUrl}/api/apps/yt-growth/snapshots`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${TOKEN}extra`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(validPayload),
      });
      assert.equal(prefixMismatch.status, 401);

      const basicAuth = await fetch(`${baseUrl}/api/apps/yt-growth/snapshots`, {
        method: "POST",
        headers: {
          Authorization: `Basic ${TOKEN}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(validPayload),
      });
      assert.equal(basicAuth.status, 401);
    } finally {
      await cleanupAfterEach();
    }
  });

  it("returns 400 on invalid JSON, bad week_end dates, or missing p7/p28/p90.views, and 405 on unsupported methods", async () => {
    try {
      const badBodies: unknown[] = [
        "{not-json",
        [],
        "string",
        null,
        { p7: { views: 1 }, p28: { views: 1 }, p90: { views: 1 } },
        { week_end: "2026-1-5", p7: { views: 1 }, p28: { views: 1 }, p90: { views: 1 } },
        { week_end: "2026-13-01", p7: { views: 1 }, p28: { views: 1 }, p90: { views: 1 } },
        { week_end: "2026-02-30", p7: { views: 1 }, p28: { views: 1 }, p90: { views: 1 } },
        { week_end: "2025-02-29", p7: { views: 1 }, p28: { views: 1 }, p90: { views: 1 } },
        { week_end: "2026-11-30", p28: { views: 1 }, p90: { views: 1 } },
        { week_end: "2026-11-30", p7: {}, p28: { views: 1 }, p90: { views: 1 } },
        { week_end: "2026-11-30", p7: { views: "100" }, p28: { views: 1 }, p90: { views: 1 } },
        { week_end: "2026-11-30", p7: { views: 1 }, p28: null, p90: { views: 1 } },
        { week_end: "2026-11-30", p7: { views: 1 }, p28: { views: 1 }, p90: [] },
      ];

      for (const bad of badBodies) {
        const res = await fetch(`${baseUrl}/api/apps/yt-growth/snapshots`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${TOKEN}`,
            "Content-Type": "application/json",
          },
          body: typeof bad === "string" && bad.startsWith("{") ? bad : JSON.stringify(bad),
        });
        assert.equal(res.status, 400, `Expected 400 for body ${JSON.stringify(bad)}`);
        assert.equal(res.headers.get("cache-control"), "no-store");
      }

      // Leap year date must be accepted
      const leapRes = await fetch(`${baseUrl}/api/apps/yt-growth/snapshots`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${TOKEN}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          week_end: "2024-02-29",
          p7: { views: 10 },
          p28: { views: 40 },
          p90: { views: 120 },
        }),
      });
      assert.equal(leapRes.status, 200);

      // Unsupported HTTP methods
      const delRes = await fetch(`${baseUrl}/api/apps/yt-growth/snapshots`, { method: "DELETE" });
      assert.equal(delRes.status, 405);
      assert.equal(delRes.headers.get("allow"), "GET, HEAD, POST");
    } finally {
      await cleanupAfterEach();
    }
  });
});

describe("yt-growth token env fallback & app registry/static serving", () => {
  let dataDir = "";

  before(() => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "miniapp-yt-growth-env-"));
  });

  after(() => {
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  it("rejects POST with 401 when neither YT_GROWTH_INGEST_TOKEN nor INGEST_TOKEN is set", async () => {
    const prevYt = process.env.YT_GROWTH_INGEST_TOKEN;
    const prevIngest = process.env.INGEST_TOKEN;
    delete process.env.YT_GROWTH_INGEST_TOKEN;
    delete process.env.INGEST_TOKEN;

    const srv = await startTestServer(dataDir);
    try {
      const res = await fetch(`${srv.baseUrl}/api/apps/yt-growth/snapshots`, {
        method: "POST",
        headers: {
          Authorization: "Bearer anything",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          week_end: "2026-11-30",
          p7: { views: 10 },
          p28: { views: 40 },
          p90: { views: 100 },
        }),
      });
      assert.equal(res.status, 401);
    } finally {
      await srv.close();
      if (prevYt !== undefined) process.env.YT_GROWTH_INGEST_TOKEN = prevYt;
      if (prevIngest !== undefined) process.env.INGEST_TOKEN = prevIngest;
    }
  });

  it("supports INGEST_TOKEN fallback and prioritizes YT_GROWTH_INGEST_TOKEN", () => {
    const fallbackCfg = loadConfig({ INGEST_TOKEN: "fallback-tok" });
    assert.equal(fallbackCfg.ytGrowthIngestToken, "fallback-tok");

    const preferredCfg = loadConfig({
      INGEST_TOKEN: "fallback-tok",
      YT_GROWTH_INGEST_TOKEN: "specific-tok",
    });
    assert.equal(preferredCfg.ytGrowthIngestToken, "specific-tok");
  });

  it("registers yt-growth in /api/apps and /apps, and serves /apps/yt-growth/", async () => {
    const srv = await startTestServer(dataDir, "tok");
    try {
      const apiApps = await fetch(`${srv.baseUrl}/api/apps`);
      assert.equal(apiApps.status, 200);
      const appsJson = (await apiApps.json()) as {
        apps: Array<{ name: string; title: string; visibility: string }>;
      };
      const entry = appsJson.apps.find((a) => a.name === "yt-growth");
      assert.ok(entry, "yt-growth must be listed in /api/apps");
      assert.equal(entry.title, "YouTube 채널 성장도");
      assert.equal(entry.visibility, "public");

      const hubRes = await fetch(`${srv.baseUrl}/apps`);
      assert.equal(hubRes.status, 200);
      const hubHtml = await hubRes.text();
      assert.ok(hubHtml.includes('href="/apps/yt-growth/"'));
      assert.ok(hubHtml.includes("YouTube 채널 성장도"));

      const redirRes = await fetch(`${srv.baseUrl}/apps/yt-growth`, { redirect: "manual" });
      assert.equal(redirRes.status, 302);
      assert.equal(redirRes.headers.get("location"), "/apps/yt-growth/");

      const pageRes = await fetch(`${srv.baseUrl}/apps/yt-growth/`);
      assert.equal(pageRes.status, 200);
      assert.match(pageRes.headers.get("content-type") ?? "", /text\/html/);
      const pageHtml = await pageRes.text();
      assert.ok(pageHtml.includes("/api/apps/yt-growth/snapshots"));
      assert.ok(pageHtml.includes('href="/apps"'));
    } finally {
      await srv.close();
    }
  });
});
