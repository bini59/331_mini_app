import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, describe, it } from "node:test";
import {
  cleanName,
  decodeJpegDataUrl,
  MAX_IMG_BYTES,
  MAX_TREE_BODY_BYTES,
  TREE_TTL_SEC,
} from "./apps/pepero-tree.js";
import { createServer, loadConfig } from "./index.js";

function makeJpegDataUrl(payloadBytes: Buffer = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10])): string {
  return `data:image/jpeg;base64,${payloadBytes.toString("base64")}`;
}

async function startTestServer(options: {
  dataDir: string;
  peperoTreeSite?: string;
  peperoTreeNow?: () => number;
}): Promise<{
  baseUrl: string;
  close: () => Promise<void>;
}> {
  const server = createServer({
    port: 0,
    dataDir: options.dataDir,
    ...(options.peperoTreeSite !== undefined ? { peperoTreeSite: options.peperoTreeSite } : {}),
    ...(options.peperoTreeNow !== undefined ? { peperoTreeNow: options.peperoTreeNow } : {}),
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

describe("pepero-tree helpers", () => {
  it("cleanName normalizes NFC, strips control/separator chars, collapses spaces, and truncates to 12 codepoints", () => {
    // NFD Hangul -> NFC
    const nfd = "안\u1102\u1167\u11bc";
    assert.equal(cleanName(nfd), "안녕");

    // Control chars, zero-width space, NBSP, tabs/newlines
    assert.equal(cleanName("  홍\u0000\u200b길\u00a0동\t\n "), "홍길동");
    assert.equal(cleanName("  김   철수  "), "김 철수");

    // Emoji truncation counts Unicode codepoints (not UTF-16 code units)
    assert.equal(cleanName("😀".repeat(15)), "😀".repeat(12));

    // Empty / falsy inputs
    assert.equal(cleanName(null), "");
    assert.equal(cleanName(undefined), "");
    assert.equal(cleanName(false), "");
    assert.equal(cleanName(0), "");
    assert.equal(cleanName("   \u200b  "), "");
  });

  it("decodeJpegDataUrl validates prefix, strict base64, magic bytes, and 3MB size limit", () => {
    const validBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x01, 0x02]);
    const decoded = decodeJpegDataUrl(makeJpegDataUrl(validBytes));
    assert.ok(decoded);
    assert.deepEqual(decoded, validBytes);

    // Wrong prefix
    assert.equal(decodeJpegDataUrl("data:image/png;base64,/9j/4AAQ"), null);
    assert.equal(decodeJpegDataUrl(123), null);

    // Invalid base64 (whitespace or non-base64 chars)
    assert.equal(decodeJpegDataUrl("data:image/jpeg;base64,/9j/ 4AAQ"), null);
    assert.equal(decodeJpegDataUrl("data:image/jpeg;base64,/9j/4AA!"), null);
    assert.equal(decodeJpegDataUrl("data:image/jpeg;base64,/9j"), null);

    // Wrong magic bytes (PNG header)
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]);
    assert.equal(decodeJpegDataUrl(makeJpegDataUrl(pngBytes)), null);

    // Exactly MAX_IMG_BYTES passes; MAX_IMG_BYTES + 1 fails
    const atLimit = Buffer.alloc(MAX_IMG_BYTES, 0xaa);
    atLimit[0] = 0xff;
    atLimit[1] = 0xd8;
    atLimit[2] = 0xff;
    assert.ok(decodeJpegDataUrl(makeJpegDataUrl(atLimit)));

    const overLimit = Buffer.alloc(MAX_IMG_BYTES + 1, 0xaa);
    overLimit[0] = 0xff;
    overLimit[1] = 0xd8;
    overLimit[2] = 0xff;
    assert.equal(decodeJpegDataUrl(makeJpegDataUrl(overLimit)), null);
  });
});

