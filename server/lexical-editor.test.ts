import assert from "node:assert/strict";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { createServer } from "./index.js";

describe("lexical-editor miniapp", () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "miniapp-lexical-editor-test-"));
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

  it("registers lexical-editor in /api/apps and /apps hub", async () => {
    const apiRes = await fetch(`${baseUrl}/api/apps`);
    assert.equal(apiRes.status, 200);
    const body = (await apiRes.json()) as {
      apps: Array<{
        name: string;
        title: string;
        description: string;
        icon: string;
        visibility: string;
      }>;
    };
    const app = body.apps.find((item) => item.name === "lexical-editor");
    assert.ok(app, "expected lexical-editor in /api/apps");
    assert.equal(app.title, "Lexical 에디터");
    assert.equal(app.icon, "📝");
    assert.equal(app.visibility, "public");
    assert.ok(app.description.trim().length > 0);

    const hubRes = await fetch(`${baseUrl}/apps`);
    assert.equal(hubRes.status, 200);
    const hubHtml = await hubRes.text();
    assert.ok(hubHtml.includes("Lexical 에디터"));
    assert.ok(hubHtml.includes('href="/apps/lexical-editor/"'));
  });

  it("redirects /apps/lexical-editor to /apps/lexical-editor/ and serves static SPA assets", async () => {
    const redirectRes = await fetch(`${baseUrl}/apps/lexical-editor`, { redirect: "manual" });
    assert.equal(redirectRes.status, 302);
    assert.equal(redirectRes.headers.get("location"), "/apps/lexical-editor/");

    const indexRes = await fetch(`${baseUrl}/apps/lexical-editor/`);
    assert.equal(indexRes.status, 200);
    assert.match(indexRes.headers.get("content-type") ?? "", /text\/html/);
    const html = await indexRes.text();
    assert.ok(html.includes('<div id="root"></div>'));

    const jsMatch = /src="(\/apps\/lexical-editor\/assets\/[^"]+\.js)"/.exec(html);
    const cssMatch = /href="(\/apps\/lexical-editor\/assets\/[^"]+\.css)"/.exec(html);
    assert.ok(jsMatch?.[1], "expected built JS asset path in index.html");
    assert.ok(cssMatch?.[1], "expected built CSS asset path in index.html");

    const jsRes = await fetch(`${baseUrl}${jsMatch[1]}`);
    assert.equal(jsRes.status, 200);
    assert.match(jsRes.headers.get("content-type") ?? "", /text\/javascript/);
    const jsBody = await jsRes.text();
    assert.ok(jsBody.includes('"/apps"'), "expected hub return link in built JS");
    assert.ok(!jsBody.includes("https://github.com/bini59/lexical"), "expected legacy repo link to be removed");

    const cssRes = await fetch(`${baseUrl}${cssMatch[1]}`);
    assert.equal(cssRes.status, 200);
    assert.match(cssRes.headers.get("content-type") ?? "", /text\/css/);
  });

  it("falls back to index.html for nested SPA routes", async () => {
    const res = await fetch(`${baseUrl}/apps/lexical-editor/nested/spa/route`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type") ?? "", /text\/html/);
    const html = await res.text();
    assert.ok(html.includes('<div id="root"></div>'));
  });
});
