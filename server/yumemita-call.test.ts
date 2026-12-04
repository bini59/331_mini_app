import assert from "node:assert/strict";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { after, before, describe, it } from "node:test";
import { loadApps } from "./apps.js";
import { createServer } from "./index.js";

interface TimestampEntry {
  seconds: number;
  label: string;
}

interface SongVideo {
  label: string;
  videoId: string;
  timestamps: TimestampEntry[];
}

type SongTier = "S" | "A" | "B" | "C";

interface SongItem {
  id: string;
  tier: SongTier;
  titleJa: string;
  titleKo: string;
  slug: string;
  hasCall?: boolean;
  callSummary: string;
  memo: string;
  videos: SongVideo[];
}

interface DefaultGuide {
  version: number;
  members: Array<{ role: string; name: string; colorName: string; colorHex: string }>;
  commonVideo: {
    title: string;
    description: string;
    videoId: string;
    timestamps: TimestampEntry[];
  };
  songs: SongItem[];
}

interface HelpersModule {
  extractYouTubeId: (input: string) => string | null;
  buildYouTubeEmbedUrl: (
    videoId: string,
    opts?: { startSeconds?: number | null; autoplay?: boolean },
  ) => string | null;
  buildYouTubeThumbUrl: (videoId: string) => string | null;
  buildYouTubeWatchUrl: (videoId: string, startSeconds?: number | null) => string | null;
  buildCheersUrl: (slug: string) => string | null;
  formatSeconds: (seconds: number) => string;
  parseTimestamp: (input: string | number) => number | null;
  filterSongs: (songs: SongItem[], opts?: { tier?: string; query?: string }) => SongItem[];
  computeProgress: (
    songs: SongItem[],
    learnedIds: Set<string> | string[],
  ) => {
    total: number;
    learned: number;
    percent: number;
    byTier: Record<SongTier, { total: number; learned: number; percent: number }>;
  };
  moveSongInTier: (songs: SongItem[], songId: string, direction: number) => SongItem[];
  changeSongTier: (songs: SongItem[], songId: string, nextTier: SongTier) => SongItem[];
  hasSongCall: (song: Partial<SongItem>) => boolean;
  normalizeGuideData: (raw: unknown, fallback: DefaultGuide) => DefaultGuide | null;
  generateSongId: (titleJa: string, existingIds?: Iterable<string>) => string;
}

const APP_DIR = path.resolve(process.cwd(), "apps", "yumemita-call");
const helpersUrl = pathToFileURL(path.join(APP_DIR, "helpers.js")).href;

async function loadHelpers(): Promise<HelpersModule> {
  return (await import(helpersUrl)) as HelpersModule;
}

function loadDefaultGuide(): DefaultGuide {
  const raw = fs.readFileSync(path.join(APP_DIR, "default-songs.json"), "utf8");
  return JSON.parse(raw) as DefaultGuide;
}

