import assert from "node:assert/strict";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { loadAuthConfig, type AuthFetch } from "./auth.js";
import { createServer } from "./index.js";

const AUTH_CONFIG = loadAuthConfig({
  AUTH_ORIGIN: "https://auth.bini59.dev",
  AUTH_APP_ORIGIN: "https://app.bini59.dev",
  AUTH_CLIENT_ID: "miniapp",
  AUTH_APP_SECRET: "super-secret-value-123",
  AUTH_OWNER_USER_IDS: "owner-1",
})!;
const verifyFetch: AuthFetch = async () => new Response("{}", { status: 401 });

describe("private yt-growth: token ingest bypasses SSO only for valid POST", () => {
  const TOKEN = "ingest-token-abc";
  let root = "";
  let url = "";
  let close: () => Promise<void>;
  const snap = {
    week_end: "2026-12-19",
    p7: { views: 10, watch_hours: 1, subs: 0 },
    p28: { views: 100, watch_hours: 2, subs: 1 },
    p90: { views: 300, watch_hours: 5, subs: 2 },
  };

  before(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "miniapp-ytg-private-"));
    const dir = path.join(root, "apps", "yt-growth");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, "manifest.json"),
      JSON.stringify({ name: "yt-growth", title: "t", description: "d", icon: "x", visibility: "private" }),
    );
    fs.writeFileSync(path.join(dir, "index.html"), "<html><head></head><body>ytg</body></html>");
    const server = createServer({
      port: 0,
      dataDir: path.join(root, "data"),
      appsDir: path.join(root, "apps"),
      auth: AUTH_CONFIG,
      authFetch: verifyFetch,
      ytGrowthIngestToken: TOKEN,
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/apps/yt-growth/snapshots`;
    close = () => new Promise<void>((r, j) => server.close((e) => (e ? j(e) : r())));
  });

  after(async () => {
    await close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const post = (auth?: string) =>
    fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(auth ? { Authorization: auth } : {}) },
      body: JSON.stringify(snap),
    });

  it("accepts POST with the ingest token without a session", async () => {
    const res = await post(`Bearer ${TOKEN}`);
    assert.equal(res.status, 200);
    assert.equal(((await res.json()) as { ok: boolean }).ok, true);
  });

  it("still requires login for POST without or with a wrong token", async () => {
    for (const auth of [undefined, "Bearer wrong"]) {
      const res = await post(auth);
      assert.equal(res.status, 401);
      assert.equal(((await res.json()) as { error: string }).error, "login_required");
    }
  });

  it("still requires login for GET even with the token", async () => {
    const res = await fetch(url, { headers: { Authorization: `Bearer ${TOKEN}` } });
    await res.arrayBuffer();
    assert.equal(res.status, 401);
  });
});
