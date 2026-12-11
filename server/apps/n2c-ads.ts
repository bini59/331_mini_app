import crypto from "node:crypto";
import fs from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";

export const N2C_ADS_SUMMARY_PATH = "/api/apps/n2c-ads/summary";
export const N2C_ADS_REFRESH_PATH = "/api/apps/n2c-ads/refresh";
export const META_GRAPH_API_BASE = "https://graph.facebook.com/v21.0";
export const CLARITY_INSIGHTS_URL =
  "https://www.clarity.ms/export-data/api/v1/project-live-insights?numOfDays=1&dimension1=Source&dimension2=Campaign&dimension3=Medium";
export const CLARITY_DAILY_LIMIT = 8;
export const CLARITY_TIMEOUT_MS = 90_000;
export const CLARITY_MAX_SLOT_ATTEMPTS = 2;
export const DEFAULT_CLARITY_RETRY_DELAY_MS = 2_500;
export const DEFAULT_REFRESH_COOLDOWN_MS = 15_000;
export const UPSTREAM_TIMEOUT_MS = 15_000;
export const MAX_META_PAGES = 50;

const KST_OFFSET_MS = 9 * 60 * 60 * 1000;
const HOUR_MS = 3_600_000;
const CLARITY_SLOT_MS = 3 * HOUR_MS;
const QUOTA_RETENTION_DAYS = 14;
const MAX_HOURLY_POINTS = 24 * 60;
const TIMER_WAKEUP_BUFFER_MS = 100;
const MAX_ERROR_LEN = 500;
const HOURLY_FILE_RE = /^\d{4}-\d{2}-\d{2}T\d{2}\.json$/;

const NO_STORE_HEADERS = {
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
} as const;

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export interface N2cAdsOptions {
  dataDir: string;
  metaAccessToken?: string;
  metaAdAccountId?: string;
  clarityToken?: string;
  fetchImpl?: FetchLike;
  now?: () => number;
  refreshCooldownMs?: number;
  clarityTimeoutMs?: number;
  metaTimeoutMs?: number;
  clarityRetryDelayMs?: number;
}

export type N2cAdsServiceOptions = N2cAdsOptions;

export interface MetaKpiTotals {
  impressions: number;
  reach: number;
  frequency: number;
  clicks: number;
  inlineLinkClicks: number;
  spend: number;
  ctr: number;
  inlineLinkClickCtr: number;
  costPerInlineLinkClick: number;
  cpm: number;
}

export interface MetaAdRow extends MetaKpiTotals {
  adId: string | null;
  campaignName: string;
  adsetName: string;
  adName: string;
  effectiveStatus: string | null;
}

export interface MetaDailyRow extends MetaKpiTotals {
  date: string;
  cumulativeSpend: number;
  cumulativeInlineLinkClicks: number;
}

export interface MetaPlacementRow extends MetaKpiTotals {
  publisherPlatform: string;
  platformPosition: string;
}

export interface MetaCountryRow extends MetaKpiTotals {
  country: string;
}

export interface MetaAdsetInfo {
  id: string;
  name: string;
  effectiveStatus: string | null;
  lifetimeBudget: number | null;
  budgetRemaining: number | null;
  endTime: string | null;
}

export interface MetaBudgetSummary {
  currency: "KRW";
  lifetimeBudget: number | null;
  budgetRemaining: number | null;
  spentRatioPct: number | null;
  endTime: string | null;
}

export interface MetaSnapshot {
  collectedAt: string;
  currency: "KRW";
  timezone: "Asia/Seoul";
  budget: MetaBudgetSummary;
  totals: MetaKpiTotals;
  ads: MetaAdRow[];
  adsets: MetaAdsetInfo[];
  daily: MetaDailyRow[];
  placements: MetaPlacementRow[];
  countries: MetaCountryRow[];
}

export interface MetaHourlyPoint {
  hourKey: string;
  collectedAt: string;
  spend: number;
  inlineLinkClicks: number;
  clicks: number;
  impressions: number;
  reach: number;
  cpm: number;
  costPerInlineLinkClick: number;
  inlineLinkClickCtr: number;
}

export interface MetaCollectorState {
  lastAttemptAt: string | null;
  lastSuccessAt: string | null;
  lastError: string | null;
}

export interface ClarityTrafficRow {
  source: string;
  campaign: string;
  medium: string;
  totalSessionCount: number;
  totalBotSessionCount: number;
  humanSessionCount: number;
  distinctUserCount: number;
  pagesPerSession: number;
  engagementTotalTime: number;
  engagementActiveTime: number;
  averageScrollDepth: number;
  deadClickCount: number;
  deadClickSessionPct: number | null;
  rageClickCount: number;
  rageClickSessionPct: number | null;
  quickbackClickCount: number;
  quickbackClickSessionPct: number | null;
  excessiveScrollCount: number;
  excessiveScrollSessionPct: number | null;
  scriptErrorCount: number;
  scriptErrorSessionPct: number | null;
  errorClickCount: number;
  errorClickSessionPct: number | null;
}

export interface ClarityTotals {
  totalSessionCount: number;
  totalBotSessionCount: number;
  humanSessionCount: number;
  distinctUserCount: number;
  engagementTotalTime: number;
  engagementActiveTime: number;
  averageScrollDepth: number;
  deadClickCount: number;
  rageClickCount: number;
  quickbackClickCount: number;
  excessiveScrollCount: number;
  scriptErrorCount: number;
  errorClickCount: number;
}

export interface ClarityRawMetricSummary {
  metricName: string;
  rowCount: number;
}

export interface ClaritySnapshot {
  collectedAt: string;
  numOfDays: number;
  timezone: "UTC";
  windowNote: string;
  totals: ClarityTotals;
  rows: ClarityTrafficRow[];
  rawSummary: ClarityRawMetricSummary[];
}

export interface ClarityQuotaState {
  dailyCountsKst: Record<string, number>;
  dailyCountsUtc: Record<string, number>;
  lastAttemptSlot: string | null;
  lastAttemptSlotAttempts: number;
  lastAttemptRetryable?: boolean;
  lastSuccessSlot: string | null;
  lastAttemptAt: string | null;
  lastSuccessAt: string | null;
  nextSlotAt: string | null;
  rateLimited: boolean;
  rateLimitedAt: string | null;
  lastError: string | null;
}

export interface N2cAdsSummaryResponse {
  configured: {
    meta: boolean;
    clarity: boolean;
  };
  lastCollectedAt: string | null;
  lastError: string | null;
  meta: {
    configured: boolean;
    adAccountId: string | null;
    lastAttemptAt: string | null;
    lastCollectedAt: string | null;
    lastError: string | null;
    refreshInFlight: boolean;
    cooldownRemainingSec: number;
    snapshot: MetaSnapshot | null;
    hourly: MetaHourlyPoint[];
  };
  clarity: {
    configured: boolean;
    lastAttemptAt: string | null;
    lastCollectedAt: string | null;
    lastError: string | null;
    quota: {
      limit: number;
      count: number;
      countKst: number;
      countUtc: number;
      remaining: number;
      kstDate: string;
      utcDate: string;
      currentSlot: string;
      lastAttemptSlot: string | null;
      lastSuccessSlot: string | null;
      nextSlotAt: string;
      rateLimited: boolean;
      rateLimitedAt: string | null;
    };
    snapshot: ClaritySnapshot | null;
  };
}

export type MetaCollectResult =
  | { ok: true; snapshot: MetaSnapshot }
  | { ok: false; error: string };

export type ClarityCollectResult =
  | { ok: true; snapshot: ClaritySnapshot }
  | { ok: false; skipped: true; reason: "not_configured" | "slot_already_attempted" | "daily_quota_reached" }
  | { ok: false; skipped?: false; rateLimited?: boolean; error: string };