describe("yumemita-call manifest and default-songs.json", () => {
  it("registers yumemita-call as a public app in loadApps", () => {
    const apps = loadApps(path.resolve(process.cwd(), "apps"));
    const app = apps.find((entry) => entry.manifest.name === "yumemita-call");
    assert.ok(app, "yumemita-call should be loaded by loadApps");
    assert.equal(app.manifest.visibility, "public");
    assert.ok(app.manifest.title.length > 0);
  });

  it("contains 5 members, common video, and 32 valid songs (6 S, 9 A, 8 B, 9 C)", () => {
    const guide = loadDefaultGuide();
    assert.equal(guide.members.length, 5);
    assert.equal(guide.commonVideo.videoId, "yw2v0uH4RQw");
    assert.equal(guide.songs.length, 32);

    const tierCounts: Record<SongTier, number> = { S: 0, A: 0, B: 0, C: 0 };
    const seenIds = new Set<string>();
    const youtubeIdRe = /^[A-Za-z0-9_-]{11}$/;

    for (const song of guide.songs) {
      assert.ok(song.id.length > 0);
      assert.equal(seenIds.has(song.id), false, `duplicate song id: ${song.id}`);
      seenIds.add(song.id);

      assert.ok(song.tier === "S" || song.tier === "A" || song.tier === "B" || song.tier === "C");
      tierCounts[song.tier] += 1;

      assert.ok(song.titleJa.length > 0);
      assert.ok(song.slug.length > 0);
      assert.ok(song.callSummary.length > 0);
      assert.ok(Array.isArray(song.videos));

      for (const vid of song.videos) {
        assert.ok(vid.label.length > 0);
        assert.match(vid.videoId, youtubeIdRe, `invalid videoId for ${song.id}: ${vid.videoId}`);
      }
    }

    assert.deepEqual(tierCounts, { S: 6, A: 9, B: 8, C: 9 });

    const bySlug = new Map(guide.songs.map((song) => [song.slug, song]));
    assert.equal(bySlug.get("myu-tantomyu-tanto")?.tier, "A");
    assert.equal(bySlug.get("FaceTheNext")?.tier, "A");
    assert.equal(bySlug.get("FaceTheNext")?.videos[0]?.videoId, "vuMUMWARZ4g");

    const expectedCTierSlugs = [
      "YoUkNOwtheoverture",
      "yawayawaNERDtyoFreQuency",
      "ichibannohikari",
      "utyuunofushigi",
      "yumehatrueend",
      "inmywords",
      "nikoichimirai",
      "telepathy",
      "ainomugen",
    ];
    for (const slug of expectedCTierSlugs) {
      assert.equal(bySlug.get(slug)?.tier, "C", `${slug} should be in C tier`);
    }
    assert.equal(bySlug.get("yumehatrueend")?.videos[0]?.videoId, "3m6JMKsF2x8");
    assert.equal(bySlug.get("inmywords")?.videos[0]?.videoId, "keIRgf-YfSI");
    assert.equal(bySlug.get("telepathy")?.videos[0]?.videoId, "GN_0T7cClGM");

    const noCallSongs = guide.songs.filter((song) => song.hasCall === false);
    assert.deepEqual(
      noCallSongs.map((song) => song.slug),
      ["telepathy", "ainomugen"],
    );
  });
});

