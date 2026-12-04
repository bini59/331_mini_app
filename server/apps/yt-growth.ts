import crypto from "node:crypto";
import fs from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";

export const WEIGHTS = {
  momentum: 25,
  subs: 25,
  engagement: 20,
  loyalty: 15,
  discovery: 15,
} as const;

export const YT_GROWTH_SNAPSHOTS_PATH = "/api/apps/yt-growth/snapshots";
export const MAX_SNAPSHOT_BODY_BYTES = 1024 * 1024; // 1 MiB

const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const REQUIRED_PERIODS = ["p7", "p28", "p90"] as const;
const NO_STORE_HEADERS = {
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
} as const;

export interface YtGrowthPeriod {
  views: number;
  subs?: number;
  watch_hours?: number;
  [key: string]: unknown;
}

export interface YtGrowthTraffic {
  shorts_feed?: number;
  browse?: number;
  suggested?: number;
  [key: string]: unknown;
}

export interface YtGrowthSnapshot {
  week_end: string;
  p7: YtGrowthPeriod;
  p28: YtGrowthPeriod;
  p90: YtGrowthPeriod;
  total_subs?: number;
  returning_pct?: number;
  traffic?: YtGrowthTraffic;
  received_at?: string;
  [key: string]: unknown;
}

export interface YtGrowthScoreResult {
  components: {
    momentum: number;
    subs: number;
    engagement: number;
    loyalty: number;
    discovery: number;
  };
  score: number;
  derived: {
    r28: number;
    r7: number;
    sub_growth_pct: number;
    subs_per_1k: number;
    sec_per_view: number;
  };
}

export interface YtGrowthOptions {
  dataDir: string;
  getIngestToken?: () => string | undefined;
}

const roundBuf = new ArrayBuffer(8);
const roundView = new DataView(roundBuf);

/**
 * IEEE-754 exact round-half-to-even matching Python's built-in `round(value, digits)`.
 */
export function pyRound(value: number, digits: number): number {
  if (!Number.isFinite(value) || value === 0) {
    return value === 0 ? 0 : value;
  }
  roundView.setFloat64(0, value, false);
  const bits = roundView.getBigUint64(0, false);
  const neg = bits >> 63n === 1n;
  const expBits = Number((bits >> 52n) & 0x7ffn);
  const frac = bits & ((1n << 52n) - 1n);
  const mantissa = expBits === 0 ? frac : (1n << 52n) | frac;
  const exp = (expBits === 0 ? -1022 : expBits - 1023) - 52;
  const shift = exp + digits;
  if (shift >= 0) {
    return value;
  }
  const num = mantissa * 5n ** BigInt(digits);
  const den = 1n << BigInt(-shift);
  let q = num / den;
  const rem = num % den;
  const twiceRem = rem << 1n;
  if (twiceRem > den || (twiceRem === den && (q & 1n) === 1n)) {
    q += 1n;
  }
  if (q === 0n) {
    return 0;
  }
  const rounded = Number(`${q.toString()}e-${digits}`);
  return neg ? -rounded : rounded;
}