export interface RefreshResponsePayload {
  ok: boolean;
  refreshedAt?: string;
  error?: string;
  inFlight?: boolean;
  cooldown?: boolean;
  retryAfterSec?: number;
  summary: N2cAdsSummaryResponse;
}

export interface RefreshHttpResult {
  statusCode: number;
  retryAfterSec?: number;
  payload: RefreshResponsePayload;
}

export function redactSecrets(text: string, secrets: readonly (string | undefined)[]): string {
  let out = text;

  // Redact query/form access_token parameters (raw or URL-encoded)
  out = out.replace(
    /([?&]|%3F|%26)access_token(=|%3D)[^&\s"'`<>]+/gi,
    "$1access_token$2[REDACTED]",
  );
  out = out.replace(/access_token\s*[=:]\s*[^\s&"'`<>]+/gi, "access_token=[REDACTED]");

  // Redact Authorization Bearer values
  out = out.replace(/Bearer\s+[^\s"'`<>]+/gi, "Bearer [REDACTED]");

  // Redact explicit secret strings (raw and URI-encoded)
  for (const rawSecret of secrets) {
    const secret = rawSecret?.trim();
    if (!secret) continue;
    out = out.split(secret).join("[REDACTED]");
    const encoded = encodeURIComponent(secret);
    if (encoded && encoded !== secret) {
      out = out.split(encoded).join("[REDACTED]");
    }
  }

  return out;
}

export function sanitizeError(err: unknown, secrets: readonly (string | undefined)[]): string {
  let msg: string;
  if (err instanceof Error) {
    msg = err.message || err.name || "Error";
    const cause = (err as { cause?: unknown }).cause;
    if (cause instanceof Error && cause.message) {
      msg = `${msg} (${cause.message})`;
    } else if (typeof cause === "string" && cause) {
      msg = `${msg} (${cause})`;
    }
  } else {
    msg = String(err);
  }

  const redacted = redactSecrets(msg, secrets).replace(/\s+/g, " ").trim();
  if (!redacted) {
    return "Unknown error";
  }
  return redacted.length > MAX_ERROR_LEN ? `${redacted.slice(0, MAX_ERROR_LEN)}...` : redacted;
}

export interface KstDateParts {
  year: string;
  month: string;
  day: string;
  hour: number;
  hourStr: string;
}

export function getKstParts(nowMs: number): KstDateParts {
  const kst = new Date(nowMs + KST_OFFSET_MS);
  const year = String(kst.getUTCFullYear()).padStart(4, "0");
  const month = String(kst.getUTCMonth() + 1).padStart(2, "0");
  const day = String(kst.getUTCDate()).padStart(2, "0");
  const hour = kst.getUTCHours();
  const hourStr = String(hour).padStart(2, "0");
  return { year, month, day, hour, hourStr };
}

export function formatKstDate(nowMs: number): string {
  const { year, month, day } = getKstParts(nowMs);
  return `${year}-${month}-${day}`;
}

export function formatUtcDate(nowMs: number): string {
  const dt = new Date(nowMs);
  const year = String(dt.getUTCFullYear()).padStart(4, "0");
  const month = String(dt.getUTCMonth() + 1).padStart(2, "0");
  const day = String(dt.getUTCDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export function formatKstHourKey(nowMs: number): string {
  const { year, month, day, hourStr } = getKstParts(nowMs);
  return `${year}-${month}-${day}T${hourStr}`;
}

export function formatKstClaritySlot(nowMs: number): string {
  const { year, month, day, hour } = getKstParts(nowMs);
  const slotHour = String(Math.floor(hour / 3) * 3).padStart(2, "0");
  return `${year}-${month}-${day}T${slotHour}`;
}

export function getNextTopOfHourMs(nowMs: number): number {
  return Math.floor(nowMs / HOUR_MS) * HOUR_MS + HOUR_MS;
}

export function getNextClaritySlotMs(nowMs: number): number {
  const kstMs = nowMs + KST_OFFSET_MS;
  return (Math.floor(kstMs / CLARITY_SLOT_MS) + 1) * CLARITY_SLOT_MS - KST_OFFSET_MS;
}

export function writeJsonAtomic(filePath: string, data: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), "utf8");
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

function readJsonSafe<T>(filePath: string, secrets: readonly (string | undefined)[]): T | null {
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    console.warn(`[n2c-ads] failed to read ${path.basename(filePath)}: ${sanitizeError(err, secrets)}`);
    return null;
  }

  try {
    return JSON.parse(raw) as T;
  } catch (err) {
    console.warn(`[n2c-ads] failed to parse ${path.basename(filePath)}: ${sanitizeError(err, secrets)}`);
    return null;
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function toNum(value: unknown): number {
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : 0;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return 0;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  return 0;
}

function toOptionalNum(value: unknown): number | null {
  if (value === null || value === undefined || value === "") {
    return null;
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function toStr(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function round4(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

/**
 * Meta returns KRW budgets as 0-decimal integer strings (e.g. "30000" = 30,000 KRW).
 */
export function parseKrwAmount(value: unknown): number | null {
  const parsed = toOptionalNum(value);
  return parsed === null ? null : Math.round(parsed);
}

function computeDerivedMetrics(base: {
  impressions: number;
  reach: number;
  clicks: number;
  inlineLinkClicks: number;
  spend: number;
}): MetaKpiTotals {
  const { impressions, reach, clicks, inlineLinkClicks, spend } = base;
  return {
    impressions,
    reach,
    frequency: reach > 0 ? round2(impressions / reach) : 0,
    clicks,
    inlineLinkClicks,
    spend: round2(spend),
    ctr: impressions > 0 ? round4((clicks / impressions) * 100) : 0,
    inlineLinkClickCtr: impressions > 0 ? round4((inlineLinkClicks / impressions) * 100) : 0,
    costPerInlineLinkClick: inlineLinkClicks > 0 ? round2(spend / inlineLinkClicks) : 0,
    cpm: impressions > 0 ? round2((spend / impressions) * 1000) : 0,
  };
}

function parseInsightRowMetrics(row: Record<string, unknown>): MetaKpiTotals {
  const impressions = toNum(row.impressions);
  const reach = toNum(row.reach);
  const clicks = toNum(row.clicks);
  const inlineLinkClicks = toNum(row.inline_link_clicks);
  const spend = toNum(row.spend);

  const rawFrequency = toOptionalNum(row.frequency);
  const rawCtr = toOptionalNum(row.ctr);
  const rawInlineCtr = toOptionalNum(row.inline_link_click_ctr);
  const rawCpc = toOptionalNum(row.cost_per_inline_link_click);
  const rawCpm = toOptionalNum(row.cpm);

  const computed = computeDerivedMetrics({
    impressions,
    reach,
    clicks,
    inlineLinkClicks,
    spend,
  });

  return {
    ...computed,
    frequency: rawFrequency ?? computed.frequency,
    ctr: rawCtr ?? computed.ctr,
    inlineLinkClickCtr: rawInlineCtr ?? computed.inlineLinkClickCtr,
    costPerInlineLinkClick: rawCpc ?? computed.costPerInlineLinkClick,
    cpm: rawCpm ?? computed.cpm,
  };
}

export function parseClarityResponse(raw: unknown, collectedAt: string): ClaritySnapshot {
  if (!Array.isArray(raw)) {
    throw new Error("Clarity response must be a JSON array");
  }

  const rowMap = new Map<string, ClarityTrafficRow>();
  const rawSummary: ClarityRawMetricSummary[] = [];

  const getOrCreateRow = (item: Record<string, unknown>): ClarityTrafficRow => {
    const source = toStr(item.Source ?? item.source);
    const campaign = toStr(item.Campaign ?? item.campaign);
    const medium = toStr(item.Medium ?? item.medium);
    const key = JSON.stringify([source, campaign, medium]);
    const existing = rowMap.get(key);
    if (existing) return existing;

    const created: ClarityTrafficRow = {
      source,
      campaign,
      medium,
      totalSessionCount: 0,
      totalBotSessionCount: 0,
      humanSessionCount: 0,
      distinctUserCount: 0,
      pagesPerSession: 0,
      engagementTotalTime: 0,
      engagementActiveTime: 0,
      averageScrollDepth: 0,
      deadClickCount: 0,
      deadClickSessionPct: null,
      rageClickCount: 0,
      rageClickSessionPct: null,
      quickbackClickCount: 0,
      quickbackClickSessionPct: null,
      excessiveScrollCount: 0,
      excessiveScrollSessionPct: null,
      scriptErrorCount: 0,
      scriptErrorSessionPct: null,
      errorClickCount: 0,
      errorClickSessionPct: null,
    };
    rowMap.set(key, created);
    return created;
  };

  for (const metricEntry of raw) {
    if (!isPlainObject(metricEntry)) continue;
    const metricName = toStr(metricEntry.metricName);
    const information = Array.isArray(metricEntry.information) ? metricEntry.information : [];
    rawSummary.push({ metricName, rowCount: information.length });

    for (const rawItem of information) {
      if (!isPlainObject(rawItem)) continue;
      const row = getOrCreateRow(rawItem);

      switch (metricName) {
        case "Traffic": {
          row.totalSessionCount += toNum(rawItem.totalSessionCount);
          row.totalBotSessionCount += toNum(rawItem.totalBotSessionCount);
          row.humanSessionCount = Math.max(0, row.totalSessionCount - row.totalBotSessionCount);
          row.distinctUserCount += toNum(rawItem.distinctUserCount ?? rawItem.distantUserCount);
          row.pagesPerSession = toNum(
            rawItem.PagesPerSessionPercentage ?? rawItem.pagesPerSessionPercentage ?? rawItem.pagesPerSession,
          );
          break;
        }
        case "EngagementTime": {
          row.engagementTotalTime = toNum(rawItem.totalTime);
          row.engagementActiveTime = toNum(rawItem.activeTime);
          break;
        }
        case "ScrollDepth": {
          row.averageScrollDepth = toNum(rawItem.averageScrollDepth);
          break;
        }
        case "DeadClickCount": {
          row.deadClickCount += toNum(rawItem.subTotal ?? rawItem.sessionsCount);
          row.deadClickSessionPct = toOptionalNum(rawItem.sessionsWithMetricPercentage);
          break;
        }
        case "RageClickCount": {
          row.rageClickCount += toNum(rawItem.subTotal ?? rawItem.sessionsCount);
          row.rageClickSessionPct = toOptionalNum(rawItem.sessionsWithMetricPercentage);
          break;
        }
        case "QuickbackClick": {
          row.quickbackClickCount += toNum(rawItem.subTotal ?? rawItem.sessionsCount);
          row.quickbackClickSessionPct = toOptionalNum(rawItem.sessionsWithMetricPercentage);
          break;
        }
        case "ExcessiveScroll": {
          row.excessiveScrollCount += toNum(rawItem.subTotal ?? rawItem.sessionsCount);
          row.excessiveScrollSessionPct = toOptionalNum(rawItem.sessionsWithMetricPercentage);
          break;
        }
        case "ScriptErrorCount": {
          row.scriptErrorCount += toNum(rawItem.subTotal ?? rawItem.sessionsCount);
          row.scriptErrorSessionPct = toOptionalNum(rawItem.sessionsWithMetricPercentage);
          break;
        }
        case "ErrorClickCount": {
          row.errorClickCount += toNum(rawItem.subTotal ?? rawItem.sessionsCount);
          row.errorClickSessionPct = toOptionalNum(rawItem.sessionsWithMetricPercentage);
          break;
        }
        default:
          break;
      }
    }
  }

  const rows = [...rowMap.values()].sort((a, b) => {
    if (b.totalSessionCount !== a.totalSessionCount) {
      return b.totalSessionCount - a.totalSessionCount;
    }
    if (b.distinctUserCount !== a.distinctUserCount) {
      return b.distinctUserCount - a.distinctUserCount;
    }
    return `${a.source}/${a.campaign}/${a.medium}`.localeCompare(
      `${b.source}/${b.campaign}/${b.medium}`,
    );
  });

  let totalSessionCount = 0;
  let totalBotSessionCount = 0;
  let humanSessionCount = 0;
  let distinctUserCount = 0;
  let deadClickCount = 0;
  let rageClickCount = 0;
  let quickbackClickCount = 0;
  let excessiveScrollCount = 0;
  let scriptErrorCount = 0;
  let errorClickCount = 0;

  let weightedEngTotal = 0;
  let weightedEngActive = 0;
  let weightedScroll = 0;
  let engSessionWeight = 0;
  let scrollSessionWeight = 0;

  for (const row of rows) {
    totalSessionCount += row.totalSessionCount;
    totalBotSessionCount += row.totalBotSessionCount;
    humanSessionCount += row.humanSessionCount;
    distinctUserCount += row.distinctUserCount;
    deadClickCount += row.deadClickCount;
    rageClickCount += row.rageClickCount;
    quickbackClickCount += row.quickbackClickCount;
    excessiveScrollCount += row.excessiveScrollCount;
    scriptErrorCount += row.scriptErrorCount;
    errorClickCount += row.errorClickCount;

    const w = row.totalSessionCount > 0 ? row.totalSessionCount : 0;
    if (w > 0) {
      if (row.engagementTotalTime > 0 || row.engagementActiveTime > 0) {
        weightedEngTotal += row.engagementTotalTime * w;
        weightedEngActive += row.engagementActiveTime * w;
        engSessionWeight += w;
      }
      if (row.averageScrollDepth > 0) {
        weightedScroll += row.averageScrollDepth * w;
        scrollSessionWeight += w;
      }
    }
  }

  const fallbackAvg = (selector: (r: ClarityTrafficRow) => number): number => {
    const nonZero = rows.map(selector).filter((v) => v > 0);
    if (nonZero.length === 0) return 0;
    return round2(nonZero.reduce((sum, v) => sum + v, 0) / nonZero.length);
  };

  return {
    collectedAt,
    numOfDays: 1,
    timezone: "UTC",
    windowNote: "UTC last 24 hours",
    totals: {
      totalSessionCount,
      totalBotSessionCount,
      humanSessionCount,
      distinctUserCount,
      engagementTotalTime:
        engSessionWeight > 0
          ? round2(weightedEngTotal / engSessionWeight)
          : fallbackAvg((r) => r.engagementTotalTime),
      engagementActiveTime:
        engSessionWeight > 0
          ? round2(weightedEngActive / engSessionWeight)
          : fallbackAvg((r) => r.engagementActiveTime),
      averageScrollDepth:
        scrollSessionWeight > 0
          ? round2(weightedScroll / scrollSessionWeight)
          : fallbackAvg((r) => r.averageScrollDepth),
      deadClickCount,
      rageClickCount,
      quickbackClickCount,
      excessiveScrollCount,
      scriptErrorCount,
      errorClickCount,
    },
    rows,
    rawSummary,
  };
}

function emptyClarityQuotaState(): ClarityQuotaState {
  return {
    dailyCountsKst: {},
    dailyCountsUtc: {},
    lastAttemptSlot: null,
    lastAttemptSlotAttempts: 0,
    lastAttemptRetryable: false,
    lastSuccessSlot: null,
    lastAttemptAt: null,
    lastSuccessAt: null,
    nextSlotAt: null,
    rateLimited: false,
    rateLimitedAt: null,
    lastError: null,
  };
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

function pruneDailyCounts(counts: Record<string, number>, cutoffDate: string): Record<string, number> {
  const next: Record<string, number> = {};
  for (const [dateKey, count] of Object.entries(counts)) {
    if (dateKey >= cutoffDate && typeof count === "number" && Number.isFinite(count) && count > 0) {
      next[dateKey] = count;
    }
  }
  return next;
}

export class N2cAdsService {
  private readonly baseDir: string;
  private readonly hourlyDir: string;
  private readonly latestMetaPath: string;
  private readonly metaStatePath: string;
  private readonly latestClarityPath: string;
  private readonly clarityQuotaPath: string;

  private readonly metaAccessToken: string;
  private readonly metaAdAccountId: string;
  private readonly clarityToken: string;
  private readonly fetchImpl: FetchLike;
  private readonly now: () => number;
  private readonly refreshCooldownMs: number;
  private readonly clarityTimeoutMs: number;
  private readonly metaTimeoutMs: number;
  private readonly clarityRetryDelayMs: number;

  private metaInFlight: Promise<MetaCollectResult> | null = null;
  private clarityInFlight: Promise<ClarityCollectResult> | null = null;
  private lastManualRefreshAt: number | null = null;

  private schedulerStopped = true;
  private schedulerGeneration = 0;
  private metaTimer: ReturnType<typeof setTimeout> | null = null;
  private clarityTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(options: N2cAdsOptions) {
    this.baseDir = path.join(path.resolve(options.dataDir), "n2c-ads");
    this.hourlyDir = path.join(this.baseDir, "hourly");
    this.latestMetaPath = path.join(this.baseDir, "latest-meta.json");
    this.metaStatePath = path.join(this.baseDir, "meta-state.json");
    this.latestClarityPath = path.join(this.baseDir, "latest-clarity.json");
    this.clarityQuotaPath = path.join(this.baseDir, "clarity-quota.json");

    this.metaAccessToken = options.metaAccessToken?.trim() ?? "";
    this.metaAdAccountId = options.metaAdAccountId?.trim() ?? "";
    this.clarityToken = options.clarityToken?.trim() ?? "";
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.now = options.now ?? (() => Date.now());
    this.refreshCooldownMs = options.refreshCooldownMs ?? DEFAULT_REFRESH_COOLDOWN_MS;
    this.clarityTimeoutMs = options.clarityTimeoutMs ?? CLARITY_TIMEOUT_MS;
    this.metaTimeoutMs = options.metaTimeoutMs ?? UPSTREAM_TIMEOUT_MS;
    this.clarityRetryDelayMs = Math.max(0, options.clarityRetryDelayMs ?? DEFAULT_CLARITY_RETRY_DELAY_MS);
  }

  private getSecrets(): string[] {
    return [this.metaAccessToken, this.clarityToken].filter(Boolean);
  }

  public sanitizeError(err: unknown): string {
    return sanitizeError(err, this.getSecrets());
  }

  private tryWriteJsonAtomic(filePath: string, data: unknown): void {
    try {
      writeJsonAtomic(filePath, data);
    } catch (err) {
      console.warn(
        `[n2c-ads] failed to persist ${path.basename(filePath)}: ${this.sanitizeError(err)}`,
      );
    }
  }

  public isMetaConfigured(): boolean {
    return Boolean(this.metaAccessToken && this.metaAdAccountId);
  }

  public isClarityConfigured(): boolean {
    return Boolean(this.clarityToken);
  }

  public startScheduler(): void {
    if (!this.schedulerStopped) {
      return;
    }
    this.schedulerStopped = false;
    this.schedulerGeneration += 1;
    const generation = this.schedulerGeneration;

    if (this.isMetaConfigured()) {
      void this.collectMeta().catch((err) => {
        console.error(`[n2c-ads] startup Meta collection error: ${this.sanitizeError(err)}`);
      });
      this.scheduleNextMetaTick(generation);
    }

    if (this.isClarityConfigured()) {
      void this.collectClarity().catch((err) => {
        console.error(`[n2c-ads] startup Clarity collection error: ${this.sanitizeError(err)}`);
      });
      this.scheduleNextClarityTick(generation);
    }
  }

  public stopScheduler(): void {
    this.schedulerStopped = true;
    this.schedulerGeneration += 1;
    if (this.metaTimer) {
      clearTimeout(this.metaTimer);
      this.metaTimer = null;
    }
    if (this.clarityTimer) {
      clearTimeout(this.clarityTimer);
      this.clarityTimer = null;
    }
  }

  private scheduleNextMetaTick(generation: number): void {
    if (this.schedulerStopped || this.schedulerGeneration !== generation) return;
    if (this.metaTimer) {
      clearTimeout(this.metaTimer);
      this.metaTimer = null;
    }
    const nowMs = this.now();
    const delayMs = Math.max(50, getNextTopOfHourMs(nowMs) - nowMs + TIMER_WAKEUP_BUFFER_MS);
    this.metaTimer = setTimeout(() => {
      if (this.schedulerStopped || this.schedulerGeneration !== generation) return;
      void this.collectMeta()
        .catch((err) => {
          console.error(`[n2c-ads] scheduled Meta collection error: ${this.sanitizeError(err)}`);
        })
        .finally(() => {
          if (!this.schedulerStopped && this.schedulerGeneration === generation) {
            this.scheduleNextMetaTick(generation);
          }
        });
    }, delayMs);
    this.metaTimer.unref();
  }

  private scheduleNextClarityTick(generation: number): void {
    if (this.schedulerStopped || this.schedulerGeneration !== generation) return;
    if (this.clarityTimer) {
      clearTimeout(this.clarityTimer);
      this.clarityTimer = null;
    }
    const nowMs = this.now();
    const delayMs = Math.max(50, getNextClaritySlotMs(nowMs) - nowMs + TIMER_WAKEUP_BUFFER_MS);
    this.clarityTimer = setTimeout(() => {
      if (this.schedulerStopped || this.schedulerGeneration !== generation) return;
      void this.collectClarity()
        .catch((err) => {
          console.error(`[n2c-ads] scheduled Clarity collection error: ${this.sanitizeError(err)}`);
        })
        .finally(() => {
          if (!this.schedulerStopped && this.schedulerGeneration === generation) {
            this.scheduleNextClarityTick(generation);
          }
        });
    }, delayMs);
    this.clarityTimer.unref();
  }

  public async collectMeta(): Promise<MetaCollectResult> {
    if (!this.isMetaConfigured()) {
      return { ok: false, error: "Meta API credentials are not configured" };
    }
    if (this.metaInFlight) {
      return this.metaInFlight;
    }

    const promise = this.runMetaCollection().finally(() => {
      if (this.metaInFlight === promise) {
        this.metaInFlight = null;
      }
    });
    this.metaInFlight = promise;
    return promise;
  }

  private async fetchMetaPaginated(initialUrl: string): Promise<Record<string, unknown>[]> {
    const secrets = this.getSecrets();
    const rows: Record<string, unknown>[] = [];
    let nextUrl: string | null = initialUrl;

    for (let page = 0; page < MAX_META_PAGES && nextUrl; page += 1) {
      let parsedUrl: URL;
      try {
        parsedUrl = new URL(nextUrl);
      } catch {
        throw new Error(`Invalid Meta pagination URL`);
      }

      if (parsedUrl.protocol !== "https:" || parsedUrl.hostname !== "graph.facebook.com") {
        throw new Error(`Unexpected Meta upstream host: ${parsedUrl.hostname}`);
      }

      // Never carry an access_token in URL query strings.
      parsedUrl.searchParams.delete("access_token");
      const requestUrl = parsedUrl.toString();

      let response: Response;
      try {
        response = await this.fetchImpl(requestUrl, {
          method: "GET",
          headers: {
            Authorization: `Bearer ${this.metaAccessToken}`,
            Accept: "application/json",
          },
          signal: AbortSignal.timeout(this.metaTimeoutMs),
        });
      } catch (err) {
        throw new Error(`Meta request failed: ${sanitizeError(err, secrets)}`);
      }

      const rawText = await response.text();
      let json: unknown;
      try {
        json = JSON.parse(rawText);
      } catch {
        if (!response.ok) {
          throw new Error(
            `Meta API HTTP ${response.status}: ${redactSecrets(rawText.slice(0, 200), secrets)}`,
          );
        }
        throw new Error("Meta API returned invalid JSON");
      }

      if (!response.ok || (isPlainObject(json) && isPlainObject(json.error))) {
        const errObj = isPlainObject(json) && isPlainObject(json.error) ? json.error : null;
        const apiMessage = errObj ? toStr(errObj.message) : "";
        const apiCode = errObj && errObj.code !== undefined ? ` code=${String(errObj.code)}` : "";
        const detail = apiMessage || redactSecrets(rawText.slice(0, 200), secrets);
        throw new Error(
          redactSecrets(`Meta API HTTP ${response.status}${apiCode}: ${detail}`, secrets),
        );
      }

      if (isPlainObject(json) && Array.isArray(json.data)) {
        for (const item of json.data) {
          if (isPlainObject(item)) {
            rows.push(item);
          }
        }
      }

      const paging = isPlainObject(json) && isPlainObject(json.paging) ? json.paging : null;
      const nextCandidate = paging && typeof paging.next === "string" ? paging.next.trim() : "";
      nextUrl = nextCandidate || null;
    }

    if (nextUrl) {
      console.warn(`[n2c-ads] Meta pagination stopped after ${MAX_META_PAGES} pages with remaining cursor`);
    }

    return rows;
  }

  private async runMetaCollection(): Promise<MetaCollectResult> {
    const secrets = this.getSecrets();
    const nowMs = this.now();
    const nowIso = new Date(nowMs).toISOString();
    const prevState = readJsonSafe<MetaCollectorState>(this.metaStatePath, secrets);

    const accountSegment = encodeURIComponent(this.metaAdAccountId);
    const accountBase = `${META_GRAPH_API_BASE}/${accountSegment}`;
    const adInsightFields =
      "ad_id,campaign_name,adset_name,ad_name,impressions,reach,frequency,clicks,inline_link_clicks,spend,ctr,inline_link_click_ctr,cost_per_inline_link_click,cpm";
    const insightFields =
      "campaign_name,adset_name,ad_name,impressions,reach,frequency,clicks,inline_link_clicks,spend,ctr,inline_link_click_ctr,cost_per_inline_link_click,cpm";

    try {
      const [
        adInsightsRows,
        dailyInsightRows,
        placementRows,
        countryRows,
        adsStatusRows,
        adsetsRows,
      ] = await Promise.all([
        this.fetchMetaPaginated(
          `${accountBase}/insights?level=ad&date_preset=maximum&fields=${adInsightFields}&limit=500`,
        ),
        this.fetchMetaPaginated(
          `${accountBase}/insights?level=ad&date_preset=maximum&time_increment=1&fields=${insightFields}&limit=500`,
        ),
        this.fetchMetaPaginated(
          `${accountBase}/insights?date_preset=maximum&breakdowns=publisher_platform,platform_position&fields=impressions,reach,clicks,inline_link_clicks,spend,ctr,inline_link_click_ctr,cost_per_inline_link_click,cpm&limit=500`,
        ),
        this.fetchMetaPaginated(
          `${accountBase}/insights?date_preset=maximum&breakdowns=country&fields=impressions,reach,clicks,inline_link_clicks,spend,ctr,inline_link_click_ctr,cost_per_inline_link_click,cpm&limit=500`,
        ),
        this.fetchMetaPaginated(`${accountBase}/ads?fields=id,name,effective_status&limit=500`),
        this.fetchMetaPaginated(
          `${accountBase}/adsets?fields=id,name,effective_status,lifetime_budget,budget_remaining,end_time&limit=500`,
        ),
      ]);

      // Map ad status records by ID and name
      const adById = new Map<string, { id: string; name: string; effectiveStatus: string | null }>();
      const adByName = new Map<string, { id: string; name: string; effectiveStatus: string | null }>();
      for (const rawAd of adsStatusRows) {
        const id = toStr(rawAd.id);
        const name = toStr(rawAd.name);
        const effectiveStatus = toStr(rawAd.effective_status) || null;
        if (!id && !name) continue;
        const entry = { id, name, effectiveStatus };
        if (id) adById.set(id, entry);
        if (name && !adByName.has(name)) adByName.set(name, entry);
      }

      const seenAdKeys = new Set<string>();
      const ads: MetaAdRow[] = [];
      let totalImpressions = 0;
      let totalReach = 0;
      let totalClicks = 0;
      let totalInlineLinkClicks = 0;
      let totalSpend = 0;

      for (const row of adInsightsRows) {
        const metrics = parseInsightRowMetrics(row);
        totalImpressions += metrics.impressions;
        totalReach += metrics.reach;
        totalClicks += metrics.clicks;
        totalInlineLinkClicks += metrics.inlineLinkClicks;
        totalSpend += metrics.spend;

        const rawAdId = toStr(row.ad_id);
        const adName = toStr(row.ad_name);
        const matchedAd = (rawAdId ? adById.get(rawAdId) : undefined) ?? (adName ? adByName.get(adName) : undefined);
        const adId = matchedAd?.id || rawAdId || null;
        if (adId) seenAdKeys.add(`id:${adId}`);
        if (adName) seenAdKeys.add(`name:${adName}`);

        ads.push({
          adId,
          campaignName: toStr(row.campaign_name),
          adsetName: toStr(row.adset_name),
          adName: adName || matchedAd?.name || "",
          effectiveStatus: matchedAd?.effectiveStatus ?? null,
          ...metrics,
        });
      }

      // Include ads returned by /ads that do not yet have insight rows
      for (const rawAd of adsStatusRows) {
        const id = toStr(rawAd.id);
        const name = toStr(rawAd.name);
        if ((id && seenAdKeys.has(`id:${id}`)) || (name && seenAdKeys.has(`name:${name}`))) {
          continue;
        }
        ads.push({
          adId: id || null,
          campaignName: "",
          adsetName: "",
          adName: name,
          effectiveStatus: toStr(rawAd.effective_status) || null,
          ...computeDerivedMetrics({
            impressions: 0,
            reach: 0,
            clicks: 0,
            inlineLinkClicks: 0,
            spend: 0,
          }),
        });
      }

      ads.sort((a, b) => {
        if (b.spend !== a.spend) return b.spend - a.spend;
        if (b.impressions !== a.impressions) return b.impressions - a.impressions;
        return a.adName.localeCompare(b.adName);
      });

      const totals = computeDerivedMetrics({
        impressions: totalImpressions,
        reach: totalReach,
        clicks: totalClicks,
        inlineLinkClicks: totalInlineLinkClicks,
        spend: totalSpend,
      });

      // Parse adsets and compute KRW budget summary
      const adsets: MetaAdsetInfo[] = adsetsRows.map((row) => ({
        id: toStr(row.id),
        name: toStr(row.name),
        effectiveStatus: toStr(row.effective_status) || null,
        lifetimeBudget: parseKrwAmount(row.lifetime_budget),
        budgetRemaining: parseKrwAmount(row.budget_remaining),
        endTime: toStr(row.end_time) || null,
      }));

      let lifetimeBudgetSum = 0;
      let hasLifetimeBudget = false;
      let budgetRemainingSum = 0;
      let hasBudgetRemaining = false;

      for (const adset of adsets) {
        if (adset.lifetimeBudget !== null) {
          lifetimeBudgetSum += adset.lifetimeBudget;
          hasLifetimeBudget = true;
        }
        if (adset.budgetRemaining !== null) {
          budgetRemainingSum += adset.budgetRemaining;
          hasBudgetRemaining = true;
        }
      }

      const lifetimeBudget = hasLifetimeBudget ? lifetimeBudgetSum : null;
      const budgetRemaining = hasBudgetRemaining
        ? budgetRemainingSum
        : lifetimeBudget !== null
          ? Math.max(0, Math.round(lifetimeBudget - totals.spend))
          : null;
      const spentRatioPct =
        lifetimeBudget !== null && lifetimeBudget > 0
          ? round2((totals.spend / lifetimeBudget) * 100)
          : null;

      const compareIsoTimes = (a: string, b: string): number => {
        const ta = Date.parse(a);
        const tb = Date.parse(b);
        if (Number.isFinite(ta) && Number.isFinite(tb)) {
          return ta - tb;
        }
        return a.localeCompare(b);
      };
      const activeEndTimes = adsets
        .filter((a) => a.effectiveStatus === "ACTIVE" && a.endTime)
        .map((a) => a.endTime as string)
        .sort(compareIsoTimes);
      const allEndTimes = adsets
        .filter((a) => a.endTime)
        .map((a) => a.endTime as string)
        .sort(compareIsoTimes);
      const endTime = activeEndTimes[0] ?? allEndTimes[allEndTimes.length - 1] ?? null;

      // Aggregate daily insights by date_start
      const dailyMap = new Map<
        string,
        { impressions: number; reach: number; clicks: number; inlineLinkClicks: number; spend: number }
      >();
      for (const row of dailyInsightRows) {
        const date = toStr(row.date_start);
        if (!date) continue;
        const acc = dailyMap.get(date) ?? {
          impressions: 0,
          reach: 0,
          clicks: 0,
          inlineLinkClicks: 0,
          spend: 0,
        };
        acc.impressions += toNum(row.impressions);
        acc.reach += toNum(row.reach);
        acc.clicks += toNum(row.clicks);
        acc.inlineLinkClicks += toNum(row.inline_link_clicks);
        acc.spend += toNum(row.spend);
        dailyMap.set(date, acc);
      }

      let runningSpend = 0;
      let runningInlineClicks = 0;
      const daily: MetaDailyRow[] = [...dailyMap.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([date, agg]) => {
          const derived = computeDerivedMetrics(agg);
          runningSpend = round2(runningSpend + derived.spend);
          runningInlineClicks += derived.inlineLinkClicks;
          return {
            date,
            ...derived,
            cumulativeSpend: runningSpend,
            cumulativeInlineLinkClicks: runningInlineClicks,
          };
        });

      const placements: MetaPlacementRow[] = placementRows
        .map((row) => ({
          publisherPlatform: toStr(row.publisher_platform) || "unknown",
          platformPosition: toStr(row.platform_position) || "unknown",
          ...parseInsightRowMetrics(row),
        }))
        .sort((a, b) => {
          if (b.spend !== a.spend) return b.spend - a.spend;
          return b.impressions - a.impressions;
        });

      const countries: MetaCountryRow[] = countryRows
        .map((row) => ({
          country: toStr(row.country) || "unknown",
          ...parseInsightRowMetrics(row),
        }))
        .sort((a, b) => {
          if (b.spend !== a.spend) return b.spend - a.spend;
          return b.impressions - a.impressions;
        });

      const snapshot: MetaSnapshot = {
        collectedAt: nowIso,
        currency: "KRW",
        timezone: "Asia/Seoul",
        budget: {
          currency: "KRW",
          lifetimeBudget,
          budgetRemaining,
          spentRatioPct,
          endTime,
        },
        totals,
        ads,
        adsets,
        daily,
        placements,
        countries,
      };

      const hourKey = formatKstHourKey(nowMs);
      const hourlyPoint: MetaHourlyPoint = {
        hourKey,
        collectedAt: nowIso,
        spend: totals.spend,
        inlineLinkClicks: totals.inlineLinkClicks,
        clicks: totals.clicks,
        impressions: totals.impressions,
        reach: totals.reach,
        cpm: totals.cpm,
        costPerInlineLinkClick: totals.costPerInlineLinkClick,
        inlineLinkClickCtr: totals.inlineLinkClickCtr,
      };

      writeJsonAtomic(this.latestMetaPath, snapshot);
      writeJsonAtomic(path.join(this.hourlyDir, `${hourKey}.json`), hourlyPoint);
      writeJsonAtomic(this.metaStatePath, {
        lastAttemptAt: nowIso,
        lastSuccessAt: nowIso,
        lastError: null,
      } satisfies MetaCollectorState);

      return { ok: true, snapshot };
    } catch (err) {
      const errorMsg = sanitizeError(err, secrets);
      console.error(`[n2c-ads] Meta collection failed: ${errorMsg}`);
      this.tryWriteJsonAtomic(this.metaStatePath, {
        lastAttemptAt: nowIso,
        lastSuccessAt: prevState?.lastSuccessAt ?? null,
        lastError: errorMsg,
      } satisfies MetaCollectorState);
      return { ok: false, error: errorMsg };
    }
  }

  public async collectClarity(): Promise<ClarityCollectResult> {
    if (!this.isClarityConfigured()) {
      return { ok: false, skipped: true, reason: "not_configured" };
    }
    if (this.clarityInFlight) {
      return this.clarityInFlight;
    }

    const promise = this.runClarityCollection().finally(() => {
      if (this.clarityInFlight === promise) {
        this.clarityInFlight = null;
      }
    });
    this.clarityInFlight = promise;
    return promise;
  }

  private async runClarityCollection(): Promise<ClarityCollectResult> {
    const secrets = this.getSecrets();
    const nowMs = this.now();
    const kstSlot = formatKstClaritySlot(nowMs);
    const initialNextSlotAt = new Date(getNextClaritySlotMs(nowMs)).toISOString();

    const loaded = readJsonSafe<ClarityQuotaState>(this.clarityQuotaPath, secrets);
    const quota: ClarityQuotaState = {
      ...emptyClarityQuotaState(),
      ...(loaded ?? {}),
    };

    const sameSlot = quota.lastAttemptSlot === kstSlot;
    if (!sameSlot) {
      quota.lastAttemptSlotAttempts = 0;
      quota.lastAttemptRetryable = false;
    } else if (
      typeof loaded?.lastAttemptSlotAttempts !== "number" ||
      !Number.isFinite(loaded.lastAttemptSlotAttempts) ||
      loaded.lastAttemptSlotAttempts < 0
    ) {
      // Pre-existing quota files without lastAttemptSlotAttempts are treated as exhausted for the current slot.
      quota.lastAttemptSlotAttempts = CLARITY_MAX_SLOT_ATTEMPTS;
      quota.lastAttemptRetryable = false;
    } else {
      quota.lastAttemptSlotAttempts = Math.floor(loaded.lastAttemptSlotAttempts);
    }

    const cutoffKst = formatKstDate(nowMs - QUOTA_RETENTION_DAYS * 24 * HOUR_MS);
    const cutoffUtc = formatUtcDate(nowMs - QUOTA_RETENTION_DAYS * 24 * HOUR_MS);
    quota.dailyCountsKst = pruneDailyCounts(quota.dailyCountsKst, cutoffKst);
    quota.dailyCountsUtc = pruneDailyCounts(quota.dailyCountsUtc, cutoffUtc);

    if (
      quota.lastSuccessSlot === kstSlot ||
      (sameSlot && quota.rateLimited) ||
      (sameSlot && quota.lastAttemptSlotAttempts >= CLARITY_MAX_SLOT_ATTEMPTS) ||
      (sameSlot && quota.lastAttemptSlotAttempts > 0 && quota.lastAttemptRetryable !== true)
    ) {
      return { ok: false, skipped: true, reason: "slot_already_attempted" };
    }

    const initialKstDate = formatKstDate(nowMs);
    const initialUtcDate = formatUtcDate(nowMs);
    if (
      (quota.dailyCountsKst[initialKstDate] ?? 0) >= CLARITY_DAILY_LIMIT ||
      (quota.dailyCountsUtc[initialUtcDate] ?? 0) >= CLARITY_DAILY_LIMIT
    ) {
      quota.nextSlotAt = initialNextSlotAt;
      this.tryWriteJsonAtomic(this.clarityQuotaPath, quota);
      return { ok: false, skipped: true, reason: "daily_quota_reached" };
    }

    let lastErrorMsg = quota.lastError ?? "Clarity collection failed";

    while (quota.lastAttemptSlotAttempts < CLARITY_MAX_SLOT_ATTEMPTS) {
      const attemptNowMs = this.now();
      const attemptIso = new Date(attemptNowMs).toISOString();
      const kstDate = formatKstDate(attemptNowMs);
      const utcDate = formatUtcDate(attemptNowMs);
      const attemptSlot = formatKstClaritySlot(attemptNowMs);
      const attemptNextSlotAt = new Date(getNextClaritySlotMs(attemptNowMs)).toISOString();
      const countKst = quota.dailyCountsKst[kstDate] ?? 0;
      const countUtc = quota.dailyCountsUtc[utcDate] ?? 0;

      if (
        attemptSlot !== kstSlot ||
        countKst >= CLARITY_DAILY_LIMIT ||
        countUtc >= CLARITY_DAILY_LIMIT
      ) {
        quota.lastAttemptRetryable = false;
        this.tryWriteJsonAtomic(this.clarityQuotaPath, quota);
        console.error(`[n2c-ads] Clarity collection failed: ${lastErrorMsg}`);
        return { ok: false, error: lastErrorMsg };
      }

      // Persist quota increment and slot attempt count BEFORE issuing the outbound HTTP request so restarts never bypass it.
      quota.dailyCountsKst[kstDate] = countKst + 1;
      quota.dailyCountsUtc[utcDate] = countUtc + 1;
      quota.lastAttemptSlot = kstSlot;
      quota.lastAttemptSlotAttempts += 1;
      quota.lastAttemptRetryable = quota.lastAttemptSlotAttempts < CLARITY_MAX_SLOT_ATTEMPTS;
      quota.lastAttemptAt = attemptIso;
      quota.nextSlotAt = attemptNextSlotAt;
      quota.rateLimited = false;
      quota.rateLimitedAt = null;
      writeJsonAtomic(this.clarityQuotaPath, quota);

      const handleRetryableFailure = async (err: unknown): Promise<ClarityCollectResult | null> => {
        const errorMsg = sanitizeError(err, secrets);
        lastErrorMsg = errorMsg;

        const postNowMs = this.now();
        const postKstDate = formatKstDate(postNowMs);
        const postUtcDate = formatUtcDate(postNowMs);
        const postSlot = formatKstClaritySlot(postNowMs);
        const postNextSlotAt = new Date(getNextClaritySlotMs(postNowMs)).toISOString();

        const willRetry =
          quota.lastAttemptSlotAttempts < CLARITY_MAX_SLOT_ATTEMPTS &&
          (quota.dailyCountsKst[postKstDate] ?? 0) < CLARITY_DAILY_LIMIT &&
          (quota.dailyCountsUtc[postUtcDate] ?? 0) < CLARITY_DAILY_LIMIT &&
          postSlot === kstSlot;

        quota.rateLimited = false;
        quota.lastAttemptRetryable = willRetry;
        quota.nextSlotAt = postNextSlotAt;
        quota.lastError = errorMsg;
        this.tryWriteJsonAtomic(this.clarityQuotaPath, quota);

        if (willRetry) {
          console.warn(
            `[n2c-ads] Clarity attempt ${quota.lastAttemptSlotAttempts}/${CLARITY_MAX_SLOT_ATTEMPTS} failed (${errorMsg}); retrying in ${this.clarityRetryDelayMs}ms`,
          );
          if (this.clarityRetryDelayMs > 0) {
            await sleepMs(this.clarityRetryDelayMs);
          }
          return null;
        }

        console.error(`[n2c-ads] Clarity collection failed: ${errorMsg}`);
        return { ok: false, error: errorMsg };
      };

      let response: Response;
      try {
        response = await this.fetchImpl(CLARITY_INSIGHTS_URL, {
          method: "GET",
          headers: {
            Authorization: `Bearer ${this.clarityToken}`,
            Accept: "application/json",
          },
          signal: AbortSignal.timeout(this.clarityTimeoutMs),
        });
      } catch (err) {
        const terminal = await handleRetryableFailure(err);
        if (terminal) return terminal;
        continue;
      }

      if (response.status === 429) {
        const msg = "Clarity API rate limited (HTTP 429); waiting until next 3-hour KST slot";
        quota.rateLimited = true;
        quota.rateLimitedAt = attemptIso;
        quota.lastAttemptRetryable = false;
        quota.nextSlotAt = attemptNextSlotAt;
        quota.lastError = msg;
        this.tryWriteJsonAtomic(this.clarityQuotaPath, quota);
        console.warn(`[n2c-ads] ${msg}`);
        return { ok: false, rateLimited: true, error: msg };
      }

      if (!response.ok) {
        let rawErrorText = "";
        try {
          rawErrorText = await response.text();
        } catch {
          rawErrorText = "";
        }
        const errorMsg = sanitizeError(
          new Error(
            `Clarity API HTTP ${response.status}: ${redactSecrets(rawErrorText.slice(0, 200), secrets)}`,
          ),
          secrets,
        );
        console.error(`[n2c-ads] Clarity collection failed: ${errorMsg}`);
        quota.rateLimited = false;
        quota.lastAttemptRetryable = false;
        quota.nextSlotAt = attemptNextSlotAt;
        quota.lastError = errorMsg;
        this.tryWriteJsonAtomic(this.clarityQuotaPath, quota);
        return { ok: false, error: errorMsg };
      }

      let rawText: string;
      try {
        rawText = await response.text();
      } catch (err) {
        const terminal = await handleRetryableFailure(err);
        if (terminal) return terminal;
        continue;
      }

      const completedIso = new Date(this.now()).toISOString();
      try {
        let parsed: unknown;
        try {
          parsed = JSON.parse(rawText);
        } catch {
          throw new Error("Clarity API returned invalid JSON");
        }

        const snapshot = parseClarityResponse(parsed, completedIso);
        writeJsonAtomic(this.latestClarityPath, snapshot);

        quota.rateLimited = false;
        quota.rateLimitedAt = null;
        quota.lastAttemptRetryable = false;
        quota.lastError = null;
        quota.lastSuccessSlot = kstSlot;
        quota.lastSuccessAt = completedIso;
        quota.nextSlotAt = attemptNextSlotAt;
        writeJsonAtomic(this.clarityQuotaPath, quota);

        return { ok: true, snapshot };
      } catch (err) {
        const errorMsg = sanitizeError(err, secrets);
        console.error(`[n2c-ads] Clarity collection failed: ${errorMsg}`);
        quota.rateLimited = false;
        quota.lastAttemptRetryable = false;
        quota.nextSlotAt = attemptNextSlotAt;
        quota.lastError = errorMsg;
        this.tryWriteJsonAtomic(this.clarityQuotaPath, quota);
        return { ok: false, error: errorMsg };
      }
    }

    return { ok: false, error: lastErrorMsg };
  }

  private loadHourlyPoints(): MetaHourlyPoint[] {
    const secrets = this.getSecrets();
    let entries: string[];
    try {
      entries = fs.readdirSync(this.hourlyDir);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        return [];
      }
      console.warn(`[n2c-ads] failed to list hourly directory: ${sanitizeError(err, secrets)}`);
      return [];
    }

    const points: MetaHourlyPoint[] = [];
    for (const name of entries.filter((f) => HOURLY_FILE_RE.test(f)).sort().slice(-MAX_HOURLY_POINTS)) {
      const point = readJsonSafe<MetaHourlyPoint>(path.join(this.hourlyDir, name), secrets);
      if (point && typeof point.hourKey === "string") {
        points.push(point);
      }
    }
    return points;
  }

  private getCooldownRemainingSec(nowMs: number): number {
    if (this.lastManualRefreshAt === null || this.refreshCooldownMs <= 0) {
      return 0;
    }
    const remainingMs = this.refreshCooldownMs - (nowMs - this.lastManualRefreshAt);
    return remainingMs > 0 ? Math.ceil(remainingMs / 1000) : 0;
  }

  public async refreshMeta(): Promise<RefreshHttpResult> {
    if (!this.isMetaConfigured()) {
      return {
        statusCode: 503,
        payload: {
          ok: false,
          error: "Meta API credentials are not configured",
          summary: this.getSummary(),
        },
      };
    }

    if (this.metaInFlight) {
      const retryAfterSec = Math.max(1, Math.ceil(this.refreshCooldownMs / 1000));
      return {
        statusCode: 429,
        retryAfterSec,
        payload: {
          ok: false,
          error: "Meta refresh already in progress",
          inFlight: true,
          retryAfterSec,
          summary: this.getSummary(),
        },
      };
    }

    const nowMs = this.now();
    const cooldownRemainingSec = this.getCooldownRemainingSec(nowMs);
    if (cooldownRemainingSec > 0) {
      return {
        statusCode: 429,
        retryAfterSec: cooldownRemainingSec,
        payload: {
          ok: false,
          error: `Refresh cooldown active; retry after ${cooldownRemainingSec}s`,
          cooldown: true,
          retryAfterSec: cooldownRemainingSec,
          summary: this.getSummary(),
        },
      };
    }

    this.lastManualRefreshAt = nowMs;
    const result = await this.collectMeta();
    this.lastManualRefreshAt = this.now();

    if (!result.ok) {
      return {
        statusCode: 502,
        payload: {
          ok: false,
          error: result.error,
          summary: this.getSummary(),
        },
      };
    }

    return {
      statusCode: 200,
      payload: {
        ok: true,
        refreshedAt: result.snapshot.collectedAt,
        summary: this.getSummary(),
      },
    };
  }

  public getSummary(): N2cAdsSummaryResponse {
    const secrets = this.getSecrets();
    const nowMs = this.now();
    const kstDate = formatKstDate(nowMs);
    const utcDate = formatUtcDate(nowMs);
    const currentSlot = formatKstClaritySlot(nowMs);
    const computedNextSlotAt = new Date(getNextClaritySlotMs(nowMs)).toISOString();

    const metaSnapshot = readJsonSafe<MetaSnapshot>(this.latestMetaPath, secrets);
    const metaState = readJsonSafe<MetaCollectorState>(this.metaStatePath, secrets);
    const hourly = this.loadHourlyPoints();

    const claritySnapshot = readJsonSafe<ClaritySnapshot>(this.latestClarityPath, secrets);
    const clarityQuotaRaw = readJsonSafe<ClarityQuotaState>(this.clarityQuotaPath, secrets);
    const clarityQuota = {
      ...emptyClarityQuotaState(),
      ...(clarityQuotaRaw ?? {}),
    };

    const countKst = clarityQuota.dailyCountsKst[kstDate] ?? 0;
    const countUtc = clarityQuota.dailyCountsUtc[utcDate] ?? 0;
    const count = Math.max(countKst, countUtc);

    const metaLastCollectedAt = metaState?.lastSuccessAt ?? metaSnapshot?.collectedAt ?? null;
    const clarityLastCollectedAt = clarityQuota.lastSuccessAt ?? claritySnapshot?.collectedAt ?? null;
    const metaLastError = metaState?.lastError ?? null;
    const clarityLastError = clarityQuota.lastError ?? null;

    let lastCollectedAt: string | null = null;
    if (metaLastCollectedAt && clarityLastCollectedAt) {
      lastCollectedAt =
        metaLastCollectedAt >= clarityLastCollectedAt ? metaLastCollectedAt : clarityLastCollectedAt;
    } else {
      lastCollectedAt = metaLastCollectedAt ?? clarityLastCollectedAt;
    }

    const metaConfigured = this.isMetaConfigured();
    const clarityConfigured = this.isClarityConfigured();

    return {
      configured: {
        meta: metaConfigured,
        clarity: clarityConfigured,
      },
      lastCollectedAt,
      lastError: metaLastError ?? clarityLastError,
      meta: {
        configured: metaConfigured,
        adAccountId: metaConfigured ? this.metaAdAccountId : null,
        lastAttemptAt: metaState?.lastAttemptAt ?? null,
        lastCollectedAt: metaLastCollectedAt,
        lastError: metaLastError,
        refreshInFlight: this.metaInFlight !== null,
        cooldownRemainingSec: this.getCooldownRemainingSec(nowMs),
        snapshot: metaSnapshot,
        hourly,
      },
      clarity: {
        configured: clarityConfigured,
        lastAttemptAt: clarityQuota.lastAttemptAt,
        lastCollectedAt: clarityLastCollectedAt,
        lastError: clarityLastError,
        quota: {
          limit: CLARITY_DAILY_LIMIT,
          count,
          countKst,
          countUtc,
          remaining: Math.max(0, CLARITY_DAILY_LIMIT - count),
          kstDate,
          utcDate,
          currentSlot,
          lastAttemptSlot: clarityQuota.lastAttemptSlot,
          lastSuccessSlot: clarityQuota.lastSuccessSlot,
          nextSlotAt: computedNextSlotAt,
          rateLimited: Boolean(clarityQuota.rateLimited),
          rateLimitedAt: clarityQuota.rateLimitedAt,
        },
        snapshot: claritySnapshot,
      },
    };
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

export function handleN2cAdsRequest(
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
  method: string,
  headOnly: boolean,
  service: N2cAdsService,
): boolean {
  if (pathname === N2C_ADS_SUMMARY_PATH) {
    if (method === "GET" || method === "HEAD") {
      try {
        const summary = service.getSummary();
        sendJson(res, 200, summary, headOnly);
      } catch (err) {
        console.error(`[n2c-ads] failed to build summary: ${service.sanitizeError(err)}`);
        sendJson(res, 500, { error: "Internal Server Error" }, headOnly);
      }
      return true;
    }
    sendJson(res, 405, { error: "Method Not Allowed" }, headOnly, {
      Allow: "GET, HEAD",
    });
    return true;
  }

  if (pathname === N2C_ADS_REFRESH_PATH) {
    if (method === "POST") {
      req.resume();
      void service
        .refreshMeta()
        .then((result) => {
          if (res.writableEnded || res.destroyed) return;
          const extraHeaders =
            result.retryAfterSec !== undefined
              ? { "Retry-After": String(result.retryAfterSec) }
              : undefined;
          sendJson(res, result.statusCode, result.payload, false, extraHeaders);
        })
        .catch((err) => {
          console.error(`[n2c-ads] refresh failed: ${service.sanitizeError(err)}`);
          if (!res.writableEnded && !res.destroyed) {
            sendJson(res, 500, { error: "Internal Server Error" }, false);
          }
        });
      return true;
    }
    sendJson(res, 405, { error: "Method Not Allowed" }, headOnly, {
      Allow: "POST",
    });
    return true;
  }

  return false;
}
