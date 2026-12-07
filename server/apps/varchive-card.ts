import type { ServerResponse } from "node:http";

// varchive-card: GET /api/apps/varchive-card/archive/<nickname>/tier/<button> -> https://v-archive.net/api/archive/...
// (Cloudflare Pages Function에서 옮겨온 읽기 전용 프록시)
export const VARCHIVE_CARD_API_PREFIX = "/api/apps/varchive-card/archive/";
export const VARCHIVE_UPSTREAM = "https://v-archive.net/api/archive/";
const UPSTREAM_TIMEOUT_MS = 10_000;
const MAX_PATH_LENGTH = 512;

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

function send(res: ServerResponse, status: number, body: string, headOnly: boolean, extra: Record<string, string> = {}): void {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    ...extra,
  });
  res.end(headOnly ? undefined : body);
}

export function handleVarchiveCardRequest(
  res: ServerResponse,
  pathname: string,
  method: string,
  headOnly: boolean,
  fetchImpl: FetchLike = fetch,
): boolean {
  if (!pathname.startsWith(VARCHIVE_CARD_API_PREFIX)) return false;

  if (method !== "GET" && method !== "HEAD") {
    send(res, 405, JSON.stringify({ error: "Method Not Allowed" }), headOnly, { Allow: "GET, HEAD" });
    return true;
  }

  const rest = pathname.slice(VARCHIVE_CARD_API_PREFIX.length);
  const segments = rest.split("/");
  if (
    !rest ||
    rest.length > MAX_PATH_LENGTH ||
    segments.some((seg) => seg === "" || seg === "." || seg === ".." || seg.includes("%2F") || seg.includes("%2f"))
  ) {
    send(res, 400, JSON.stringify({ error: "Bad Request" }), headOnly);
    return true;
  }

  fetchImpl(VARCHIVE_UPSTREAM + rest, {
    method: "GET",
    headers: { "Content-Type": "application/json", "User-Agent": "vArchive-Card/1.0" },
    signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
  })
    .then(async (upstream) => {
      const text = await upstream.text();
      send(res, upstream.status, text, headOnly);
    })
    .catch((err) => {
      console.error("[miniapp] varchive-card upstream failed:", err);
      if (!res.headersSent) {
        send(res, 502, JSON.stringify({ message: "V-ARCHIVE 서버에 연결하지 못했습니다." }), headOnly);
      } else {
        res.end();
      }
    });
  return true;
}
