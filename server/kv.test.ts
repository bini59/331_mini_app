import assert from "node:assert/strict";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { createServer } from "./index.js";
import {
  isValidKvKey,
  KvInvalidKeyError,
  KvStore,
  KvValueTooLargeError,
  MAX_KV_KEY_LENGTH,
  MAX_KV_VALUE_BYTES,
} from "./kv.js";

function createTestAppsDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "miniapp-kv-apps-"));
  for (const name of ["alpha", "beta", "_template"]) {
    fs.mkdirSync(path.join(dir, name));
    fs.writeFileSync(
      path.join(dir, name, "manifest.json"),
      JSON.stringify({
        name,
        title: name,
        description: `${name} app`,
        icon: "🧪",
        visibility: "public",
      }),
    );
    fs.writeFileSync(path.join(dir, name, "index.html"), `<h1>${name}</h1>`);
  }
  return dir;
}

describe("isValidKvKey", () => {
  it("accepts valid keys up to 128 characters", () => {
    assert.equal(isValidKvKey("count"), true);
    assert.equal(isValidKvKey("user.settings:v1-beta_2"), true);
    assert.equal(isValidKvKey("a".repeat(MAX_KV_KEY_LENGTH)), true);
  });

  it("rejects empty, overly long, dot-segment, and invalid-character keys", () => {
    assert.equal(isValidKvKey(""), false);
    assert.equal(isValidKvKey("."), false);
    assert.equal(isValidKvKey(".."), false);
    assert.equal(isValidKvKey("a".repeat(MAX_KV_KEY_LENGTH + 1)), false);
    assert.equal(isValidKvKey("has space"), false);
    assert.equal(isValidKvKey("a/b"), false);
    assert.equal(isValidKvKey("a\\b"), false);
    assert.equal(isValidKvKey("키"), false);
    assert.equal(isValidKvKey("bad\0key"), false);
  });
});

describe("KvStore", () => {
  let tmpRoot = "";
  let dataDir = "";

  before(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "miniapp-kv-store-"));
    dataDir = path.join(tmpRoot, "nested", "data");
  });

  after(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it("auto-creates DATA_DIR, initializes WAL mode, and persists across reopen", () => {
    const store1 = new KvStore(dataDir);
    assert.equal(fs.existsSync(path.join(dataDir, "miniapp.db")), true);
    assert.equal(store1.getJournalMode().toLowerCase(), "wal");

    const saved = store1.set("alpha", "settings", { theme: "dark", count: 3, flags: [true, null] });
    assert.equal(saved.key, "settings");
    assert.deepEqual(saved.value, { theme: "dark", count: 3, flags: [true, null] });
    assert.equal(typeof saved.updatedAt, "number");
    store1.close();

    // Reopen on same DATA_DIR to verify persistence
    const store2 = new KvStore(dataDir);
    try {
      const loaded = store2.get("alpha", "settings");
      assert.ok(loaded);
      assert.deepEqual(loaded.value, { theme: "dark", count: 3, flags: [true, null] });
      assert.equal(loaded.updatedAt, saved.updatedAt);
    } finally {
      store2.close();
    }
  });

  it("enforces key validation and 1MB value size limit", () => {
    const store = new KvStore(dataDir);
    try {
      assert.throws(() => store.set("alpha", "bad key", 1), KvInvalidKeyError);
      assert.throws(() => store.get("alpha", ".."), KvInvalidKeyError);
      assert.throws(() => store.delete("alpha", ""), KvInvalidKeyError);

      // Exact 1MB JSON string: 2 quote bytes + (MAX_KV_VALUE_BYTES - 2) ASCII chars
      const exactMax = "x".repeat(MAX_KV_VALUE_BYTES - 2);
      const okEntry = store.set("alpha", "max-value", exactMax);
      assert.equal(okEntry.value, exactMax);

      const tooLarge = "x".repeat(MAX_KV_VALUE_BYTES);
      assert.throws(() => store.set("alpha", "too-large", tooLarge), KvValueTooLargeError);
    } finally {
      store.close();
    }
  });

  it("isolates data across different apps", () => {
    const store = new KvStore(dataDir);
    try {
      store.set("app-one", "shared", "one");
      store.set("app-two", "shared", "two");

      assert.equal(store.get("app-one", "shared")?.value, "one");
      assert.equal(store.get("app-two", "shared")?.value, "two");

      assert.equal(store.delete("app-one", "shared"), true);
      assert.equal(store.get("app-one", "shared"), null);
      assert.equal(store.get("app-two", "shared")?.value, "two");
    } finally {
      store.close();
    }
  });
});