function clamp(v: number): number {
  return Math.max(0, Math.min(100, v));
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function num(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

const EMPTY_RECORD: Record<string, unknown> = {};

export function computeGrowthScore(snapshot: Partial<YtGrowthSnapshot>): YtGrowthScoreResult {
  const p7: Record<string, unknown> = isPlainObject(snapshot.p7) ? snapshot.p7 : EMPTY_RECORD;
  const p28: Record<string, unknown> = isPlainObject(snapshot.p28) ? snapshot.p28 : EMPTY_RECORD;
  const p90: Record<string, unknown> = isPlainObject(snapshot.p90) ? snapshot.p90 : EMPTY_RECORD;

  const v7 = num(p7.views);
  const v28 = num(p28.views);
  const v90 = num(p90.views);

  // 조회 모멘텀: 28일 일평균 vs 직전 62일 일평균(70%), 7일 일평균 vs 28일 일평균(30%). 동일=50, 2배=100
  const prev = v90 > v28 ? (v90 - v28) / 62 : 0;
  const r28 = prev ? v28 / 28 / prev : 1;
  const r7 = v28 ? v7 / 7 / (v28 / 28) : 1;
  const momentum = 0.7 * clamp(50 * r28) + 0.3 * clamp(50 * r7);

  // 구독 성장: 월 성장률 25%=100 (60%), 조회 1천회당 구독 3명=100 (40%)
  const sub28 = num(p28.subs);
  const total = num(snapshot.total_subs);
  const base = total - sub28;
  const g = base > 0 ? sub28 / base : 0;
  const conv = v28 ? (sub28 / v28) * 1000 : 0;
  const subs = 0.6 * clamp(g * 400) + 0.4 * clamp((conv / 3) * 100);

  // 시청 참여도: 조회 1회당 평균 시청 60초 = 100
  const sec = v28 ? (num(p28.watch_hours) * 3600) / v28 : 0;
  const engagement = clamp((sec / 60) * 100);

  // 재방문 충성도: 재방문(일반+정기) 비율 30% = 100
  const loyalty = clamp((num(snapshot.returning_pct) / 30) * 100);

  // 발견성: 알고리즘 경로(Shorts 피드+탐색+추천) 비율
  const t: Record<string, unknown> = isPlainObject(snapshot.traffic)
    ? snapshot.traffic
    : EMPTY_RECORD;
  const discovery = clamp(num(t.shorts_feed) + num(t.browse) + num(t.suggested));

  const totalScore =
    (momentum * WEIGHTS.momentum +
      subs * WEIGHTS.subs +
      engagement * WEIGHTS.engagement +
      loyalty * WEIGHTS.loyalty +
      discovery * WEIGHTS.discovery) /
    100;

  return {
    components: {
      momentum: pyRound(momentum, 1),
      subs: pyRound(subs, 1),
      engagement: pyRound(engagement, 1),
      loyalty: pyRound(loyalty, 1),
      discovery: pyRound(discovery, 1),
    },
    score: pyRound(totalScore, 1),
    derived: {
      r28: pyRound(r28, 2),
      r7: pyRound(r7, 2),
      sub_growth_pct: pyRound(g * 100, 1),
      subs_per_1k: pyRound(conv, 2),
      sec_per_view: pyRound(sec, 1),
    },
  };
}

export function isValidIsoDate(value: unknown): value is string {
  if (typeof value !== "string") {
    return false;
  }
  const match = ISO_DATE_RE.exec(value);
  if (!match) {
    return false;
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) {
    return false;
  }
  const dt = new Date(0);
  dt.setUTCFullYear(year, month - 1, day);
  return (
    dt.getUTCFullYear() === year &&
    dt.getUTCMonth() === month - 1 &&
    dt.getUTCDate() === day
  );
}

export function validateSnapshotPayload(
  payload: unknown,
): { ok: true; snapshot: YtGrowthSnapshot } | { ok: false; error: string } {
  if (!isPlainObject(payload)) {
    return { ok: false, error: "payload must be a JSON object" };
  }
  if (!isValidIsoDate(payload.week_end)) {
    return { ok: false, error: "week_end must be a valid YYYY-MM-DD date" };
  }
  for (const key of REQUIRED_PERIODS) {
    const period = payload[key];
    if (
      !isPlainObject(period) ||
      !Object.prototype.hasOwnProperty.call(period, "views") ||
      typeof period.views !== "number" ||
      !Number.isFinite(period.views)
    ) {
      return { ok: false, error: `${key}.views is required` };
    }
  }
  return { ok: true, snapshot: payload as YtGrowthSnapshot };
}

export function verifyBearerToken(
  authHeader: string | undefined,
  expectedToken: string | undefined,
): boolean {
  if (!expectedToken || typeof authHeader !== "string") {
    return false;
  }
  const provided = Buffer.from(authHeader, "utf8");
  const expected = Buffer.from(`Bearer ${expectedToken}`, "utf8");
  if (provided.byteLength !== expected.byteLength) {
    return false;
  }
  return crypto.timingSafeEqual(provided, expected);
}

export function getSnapshotsFilePath(dataDir: string): string {
  return path.join(path.resolve(dataDir), "yt-growth", "snapshots.json");
}

export function loadSnapshots(dataDir: string): YtGrowthSnapshot[] {
  const filePath = getSnapshotsFilePath(dataDir);
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return [];
    }
    throw err;
  }

  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed)) {
    throw new Error(`Invalid snapshots file format at ${filePath}: expected JSON array`);
  }
  return parsed as YtGrowthSnapshot[];
}

