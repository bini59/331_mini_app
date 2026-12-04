import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { createServer, loadConfig } from "./index.js";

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
  const server = createServer({ port: 0, dataDir: "/tmp/miniapp-test" });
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

  it("unknown route returns 404 JSON", async () => {
    const res = await fetch(`${baseUrl}/does-not-exist`);
    assert.equal(res.status, 404);
    const body = await res.json();
    assert.deepEqual(body, { error: "Not Found" });
  });
});