describe("yumemita-call helpers", () => {
  let h: HelpersModule;
  let guide: DefaultGuide;

  before(async () => {
    h = await loadHelpers();
    guide = loadDefaultGuide();
  });

  it("extracts YouTube IDs from raw IDs and URL formats", () => {
    assert.equal(h.extractYouTubeId("H9xPwuiHVVg"), "H9xPwuiHVVg");
    assert.equal(h.extractYouTubeId("https://www.youtube.com/watch?v=yw2v0uH4RQw&t=12s"), "yw2v0uH4RQw");
    assert.equal(h.extractYouTubeId("https://youtu.be/rfA_P10FGQQ?si=abc"), "rfA_P10FGQQ");
    assert.equal(h.extractYouTubeId("https://www.youtube.com/shorts/ASIgvee-Cag"), "ASIgvee-Cag");
    assert.equal(h.extractYouTubeId("https://www.youtube-nocookie.com/embed/W4ib6g0KeZI"), "W4ib6g0KeZI");
    assert.equal(h.extractYouTubeId("https://example.com/watch?v=H9xPwuiHVVg"), null);
    assert.equal(h.extractYouTubeId("not-an-id"), null);
  });

  it("builds youtube-nocookie embed URLs with optional start & autoplay", () => {
    assert.equal(
      h.buildYouTubeEmbedUrl("H9xPwuiHVVg"),
      "https://www.youtube-nocookie.com/embed/H9xPwuiHVVg?rel=0",
    );
    assert.equal(
      h.buildYouTubeEmbedUrl("H9xPwuiHVVg", { startSeconds: 95, autoplay: true }),
      "https://www.youtube-nocookie.com/embed/H9xPwuiHVVg?start=95&autoplay=1&rel=0",
    );
    assert.equal(h.buildYouTubeEmbedUrl("bad"), null);
  });

  it("formats and parses timestamps cleanly", () => {
    assert.equal(h.formatSeconds(0), "0:00");
    assert.equal(h.formatSeconds(65), "1:05");
    assert.equal(h.formatSeconds(3661), "1:01:01");

    assert.equal(h.parseTimestamp("0:00"), 0);
    assert.equal(h.parseTimestamp("1:35"), 95);
    assert.equal(h.parseTimestamp("1:02:05"), 3725);
    assert.equal(h.parseTimestamp("90"), 90);
    assert.equal(h.parseTimestamp("1m30s"), 90);
    assert.equal(h.parseTimestamp("1:75"), null);
    assert.equal(h.parseTimestamp("abc"), null);
  });

  it("builds yumemita-cheers.com URLs", () => {
    assert.equal(
      h.buildCheersUrl("Commignitestheheart"),
      "https://yumemita-cheers.com/cheers/Commignitestheheart",
    );
    assert.equal(h.buildCheersUrl("  "), null);
  });

  it("filters songs by tier and Japanese/Korean/call keyword query", () => {
    const sOnly = h.filterSongs(guide.songs, { tier: "S" });
    assert.equal(sOnly.length, 6);

    const cOnly = h.filterSongs(guide.songs, { tier: "C" });
    assert.equal(cOnly.length, 9);

    const byKo = h.filterSongs(guide.songs, { query: "한계현실" });
    assert.equal(byKo.length, 1);
    assert.equal(byKo[0]?.slug, "genkai_genjitsu_survival_angel");

    const byJa = h.filterSongs(guide.songs, { query: "真夜中遊園地" });
    assert.equal(byJa.length, 1);
    assert.equal(byJa[0]?.slug, "mayonakayuenchi");

    const byCall = h.filterSongs(guide.songs, { tier: "S", query: "노노짱" });
    assert.equal(byCall.length, 1);
    assert.equal(byCall[0]?.slug, "dongaragasshan");

    const byNoCall = h.filterSongs(guide.songs, { query: "콜 없음" });
    assert.deepEqual(
      byNoCall.map((s) => s.slug),
      ["telepathy", "ainomugen"],
    );

    const byNewA = h.filterSongs(guide.songs, { tier: "A", query: "みゅーたんとミュータント" });
    assert.equal(byNewA.length, 1);
    assert.equal(byNewA[0]?.slug, "myu-tantomyu-tanto");

    const byNewC = h.filterSongs(guide.songs, { tier: "C", query: "니코이치" });
    assert.equal(byNewC.length, 1);
    assert.equal(byNewC[0]?.slug, "nikoichimirai");
  });

  it("computes overall and tier progress ignoring stale IDs", () => {
    const progress = h.computeProgress(guide.songs, [
      "commignitestheheart",
      "dongaragasshan",
      "mugen-my-world",
      "telepathy",
      "non-existent-id",
    ]);
    assert.equal(progress.total, 32);
    assert.equal(progress.learned, 4);
    assert.equal(progress.percent, Math.round((4 / 32) * 100));
    assert.deepEqual(progress.byTier.S, { total: 6, learned: 2, percent: 33 });
    assert.deepEqual(progress.byTier.A, { total: 9, learned: 1, percent: 11 });
    assert.deepEqual(progress.byTier.B, { total: 8, learned: 0, percent: 0 });
    assert.deepEqual(progress.byTier.C, { total: 9, learned: 1, percent: 11 });
  });

  it("moves songs within tier and changes tiers cleanly", () => {
    const movedDown = h.moveSongInTier(guide.songs, "commignitestheheart", 1);
    assert.equal(movedDown[0]?.id, "genkai-genjitsu-survival-angel");
    assert.equal(movedDown[1]?.id, "commignitestheheart");

    const movedToC = h.changeSongTier(guide.songs, "commignitestheheart", "C");
    const sCount = movedToC.filter((s) => s.tier === "S").length;
    const cSongs = movedToC.filter((s) => s.tier === "C");
    assert.equal(sCount, 5);
    assert.equal(cSongs.length, 10);
    assert.equal(cSongs[cSongs.length - 1]?.id, "commignitestheheart");

    const movedCUp = h.moveSongInTier(guide.songs, "ainomugen", -1);
    const cAfterMove = movedCUp.filter((s) => s.tier === "C");
    assert.equal(cAfterMove[cAfterMove.length - 2]?.id, "ainomugen");
    assert.equal(cAfterMove[cAfterMove.length - 1]?.id, "telepathy");
  });

  it("normalizes valid guide payloads including C tier and hasCall, and rejects malformed ones", () => {
    assert.equal(h.normalizeGuideData(null, guide), null);
    assert.equal(h.normalizeGuideData({ songs: "bad" }, guide), null);
    assert.equal(h.hasSongCall({}), true);
    assert.equal(h.hasSongCall({ hasCall: true }), true);
    assert.equal(h.hasSongCall({ hasCall: false }), false);

    const normalized = h.normalizeGuideData(
      {
        songs: [
          {
            id: "custom-1",
            tier: "A",
            titleJa: "テスト曲",
            titleKo: "테스트곡",
            slug: "test-song",
            callSummary: "Oi!×8",
            memo: "메모",
            videos: [
              {
                label: "MV",
                videoId: "https://youtu.be/H9xPwuiHVVg",
                timestamps: [{ seconds: "1:10", label: "간주" }],
              },
            ],
          },
          {
            id: "custom-nocall",
            tier: "C",
            titleJa: "無コール曲",
            titleKo: "무콜곡",
            slug: "no-call-song",
            hasCall: false,
            callSummary: "",
            memo: "감상 위주",
            videos: [],
          },
        ],
      },
      guide,
    );

    assert.ok(normalized);
    assert.equal(normalized.members.length, 5);
    assert.equal(normalized.songs.length, 2);
    assert.equal(normalized.songs[0]?.hasCall, true);
    assert.equal(normalized.songs[0]?.videos[0]?.videoId, "H9xPwuiHVVg");
    assert.deepEqual(normalized.songs[0]?.videos[0]?.timestamps, [{ seconds: 70, label: "간주" }]);
    assert.equal(normalized.songs[1]?.tier, "C");
    assert.equal(normalized.songs[1]?.hasCall, false);
  });
});