describe("pepero-tree scores & leaderboard API", () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "miniapp-pepero-scores-"));
  let nowMs = 1_700_000_000_000;

  after(() => {
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  it("handles start -> scores -> leaderboard flow, validation, duplicate tokens, and rate limits", async () => {
    const srv = await startTestServer({
      dataDir,
      peperoTreeNow: () => nowMs,
    });

    try {
      const startGame = async (): Promise<string> => {
        const res = await fetch(`${srv.baseUrl}/api/apps/pepero-tree/start`, {
          method: "POST",
        });
        assert.equal(res.status, 200);
        assert.equal(res.headers.get("cache-control"), "no-store");
        const body = (await res.json()) as { token: string };
        assert.match(body.token, /^\d+\.[0-9a-f]{12}\.[0-9a-f]{32}$/);
        return body.token;
      };

      const submit = async (
        payload: Record<string, unknown>,
        ip = "198.51.100.10",
      ): Promise<Response> =>
        fetch(`${srv.baseUrl}/api/apps/pepero-tree/scores`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "CF-Connecting-IP": ip,
          },
          body: JSON.stringify(payload),
        });

      // 1) Valid start -> wait >= score * 0.4s -> submit score
      const token1 = await startGame();
      nowMs += 10_000; // 10s elapsed (valid for score 15, min 6s)
      const ok1 = await submit({ name: "  앨리스  ", score: 15, token: token1 });
      assert.equal(ok1.status, 200);
      assert.deepEqual(await ok1.json(), {
        ok: true,
        name: "앨리스",
        score: 15,
        best: 15,
        rank: 1,
      });

      // 2) Duplicate token -> 409
      const dupRes = await submit({ name: "앨리스", score: 15, token: token1 });
      assert.equal(dupRes.status, 409);

      // 3) Invalid / tampered / missing token -> 400
      const badTokenRes = await submit({ name: "밥", score: 5, token: `${token1.slice(0, -1)}x` });
      assert.equal(badTokenRes.status, 400);
      const noTokenRes = await submit({ name: "밥", score: 5 });
      assert.equal(noTokenRes.status, 400);

      // 4) Elapsed time too fast (< score * 0.4s) -> 400
      const fastToken = await startGame();
      nowMs += 3_000; // 3s < 10 * 0.4s (4s)
      const fastRes = await submit({ name: "밥", score: 10, token: fastToken });
      assert.equal(fastRes.status, 400);

      // 5) Elapsed time > 3h -> 400
      const oldToken = await startGame();
      nowMs += 3 * 3600 * 1000 + 1000;
      const oldRes = await submit({ name: "밥", score: 10, token: oldToken });
      assert.equal(oldRes.status, 400);

      // 6) Invalid score / empty name -> 400
      const validTok = await startGame();
      nowMs += 10_000;
      assert.equal((await submit({ name: "   ", score: 10, token: validTok })).status, 400);
      assert.equal((await submit({ name: "밥", score: 0, token: validTok })).status, 400);
      assert.equal((await submit({ name: "밥", score: 151, token: validTok })).status, 400);
      assert.equal((await submit({ name: "밥", score: 12.5, token: validTok })).status, 400);
      assert.equal((await submit({ name: "밥", score: "abc", token: validTok })).status, 400);

      // 7) Tie-breaking & best score per player
      // Bob scores 20 first, then Charlie scores 20 later -> Bob ranks ahead of Charlie
      const tokBob = await startGame();
      nowMs += 20_000;
      const bobRes = await submit({ name: "밥", score: 20, token: tokBob }, "198.51.100.20");
      assert.equal(bobRes.status, 200);
      assert.deepEqual(await bobRes.json(), {
        ok: true,
        name: "밥",
        score: 20,
        best: 20,
        rank: 1,
      });

      const tokCharlie = await startGame();
      nowMs += 20_000;
      const charlieRes = await submit(
        { name: "찰리", score: 20, token: tokCharlie },
        "198.51.100.21",
      );
      assert.equal(charlieRes.status, 200);
      assert.deepEqual(await charlieRes.json(), {
        ok: true,
        name: "찰리",
        score: 20,
        best: 20,
        rank: 1,
      });

      // Lower second score for 밥 should preserve best=20
      const tokBob2 = await startGame();
      nowMs += 10_000;
      const bobRes2 = await submit({ name: "밥", score: 5, token: tokBob2 }, "198.51.100.20");
      assert.equal(bobRes2.status, 200);
      assert.deepEqual(await bobRes2.json(), {
        ok: true,
        name: "밥",
        score: 5,
        best: 20,
        rank: 1,
      });

      const lbRes = await fetch(`${srv.baseUrl}/api/apps/pepero-tree/leaderboard?limit=50`);
      assert.equal(lbRes.status, 200);
      assert.equal(lbRes.headers.get("cache-control"), "no-store");
      const lbJson = (await lbRes.json()) as {
        top: Array<{ name: string; score: number; at: number }>;
        players: number;
      };
      assert.equal(lbJson.players, 3);
      assert.deepEqual(
        lbJson.top.map((r) => ({ name: r.name, score: r.score })),
        [
          { name: "밥", score: 20 },
          { name: "찰리", score: 20 },
          { name: "앨리스", score: 15 },
        ],
      );

      // limit clamping: limit=0 -> 1 item; invalid -> default
      const lbClamp = (await (
        await fetch(`${srv.baseUrl}/api/apps/pepero-tree/leaderboard?limit=0`)
      ).json()) as { top: unknown[]; players: number };
      assert.equal(lbClamp.top.length, 1);
      assert.equal(lbClamp.players, 3);

      // 8) Rate limit: 6 submissions within 60s succeed, 7th returns 429
      const rlIp = "198.51.100.99";
      for (let i = 0; i < 6; i++) {
        const tok = await startGame();
        nowMs += 2_000;
        const r = await submit({ name: `테스터${i}`, score: 1, token: tok }, rlIp);
        assert.equal(r.status, 200);
      }
      const seventhTok = await startGame();
      nowMs += 2_000;
      const rlBlocked = await submit({ name: "테스터6", score: 1, token: seventhTok }, rlIp);
      assert.equal(rlBlocked.status, 429);

      // Different IP is unaffected
      const otherTok = await startGame();
      nowMs += 2_000;
      const otherIpOk = await submit({ name: "다른유저", score: 1, token: otherTok }, "198.51.100.100");
      assert.equal(otherIpOk.status, 200);

      // After advancing past 60s window, rate limit clears
      nowMs += 61_000;
      const afterWindowTok = await startGame();
      nowMs += 2_000;
      const afterWindowOk = await submit({ name: "테스터6", score: 1, token: afterWindowTok }, rlIp);
      assert.equal(afterWindowOk.status, 200);
    } finally {
      await srv.close();
    }
  });
});