export function saveSnapshotsAtomic(dataDir: string, rows: YtGrowthSnapshot[]): void {
  const filePath = getSnapshotsFilePath(dataDir);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp`;
  try {
    fs.writeFileSync(tmpPath, JSON.stringify(rows, null, 1), "utf8");
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

export function sortByWeekEnd<T extends { week_end: string }>(rows: readonly T[]): T[] {
  return [...rows].sort((a, b) =>
    a.week_end < b.week_end ? -1 : a.week_end > b.week_end ? 1 : 0,
  );
}

export function upsertSnapshot(
  dataDir: string,
  rawSnapshot: YtGrowthSnapshot,
): { snapshot: YtGrowthSnapshot; computed: YtGrowthScoreResult } {
  const receivedAt = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
  const snapshot: YtGrowthSnapshot = {
    ...rawSnapshot,
    received_at: receivedAt,
  };
  const existing = loadSnapshots(dataDir).filter((r) => r.week_end !== snapshot.week_end);
  existing.push(snapshot);
  const sorted = sortByWeekEnd(existing);
  saveSnapshotsAtomic(dataDir, sorted);
  return {
    snapshot,
    computed: computeGrowthScore(snapshot),
  };
}

function sendJson(
  res: ServerResponse,
  statusCode: number,
  payload: unknown,
  headOnly = false,
  extraHeaders?: Record<string, string>,
): void {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    ...NO_STORE_HEADERS,
    ...extraHeaders,
  });
  res.end(headOnly ? undefined : body);
}

type ReadBodyResult =
  | { status: "ok"; text: string }
  | { status: "too_large" }
  | { status: "error" };

function readRequestBody(req: IncomingMessage, maxBytes: number): Promise<ReadBodyResult> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    const finish = (result: ReadBodyResult) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    const onData = (chunk: Buffer | string) => {
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      totalBytes += buf.byteLength;
      if (totalBytes > maxBytes) {
        chunks.length = 0;
        req.off("data", onData);
        req.pause();
        finish({ status: "too_large" });
        return;
      }
      chunks.push(buf);
    };

    req.on("data", onData);
    req.on("end", () => {
      finish({ status: "ok", text: Buffer.concat(chunks).toString("utf8") });
    });
    req.on("error", () => finish({ status: "error" }));
    req.on("aborted", () => finish({ status: "error" }));
  });
}

export function handleYtGrowthRequest(
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
  method: string,
  headOnly: boolean,
  options: YtGrowthOptions,
): boolean {
  if (pathname !== YT_GROWTH_SNAPSHOTS_PATH) {
    return false;
  }

  if (method === "GET" || method === "HEAD") {
    try {
      const rows = sortByWeekEnd(loadSnapshots(options.dataDir));
      const snapshots = rows.map((row) => ({ ...row, ...computeGrowthScore(row) }));
      sendJson(res, 200, { weights: WEIGHTS, snapshots }, headOnly);
    } catch (err) {
      console.error("[yt-growth] failed to read snapshots:", err);
      sendJson(res, 500, { error: "Internal Server Error" }, headOnly);
    }
    return true;
  }

  if (method === "POST") {
    const expectedToken = options.getIngestToken
      ? options.getIngestToken()
      : process.env.YT_GROWTH_INGEST_TOKEN || process.env.INGEST_TOKEN;
    const authHeader =
      typeof req.headers.authorization === "string" ? req.headers.authorization : undefined;

    if (!verifyBearerToken(authHeader, expectedToken)) {
      sendJson(res, 401, { error: "unauthorized" });
      return true;
    }

    const contentLengthHeader = req.headers["content-length"];
    if (contentLengthHeader !== undefined) {
      const declaredLength = Number(contentLengthHeader);
      if (Number.isFinite(declaredLength) && declaredLength > MAX_SNAPSHOT_BODY_BYTES) {
        req.pause();
        sendJson(
          res,
          413,
          { error: `Payload exceeds maximum size of ${MAX_SNAPSHOT_BODY_BYTES} bytes` },
          false,
          { Connection: "close" },
        );
        return true;
      }
    }

    void readRequestBody(req, MAX_SNAPSHOT_BODY_BYTES).then((bodyResult) => {
      if (res.writableEnded) return;
      if (bodyResult.status === "too_large") {
        sendJson(
          res,
          413,
          { error: `Payload exceeds maximum size of ${MAX_SNAPSHOT_BODY_BYTES} bytes` },
          false,
          { Connection: "close" },
        );
        return;
      }
      if (bodyResult.status === "error") {
        sendJson(res, 400, { error: "bad snapshot: failed to read request body" });
        return;
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(bodyResult.text);
      } catch {
        sendJson(res, 400, { error: "bad snapshot: invalid JSON" });
        return;
      }

      const validation = validateSnapshotPayload(parsed);
      if (!validation.ok) {
        sendJson(res, 400, { error: `bad snapshot: ${validation.error}` });
        return;
      }

      try {
        const { snapshot, computed } = upsertSnapshot(options.dataDir, validation.snapshot);
        sendJson(res, 200, {
          ok: true,
          week_end: snapshot.week_end,
          ...computed,
        });
      } catch (err) {
        console.error("[yt-growth] failed to save snapshot:", err);
        sendJson(res, 500, { error: "Internal Server Error" });
      }
    });
    return true;
  }

  sendJson(res, 405, { error: "Method Not Allowed" }, headOnly, {
    Allow: "GET, HEAD, POST",
  });
  return true;
}