describe("yumemita-call HTTP & KV integration", () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "miniapp-yumemita-test-"));
  const server = createServer({ port: 0, dataDir });
  let baseUrl = "";

  before(async () => {
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  after(async () => {
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  it("exposes yumemita-call in /apps hub and serves app assets", async () => {
    const hubRes = await fetch(`${baseUrl}/apps`);
    assert.equal(hubRes.status, 200);
    const hubHtml = await hubRes.text();
    assert.ok(hubHtml.includes('href="/apps/yumemita-call/"'));
    assert.ok(hubHtml.includes("유메미타 입문자 콜 가이드"));

    const redirectRes = await fetch(`${baseUrl}/apps/yumemita-call`, { redirect: "manual" });
    assert.equal(redirectRes.status, 302);
    assert.equal(redirectRes.headers.get("location"), "/apps/yumemita-call/");

    const indexRes = await fetch(`${baseUrl}/apps/yumemita-call/`);
    assert.equal(indexRes.status, 200);
    assert.match(indexRes.headers.get("content-type") ?? "", /text\/html/);
    const html = await indexRes.text();
    assert.ok(html.includes('href="/apps"'));
    assert.ok(html.includes('href="./style.css"'));
    assert.ok(html.includes('src="./app.js"'));
    assert.ok(html.includes('data-tier="C"'));

    const cssRes = await fetch(`${baseUrl}/apps/yumemita-call/style.css`);
    assert.equal(cssRes.status, 200);
    assert.match(cssRes.headers.get("content-type") ?? "", /text\/css/);

    const jsRes = await fetch(`${baseUrl}/apps/yumemita-call/app.js`);
    assert.equal(jsRes.status, 200);
    assert.match(jsRes.headers.get("content-type") ?? "", /text\/javascript/);

    const helpersRes = await fetch(`${baseUrl}/apps/yumemita-call/helpers.js`);
    assert.equal(helpersRes.status, 200);
    assert.match(helpersRes.headers.get("content-type") ?? "", /text\/javascript/);

    const jsonRes = await fetch(`${baseUrl}/apps/yumemita-call/default-songs.json`);
    assert.equal(jsonRes.status, 200);
    assert.match(jsonRes.headers.get("content-type") ?? "", /application\/json/);
  });

  it("supports GET/PUT/DELETE lifecycle on /api/apps/yumemita-call/kv/guide", async () => {
    const kvUrl = `${baseUrl}/api/apps/yumemita-call/kv/guide`;

    const initialGet = await fetch(kvUrl);
    assert.equal(initialGet.status, 404);

    const customGuide = loadDefaultGuide();
    customGuide.songs[0]!.memo = "커스텀 메모 테스트";

    const putRes = await fetch(kvUrl, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ value: customGuide }),
    });
    assert.equal(putRes.status, 200);

    const getRes = await fetch(kvUrl);
    assert.equal(getRes.status, 200);
    const body = (await getRes.json()) as { key: string; value: DefaultGuide };
    assert.equal(body.key, "guide");
    assert.equal(body.value.songs[0]?.memo, "커스텀 메모 테스트");

    const delRes = await fetch(kvUrl, { method: "DELETE" });
    assert.equal(delRes.status, 200);

    const afterDelete = await fetch(kvUrl);
    assert.equal(afterDelete.status, 404);
  });
});