describe("KV REST API (/api/apps/:name/kv)", () => {
  let appsDir = "";
  let dataDir = "";
  let baseUrl = "";
  let server: ReturnType<typeof createServer>;

  before(async () => {
    appsDir = createTestAppsDir();
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "miniapp-kv-api-data-"));
    server = createServer({ port: 0, dataDir, appsDir });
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
    fs.rmSync(appsDir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  it("supports full CRUD lifecycle and JSON value types", async () => {
    // Initially empty
    const emptyRes = await fetch(`${baseUrl}/api/apps/alpha/kv`);
    assert.equal(emptyRes.status, 200);
    assert.equal(emptyRes.headers.get("cache-control"), "no-store");
    assert.deepEqual(await emptyRes.json(), { app: "alpha", items: [] });

    // Missing key returns 404
    const missingRes = await fetch(`${baseUrl}/api/apps/alpha/kv/count`);
    assert.equal(missingRes.status, 404);

    // PUT create
    const put1 = await fetch(`${baseUrl}/api/apps/alpha/kv/count`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ value: 1 }),
    });
    assert.equal(put1.status, 200);
    const put1Body = (await put1.json()) as { key: string; value: unknown; updatedAt: number };
    assert.equal(put1Body.key, "count");
    assert.equal(put1Body.value, 1);
    assert.equal(typeof put1Body.updatedAt, "number");

    // PUT upsert
    const put2 = await fetch(`${baseUrl}/api/apps/alpha/kv/count`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ value: 42 }),
    });
    assert.equal(put2.status, 200);

    // PUT falsy / null / object values
    const putNull = await fetch(`${baseUrl}/api/apps/alpha/kv/nullable`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ value: null }),
    });
    assert.equal(putNull.status, 200);
    assert.equal(((await putNull.json()) as { value: unknown }).value, null);

    // GET single
    const getRes = await fetch(`${baseUrl}/api/apps/alpha/kv/count`);
    assert.equal(getRes.status, 200);
    const getBody = (await getRes.json()) as { key: string; value: unknown; updatedAt: number };
    assert.equal(getBody.key, "count");
    assert.equal(getBody.value, 42);

    // GET list
    const listRes = await fetch(`${baseUrl}/api/apps/alpha/kv`);
    assert.equal(listRes.status, 200);
    const listBody = (await listRes.json()) as {
      app: string;
      items: Array<{ key: string; value: unknown }>;
    };
    assert.equal(listBody.app, "alpha");
    assert.deepEqual(
      listBody.items.map((i) => [i.key, i.value]),
      [
        ["count", 42],
        ["nullable", null],
      ],
    );

    // DELETE existing
    const delRes = await fetch(`${baseUrl}/api/apps/alpha/kv/count`, { method: "DELETE" });
    assert.equal(delRes.status, 200);
    assert.deepEqual(await delRes.json(), { key: "count", deleted: true });

    // DELETE missing returns 404
    const delAgain = await fetch(`${baseUrl}/api/apps/alpha/kv/count`, { method: "DELETE" });
    assert.equal(delAgain.status, 404);
  });

  it("isolates namespaces between registered apps", async () => {
    await fetch(`${baseUrl}/api/apps/alpha/kv/memo`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ value: "from alpha" }),
    });
    await fetch(`${baseUrl}/api/apps/beta/kv/memo`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ value: "from beta" }),
    });

    const alphaRes = await fetch(`${baseUrl}/api/apps/alpha/kv/memo`);
    const betaRes = await fetch(`${baseUrl}/api/apps/beta/kv/memo`);
    assert.equal(((await alphaRes.json()) as { value: string }).value, "from alpha");
    assert.equal(((await betaRes.json()) as { value: string }).value, "from beta");

    const betaList = (await (await fetch(`${baseUrl}/api/apps/beta/kv`)).json()) as {
      items: Array<{ key: string }>;
    };
    assert.deepEqual(
      betaList.items.map((i) => i.key),
      ["memo"],
    );
  });

  it("blocks _-prefixed and unregistered apps", async () => {
    for (const appName of ["_template", "unknown-app"]) {
      assert.equal((await fetch(`${baseUrl}/api/apps/${appName}/kv`)).status, 404);
      assert.equal((await fetch(`${baseUrl}/api/apps/${appName}/kv/foo`)).status, 404);
      assert.equal(
        (
          await fetch(`${baseUrl}/api/apps/${appName}/kv/foo`, {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ value: "nope" }),
          })
        ).status,
        404,
      );
      assert.equal(
        (await fetch(`${baseUrl}/api/apps/${appName}/kv/foo`, { method: "DELETE" })).status,
        404,
      );
    }
  });

  it("validates keys, JSON body, payload size, and HTTP methods", async () => {
    // Invalid keys
    assert.equal((await fetch(`${baseUrl}/api/apps/alpha/kv/`)).status, 400);
    assert.equal((await fetch(`${baseUrl}/api/apps/alpha/kv/a/b`)).status, 400);
    assert.equal((await fetch(`${baseUrl}/api/apps/alpha/kv/bad%20key`)).status, 400);
    assert.equal((await fetch(`${baseUrl}/api/apps/alpha/kv/%ZZ`)).status, 400);
    assert.equal(
      (await fetch(`${baseUrl}/api/apps/alpha/kv/${"k".repeat(MAX_KV_KEY_LENGTH + 1)}`)).status,
      400,
    );

    // Invalid JSON / missing value field
    assert.equal(
      (
        await fetch(`${baseUrl}/api/apps/alpha/kv/bad-json`, {
          method: "PUT",
          body: "{not-json",
        })
      ).status,
      400,
    );
    assert.equal(
      (
        await fetch(`${baseUrl}/api/apps/alpha/kv/missing-value`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ other: 123 }),
        })
      ).status,
      400,
    );
    assert.equal(
      (
        await fetch(`${baseUrl}/api/apps/alpha/kv/array-body`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify([1, 2, 3]),
        })
      ).status,
      400,
    );

    // Oversized value (> 1MB)
    const oversizedValue = "a".repeat(MAX_KV_VALUE_BYTES + 10);
    const largeRes = await fetch(`${baseUrl}/api/apps/alpha/kv/too-big`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ value: oversizedValue }),
    });
    assert.equal(largeRes.status, 413);

    // Oversized raw HTTP body (> 1MB + 64KB)
    const hugeBody = JSON.stringify({ value: "b".repeat(MAX_KV_VALUE_BYTES + 100 * 1024) });
    const hugeRes = await fetch(`${baseUrl}/api/apps/alpha/kv/too-big-raw`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: hugeBody,
    });
    assert.equal(hugeRes.status, 413);

    // Method Not Allowed
    const postCollection = await fetch(`${baseUrl}/api/apps/alpha/kv`, { method: "POST" });
    assert.equal(postCollection.status, 405);
    assert.equal(postCollection.headers.get("allow"), "GET, HEAD");

    const postItem = await fetch(`${baseUrl}/api/apps/alpha/kv/foo`, { method: "POST" });
    assert.equal(postItem.status, 405);
    assert.equal(postItem.headers.get("allow"), "GET, HEAD, PUT, DELETE");
  });

  it("persists data across server restarts using the same DATA_DIR", async () => {
    const restartDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "miniapp-kv-restart-"));
    try {
      // Server 1: write values and shut down
      const server1 = createServer({ port: 0, dataDir: restartDataDir, appsDir });
      await new Promise<void>((resolve) => server1.listen(0, "127.0.0.1", () => resolve()));
      const url1 = `http://127.0.0.1:${(server1.address() as AddressInfo).port}`;

      const putCount = await fetch(`${url1}/api/apps/alpha/kv/count`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ value: 7 }),
      });
      assert.equal(putCount.status, 200);

      const putMemo = await fetch(`${url1}/api/apps/alpha/kv/memo`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ value: "survived restart" }),
      });
      assert.equal(putMemo.status, 200);

      await new Promise<void>((resolve, reject) =>
        server1.close((err) => (err ? reject(err) : resolve())),
      );

      // Server 2: start fresh instance against same DATA_DIR and verify values
      const server2 = createServer({ port: 0, dataDir: restartDataDir, appsDir });
      await new Promise<void>((resolve) => server2.listen(0, "127.0.0.1", () => resolve()));
      const url2 = `http://127.0.0.1:${(server2.address() as AddressInfo).port}`;

      try {
        const countRes = await fetch(`${url2}/api/apps/alpha/kv/count`);
        assert.equal(countRes.status, 200);
        assert.equal(((await countRes.json()) as { value: number }).value, 7);

        const memoRes = await fetch(`${url2}/api/apps/alpha/kv/memo`);
        assert.equal(memoRes.status, 200);
        assert.equal(((await memoRes.json()) as { value: string }).value, "survived restart");
      } finally {
        await new Promise<void>((resolve, reject) =>
          server2.close((err) => (err ? reject(err) : resolve())),
        );
      }
    } finally {
      fs.rmSync(restartDataDir, { recursive: true, force: true });
    }
  });
});
