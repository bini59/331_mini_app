import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { createServer, loadConfig } from "./index.js";

function rawGet(port: number, rawPath: string): Promise<{ statusCode: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        method: "GET",
        path: rawPath,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          resolve({
            statusCode: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.on("error", reject);
    req.end();
  });
}

describe("loadConfig", () => {
  it("uses default PORT=3000 and DATA_DIR=/data", () => {
    const config = loadConfig({});
    assert.deepEqual(config, { port: 3000, dataDir: "/data" });
  });

  it("reads PORT and DATA_DIR from env", () => {
    const config = loadConfig({ PORT: "8080", DATA_DIR: "/tmp/miniapp-data" });
    assert.deepEqual(config, { port: 8080, dataDir: "/tmp/miniapp-data" });
  });

  it("throws on invalid PORT", () => {
    assert.throws(() => loadConfig({ PORT: "not-a-port" }), /Invalid PORT/);
    assert.throws(() => loadConfig({ PORT: "70000" }), /Invalid PORT/);
  });
});

describe("HTTP server", () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "miniapp-http-test-"));
  const server = createServer({ port: 0, dataDir });
  let baseUrl = "";
  let port = 0;

  before(async () => {
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const address = server.address() as AddressInfo;
    port = address.port;
    baseUrl = `http://127.0.0.1:${port}`;
  });

  after(async () => {
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  it("GET /healthz returns 200 and { ok: true }", async () => {
    const res = await fetch(`${baseUrl}/healthz`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type") ?? "", /application\/json/);
    const body = await res.json();
    assert.deepEqual(body, { ok: true });
  });

  it("HEAD /healthz returns 200 with empty body", async () => {
    const res = await fetch(`${baseUrl}/healthz`, { method: "HEAD" });
    assert.equal(res.status, 200);
    assert.equal(await res.text(), "");
  });

  it("GET / redirects to /apps", async () => {
    const res = await fetch(`${baseUrl}/`, { redirect: "manual" });
    assert.equal(res.status, 302);
    assert.equal(res.headers.get("location"), "/apps");
  });

  it("GET /apps/ redirects to /apps", async () => {
    const res = await fetch(`${baseUrl}/apps/`, { redirect: "manual" });
    assert.equal(res.status, 302);
    assert.equal(res.headers.get("location"), "/apps");
  });

  it("GET /apps returns hub HTML with hello card and without _template", async () => {
    const res = await fetch(`${baseUrl}/apps`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type") ?? "", /text\/html/);
    const html = await res.text();
    assert.ok(html.includes("Hello Mini App"));
    assert.ok(html.includes('href="/apps/hello/"'));
    assert.ok(!html.includes('href="/apps/_template/"'));
    const cssHref = /<link rel="stylesheet" href="(\/static\/hub\/hub\.css\?v=[0-9a-f]{12})" \/>/.exec(html)?.[1];
    assert.ok(cssHref, "hub links the built design CSS");
    assert.ok(html.includes("document.documentElement.dataset.theme"), "hub inlines THEME_SCRIPT");

    const css = await fetch(`${baseUrl}${cssHref}`);
    assert.equal(css.status, 200);
    assert.match(css.headers.get("content-type") ?? "", /text\/css/);
    assert.equal(css.headers.get("cache-control"), "public, max-age=31536000, immutable");
    assert.ok((await css.text()).includes("--panel-2"));

    const unversioned = await fetch(`${baseUrl}/static/hub/hub.css`);
    assert.equal(unversioned.status, 200);
    assert.equal(unversioned.headers.get("cache-control"), "public, max-age=300");
    await unversioned.arrayBuffer();
  });

  it("GET /api/apps returns registered apps JSON excluding _template", async () => {
    const res = await fetch(`${baseUrl}/api/apps`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type") ?? "", /application\/json/);
    const body = (await res.json()) as { apps: Array<{ name: string }> };
    assert.ok(Array.isArray(body.apps));
    assert.ok(body.apps.some((app) => app.name === "hello"));
    assert.ok(!body.apps.some((app) => app.name === "_template"));
  });

  it("GET /apps/hello redirects to /apps/hello/", async () => {
    const res = await fetch(`${baseUrl}/apps/hello?from=test`, { redirect: "manual" });
    assert.equal(res.status, 302);
    assert.equal(res.headers.get("location"), "/apps/hello/?from=test");
  });

  it("GET /apps/hello/ serves sample app index.html with link back to /apps", async () => {
    const res = await fetch(`${baseUrl}/apps/hello/`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type") ?? "", /text\/html/);
    const html = await res.text();
    assert.ok(html.includes("Hello Mini App"));
    assert.ok(html.includes('href="/apps"'));
  });

  it("GET /apps/hello/style.css serves static CSS asset", async () => {
    const res = await fetch(`${baseUrl}/apps/hello/style.css`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type") ?? "", /text\/css/);
    const css = await res.text();
    assert.ok(css.includes(".container"));
  });

  it("GET /apps/hello/unknown/nested/route falls back to index.html", async () => {
    const res = await fetch(`${baseUrl}/apps/hello/unknown/nested/route`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type") ?? "", /text\/html/);
    const html = await res.text();
    assert.ok(html.includes("Hello Mini App"));
  });

  it("blocks serving _template and unknown apps", async () => {
    const res1 = await fetch(`${baseUrl}/apps/_template`, { redirect: "manual" });
    assert.equal(res1.status, 404);

    const res2 = await fetch(`${baseUrl}/apps/_template/`);
    assert.equal(res2.status, 404);

    const res3 = await fetch(`${baseUrl}/apps/non-existent`, { redirect: "manual" });
    assert.equal(res3.status, 404);

    const res4 = await fetch(`${baseUrl}/apps/non-existent/`);
    assert.equal(res4.status, 404);
  });

  it("blocks path traversal attempts", async () => {
    const encoded = await rawGet(port, "/apps/hello/%2e%2e/%2e%2e/package.json");
    assert.equal(encoded.statusCode, 403);
    assert.ok(!encoded.body.includes("331-mini-app"));

    const mixed = await fetch(`${baseUrl}/apps/hello/..%2f..%2fpackage.json`);
    assert.equal(mixed.status, 403);

    const templateProbe = await rawGet(port, "/apps/hello/%2e%2e/_template/manifest.json");
    assert.equal(templateProbe.statusCode, 403);

    const raw = await rawGet(port, "/apps/hello/../../package.json");
    assert.equal(raw.statusCode, 403);
    assert.ok(!raw.body.includes("331-mini-app"));

    const malformedBypass = await rawGet(port, "/apps/hello/%ZZ/../../../api/apps");
    assert.equal(malformedBypass.statusCode, 403);

    const malformed = await rawGet(port, "/apps/hello/%ZZ");
    assert.equal(malformed.statusCode, 400);
  });

  it("unknown route returns 404 JSON", async () => {
    const res = await fetch(`${baseUrl}/does-not-exist`);
    assert.equal(res.status, 404);
    const body = await res.json();
    assert.deepEqual(body, { error: "Not Found" });
  });
});