describe("pepero-tree trees upload, dynamic share page, and TTL cleanup", () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "miniapp-pepero-trees-"));
  let nowMs = 1_700_000_000_000;

  after(() => {
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  it("supports POST/PUT trees, GET share HTML/OG replacement, JPEG serving, 302 fallback, rate limit, and 30d TTL", async () => {
    const srv = await startTestServer({
      dataDir,
      peperoTreeSite: "https://custom.example/apps/pepero-tree/",
      peperoTreeNow: () => nowMs,
    });

    try {
      const img1 = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
      const og1 = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4f, 0x47, 0x31, 0x31]);

      // POST /api/apps/pepero-tree/trees
      const createRes = await fetch(`${srv.baseUrl}/api/apps/pepero-tree/trees`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "CF-Connecting-IP": "203.0.113.10",
        },
        body: JSON.stringify({
          score: 27,
          image: makeJpegDataUrl(img1),
          og: makeJpegDataUrl(og1),
        }),
      });
      assert.equal(createRes.status, 200);
      const created = (await createRes.json()) as {
        ok: boolean;
        id: string;
        key: string;
        url: string;
      };
      assert.equal(created.ok, true);
      assert.match(created.id, /^[A-Za-z0-9_-]{6,16}$/);
      assert.match(created.key, /^[0-9a-f]{32}$/);
      assert.equal(created.url, `https://custom.example/apps/pepero-tree/t/${created.id}`);

      // Verify files written on disk
      const imgFile = path.join(dataDir, "pepero-tree", "trees", `${created.id}.jpg`);
      const ogFile = path.join(dataDir, "pepero-tree", "trees", `${created.id}-og.jpg`);
      assert.deepEqual(fs.readFileSync(imgFile), img1);
      assert.deepEqual(fs.readFileSync(ogFile), og1);

      // GET /apps/pepero-tree/t/:id -> dynamic HTML with OG tags & window.__TREE__
      const pageRes = await fetch(`${srv.baseUrl}/apps/pepero-tree/t/${created.id}`);
      assert.equal(pageRes.status, 200);
      assert.match(pageRes.headers.get("content-type") ?? "", /text\/html/);
      assert.equal(pageRes.headers.get("cache-control"), "no-cache");
      const html = await pageRes.text();
      assert.ok(html.includes("<title>빼빼로 트리 27단</title>"));
      assert.ok(html.includes('<meta property="og:title" content="빼빼로 트리 27단">'));
      assert.ok(
        html.includes(
          '<meta property="og:description" content="타이밍 맞춰 쌓은 빼빼로 트리 27단. 너는 몇 단까지 쌓을 수 있음?">',
        ),
      );
      assert.ok(
        html.includes(
          `<meta property="og:image" content="https://custom.example/apps/pepero-tree/t/${created.id}/og.jpg"><meta property="og:image:width" content="1200"><meta property="og:image:height" content="630">`,
        ),
      );
      assert.ok(
        html.includes(
          `<meta property="og:url" content="https://custom.example/apps/pepero-tree/t/${created.id}">`,
        ),
      );
      assert.ok(
        html.includes(
          `<script>window.__TREE__={"id":"${created.id}","score":27}</script>\n</head>`,
        ),
      );

      // GET and HEAD .jpg / /og.jpg
      const jpgRes = await fetch(`${srv.baseUrl}/apps/pepero-tree/t/${created.id}.jpg`);
      assert.equal(jpgRes.status, 200);
      assert.equal(jpgRes.headers.get("content-type"), "image/jpeg");
      assert.equal(jpgRes.headers.get("cache-control"), "public, max-age=300");
      assert.deepEqual(Buffer.from(await jpgRes.arrayBuffer()), img1);

      const ogJpgRes = await fetch(`${srv.baseUrl}/apps/pepero-tree/t/${created.id}/og.jpg`);
      assert.equal(ogJpgRes.status, 200);
      assert.equal(ogJpgRes.headers.get("content-type"), "image/jpeg");
      assert.equal(ogJpgRes.headers.get("cache-control"), "public, max-age=300");
      assert.deepEqual(Buffer.from(await ogJpgRes.arrayBuffer()), og1);

      const headJpgRes = await fetch(`${srv.baseUrl}/apps/pepero-tree/t/${created.id}.jpg`, {
        method: "HEAD",
      });
      assert.equal(headJpgRes.status, 200);
      assert.equal(Number(headJpgRes.headers.get("content-length")), img1.byteLength);
      assert.equal((await headJpgRes.arrayBuffer()).byteLength, 0);

      // PUT /api/apps/pepero-tree/trees/:id with wrong key -> 403
      const img2 = Buffer.from([0xff, 0xd8, 0xff, 0xe1, 0x00, 0x20, 0x55, 0x50]);
      const og2 = Buffer.from([0xff, 0xd8, 0xff, 0xe1, 0x00, 0x20, 0x4f, 0x47]);
      const wrongKeyRes = await fetch(
        `${srv.baseUrl}/api/apps/pepero-tree/trees/${created.id}`,
        {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            key: "0".repeat(32),
            score: 28,
            image: makeJpegDataUrl(img2),
            og: makeJpegDataUrl(og2),
          }),
        },
      );
      assert.equal(wrongKeyRes.status, 403);

      // PUT with valid key -> updates files and score
      const putRes = await fetch(`${srv.baseUrl}/api/apps/pepero-tree/trees/${created.id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          key: created.key,
          score: 35,
          image: makeJpegDataUrl(img2),
          og: makeJpegDataUrl(og2),
        }),
      });
      assert.equal(putRes.status, 200);
      assert.deepEqual(await putRes.json(), {
        ok: true,
        id: created.id,
        url: `https://custom.example/apps/pepero-tree/t/${created.id}`,
      });
      assert.deepEqual(fs.readFileSync(imgFile), img2);
      assert.deepEqual(fs.readFileSync(ogFile), og2);

      const updatedPage = await (
        await fetch(`${srv.baseUrl}/apps/pepero-tree/t/${created.id}`)
      ).text();
      assert.ok(updatedPage.includes("<title>빼빼로 트리 35단</title>"));
      assert.ok(
        updatedPage.includes(
          `<script>window.__TREE__={"id":"${created.id}","score":35}</script>`,
        ),
      );

      // Missing tree ID -> 302 redirect to /apps/pepero-tree/
      const missingRes = await fetch(`${srv.baseUrl}/apps/pepero-tree/t/missing123`, {
        redirect: "manual",
      });
      assert.equal(missingRes.status, 302);
      assert.equal(missingRes.headers.get("location"), "/apps/pepero-tree/");

      // Invalid ID format -> 404
      const invalidIdRes = await fetch(`${srv.baseUrl}/apps/pepero-tree/t/bad!id`);
      assert.equal(invalidIdRes.status, 404);
      const invalidPutRes = await fetch(`${srv.baseUrl}/api/apps/pepero-tree/trees/ab`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      assert.equal(invalidPutRes.status, 404);

      // Invalid JPEG / out-of-range score -> 400
      const badImgRes = await fetch(`${srv.baseUrl}/api/apps/pepero-tree/trees`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          score: 10,
          image: "data:image/png;base64,iVBORw0KGgo=",
          og: makeJpegDataUrl(og1),
        }),
      });
      assert.equal(badImgRes.status, 400);

      const badScoreRes = await fetch(`${srv.baseUrl}/api/apps/pepero-tree/trees`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          score: 151,
          image: makeJpegDataUrl(img1),
          og: makeJpegDataUrl(og1),
        }),
      });
      assert.equal(badScoreRes.status, 400);

      // Body > 9MB -> 413
      const hugeRes = await fetch(`${srv.baseUrl}/api/apps/pepero-tree/trees`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ padding: "a".repeat(MAX_TREE_BODY_BYTES + 10) }),
      });
      assert.equal(hugeRes.status, 413);

      // POST rate limit: 30 uploads per 600s, 31st -> 429
      const rlIp = "203.0.113.55";
      for (let i = 0; i < 30; i++) {
        const r = await fetch(`${srv.baseUrl}/api/apps/pepero-tree/trees`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "CF-Connecting-IP": rlIp,
          },
          body: JSON.stringify({
            score: i % 10,
            image: makeJpegDataUrl(img1),
            og: makeJpegDataUrl(og1),
          }),
        });
        assert.equal(r.status, 200);
      }
      const rl31 = await fetch(`${srv.baseUrl}/api/apps/pepero-tree/trees`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "CF-Connecting-IP": rlIp,
        },
        body: JSON.stringify({
          score: 1,
          image: makeJpegDataUrl(img1),
          og: makeJpegDataUrl(og1),
        }),
      });
      assert.equal(rl31.status, 429);

      // 30-day TTL cleanup triggered by next POST
      nowMs += (TREE_TTL_SEC + 10) * 1000;
      const postAfterTtl = await fetch(`${srv.baseUrl}/api/apps/pepero-tree/trees`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "CF-Connecting-IP": rlIp,
        },
        body: JSON.stringify({
          score: 5,
          image: makeJpegDataUrl(img1),
          og: makeJpegDataUrl(og1),
        }),
      });
      assert.equal(postAfterTtl.status, 200);
      assert.equal(fs.existsSync(imgFile), false);
      assert.equal(fs.existsSync(ogFile), false);

      const expiredPageRes = await fetch(`${srv.baseUrl}/apps/pepero-tree/t/${created.id}`, {
        redirect: "manual",
      });
      assert.equal(expiredPageRes.status, 302);
      assert.equal(expiredPageRes.headers.get("location"), "/apps/pepero-tree/");
    } finally {
      await srv.close();
    }
  });
});

