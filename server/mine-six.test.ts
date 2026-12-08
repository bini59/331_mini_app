import assert from "node:assert/strict";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { createServer } from "./index.js";

describe("mine-six mini-app", () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "miniapp-mine-six-test-"));
  const server = createServer({ port: 0, dataDir });
  let baseUrl = "";

  before(async () => {
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const address = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  after(async () => {
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  it("registers mine-six in GET /api/apps", async () => {
    const res = await fetch(`${baseUrl}/api/apps`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      apps: Array<{
        name: string;
        title: string;
        description: string;
        icon: string;
        visibility: string;
      }>;
    };
    const app = body.apps.find((a) => a.name === "mine-six");
    assert.ok(app, "mine-six should be listed in /api/apps");
    assert.equal(app.title, "Contract Mines");
    assert.equal(app.icon, "💣");
    assert.equal(app.visibility, "public");
    assert.ok(app.description.length > 0);
  });

  it("renders Contract Mines card on /apps hub", async () => {
    const res = await fetch(`${baseUrl}/apps`);
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.ok(html.includes("Contract Mines"));
    assert.ok(html.includes('href="/apps/mine-six/"'));
  });

  it("redirects /apps/mine-six to /apps/mine-six/", async () => {
    const res = await fetch(`${baseUrl}/apps/mine-six`, { redirect: "manual" });
    assert.equal(res.status, 302);
    assert.equal(res.headers.get("location"), "/apps/mine-six/");
  });

  it("serves index.html, built JS/CSS assets, and favicon under /apps/mine-six/", async () => {
    const res = await fetch(`${baseUrl}/apps/mine-six/`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type") ?? "", /text\/html/);
    const html = await res.text();
    assert.ok(html.includes('<div id="root"></div>'));
    assert.ok(html.includes("/apps/mine-six/assets/"));

    const jsMatch = html.match(/src="(\/apps\/mine-six\/assets\/[^"]+\.js)"/);
    const cssMatch = html.match(/href="(\/apps\/mine-six\/assets\/[^"]+\.css)"/);
    assert.ok(jsMatch?.[1], "index.html should reference a built JS bundle");
    assert.ok(cssMatch?.[1], "index.html should reference a built CSS bundle");

    const jsRes = await fetch(`${baseUrl}${jsMatch[1]}`);
    assert.equal(jsRes.status, 200);
    assert.match(jsRes.headers.get("content-type") ?? "", /text\/javascript/);
    await jsRes.text();

    const cssRes = await fetch(`${baseUrl}${cssMatch[1]}`);
    assert.equal(cssRes.status, 200);
    assert.match(cssRes.headers.get("content-type") ?? "", /text\/css/);
    await cssRes.text();

    const iconRes = await fetch(`${baseUrl}/apps/mine-six/favicon.svg`);
    assert.equal(iconRes.status, 200);
    assert.match(iconRes.headers.get("content-type") ?? "", /image\/svg\+xml/);
    await iconRes.text();
  });

  it("falls back to index.html for nested SPA routes under /apps/mine-six/", async () => {
    const res = await fetch(`${baseUrl}/apps/mine-six/some/nested/path`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type") ?? "", /text\/html/);
    const html = await res.text();
    assert.ok(html.includes('<div id="root"></div>'));
  });
});
