import crypto from "node:crypto";
import fs from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { injectAdsenseMeta } from "../adsense.js";
import { injectAnalytics } from "../analytics.js";

export const DEFAULT_PEPERO_TREE_SITE = "https://app.bini59.dev/apps/pepero-tree";
export const MAX_SCORE = 150;
export const SEC_PER_LEVEL = 0.4;
export const MAX_ELAPSED_SEC = 3 * 3600;
export const TREE_TTL_SEC = 30 * 86400;
export const MAX_IMG_BYTES = 3 * 1024 * 1024;
export const MAX_SCORE_BODY_BYTES = 2048;
export const MAX_TREE_BODY_BYTES = 9 * 1024 * 1024;
export const SCORE_RATE_LIMIT_WINDOW_SEC = 60;
export const SCORE_RATE_LIMIT_MAX = 6;
export const TREE_RATE_LIMIT_WINDOW_SEC = 600;
export const TREE_RATE_LIMIT_MAX = 30;
export const TREE_ID_RE = /^[A-Za-z0-9_-]{6,16}$/;

export const PEPERO_TREE_API_PREFIX = "/api/apps/pepero-tree";
export const PEPERO_TREE_SHARE_PREFIX = "/apps/pepero-tree/t/";

const MAX_BASE64_LENGTH = Math.ceil(MAX_IMG_BYTES / 3) * 4 + 4;
const JPEG_DATA_URL_PREFIX = "data:image/jpeg;base64,";
const STRICT_BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

const NO_STORE_HEADERS = {
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
} as const;

const LEADER_SQL = `SELECT name, MAX(score) AS score, MIN(created_at) AS at FROM scores s
  WHERE score = (SELECT MAX(score) FROM scores WHERE name = s.name)
  GROUP BY name ORDER BY score DESC, at ASC LIMIT ?`;

export interface LeaderboardEntry {
  name: string;
  score: number;
  at: number;
}

export interface LeaderboardResult {
  top: LeaderboardEntry[];
  players: number;
}

export type SubmitScoreResult =
  | { status: 200; ok: true; name: string; score: number; best: number; rank: number }
  | { status: 400 | 409 | 429; error: string };

export type CreateTreeResult =
  | { status: 200; id: string; key: string }
  | { status: 429; error: string };

export type UpdateTreeResult =
  | { status: 200; id: string }
  | { status: 403; error: string };