describe("pepero-tree DB compatibility, static serving, and hub registration", () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "miniapp-pepero-compat-"));

  after(() => {
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  it("reuses pre-existing Python SQLite DB secret & rows, serves og.png & index.html, registers app, and keeps KV working", async () => {
    // Seed a Python-compatible scores.db before server startup
    const peperoDir = path.join(dataDir, "pepero-tree");
    fs.mkdirSync(path.join(peperoDir, "trees"), { recursive: true });
    const db = new DatabaseSync(path.join(peperoDir, "scores.db"));
    const knownSecret = "0123456789abcdef".repeat(4);
    db.exec(`
      CREATE TABLE scores(
        id INTEGER PRIMARY KEY, name TEXT NOT NULL, score INTEGER NOT NULL,
        ip TEXT, token TEXT UNIQUE, created_at INTEGER NOT NULL);
      CREATE INDEX scores_name ON scores(name);
      CREATE INDEX scores_ip ON scores(ip, created_at);
      CREATE TABLE meta(k TEXT PRIMARY KEY, v TEXT);
      CREATE TABLE trees(
        id TEXT PRIMARY KEY, key TEXT NOT NULL, score INTEGER NOT NULL,
        ip TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
      CREATE INDEX trees_ip ON trees(ip, created_at);
    `);
    db.prepare("INSERT INTO meta VALUES('secret', ?)").run(knownSecret);
    db.prepare("INSERT INTO scores(name, score, ip, token, created_at) VALUES(?,?,?,?,?)").run(
      "기존유저",
      42,
      "127.0.0.1",
      "legacy-token",
      1_699_999_000,
    );
    db.close();

    const srv = await startTestServer({ dataDir });
    try {
      // Verify HMAC secret was preserved from pre-existing meta table
      const startRes = await fetch(`${srv.baseUrl}/api/apps/pepero-tree/start`, {
        method: "POST",
      });
      const { token } = (await startRes.json()) as { token: string };
      const parts = token.split(".");
      assert.equal(parts.length, 3);
      const expectedSig = crypto
        .createHmac("sha256", Buffer.from(knownSecret, "utf8"))
        .update(`${parts[0]}.${parts[1]}`, "utf8")
        .digest("hex")
        .slice(0, 32);
      assert.equal(parts[2], expectedSig);

      // Verify pre-existing leaderboard row is served
      const lbRes = await fetch(`${srv.baseUrl}/api/apps/pepero-tree/leaderboard`);
      assert.equal(lbRes.status, 200);
      const lb = (await lbRes.json()) as {
        top: Array<{ name: string; score: number }>;
        players: number;
      };
      assert.equal(lb.players, 1);
      assert.deepEqual(
        lb.top.map((r) => ({ name: r.name, score: r.score })),
        [{ name: "기존유저", score: 42 }],
      );

      // Verify static /apps/pepero-tree/og.png (279534 bytes PNG)
      const ogRes = await fetch(`${srv.baseUrl}/apps/pepero-tree/og.png`);
      assert.equal(ogRes.status, 200);
      assert.equal(ogRes.headers.get("content-type"), "image/png");
      const ogBuf = Buffer.from(await ogRes.arrayBuffer());
      assert.equal(ogBuf.byteLength, 279534);
      assert.equal(ogBuf.subarray(0, 4).toString("hex"), "89504e47");

      // Verify /apps/pepero-tree/ HTML
      const indexRes = await fetch(`${srv.baseUrl}/apps/pepero-tree/`);
      assert.equal(indexRes.status, 200);
      assert.match(indexRes.headers.get("content-type") ?? "", /text\/html/);
      const indexHtml = await indexRes.text();
      assert.ok(indexHtml.includes("/api/apps/pepero-tree/start"));
      assert.ok(indexHtml.includes("/api/apps/pepero-tree/scores"));
      assert.ok(indexHtml.includes("/api/apps/pepero-tree/leaderboard"));
      assert.ok(indexHtml.includes("/api/apps/pepero-tree/trees"));
      assert.ok(indexHtml.includes("https://app.bini59.dev/apps/pepero-tree/"));

      // Verify /api/apps & /apps hub registration
      const apiApps = (await (await fetch(`${srv.baseUrl}/api/apps`)).json()) as {
        apps: Array<{ name: string; title: string; visibility: string }>;
      };
      const entry = apiApps.apps.find((a) => a.name === "pepero-tree");
      assert.ok(entry, "pepero-tree must be registered in /api/apps");
      assert.equal(entry.title, "빼빼로 트리");
      assert.equal(entry.visibility, "public");

      const hubHtml = await (await fetch(`${srv.baseUrl}/apps`)).text();
      assert.ok(hubHtml.includes('href="/apps/pepero-tree/"'));
      assert.ok(hubHtml.includes("빼빼로 트리"));

      // Verify platform KV route still works for pepero-tree
      const kvRes = await fetch(`${srv.baseUrl}/api/apps/pepero-tree/kv`);
      assert.equal(kvRes.status, 200);
      assert.deepEqual(await kvRes.json(), { app: "pepero-tree", items: [] });

      // Verify loadConfig handles PEPERO_TREE_SITE cleanly without breaking empty loadConfig
      assert.deepEqual(loadConfig({}), { port: 3000, dataDir: "/data" });
      assert.equal(
        loadConfig({ PEPERO_TREE_SITE: "https://staging.example/apps/pepero-tree" }).peperoTreeSite,
        "https://staging.example/apps/pepero-tree",
      );
    } finally {
      await srv.close();
    }
  });
});
