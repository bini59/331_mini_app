import assert from "node:assert/strict";
import type { ServerResponse } from "node:http";
import { describe, it } from "node:test";
import { handleVarchiveCardRequest, type FetchLike } from "./apps/varchive-card.js";
import { parseByteRange } from "./index.js";

function fakeRes() {
  const out: { status?: number; headers?: Record<string, unknown>; body?: string; done: Promise<void> } = {} as never;
  let resolve!: () => void;
  out.done = new Promise((r) => (resolve = r));
  const res = {
    headersSent: false,
    writeHead(this: { headersSent: boolean }, status: number, headers: Record<string, unknown>) {
      out.status = status;
      out.headers = headers;
      this.headersSent = true;
      return this;
    },
    end(body?: string) {
      out.body = body;
      resolve();
    },
  } as unknown as ServerResponse;
  return { res, out };
}

describe("varchive-card proxy", () => {
  it("ignores other paths", () => {
    const { res } = fakeRes();
    assert.equal(handleVarchiveCardRequest(res, "/api/apps/other/x", "GET", false), false);
  });

  it("proxies tier lookups to v-archive.net", async () => {
    const calls: string[] = [];
    const fetchImpl: FetchLike = async (url) => {
      calls.push(url);
      return new Response(JSON.stringify({ success: true }), { status: 200 });
    };
    const { res, out } = fakeRes();
    const path = "/api/apps/varchive-card/archive/%EC%8B%9C%EC%9C%A0%ED%9B%84/tier/4";
    assert.equal(handleVarchiveCardRequest(res, path, "GET", false, fetchImpl), true);
    await out.done;
    assert.deepEqual(calls, ["https://v-archive.net/api/archive/%EC%8B%9C%EC%9C%A0%ED%9B%84/tier/4"]);
    assert.equal(out.status, 200);
    assert.equal(out.body, '{"success":true}');
  });

  it("passes upstream errors through and maps network failures to 502", async () => {
    const notFound: FetchLike = async () => new Response('{"message":"없음"}', { status: 404 });
    const a = fakeRes();
    handleVarchiveCardRequest(a.res, "/api/apps/varchive-card/archive/x/tier/4", "GET", false, notFound);
    await a.out.done;
    assert.equal(a.out.status, 404);

    const broken: FetchLike = async () => {
      throw new Error("boom");
    };
    const b = fakeRes();
    handleVarchiveCardRequest(b.res, "/api/apps/varchive-card/archive/x/tier/4", "GET", false, broken);
    await b.out.done;
    assert.equal(b.out.status, 502);
  });

  it("rejects traversal, empty segments and writes", async () => {
    const never: FetchLike = async () => assert.fail("should not fetch");
    for (const p of ["/api/apps/varchive-card/archive/", "/api/apps/varchive-card/archive/../x", "/api/apps/varchive-card/archive/a//b", "/api/apps/varchive-card/archive/a%2F..%2Fb"]) {
      const { res, out } = fakeRes();
      handleVarchiveCardRequest(res, p, "GET", false, never);
      await out.done;
      assert.equal(out.status, 400, p);
    }
    const { res, out } = fakeRes();
    handleVarchiveCardRequest(res, "/api/apps/varchive-card/archive/x/tier/4", "POST", false, never);
    await out.done;
    assert.equal(out.status, 405);
  });
});

describe("parseByteRange", () => {
  it("handles open, closed, suffix and invalid ranges", () => {
    assert.equal(parseByteRange(undefined, 100), null);
    assert.deepEqual(parseByteRange("bytes=0-1", 100), { start: 0, end: 1 });
    assert.deepEqual(parseByteRange("bytes=10-", 100), { start: 10, end: 99 });
    assert.deepEqual(parseByteRange("bytes=-10", 100), { start: 90, end: 99 });
    assert.deepEqual(parseByteRange("bytes=50-500", 100), { start: 50, end: 99 });
    assert.equal(parseByteRange("bytes=100-", 100), "unsatisfiable");
    assert.equal(parseByteRange("bytes=0-1,5-6", 100), null);
  });
});