export interface PeperoTreeOptions {
  store: PeperoTreeStore;
  appDir: string;
  getSite?: () => string;
  ga4MeasurementId?: string;
  /** 함수면 요청마다 평가한다 (관리자 visibility override 즉시 반영). */
  analyticsEnabled?: boolean | (() => boolean);
  adsensePublisherId?: string;
  /** 함수면 요청마다 평가한다 (관리자 visibility override 즉시 반영). */
  adsenseEnabled?: boolean | (() => boolean);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

/**
 * Normalizes a player name with NFC, strips control/separator chars (except ASCII space),
 * collapses whitespace, and truncates to 12 Unicode code points.
 */
export function cleanName(input: unknown): string {
  const raw =
    input === null || input === undefined || input === false || input === 0 ? "" : String(input);
  const cleaned = raw
    .normalize("NFC")
    .replace(/(?! )[\p{C}\p{Z}]/gu, "")
    .replace(/\s+/g, " ")
    .trim();
  return Array.from(cleaned).slice(0, 12).join("");
}

/**
 * Validates and decodes a `data:image/jpeg;base64,...` data URL within MAX_IMG_BYTES
 * and checks the JPEG magic bytes (FF D8 FF).
 */
export function decodeJpegDataUrl(dataUrl: unknown): Buffer | null {
  if (typeof dataUrl !== "string" || !dataUrl.startsWith(JPEG_DATA_URL_PREFIX)) {
    return null;
  }
  const b64 = dataUrl.slice(JPEG_DATA_URL_PREFIX.length);
  if (
    b64.length === 0 ||
    b64.length % 4 !== 0 ||
    b64.length > MAX_BASE64_LENGTH ||
    !STRICT_BASE64_RE.test(b64)
  ) {
    return null;
  }
  const raw = Buffer.from(b64, "base64");
  if (raw.byteLength < 3 || raw.byteLength > MAX_IMG_BYTES) {
    return null;
  }
  if (raw[0] !== 0xff || raw[1] !== 0xd8 || raw[2] !== 0xff) {
    return null;
  }
  return raw;
}

/**
 * Parses an integer score within [min, max] from a finite integer or integer string.
 */
export function parseScore(value: unknown, min: number, max: number): number | null {
  let num: number;
  if (typeof value === "number") {
    num = value;
  } else if (typeof value === "string") {
    const trimmed = value.trim();
    if (!/^-?\d+$/.test(trimmed)) {
      return null;
    }
    num = Number(trimmed);
  } else {
    return null;
  }
  if (!Number.isInteger(num) || num < min || num > max) {
    return null;
  }
  return num;
}

/**
 * Constant-time UTF-8 string comparison.
 */
export function timingSafeStringEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.byteLength !== bufB.byteLength) {
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Renders the shared tree HTML page with tree-specific OG tags and `window.__TREE__`.
 */
export function renderSharePageHtml(
  indexHtml: string,
  site: string,
  id: string,
  score: number,
): string {
  const normalizedSite = site.replace(/\/$/, "");
  const url = `${normalizedSite}/t/${id}`;
  const title = `빼빼로 트리 ${score}단`;
  const desc = `타이밍 맞춰 쌓은 빼빼로 트리 ${score}단. 너는 몇 단까지 쌓을 수 있음?`;

  const replacements: Array<[RegExp, string]> = [
    [/<title>[^<]*<\/title>/, `<title>${escapeHtml(title)}</title>`],
    [
      /<meta property="og:title" content="[^"]*">/,
      `<meta property="og:title" content="${escapeHtml(title)}">`,
    ],
    [
      /<meta property="og:description" content="[^"]*">/,
      `<meta property="og:description" content="${escapeHtml(desc)}">`,
    ],
    [
      /<meta property="og:image" content="[^"]*">/,
      `<meta property="og:image" content="${escapeHtml(url)}/og.jpg"><meta property="og:image:width" content="1200"><meta property="og:image:height" content="630">`,
    ],
    [
      /<meta property="og:url" content="[^"]*">/,
      `<meta property="og:url" content="${escapeHtml(url)}">`,
    ],
  ];

  let doc = indexHtml;
  for (const [pattern, replacement] of replacements) {
    doc = doc.replace(pattern, () => replacement);
  }

  const data = JSON.stringify({ id, score }).replaceAll("<", "\\u003c");
  return doc.replace("</head>", () => `<script>window.__TREE__=${data}</script>\n</head>`);
}

function isUniqueConstraintError(err: unknown): boolean {
  if (!err || typeof err !== "object") {
    return false;
  }
  const errcode = (err as { errcode?: unknown }).errcode;
  if (errcode === 2067) {
    return true;
  }
  const message = err instanceof Error ? err.message : String(err);
  return /UNIQUE constraint failed/i.test(message);
}

/**
 * SQLite and filesystem store for pepero-tree scores, HMAC tokens, and shared tree images.
 */
export class PeperoTreeStore {
  readonly dbPath: string;
  readonly treeDir: string;
  private readonly db: DatabaseSync;
  private readonly secret: Buffer;
  private readonly now: () => number;
  private closed = false;

  private readonly countScoreRateStmt: StatementSync;
  private readonly insertScoreStmt: StatementSync;
  private readonly selectBestScoreStmt: StatementSync;
  private readonly selectRankStmt: StatementSync;
  private readonly selectLeaderStmt: StatementSync;
  private readonly countPlayersStmt: StatementSync;
  private readonly countTreeRateStmt: StatementSync;
  private readonly selectExpiredTreesStmt: StatementSync;
  private readonly deleteTreeStmt: StatementSync;
  private readonly insertTreeStmt: StatementSync;
  private readonly selectTreeKeyStmt: StatementSync;
  private readonly updateTreeStmt: StatementSync;
  private readonly selectTreeScoreStmt: StatementSync;

