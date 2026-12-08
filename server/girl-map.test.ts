import assert from "node:assert/strict";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { createServer } from "./index.js";
import {
  buildBackupPayload,
  loadStoredRecords,
  mergeRecords,
  parseBackupJson,
  sanitizeRecords,
  saveStoredRecords,
  STORAGE_KEY,
  type StorageLike,
} from "../web/girl-map/src/records.js";

describe("girl-map mini-app", () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "miniapp-girl-map-test-"));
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

  it("registers girl-map in GET /api/apps and GET /apps hub", async () => {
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
    const app = body.apps.find((entry) => entry.name === "girl-map");
    assert.ok(app, "girl-map should be registered in /api/apps");
    assert.equal(app.title, "성지순례 기록");
    assert.equal(app.icon, "📍");
    assert.equal(app.visibility, "public");
    assert.ok(app.description.length > 0);

    const hubRes = await fetch(`${baseUrl}/apps`);
    assert.equal(hubRes.status, 200);
    const hubHtml = await hubRes.text();
    assert.ok(hubHtml.includes("성지순례 기록"));
    assert.ok(hubHtml.includes('href="/apps/girl-map/"'));
  });

  it("redirects /apps/girl-map to /apps/girl-map/", async () => {
    const res = await fetch(`${baseUrl}/apps/girl-map`, { redirect: "manual" });
    assert.equal(res.status, 302);
    assert.equal(res.headers.get("location"), "/apps/girl-map/");
  });

  it("serves /apps/girl-map/ SPA, assets, isolated storage key, and scoped manifest without sw.js", async () => {
    assert.equal(
      fs.existsSync(path.resolve(process.cwd(), "apps", "girl-map", "sw.js")),
      false,
    );

    const indexRes = await fetch(`${baseUrl}/apps/girl-map/`);
    assert.equal(indexRes.status, 200);
    assert.match(indexRes.headers.get("content-type") ?? "", /text\/html/);
    const html = await indexRes.text();
    assert.ok(html.includes("<title>성지순례 기록</title>"));
    assert.ok(!html.includes('href="/manifest.webmanifest"'));
    assert.ok(!html.includes("sw.js"));

    const jsMatch = html.match(/src="(\/apps\/girl-map\/assets\/[^"]+\.js)"/);
    assert.ok(jsMatch, "index.html should reference bundled JS under /apps/girl-map/assets/");
    const cssMatch = html.match(/href="(\/apps\/girl-map\/assets\/[^"]+\.css)"/);
    assert.ok(cssMatch, "index.html should reference bundled CSS under /apps/girl-map/assets/");

    const jsRes = await fetch(`${baseUrl}${jsMatch[1]}`);
    assert.equal(jsRes.status, 200);
    assert.match(jsRes.headers.get("content-type") ?? "", /text\/javascript/);
    const jsBody = await jsRes.text();
    assert.ok(jsBody.includes("app:girl-map:records"));
    assert.ok(!jsBody.includes("girlmap-records"));
    assert.ok(!jsBody.includes("serviceWorker.register"));

    const cssRes = await fetch(`${baseUrl}${cssMatch[1]}`);
    assert.equal(cssRes.status, 200);
    assert.match(cssRes.headers.get("content-type") ?? "", /text\/css/);

    const manifestRes = await fetch(`${baseUrl}/apps/girl-map/manifest.webmanifest`);
    assert.equal(manifestRes.status, 200);
    assert.match(manifestRes.headers.get("content-type") ?? "", /application\/manifest\+json/);
    const webmanifest = (await manifestRes.json()) as {
      id: string;
      start_url: string;
      scope: string;
    };
    assert.equal(webmanifest.id, "/apps/girl-map/");
    assert.equal(webmanifest.start_url, "/apps/girl-map/");
    assert.equal(webmanifest.scope, "/apps/girl-map/");

    const fallbackRes = await fetch(`${baseUrl}/apps/girl-map/nested/spa/route`);
    assert.equal(fallbackRes.status, 200);
    assert.match(fallbackRes.headers.get("content-type") ?? "", /text\/html/);
    const fallbackHtml = await fallbackRes.text();
    assert.ok(fallbackHtml.includes("<title>성지순례 기록</title>"));
  });

  it("injects GA4 snippet with app_name girl-map when GA4_MEASUREMENT_ID is configured", async () => {
    const gaDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "miniapp-girl-map-ga-test-"));
    const gaServer = createServer({
      port: 0,
      dataDir: gaDataDir,
      ga4MeasurementId: "G-TEST123456",
    });

    await new Promise<void>((resolve) => {
      gaServer.listen(0, "127.0.0.1", () => resolve());
    });

    try {
      const address = gaServer.address() as AddressInfo;
      const res = await fetch(`http://127.0.0.1:${address.port}/apps/girl-map/`);
      assert.equal(res.status, 200);
      const html = await res.text();
      assert.ok(html.includes("G-TEST123456"));
      assert.ok(html.includes('"girl-map"'));
    } finally {
      await new Promise<void>((resolve, reject) => {
        gaServer.close((err) => (err ? reject(err) : resolve()));
      });
      fs.rmSync(gaDataDir, { recursive: true, force: true });
    }
  });

  it("isolates storage key and validates/merges JSON backup imports safely", () => {
    assert.equal(STORAGE_KEY, "app:girl-map:records");
    const validIds = new Set(["spot-1", "spot-2"]);

    const payload = buildBackupPayload(
      { "spot-1": { visitedAt: "2026-12-08T10:00:00.000Z", note: "  메모  " } },
      new Date("2026-12-08T12:00:00.000Z"),
    );
    assert.equal(payload.app, "girl-map");
    assert.equal(payload.version, 1);

    const parsedWrapped = parseBackupJson(JSON.stringify(payload), validIds);
    assert.equal(parsedWrapped.ok, true);
    if (parsedWrapped.ok) {
      assert.equal(parsedWrapped.count, 1);
      assert.equal(parsedWrapped.skipped, 0);
      assert.equal(parsedWrapped.records["spot-1"]?.note, "메모");
    }

    const store = new Map<string, string>();
    const memoryStorage: StorageLike = {
      getItem: (key) => store.get(key) ?? null,
      setItem: (key, value) => {
        store.set(key, value);
      },
    };
    assert.equal(
      saveStoredRecords(
        { "spot-1": { visitedAt: "2026-12-08T10:00:00.000Z" } },
        memoryStorage,
      ),
      true,
    );
    assert.ok(store.has(STORAGE_KEY));
    assert.deepEqual(loadStoredRecords(validIds, memoryStorage), {
      "spot-1": { visitedAt: "2026-12-08T10:00:00.000Z" },
    });

    const fullStorage: StorageLike = {
      getItem: () => null,
      setItem: () => {
        throw new Error("QuotaExceededError");
      },
    };
    assert.equal(
      saveStoredRecords(
        { "spot-1": { visitedAt: "2026-12-08T10:00:00.000Z" } },
        fullStorage,
      ),
      false,
    );

    const legacyRaw = JSON.stringify({
      "spot-1": {
        visitedAt: "2026-12-08T10:00:00.000Z",
        photo: "data:image/png;base64,iVBORw0KGgo=",
        note: "  트림 테스트 ",
      },
      "spot-2": {
        visitedAt: "2026-12-08T11:00:00.000Z",
        photo: "data:image/svg+xml;base64,PHN2Zy8+",
      },
      "unknown-id": { visitedAt: "2026-12-08T10:00:00.000Z" },
      "__proto__": { visitedAt: "2026-12-08T10:00:00.000Z" },
      "bad-date": { visitedAt: "not-a-date" },
    });

    const parsedLegacy = parseBackupJson(legacyRaw, validIds);
    assert.equal(parsedLegacy.ok, true);
    if (parsedLegacy.ok) {
      assert.equal(parsedLegacy.count, 2);
      assert.equal(parsedLegacy.skipped, 2);
      assert.equal(parsedLegacy.records["spot-1"]?.note, "트림 테스트");
      assert.equal(
        parsedLegacy.records["spot-1"]?.photo,
        "data:image/png;base64,iVBORw0KGgo=",
      );
      assert.equal(parsedLegacy.records["spot-2"]?.photo, undefined);
    }

    assert.equal(parseBackupJson("not json", validIds).ok, false);
    assert.equal(parseBackupJson('{"app":"other-app"}', validIds).ok, false);
    assert.equal(parseBackupJson('{"unknown-id":{"visitedAt":"2026-12-08T00:00:00Z"}}', validIds).ok, false);

    const sanitized = sanitizeRecords(null, validIds);
    assert.deepEqual(sanitized, { records: {}, skipped: 0 });

    const merged = mergeRecords(
      { "spot-1": { visitedAt: "2026-12-01T00:00:00.000Z" } },
      { "spot-2": { visitedAt: "2026-12-08T00:00:00.000Z" } },
    );
    assert.deepEqual(Object.keys(merged).sort(), ["spot-1", "spot-2"]);
  });
});