  constructor(dataDir: string, now: () => number = () => Date.now()) {
    const baseDir = path.join(path.resolve(dataDir), "pepero-tree");
    this.dbPath = path.join(baseDir, "scores.db");
    this.treeDir = path.join(baseDir, "trees");
    this.now = now;

    fs.mkdirSync(this.treeDir, { recursive: true });

    this.db = new DatabaseSync(this.dbPath);
    this.db.exec("PRAGMA journal_mode=WAL;");
    this.db.exec("PRAGMA busy_timeout=10000;");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS scores(
        id INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        score INTEGER NOT NULL,
        ip TEXT,
        token TEXT UNIQUE,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS scores_name ON scores(name);
      CREATE INDEX IF NOT EXISTS scores_ip ON scores(ip, created_at);
      CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v TEXT);
      CREATE TABLE IF NOT EXISTS trees(
        id TEXT PRIMARY KEY,
        key TEXT NOT NULL,
        score INTEGER NOT NULL,
        ip TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS trees_ip ON trees(ip, created_at);
    `);

    const selectSecretStmt = this.db.prepare("SELECT v FROM meta WHERE k='secret'");
    let secretRow = selectSecretStmt.get() as { v?: unknown } | undefined;
    if (!secretRow || typeof secretRow.v !== "string") {
      const generated = crypto.randomBytes(32).toString("hex");
      this.db.prepare("INSERT OR IGNORE INTO meta(k, v) VALUES('secret', ?)").run(generated);
      secretRow = selectSecretStmt.get() as { v?: unknown } | undefined;
    }
    if (!secretRow || typeof secretRow.v !== "string") {
      throw new Error("Failed to initialize pepero-tree HMAC secret");
    }
    this.secret = Buffer.from(secretRow.v, "utf8");

    this.countScoreRateStmt = this.db.prepare(
      "SELECT COUNT(*) AS cnt FROM scores WHERE ip=? AND created_at>?",
    );
    this.insertScoreStmt = this.db.prepare(
      "INSERT INTO scores(name, score, ip, token, created_at) VALUES(?,?,?,?,?)",
    );
    this.selectBestScoreStmt = this.db.prepare("SELECT MAX(score) AS best FROM scores WHERE name=?");
    this.selectRankStmt = this.db.prepare(
      "SELECT COUNT(*) AS cnt FROM (SELECT name, MAX(score) AS m FROM scores GROUP BY name) WHERE m > ?",
    );
    this.selectLeaderStmt = this.db.prepare(LEADER_SQL);
    this.countPlayersStmt = this.db.prepare("SELECT COUNT(DISTINCT name) AS total FROM scores");
    this.countTreeRateStmt = this.db.prepare(
      "SELECT COUNT(*) AS cnt FROM trees WHERE ip=? AND created_at>?",
    );
    this.selectExpiredTreesStmt = this.db.prepare("SELECT id FROM trees WHERE updated_at < ?");
    this.deleteTreeStmt = this.db.prepare("DELETE FROM trees WHERE id=?");
    this.insertTreeStmt = this.db.prepare("INSERT INTO trees VALUES(?,?,?,?,?,?)");
    this.selectTreeKeyStmt = this.db.prepare("SELECT key FROM trees WHERE id=?");
    this.updateTreeStmt = this.db.prepare("UPDATE trees SET score=?, updated_at=? WHERE id=?");
    this.selectTreeScoreStmt = this.db.prepare("SELECT score FROM trees WHERE id=?");
  }

  sign(msg: string): string {
    return crypto.createHmac("sha256", this.secret).update(msg, "utf8").digest("hex").slice(0, 32);
  }

  createStartToken(): string {
    const payload = `${Math.trunc(this.now())}.${crypto.randomBytes(6).toString("hex")}`;
    return `${payload}.${this.sign(payload)}`;
  }

  submitScore(params: {
    name: unknown;
    score: unknown;
    token: unknown;
    ip: string;
  }): SubmitScoreResult {
    const name = cleanName(params.name);
    if (!name) {
      return { status: 400, error: "이름을 입력해주세요" };
    }

    const score = parseScore(params.score, 1, MAX_SCORE);
    if (score === null) {
      return { status: 400, error: "잘못된 점수" };
    }

    const token =
      params.token === null || params.token === undefined ? "" : String(params.token);
    const parts = token.split(".");
    const tsPart = parts[0];
    const noncePart = parts[1];
    const sigPart = parts[2];
    if (
      parts.length !== 3 ||
      !tsPart ||
      !noncePart ||
      !sigPart ||
      !timingSafeStringEqual(this.sign(`${tsPart}.${noncePart}`), sigPart)
    ) {
      return { status: 400, error: "게임 토큰이 없어요. 다시 쌓아주세요" };
    }

    if (!/^\d+$/.test(tsPart)) {
      return { status: 400, error: "기록 확인 실패" };
    }
    const startMs = Number(tsPart);
    if (!Number.isSafeInteger(startMs)) {
      return { status: 400, error: "기록 확인 실패" };
    }

    const nowMs = this.now();
    const elapsedSec = (nowMs - startMs) / 1000;
    if (elapsedSec < score * SEC_PER_LEVEL || elapsedSec > MAX_ELAPSED_SEC) {
      return { status: 400, error: "기록 확인 실패" };
    }

    const nowSec = Math.floor(nowMs / 1000);
    const rateRow = this.countScoreRateStmt.get(
      params.ip,
      nowSec - SCORE_RATE_LIMIT_WINDOW_SEC,
    ) as { cnt: number };
    if (Number(rateRow.cnt) >= SCORE_RATE_LIMIT_MAX) {
      return { status: 429, error: "잠시 후 다시 시도해주세요" };
    }

    try {
      this.insertScoreStmt.run(name, score, params.ip, token, nowSec);
    } catch (err) {
      if (isUniqueConstraintError(err)) {
        return { status: 409, error: "이미 등록한 기록이에요" };
      }
      throw err;
    }

    const bestRow = this.selectBestScoreStmt.get(name) as { best: number };
    const best = Number(bestRow.best);
    const rankRow = this.selectRankStmt.get(best) as { cnt: number };
    const rank = 1 + Number(rankRow.cnt);

    return { status: 200, ok: true, name, score, best, rank };
  }

  getLeaderboard(limit: number): LeaderboardResult {
    const clamped = Math.max(1, Math.min(100, Math.trunc(limit)));
    const rows = this.selectLeaderStmt.all(clamped) as unknown as LeaderboardEntry[];
    const totalRow = this.countPlayersStmt.get() as { total: number };
    return {
      top: rows.map((row) => ({
        name: String(row.name),
        score: Number(row.score),
        at: Number(row.at),
      })),
      players: Number(totalRow.total),
    };
  }

  treePaths(id: string): { imgPath: string; ogPath: string } {
    return {
      imgPath: path.join(this.treeDir, `${id}.jpg`),
      ogPath: path.join(this.treeDir, `${id}-og.jpg`),
    };
  }

  private writeTreeFilesAtomic(id: string, img: Buffer, og: Buffer): void {
    const { imgPath, ogPath } = this.treePaths(id);
    const pairs: Array<[string, Buffer]> = [
      [imgPath, img],
      [ogPath, og],
    ];
    for (const [filePath, raw] of pairs) {
      const tmpPath = `${filePath}.tmp`;
      try {
        fs.writeFileSync(tmpPath, raw);
        fs.renameSync(tmpPath, filePath);
      } catch (err) {
        try {
          fs.rmSync(tmpPath, { force: true });
        } catch {
          // ignore cleanup failure
        }
        throw err;
      }
    }
  }

  cleanupExpiredTrees(nowSec: number): void {
    const expired = this.selectExpiredTreesStmt.all(nowSec - TREE_TTL_SEC) as Array<{
      id: string;
    }>;
    for (const row of expired) {
      const { imgPath, ogPath } = this.treePaths(row.id);
      for (const filePath of [imgPath, ogPath]) {
        try {
          fs.unlinkSync(filePath);
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
            throw err;
          }
        }
      }
      this.deleteTreeStmt.run(row.id);
    }
  }

  createTree(params: {
    img: Buffer;
    og: Buffer;
    score: number;
    ip: string;
  }): CreateTreeResult {
    const nowSec = Math.floor(this.now() / 1000);
    const rateRow = this.countTreeRateStmt.get(
      params.ip,
      nowSec - TREE_RATE_LIMIT_WINDOW_SEC,
    ) as { cnt: number };
    if (Number(rateRow.cnt) >= TREE_RATE_LIMIT_MAX) {
      return { status: 429, error: "잠시 후 다시 시도해주세요" };
    }

    this.cleanupExpiredTrees(nowSec);

    const id = crypto.randomBytes(6).toString("base64url");
    const key = crypto.randomBytes(16).toString("hex");
    this.writeTreeFilesAtomic(id, params.img, params.og);
    this.insertTreeStmt.run(id, key, params.score, params.ip, nowSec, nowSec);

    return { status: 200, id, key };
  }

  updateTree(params: {
    id: string;
    key: string;
    img: Buffer;
    og: Buffer;
    score: number;
  }): UpdateTreeResult {
    const row = this.selectTreeKeyStmt.get(params.id) as { key?: unknown } | undefined;
    if (!row || typeof row.key !== "string" || !timingSafeStringEqual(row.key, params.key)) {
      return { status: 403, error: "forbidden" };
    }

    this.writeTreeFilesAtomic(params.id, params.img, params.og);
    const nowSec = Math.floor(this.now() / 1000);
    this.updateTreeStmt.run(params.score, nowSec, params.id);

    return { status: 200, id: params.id };
  }

  getTreeScore(id: string): number | null {
    const row = this.selectTreeScoreStmt.get(id) as { score?: unknown } | undefined;
    if (!row || row.score === undefined) {
      return null;
    }
    return Number(row.score);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }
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

function sendRedirect(res: ServerResponse, location: string): void {
  res.writeHead(302, {
    Location: location,
    "Content-Length": 0,
  });
  res.end();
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

function readJsonObjectBody(
  req: IncomingMessage,
  res: ServerResponse,
  maxBytes: number,
  onObject: (body: Record<string, unknown>) => void,
): void {
  const contentLengthHeader = req.headers["content-length"];
  if (contentLengthHeader !== undefined) {
    const declaredLength = Number(contentLengthHeader);
    if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
      req.pause();
      sendJson(
        res,
        413,
        { error: `Payload exceeds maximum size of ${maxBytes} bytes` },
        false,
        { Connection: "close" },
      );
      return;
    }
  }

  void readRequestBody(req, maxBytes).then((bodyResult) => {
    if (res.writableEnded) return;
    if (bodyResult.status === "too_large") {
      sendJson(
        res,
        413,
        { error: `Payload exceeds maximum size of ${maxBytes} bytes` },
        false,
        { Connection: "close" },
      );
      return;
    }
    if (bodyResult.status === "error") {
      sendJson(res, 400, { error: "잘못된 요청" });
      return;
    }

    let parsed: unknown;
    try {
      parsed = bodyResult.text === "" ? {} : JSON.parse(bodyResult.text);
    } catch {
      sendJson(res, 400, { error: "잘못된 요청" });
      return;
    }

    if (!isPlainObject(parsed)) {
      sendJson(res, 400, { error: "잘못된 요청" });
      return;
    }

    onObject(parsed);
  });
}

function getClientIp(req: IncomingMessage): string {
  const cfIp = req.headers["cf-connecting-ip"];
  if (typeof cfIp === "string" && cfIp.trim().length > 0) {
    return cfIp.trim();
  }
  if (Array.isArray(cfIp) && cfIp[0] && cfIp[0].trim().length > 0) {
    return cfIp[0].trim();
  }
  return req.socket.remoteAddress ?? "";
}

function getNormalizedSite(options: PeperoTreeOptions): string {
  const raw = options.getSite
    ? options.getSite()
    : process.env.PEPERO_TREE_SITE || DEFAULT_PEPERO_TREE_SITE;
  return (raw.trim() || DEFAULT_PEPERO_TREE_SITE).replace(/\/$/, "");
}

function parseTreePayload(
  body: Record<string, unknown>,
): { img: Buffer; og: Buffer; score: number } | null {
  const img = decodeJpegDataUrl(body.image);
  const og = decodeJpegDataUrl(body.og);
  const score = parseScore(body.score, 0, MAX_SCORE);
  if (!img || !og || score === null) {
    return null;
  }
  return { img, og, score };
}

/**
 * Handles `/apps/pepero-tree/t/*` dynamic share routes and `/api/apps/pepero-tree/*` API routes.
 * Returns `true` if the request was matched and handled, `false` otherwise.
 */
export function handlePeperoTreeRequest(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  method: string,
  headOnly: boolean,
  options: PeperoTreeOptions,
): boolean {
  const pathname = url.pathname;

  // 1) Dynamic share routes: MUST match before generic /apps/:name/* static serving
  if (pathname.startsWith(PEPERO_TREE_SHARE_PREFIX)) {
    if (method !== "GET" && method !== "HEAD") {
      sendJson(res, 405, { error: "Method Not Allowed" }, headOnly, {
        Allow: "GET, HEAD",
      });
      return true;
    }

    const match = /^\/apps\/pepero-tree\/t\/([A-Za-z0-9_-]+)(\.jpg|\/og\.jpg)?\/?$/.exec(
      pathname,
    );
    const tid = match?.[1];
    const kind = match?.[2];
    if (!tid || !TREE_ID_RE.test(tid)) {
      sendJson(res, 404, { error: "not found" }, headOnly);
      return true;
    }

    let score: number | null;
    try {
      score = options.store.getTreeScore(tid);
    } catch (err) {
      console.error("[pepero-tree] failed to query tree score:", err);
      sendJson(res, 500, { error: "Internal Server Error" }, headOnly);
      return true;
    }

    if (score === null) {
      sendRedirect(res, "/apps/pepero-tree/");
      return true;
    }

    if (kind === ".jpg" || kind === "/og.jpg") {
      const { imgPath, ogPath } = options.store.treePaths(tid);
      const targetPath = kind === "/og.jpg" ? ogPath : imgPath;
      fs.promises
        .readFile(targetPath)
        .then((content) => {
          if (res.writableEnded) return;
          res.writeHead(200, {
            "Content-Type": "image/jpeg",
            "Content-Length": content.byteLength,
            "Cache-Control": "public, max-age=300",
            "X-Content-Type-Options": "nosniff",
          });
          res.end(headOnly ? undefined : content);
        })
        .catch(() => {
          if (!res.headersSent) {
            sendJson(res, 404, { error: "not found" }, headOnly);
          } else {
            res.end();
          }
        });
      return true;
    }

    const indexPath = path.join(options.appDir, "index.html");
    fs.promises
      .readFile(indexPath, "utf8")
      .then((doc) => {
        if (res.writableEnded) return;
        const rendered = renderSharePageHtml(doc, getNormalizedSite(options), tid, score);
        const withAnalytics =
          (typeof options.analyticsEnabled === "function"
            ? options.analyticsEnabled()
            : options.analyticsEnabled) === false
            ? rendered
            : injectAnalytics(rendered, {
                measurementId: options.ga4MeasurementId,
                appName: "pepero-tree",
              });
        const html =
          (typeof options.adsenseEnabled === "function"
            ? options.adsenseEnabled()
            : options.adsenseEnabled) === false
            ? withAnalytics
            : injectAdsenseMeta(withAnalytics, options.adsensePublisherId);
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Content-Length": Buffer.byteLength(html, "utf8"),
          "Cache-Control": "no-cache",
          "X-Content-Type-Options": "nosniff",
        });
        res.end(headOnly ? undefined : html);
      })
      .catch(() => {
        if (!res.headersSent) {
          sendJson(res, 404, { error: "not found" }, headOnly);
        } else {
          res.end();
        }
      });
    return true;
  }

  // 2) POST /api/apps/pepero-tree/start
  if (pathname === `${PEPERO_TREE_API_PREFIX}/start`) {
    if (method !== "POST") {
      sendJson(res, 405, { error: "Method Not Allowed" }, headOnly, {
        Allow: "POST",
      });
      return true;
    }
    try {
      const token = options.store.createStartToken();
      sendJson(res, 200, { token }, false);
    } catch (err) {
      console.error("[pepero-tree] failed to create start token:", err);
      sendJson(res, 500, { error: "Internal Server Error" }, false);
    }
    return true;
  }

  // 3) POST /api/apps/pepero-tree/scores
  if (pathname === `${PEPERO_TREE_API_PREFIX}/scores`) {
    if (method !== "POST") {
      sendJson(res, 405, { error: "Method Not Allowed" }, headOnly, {
        Allow: "POST",
      });
      return true;
    }
    readJsonObjectBody(req, res, MAX_SCORE_BODY_BYTES, (body) => {
      try {
        const result = options.store.submitScore({
          name: body.name,
          score: body.score,
          token: body.token,
          ip: getClientIp(req),
        });
        if (result.status !== 200) {
          sendJson(res, result.status, { error: result.error }, false);
          return;
        }
        sendJson(
          res,
          200,
          {
            ok: result.ok,
            name: result.name,
            score: result.score,
            best: result.best,
            rank: result.rank,
          },
          false,
        );
      } catch (err) {
        console.error("[pepero-tree] failed to submit score:", err);
        sendJson(res, 500, { error: "Internal Server Error" }, false);
      }
    });
    return true;
  }

  // 4) GET /api/apps/pepero-tree/leaderboard
  if (pathname === `${PEPERO_TREE_API_PREFIX}/leaderboard`) {
    if (method !== "GET" && method !== "HEAD") {
      sendJson(res, 405, { error: "Method Not Allowed" }, headOnly, {
        Allow: "GET, HEAD",
      });
      return true;
    }
    const rawLimit = url.searchParams.get("limit");
    let limit = 50;
    if (rawLimit !== null && /^-?\d+$/.test(rawLimit.trim())) {
      limit = Math.max(1, Math.min(100, Number(rawLimit.trim())));
    }
    try {
      const result = options.store.getLeaderboard(limit);
      sendJson(res, 200, result, headOnly);
    } catch (err) {
      console.error("[pepero-tree] failed to fetch leaderboard:", err);
      sendJson(res, 500, { error: "Internal Server Error" }, headOnly);
    }
    return true;
  }

  // 5) POST /api/apps/pepero-tree/trees
  if (pathname === `${PEPERO_TREE_API_PREFIX}/trees`) {
    if (method !== "POST") {
      sendJson(res, 405, { error: "Method Not Allowed" }, headOnly, {
        Allow: "POST",
      });
      return true;
    }
    readJsonObjectBody(req, res, MAX_TREE_BODY_BYTES, (body) => {
      const parsed = parseTreePayload(body);
      if (!parsed) {
        sendJson(res, 400, { error: "잘못된 이미지" }, false);
        return;
      }
      try {
        const result = options.store.createTree({
          img: parsed.img,
          og: parsed.og,
          score: parsed.score,
          ip: getClientIp(req),
        });
        if (result.status !== 200) {
          sendJson(res, result.status, { error: result.error }, false);
          return;
        }
        const site = getNormalizedSite(options);
        sendJson(
          res,
          200,
          {
            ok: true,
            id: result.id,
            key: result.key,
            url: `${site}/t/${result.id}`,
          },
          false,
        );
      } catch (err) {
        console.error("[pepero-tree] failed to create tree:", err);
        sendJson(res, 500, { error: "Internal Server Error" }, false);
      }
    });
    return true;
  }

  // 6) PUT /api/apps/pepero-tree/trees/:id
  if (pathname.startsWith(`${PEPERO_TREE_API_PREFIX}/trees/`)) {
    if (method !== "PUT") {
      sendJson(res, 405, { error: "Method Not Allowed" }, headOnly, {
        Allow: "PUT",
      });
      return true;
    }
    const match = /^\/api\/apps\/pepero-tree\/trees\/([A-Za-z0-9_-]+)$/.exec(pathname);
    const tid = match?.[1];
    if (!tid || !TREE_ID_RE.test(tid)) {
      sendJson(res, 404, { error: "not found" }, false);
      return true;
    }
    readJsonObjectBody(req, res, MAX_TREE_BODY_BYTES, (body) => {
      const parsed = parseTreePayload(body);
      if (!parsed) {
        sendJson(res, 400, { error: "잘못된 이미지" }, false);
        return;
      }
      try {
        const result = options.store.updateTree({
          id: tid,
          key: typeof body.key === "string" ? body.key : "",
          img: parsed.img,
          og: parsed.og,
          score: parsed.score,
        });
        if (result.status !== 200) {
          sendJson(res, result.status, { error: result.error }, false);
          return;
        }
        const site = getNormalizedSite(options);
        sendJson(
          res,
          200,
          {
            ok: true,
            id: result.id,
            url: `${site}/t/${result.id}`,
          },
          false,
        );
      } catch (err) {
        console.error("[pepero-tree] failed to update tree:", err);
        sendJson(res, 500, { error: "Internal Server Error" }, false);
      }
    });
    return true;
  }

  return false;
}
