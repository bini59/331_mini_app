import crypto from "node:crypto";
import fs from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { injectAdsenseMeta } from "../adsense.js";
import { injectAnalytics } from "../analytics.js";

/**
 * dev-receipt: GitHub 연간 활동을 감열지 영수증으로 뽑는 미니앱의 서버 API.
 *
 * - GitHub OAuth는 데이터 추출 전용 일회성 연동이다. access token은 집계 직후 폐기(가능하면 GitHub에 revoke)하며
 *   DB/파일/로그/응답 어디에도 남기지 않는다.
 * - 집계 결과(리캡)는 메모리 임시 저장소(TTL 5분, 1회 조회 시 삭제)에만 둔다.
 * - 사용자가 공유를 선택하면 리캡 스냅샷을 정규화해 `${DATA_DIR}/dev-receipt.db`에 저장한다.
 */

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export const DEV_RECEIPT_APP = "dev-receipt";
export const DEV_RECEIPT_API_PREFIX = "/api/apps/dev-receipt";
export const DEV_RECEIPT_OAUTH_PATH = `${DEV_RECEIPT_API_PREFIX}/oauth`;
export const DEV_RECEIPT_SHARE_PAGE_PREFIX = "/apps/dev-receipt/s/";
export const DEV_RECEIPT_APP_PATH = "/apps/dev-receipt/";
export const DEFAULT_DEV_RECEIPT_ORIGIN = "https://app.bini59.dev";

export const GITHUB_AUTHORIZE_URL = "https://github.com/login/oauth/authorize";
export const GITHUB_TOKEN_URL = "https://github.com/login/oauth/access_token";
export const GITHUB_GRAPHQL_URL = "https://api.github.com/graphql";
export const GITHUB_API_ORIGIN = "https://api.github.com";

export const STATE_COOKIE = "dev_receipt_state";
export const STATE_TTL_MS = 10 * 60 * 1000;
/** 1회 사용된 state nonce 기억 개수 (재사용 방지). */
export const MAX_USED_STATES = 10_000;
export const OAUTH_START_RATE_WINDOW_MS = 10 * 60 * 1000;
export const OAUTH_START_RATE_MAX = 30;
export const MAX_PR_PAGES = 5;
export const RESULT_TTL_MS = 5 * 60 * 1000;
export const MAX_PENDING_RESULTS = 200;
export const MAX_SHARE_BODY_BYTES = 64 * 1024;
export const SHARE_TTL_SEC = 365 * 86400;
export const SHARE_RATE_LIMIT_WINDOW_SEC = 600;
export const SHARE_RATE_LIMIT_MAX = 10;
/** IP와 무관한 전체 공유 생성 상한 (윈도 당). */
export const SHARE_GLOBAL_RATE_LIMIT_MAX = 300;
export const SHARE_ID_RE = /^[A-Za-z0-9_-]{8,12}$/;
export const TICKET_ID_RE = /^[A-Za-z0-9_-]{16,64}$/;
export const MIN_YEAR = 2008;
export const TOP_REPO_LIMIT = 5;
export const TOP_LANGUAGE_LIMIT = 5;
const FETCH_TIMEOUT_MS = 15_000;
const KST_OFFSET_MS = 9 * 3600 * 1000;
const USER_AGENT = "app.bini59.dev dev-receipt";

const NO_STORE_HEADERS = {
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
} as const;

// ---------------------------------------------------------------------------
// Recap types
// ---------------------------------------------------------------------------

export interface PeakDay {
  date: string;
  count: number;
}

export interface CalendarStats {
  activeDays: number;
  totalDays: number;
  longestStreak: number;
  peakDay: PeakDay | null;
  /** 1월~12월 기여 합계 (길이 12). */
  monthly: number[];
  /** 기여가 있었던 토·일요일 수. */
  weekendDays: number;
}

export interface TopRepo {
  nameWithOwner: string;
  commitCount: number;
  isPrivate: boolean;
  primaryLanguage: string | null;
}

export interface TopLanguage {
  name: string;
  percentage: number;
}

export interface PullRequestStats {
  mergedPrCount: number;
  totalPrCount: number;
  mergeRatePct: number | null;
}

export interface ContributionSummary {
  totalContributions: number;
  totalCommitContributions: number;
  totalPullRequestContributions: number;
  totalPullRequestReviewContributions: number;
  totalIssueContributions: number;
  restrictedContributionsCount: number;
}

export interface DevReceiptRecap {
  version: 1;
  year: number;
  generatedAt: string;
  includePrivate: boolean;
  profile: { login: string; name: string | null; avatarUrl: string | null };
  contributions: ContributionSummary;
  calendar: CalendarStats;
  topRepos: TopRepo[];
  topLanguages: TopLanguage[];
  pullRequests: PullRequestStats;
  nightPct: number | null;
  stampLabel: string;
  summaryLine: string;
}

export interface CalendarDay {
  date: string;
  count: number;
}

export interface RepoContribution {
  nameWithOwner: string;
  isPrivate: boolean;
  commitCount: number;
  primaryLanguage: string | null;
  /** 레포 언어 구성 (bytes). 비어 있으면 primaryLanguage를 100%로 본다. */
  languages: Array<{ name: string; size: number }>;
}

// ---------------------------------------------------------------------------
// Pure aggregation helpers
// ---------------------------------------------------------------------------

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

function dayNumber(date: string): number | null {
  const m = DATE_RE.exec(date);
  if (!m) return null;
  const ms = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return Number.isFinite(ms) ? Math.round(ms / 86400000) : null;
}

/**
 * 잔디 캘린더에서 파생 지표를 계산한다. `year`에 속한 날짜만 사용하고, `todayKst`(YYYY-MM-DD)
 * 이후의 미래 날짜는 `totalDays`에서 제외한다.
 */
export function computeCalendarStats(
  days: readonly CalendarDay[],
  year: number,
  todayKst?: string,
): CalendarStats {
  const prefix = `${year}-`;
  const byDay = new Map<number, CalendarDay>();
  for (const day of days) {
    if (!day || typeof day.date !== "string" || !day.date.startsWith(prefix)) continue;
    if (todayKst && day.date > todayKst) continue;
    const n = dayNumber(day.date);
    if (n === null) continue;
    const count = Number.isFinite(day.count) && day.count > 0 ? Math.trunc(day.count) : 0;
    byDay.set(n, { date: day.date, count });
  }
  const sorted = [...byDay.entries()].sort((a, b) => a[0] - b[0]);

  const monthly = new Array<number>(12).fill(0);
  let activeDays = 0;
  let weekendDays = 0;
  let longestStreak = 0;
  let streak = 0;
  let prevActive: number | null = null;
  let peakDay: PeakDay | null = null;

  for (const [n, day] of sorted) {
    const month = Number(day.date.slice(5, 7)) - 1;
    monthly[month] = (monthly[month] ?? 0) + day.count;
    if (day.count <= 0) continue;
    activeDays += 1;
    // 1970-01-01(day 0)은 목요일. (n + 4) % 7: 0=일, 6=토
    const dow = (((n + 4) % 7) + 7) % 7;
    if (dow === 0 || dow === 6) weekendDays += 1;
    streak = prevActive !== null && n === prevActive + 1 ? streak + 1 : 1;
    prevActive = n;
    if (streak > longestStreak) longestStreak = streak;
    if (!peakDay || day.count > peakDay.count) peakDay = { date: day.date, count: day.count };
  }

  return { activeDays, totalDays: sorted.length, longestStreak, peakDay, monthly, weekendDays };
}

/** 커밋 수 기준 상위 레포 (동률이면 이름순). */
export function computeTopRepos(repos: readonly RepoContribution[], limit = TOP_REPO_LIMIT): TopRepo[] {
  return repos
    .filter((repo) => repo.commitCount > 0)
    .slice()
    .sort((a, b) => b.commitCount - a.commitCount || a.nameWithOwner.localeCompare(b.nameWithOwner))
    .slice(0, limit)
    .map((repo) => ({
      nameWithOwner: repo.nameWithOwner,
      commitCount: repo.commitCount,
      isPrivate: repo.isPrivate,
      primaryLanguage: repo.primaryLanguage,
    }));
}

/**
 * 기여 레포 언어 가중 합산. 각 레포의 커밋 수를 해당 레포 언어 구성 비율(bytes)로 나눠 더하고,
 * 언어 구성이 없으면 primaryLanguage에 전부 준다. percentage는 소수 1자리 반올림.
 */
export function computeTopLanguages(
  repos: readonly RepoContribution[],
  limit = TOP_LANGUAGE_LIMIT,
): TopLanguage[] {
  const weights = new Map<string, number>();
  for (const repo of repos) {
    if (!(repo.commitCount > 0)) continue;
    const langs = repo.languages.filter((l) => l.name && l.size > 0);
    const totalSize = langs.reduce((sum, l) => sum + l.size, 0);
    if (langs.length > 0 && totalSize > 0) {
      for (const lang of langs) {
        weights.set(lang.name, (weights.get(lang.name) ?? 0) + (repo.commitCount * lang.size) / totalSize);
      }
    } else if (repo.primaryLanguage) {
      weights.set(repo.primaryLanguage, (weights.get(repo.primaryLanguage) ?? 0) + repo.commitCount);
    }
  }
  const total = [...weights.values()].reduce((sum, w) => sum + w, 0);
  if (total <= 0) return [];
  return [...weights.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, limit)
    .map(([name, weight]) => ({ name, percentage: Math.round((weight / total) * 1000) / 10 }));
}

/** PR 머지율. PR이 없으면 mergeRatePct는 null. */
export function computePrStats(prs: ReadonlyArray<{ merged: boolean }>): PullRequestStats {
  const totalPrCount = prs.length;
  const mergedPrCount = prs.filter((pr) => pr.merged).length;
  return {
    mergedPrCount,
    totalPrCount,
    mergeRatePct: totalPrCount > 0 ? Math.round((mergedPrCount / totalPrCount) * 100) : null,
  };
}

/** KST 22:00~04:00 사이 활동 비율(%). 유효한 시각이 없으면 null. */
export function computeNightPct(timestamps: readonly string[]): number | null {
  let total = 0;
  let night = 0;
  for (const ts of timestamps) {
    const ms = Date.parse(ts);
    if (!Number.isFinite(ms)) continue;
    total += 1;
    const hour = new Date(ms + KST_OFFSET_MS).getUTCHours();
    if (hour >= 22 || hour < 4) night += 1;
  }
  return total > 0 ? Math.round((night / total) * 100) : null;
}

export interface StampInput {
  year: number;
  contributions: ContributionSummary;
  calendar: CalendarStats;
  pullRequests: PullRequestStats;
  nightPct: number | null;
  topLanguages: TopLanguage[];
}

/**
 * 개발자 유형 스탬프. 위에서부터 처음 맞는 규칙을 쓰는 결정적 순수 함수.
 */
export function computeStamp(input: StampInput): { stampLabel: string; summaryLine: string } {
  const { year, contributions: c, calendar: cal, pullRequests: pr, nightPct } = input;
  const total = c.totalContributions;
  const summaryLine =
    total > 0
      ? `${year}년 ${cal.activeDays}일 동안 ${total.toLocaleString("en-US")}번 기여, 최장 ${cal.longestStreak}일 연속`
      : `${year}년은 조용히 쉬어간 한 해`;

  let stampLabel: string;
  if (total <= 0 || cal.activeDays === 0) {
    stampLabel = "휴면 개발자";
  } else if (nightPct !== null && nightPct >= 40) {
    stampLabel = "올빼미 개발자";
  } else if (cal.longestStreak >= 30) {
    stampLabel = "스트릭 장인";
  } else if (cal.totalDays >= 30 && cal.activeDays / cal.totalDays >= 0.6) {
    stampLabel = "개근상 개발자";
  } else if (cal.activeDays >= 10 && cal.weekendDays / cal.activeDays >= 0.4) {
    stampLabel = "주말 전사";
  } else if (
    c.totalPullRequestReviewContributions >= 20 &&
    c.totalPullRequestReviewContributions >= c.totalCommitContributions / 2
  ) {
    stampLabel = "리뷰 요정";
  } else if (pr.totalPrCount >= 20 && (pr.mergeRatePct ?? 0) >= 80) {
    stampLabel = "머지 마스터";
  } else if (c.totalIssueContributions >= 20 && c.totalIssueContributions >= c.totalCommitContributions / 2) {
    stampLabel = "이슈 헌터";
  } else if (cal.peakDay && cal.peakDay.count >= 30 && cal.activeDays < 60) {
    stampLabel = "몰아치기 장인";
  } else {
    stampLabel = "성실한 커미터";
  }
  return { stampLabel, summaryLine };
}

// ---------------------------------------------------------------------------
// GitHub GraphQL
// ---------------------------------------------------------------------------

export const RECAP_QUERY = `query DevReceipt($from: DateTime!, $to: DateTime!) {
  viewer {
    login
    name
    avatarUrl
    contributionsCollection(from: $from, to: $to) {
      totalCommitContributions
      totalPullRequestContributions
      totalPullRequestReviewContributions
      totalIssueContributions
      restrictedContributionsCount
      contributionCalendar {
        totalContributions
        weeks { contributionDays { date contributionCount } }
      }
      commitContributionsByRepository(maxRepositories: 100) {
        contributions { totalCount }
        repository {
          nameWithOwner
          isPrivate
          primaryLanguage { name }
          languages(first: 10, orderBy: { field: SIZE, direction: DESC }) { edges { size node { name } } }
        }
      }
      pullRequestContributions(first: 100) {
        pageInfo { hasNextPage endCursor }
        nodes { pullRequest { createdAt merged repository { isPrivate } } }
      }
      pullRequestReviewContributions(first: 100) {
        nodes { occurredAt repository { isPrivate } }
      }
      issueContributions(first: 100) {
        nodes { issue { createdAt repository { isPrivate } } }
      }
    }
  }
}`;

export const PR_PAGE_QUERY = `query DevReceiptPrs($from: DateTime!, $to: DateTime!, $after: String) {
  viewer {
    contributionsCollection(from: $from, to: $to) {
      pullRequestContributions(first: 100, after: $after) {
        pageInfo { hasNextPage endCursor }
        nodes { pullRequest { createdAt merged repository { isPrivate } } }
      }
    }
  }
}`;

function obj(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function arr(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function int(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0;
}

function str(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

/** YYYY-MM-DD (KST) */
export function kstDate(nowMs: number): string {
  return new Date(nowMs + KST_OFFSET_MS).toISOString().slice(0, 10);
}

export function kstYear(nowMs: number): number {
  return new Date(nowMs + KST_OFFSET_MS).getUTCFullYear();
}

/**
 * GraphQL `viewer` 응답을 리캡으로 변환한다. `includePrivate`가 false면 비공개 레포 항목(레포/언어/PR/시각)은 제외한다
 * (이전에 repo 스코프를 허용한 사용자는 read:user만 요청해도 비공개 데이터가 보일 수 있다).
 */
export function buildRecap(
  viewerRaw: unknown,
  params: { year: number; includePrivate: boolean; nowMs: number },
): DevReceiptRecap {
  const viewer = obj(viewerRaw);
  const cc = obj(viewer.contributionsCollection);
  const calendarRaw = obj(cc.contributionCalendar);
  const visible = (repo: unknown) => params.includePrivate || obj(repo).isPrivate !== true;

  const days: CalendarDay[] = [];
  for (const week of arr(calendarRaw.weeks)) {
    for (const day of arr(obj(week).contributionDays)) {
      const d = obj(day);
      if (typeof d.date === "string") days.push({ date: d.date, count: int(d.contributionCount) });
    }
  }

  const repos: RepoContribution[] = [];
  for (const entry of arr(cc.commitContributionsByRepository)) {
    const e = obj(entry);
    const repo = obj(e.repository);
    const nameWithOwner = str(repo.nameWithOwner);
    if (!nameWithOwner || !visible(repo)) continue;
    repos.push({
      nameWithOwner,
      isPrivate: repo.isPrivate === true,
      commitCount: int(obj(e.contributions).totalCount),
      primaryLanguage: str(obj(repo.primaryLanguage).name),
      languages: arr(obj(repo.languages).edges)
        .map((edge) => ({ name: str(obj(obj(edge).node).name) ?? "", size: int(obj(edge).size) }))
        .filter((l) => l.name),
    });
  }

  const prs: Array<{ merged: boolean; createdAt: string | null }> = [];
  for (const node of arr(obj(cc.pullRequestContributions).nodes)) {
    const pr = obj(obj(node).pullRequest);
    if (!visible(pr.repository)) continue;
    prs.push({ merged: pr.merged === true, createdAt: str(pr.createdAt) });
  }
  const timestamps: string[] = prs.map((pr) => pr.createdAt).filter((t): t is string => t !== null);
  for (const node of arr(obj(cc.pullRequestReviewContributions).nodes)) {
    const n = obj(node);
    const at = str(n.occurredAt);
    if (at && visible(n.repository)) timestamps.push(at);
  }
  for (const node of arr(obj(cc.issueContributions).nodes)) {
    const issue = obj(obj(node).issue);
    const at = str(issue.createdAt);
    if (at && visible(issue.repository)) timestamps.push(at);
  }

  const contributions: ContributionSummary = {
    totalContributions: int(calendarRaw.totalContributions),
    totalCommitContributions: int(cc.totalCommitContributions),
    totalPullRequestContributions: int(cc.totalPullRequestContributions),
    totalPullRequestReviewContributions: int(cc.totalPullRequestReviewContributions),
    totalIssueContributions: int(cc.totalIssueContributions),
    restrictedContributionsCount: int(cc.restrictedContributionsCount),
  };
  const today = kstDate(params.nowMs);
  const calendar = computeCalendarStats(days, params.year, params.year === kstYear(params.nowMs) ? today : undefined);
  const topLanguages = computeTopLanguages(repos);
  const pullRequests = computePrStats(prs);
  const nightPct = computeNightPct(timestamps);
  const stamp = computeStamp({
    year: params.year,
    contributions,
    calendar,
    pullRequests,
    nightPct,
    topLanguages,
  });

  return {
    version: 1,
    year: params.year,
    generatedAt: new Date(params.nowMs).toISOString(),
    includePrivate: params.includePrivate,
    profile: {
      login: str(viewer.login) ?? "",
      name: str(viewer.name),
      avatarUrl: str(viewer.avatarUrl),
    },
    contributions,
    calendar,
    topRepos: computeTopRepos(repos),
    topLanguages,
    pullRequests,
    nightPct,
    ...stamp,
  };
}

// ---------------------------------------------------------------------------
// Share snapshot normalization
// ---------------------------------------------------------------------------

const LOGIN_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const REPO_NAME_RE = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
const ANON_REPO_RE = /^Private Repo #\d{1,2}$/;
const AVATAR_URL_RE = /^https:\/\/avatars\.githubusercontent\.com\/[A-Za-z0-9_./?=&%-]{1,300}$/;

function cleanText(value: unknown, maxLen: number): string | null {
  if (typeof value !== "string") return null;
  const cleaned = value
    .normalize("NFC")
    .replace(/(?! )[\p{C}\p{Z}]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return null;
  return Array.from(cleaned).slice(0, maxLen).join("");
}

function nonNegInt(value: unknown, max = 10_000_000): number | null {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > max) return null;
  return value;
}

function pct(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 100) return null;
  return Math.round(value * 10) / 10;
}

export class ShareValidationError extends Error {}

function optionalPct(value: unknown, field: string): number | null {
  if (value === null || value === undefined) return null;
  const n = pct(value);
  if (n === null) throw new ShareValidationError(`invalid ${field}`);
  return n;
}

function requireInt(value: unknown, field: string, max?: number): number {
  const n = nonNegInt(value, max);
  if (n === null) throw new ShareValidationError(`invalid ${field}`);
  return n;
}

/**
 * 클라이언트가 보낸 리캡 스냅샷을 검증·정규화한다. 알려진 필드만 화이트리스트로 다시 만들고,
 * `hidePrivateRepoNames`이면 비공개 레포 이름을 `Private Repo #n`으로 바꾼다.
 */
export function normalizeShareSnapshot(
  input: unknown,
  hidePrivateRepoNames: boolean,
  maxYear = 9999,
): DevReceiptRecap {
  const r = obj(input);
  const year = requireInt(r.year, "year", maxYear);
  if (year < MIN_YEAR) throw new ShareValidationError("invalid year");

  const profile = obj(r.profile);
  const login = typeof profile.login === "string" ? profile.login.trim() : "";
  if (!LOGIN_RE.test(login)) throw new ShareValidationError("invalid profile.login");
  const avatarUrl =
    typeof profile.avatarUrl === "string" && AVATAR_URL_RE.test(profile.avatarUrl) ? profile.avatarUrl : null;

  const c = obj(r.contributions);
  const contributions: ContributionSummary = {
    totalContributions: requireInt(c.totalContributions, "totalContributions"),
    totalCommitContributions: requireInt(c.totalCommitContributions, "totalCommitContributions"),
    totalPullRequestContributions: requireInt(c.totalPullRequestContributions, "totalPullRequestContributions"),
    totalPullRequestReviewContributions: requireInt(
      c.totalPullRequestReviewContributions,
      "totalPullRequestReviewContributions",
    ),
    totalIssueContributions: requireInt(c.totalIssueContributions, "totalIssueContributions"),
    restrictedContributionsCount: requireInt(c.restrictedContributionsCount, "restrictedContributionsCount"),
  };

  const cal = obj(r.calendar);
  const monthlyRaw = arr(cal.monthly);
  if (monthlyRaw.length !== 12) throw new ShareValidationError("invalid calendar.monthly");
  const peakRaw = cal.peakDay === null || cal.peakDay === undefined ? null : obj(cal.peakDay);
  let peakDay: PeakDay | null = null;
  if (peakRaw) {
    const date = typeof peakRaw.date === "string" && DATE_RE.test(peakRaw.date) ? peakRaw.date : null;
    if (!date) throw new ShareValidationError("invalid calendar.peakDay");
    peakDay = { date, count: requireInt(peakRaw.count, "calendar.peakDay.count") };
  }
  const calendar: CalendarStats = {
    activeDays: requireInt(cal.activeDays, "calendar.activeDays", 366),
    totalDays: requireInt(cal.totalDays, "calendar.totalDays", 366),
    longestStreak: requireInt(cal.longestStreak, "calendar.longestStreak", 366),
    peakDay,
    monthly: monthlyRaw.map((m) => requireInt(m, "calendar.monthly")),
    weekendDays: requireInt(cal.weekendDays, "calendar.weekendDays", 366),
  };
  if (
    calendar.activeDays > calendar.totalDays ||
    calendar.weekendDays > calendar.activeDays ||
    calendar.longestStreak > calendar.activeDays
  ) {
    throw new ShareValidationError("inconsistent calendar");
  }

  let privateIndex = 0;
  const topRepos: TopRepo[] = arr(r.topRepos)
    .slice(0, TOP_REPO_LIMIT)
    .map((raw) => {
      const repo = obj(raw);
      const isPrivate = repo.isPrivate === true;
      let nameWithOwner = typeof repo.nameWithOwner === "string" ? repo.nameWithOwner.trim() : "";
      if (isPrivate && hidePrivateRepoNames) {
        privateIndex += 1;
        nameWithOwner = `Private Repo #${privateIndex}`;
      } else if (!REPO_NAME_RE.test(nameWithOwner) && !(isPrivate && ANON_REPO_RE.test(nameWithOwner))) {
        throw new ShareValidationError("invalid topRepos.nameWithOwner");
      }
      return {
        nameWithOwner,
        commitCount: requireInt(repo.commitCount, "topRepos.commitCount"),
        isPrivate,
        primaryLanguage: cleanText(repo.primaryLanguage, 40),
      };
    });

  const topLanguages: TopLanguage[] = [];
  for (const raw of arr(r.topLanguages).slice(0, TOP_LANGUAGE_LIMIT)) {
    const lang = obj(raw);
    const name = cleanText(lang.name, 40);
    const percentage = pct(lang.percentage);
    if (!name || percentage === null) throw new ShareValidationError("invalid topLanguages");
    topLanguages.push({ name, percentage });
  }

  const p = obj(r.pullRequests);
  const pullRequests: PullRequestStats = {
    mergedPrCount: requireInt(p.mergedPrCount, "pullRequests.mergedPrCount"),
    totalPrCount: requireInt(p.totalPrCount, "pullRequests.totalPrCount"),
    mergeRatePct: optionalPct(p.mergeRatePct, "pullRequests.mergeRatePct"),
  };
  if (pullRequests.mergedPrCount > pullRequests.totalPrCount) {
    throw new ShareValidationError("invalid pullRequests");
  }

  const nightPct = optionalPct(r.nightPct, "nightPct");
  const generatedAtMs = typeof r.generatedAt === "string" ? Date.parse(r.generatedAt) : Number.NaN;

  return {
    version: 1,
    year,
    generatedAt: Number.isFinite(generatedAtMs) ? new Date(generatedAtMs).toISOString() : new Date(0).toISOString(),
    includePrivate: r.includePrivate === true,
    profile: { login, name: cleanText(profile.name, 60), avatarUrl },
    contributions,
    calendar,
    topRepos,
    topLanguages,
    pullRequests,
    nightPct,
    stampLabel: cleanText(r.stampLabel, 30) ?? "",
    summaryLine: cleanText(r.summaryLine, 120) ?? "",
  };
}

// ---------------------------------------------------------------------------
// Stores
// ---------------------------------------------------------------------------

export type CreateShareResult = { status: 200; id: string } | { status: 429; error: string };

/** `${DATA_DIR}/dev-receipt.db` 공유 스냅샷 저장소. */
export class DevReceiptShareStore {
  readonly dbPath: string;
  private readonly db: DatabaseSync;
  private readonly now: () => number;
  private closed = false;
  private readonly countRateStmt: StatementSync;
  private readonly countGlobalStmt: StatementSync;
  private readonly insertStmt: StatementSync;
  private readonly selectStmt: StatementSync;
  private readonly deleteExpiredStmt: StatementSync;

  constructor(dataDir: string, now: () => number = () => Date.now()) {
    const baseDir = path.resolve(dataDir);
    fs.mkdirSync(baseDir, { recursive: true });
    this.dbPath = path.join(baseDir, "dev-receipt.db");
    this.now = now;
    this.db = new DatabaseSync(this.dbPath);
    this.db.exec("PRAGMA journal_mode=WAL;");
    this.db.exec("PRAGMA busy_timeout=10000;");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS shares(
        id TEXT PRIMARY KEY,
        data TEXT NOT NULL,
        ip_hash TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS shares_ip ON shares(ip_hash, created_at);
      CREATE INDEX IF NOT EXISTS shares_created ON shares(created_at);
    `);
    this.countRateStmt = this.db.prepare("SELECT COUNT(*) AS cnt FROM shares WHERE ip_hash=? AND created_at>?");
    this.countGlobalStmt = this.db.prepare("SELECT COUNT(*) AS cnt FROM shares WHERE created_at>?");
    this.insertStmt = this.db.prepare("INSERT INTO shares(id, data, ip_hash, created_at) VALUES(?,?,?,?)");
    this.selectStmt = this.db.prepare("SELECT data FROM shares WHERE id=? AND created_at>=?");
    this.deleteExpiredStmt = this.db.prepare("DELETE FROM shares WHERE created_at<?");
  }

  /** IPv6는 /64 단위로 묶어 주소 회전으로 rate limit을 우회하지 못하게 한다. */
  static rateKey(ip: string): string {
    let key = ip.trim().toLowerCase();
    if (key.startsWith("::ffff:")) key = key.slice(7);
    if (key.includes(":")) {
      const [head = "", tail = ""] = key.split("::", 2) as [string?, string?];
      const headParts = head ? head.split(":") : [];
      const tailParts = tail ? tail.split(":") : [];
      const fill = key.includes("::") ? Math.max(0, 8 - headParts.length - tailParts.length) : 0;
      const groups = [...headParts, ...new Array<string>(fill).fill("0"), ...tailParts];
      key = `${groups
        .slice(0, 4)
        .map((g) => g.replace(/^0+(?=.)/, ""))
        .join(":")}::/64`;
    }
    return crypto.createHash("sha256").update(`dev-receipt:${key}`, "utf8").digest("hex").slice(0, 32);
  }

  create(snapshot: DevReceiptRecap, ip: string): CreateShareResult {
    const nowSec = Math.floor(this.now() / 1000);
    const ipHash = DevReceiptShareStore.rateKey(ip);
    const since = nowSec - SHARE_RATE_LIMIT_WINDOW_SEC;
    const rate = this.countRateStmt.get(ipHash, since) as { cnt: number };
    const global = this.countGlobalStmt.get(since) as { cnt: number };
    if (Number(rate.cnt) >= SHARE_RATE_LIMIT_MAX || Number(global.cnt) >= SHARE_GLOBAL_RATE_LIMIT_MAX) {
      return { status: 429, error: "rate_limited" };
    }
    this.deleteExpiredStmt.run(nowSec - SHARE_TTL_SEC);
    const data = JSON.stringify(snapshot);
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const id = crypto.randomBytes(8).toString("base64url"); // 11 chars
      try {
        this.insertStmt.run(id, data, ipHash, nowSec);
        return { status: 200, id };
      } catch (err) {
        if (!/UNIQUE constraint failed/i.test(err instanceof Error ? err.message : String(err))) throw err;
      }
    }
    throw new Error("failed to allocate share id");
  }

  get(id: string): DevReceiptRecap | null {
    const nowSec = Math.floor(this.now() / 1000);
    const row = this.selectStmt.get(id, nowSec - SHARE_TTL_SEC) as { data?: unknown } | undefined;
    if (!row || typeof row.data !== "string") return null;
    try {
      return JSON.parse(row.data) as DevReceiptRecap;
    } catch {
      return null;
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }
}

/** TTL + 최대 개수 cap이 있는 메모리 저장소 (삽입 순서 = 만료 순서이므로 가장 오래된 것부터 버린다). */
export class ExpiringMap<V> {
  private readonly entries = new Map<string, { value: V; expiresAt: number }>();

  constructor(
    private readonly ttlMs: number,
    private readonly maxEntries: number,
    private readonly now: () => number,
  ) {}

  set(key: string, value: V): void {
    this.prune();
    this.entries.delete(key);
    while (this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next();
      if (oldest.done) break;
      this.entries.delete(oldest.value);
    }
    this.entries.set(key, { value, expiresAt: this.now() + this.ttlMs });
  }

  /** 값을 꺼내면서 삭제한다 (1회 소비). 만료됐으면 undefined. */
  take(key: string): V | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    this.entries.delete(key);
    return entry.expiresAt > this.now() ? entry.value : undefined;
  }

  /** 삭제하지 않고 조회한다. 만료됐으면 undefined. */
  peek(key: string): V | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt > this.now()) return entry.value;
    this.entries.delete(key);
    return undefined;
  }

  /** 만료 시각은 유지한 채 값만 바꾼다 (고정 윈도 카운터용). 없으면 false. */
  update(key: string, value: V): boolean {
    const entry = this.entries.get(key);
    if (!entry || entry.expiresAt <= this.now()) return false;
    entry.value = value;
    return true;
  }

  get size(): number {
    this.prune();
    return this.entries.size;
  }

  private prune(): void {
    const now = this.now();
    for (const [key, entry] of this.entries) {
      if (entry.expiresAt > now) break;
      this.entries.delete(key);
    }
  }
}

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

export interface DevReceiptServiceOptions {
  dataDir: string;
  clientId?: string;
  clientSecret?: string;
  origin?: string;
  fetchImpl?: FetchLike;
  now?: () => number;
}

export interface PendingState {
  year: number;
  includePrivate: boolean;
}

export class DevReceiptService {
  readonly store: DevReceiptShareStore;
  readonly origin: string;
  readonly now: () => number;
  private readonly clientId: string | undefined;
  private readonly clientSecret: string | undefined;
  private readonly fetchImpl: FetchLike;
  /** state 서명 키 (프로세스마다 새로 생성; 재시작 시 진행 중인 OAuth는 invalid_state로 끝난다). */
  private readonly stateKey = crypto.randomBytes(32);
  private readonly usedStates: ExpiringMap<true>;
  private readonly startRate: ExpiringMap<number>;
  private readonly results: ExpiringMap<DevReceiptRecap>;

  constructor(options: DevReceiptServiceOptions) {
    this.now = options.now ?? (() => Date.now());
    this.clientId = options.clientId?.trim() || undefined;
    this.clientSecret = options.clientSecret?.trim() || undefined;
    this.origin = (options.origin?.trim() || DEFAULT_DEV_RECEIPT_ORIGIN).replace(/\/+$/, "");
    this.fetchImpl = options.fetchImpl ?? ((url, init) => fetch(url, init));
    this.store = new DevReceiptShareStore(options.dataDir, this.now);
    this.usedStates = new ExpiringMap(STATE_TTL_MS, MAX_USED_STATES, this.now);
    this.startRate = new ExpiringMap(OAUTH_START_RATE_WINDOW_MS, MAX_USED_STATES, this.now);
    this.results = new ExpiringMap(RESULT_TTL_MS, MAX_PENDING_RESULTS, this.now);
  }

  get configured(): boolean {
    return Boolean(this.clientId && this.clientSecret);
  }

  get redirectUri(): string {
    return `${this.origin}${DEV_RECEIPT_OAUTH_PATH}/callback`;
  }

  currentYear(): number {
    return kstYear(this.now());
  }

  /** `year` 쿼리 파싱. 비어 있으면 올해, 범위 밖이면 null. */
  parseYear(raw: string | null): number | null {
    const current = this.currentYear();
    if (raw === null || raw.trim() === "") return current;
    if (!/^\d{4}$/.test(raw.trim())) return null;
    const year = Number(raw.trim());
    return year >= MIN_YEAR && year <= current ? year : null;
  }

  private signState(payload: string): string {
    return crypto.createHmac("sha256", this.stateKey).update(payload, "utf8").digest("base64url");
  }

  /** `/oauth/start` IP별 rate limit. 허용되면 true. */
  allowStart(ip: string): boolean {
    const key = DevReceiptShareStore.rateKey(ip);
    const count = this.startRate.peek(key) ?? 0;
    if (count >= OAUTH_START_RATE_MAX) return false;
    if (count === 0) this.startRate.set(key, 1);
    else this.startRate.update(key, count + 1);
    return true;
  }

  /**
   * OAuth 시작: `<year>.<0|1>.<expiresAtMs>.<nonce>.<hmac>` 형태의 서명된 state를 만들고 GitHub authorize URL을 반환한다.
   * 서버 메모리에 진행 중 state를 쌓지 않으므로 대량 요청으로 다른 사용자의 state가 밀려나지 않는다.
   */
  beginAuthorize(year: number, includePrivate: boolean): { state: string; location: string } {
    if (!this.clientId) throw new Error("not configured");
    const payload = `${year}.${includePrivate ? 1 : 0}.${Math.trunc(this.now()) + STATE_TTL_MS}.${crypto
      .randomBytes(16)
      .toString("base64url")}`;
    const state = `${payload}.${this.signState(payload)}`;
    const url = new URL(GITHUB_AUTHORIZE_URL);
    url.searchParams.set("client_id", this.clientId);
    url.searchParams.set("redirect_uri", this.redirectUri);
    url.searchParams.set("scope", includePrivate ? "read:user repo" : "read:user");
    url.searchParams.set("state", state);
    url.searchParams.set("allow_signup", "false");
    return { state, location: url.toString() };
  }

  /** state를 1회 소비한다. 쿠키 값과 쿼리 값이 같고, 서명이 맞고, 만료 전이며, 처음 쓰이는 것이어야 한다. */
  consumeState(queryState: string | null, cookieState: string | null): PendingState | null {
    if (!queryState || !cookieState || queryState.length > 200) return null;
    const a = Buffer.from(queryState, "utf8");
    const b = Buffer.from(cookieState, "utf8");
    if (a.byteLength !== b.byteLength || !crypto.timingSafeEqual(a, b)) return null;
    const m = /^(\d{4})\.([01])\.(\d{1,15})\.([A-Za-z0-9_-]{16,32})\.([A-Za-z0-9_-]{43})$/.exec(queryState);
    if (!m) return null;
    const payload = queryState.slice(0, queryState.lastIndexOf("."));
    const expected = Buffer.from(this.signState(payload), "utf8");
    const actual = Buffer.from(m[5] ?? "", "utf8");
    if (expected.byteLength !== actual.byteLength || !crypto.timingSafeEqual(expected, actual)) return null;
    if (Number(m[3]) <= this.now()) return null;
    const nonce = m[4] ?? "";
    if (this.usedStates.peek(nonce)) return null;
    this.usedStates.set(nonce, true);
    return { year: Number(m[1]), includePrivate: m[2] === "1" };
  }

  private async fetchJson(url: string, init: RequestInit): Promise<{ ok: boolean; status: number; body: unknown }> {
    const res = await this.fetchImpl(url, { ...init, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    let body: unknown = null;
    try {
      body = await res.json();
    } catch {
      body = null;
    }
    return { ok: res.ok, status: res.status, body };
  }

  /**
   * code -> token 교환 -> GraphQL 집계 -> token revoke(best effort) -> 리캡을 임시 저장소에 넣고 ticketId 반환.
   * 실패 시 에러 코드 문자열을 throw 대신 반환한다. token은 이 함수 밖으로 나가지 않는다.
   */
  async exchangeAndAggregate(
    code: string,
    pending: PendingState,
  ): Promise<{ ok: true; ticketId: string } | { ok: false; error: string }> {
    if (!this.clientId || !this.clientSecret) return { ok: false, error: "not_configured" };

    let token: string | null = null;
    try {
      const tokenRes = await this.fetchJson(GITHUB_TOKEN_URL, {
        method: "POST",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          "User-Agent": USER_AGENT,
        },
        body: JSON.stringify({
          client_id: this.clientId,
          client_secret: this.clientSecret,
          code,
          redirect_uri: this.redirectUri,
        }),
      });
      const accessToken = obj(tokenRes.body).access_token;
      if (!tokenRes.ok || typeof accessToken !== "string" || accessToken.length === 0) {
        console.warn(`[dev-receipt] token exchange failed (status ${tokenRes.status})`);
        return { ok: false, error: "token_exchange_failed" };
      }
      token = accessToken;
    } catch {
      console.warn("[dev-receipt] token exchange request failed");
      return { ok: false, error: "token_exchange_failed" };
    }

    try {
      const from = `${pending.year}-01-01T00:00:00Z`;
      const to = `${pending.year}-12-31T23:59:59Z`;
      const gql = await this.fetchJson(GITHUB_GRAPHQL_URL, {
        method: "POST",
        headers: {
          Authorization: `bearer ${token}`,
          "Content-Type": "application/json",
          Accept: "application/json",
          "User-Agent": USER_AGENT,
        },
        body: JSON.stringify({ query: RECAP_QUERY, variables: { from, to } }),
      });
      const body = obj(gql.body);
      const viewer = obj(body.data).viewer;
      if (!gql.ok || !viewer || typeof obj(viewer).login !== "string") {
        console.warn(`[dev-receipt] GraphQL query failed (status ${gql.status})`);
        return { ok: false, error: "github_api_failed" };
      }
      // PR 머지율·야간 비율이 연초 100건에 치우치지 않도록 PR 기여를 최대 MAX_PR_PAGES 페이지까지 이어 받는다.
      const prConn = obj(obj(obj(viewer).contributionsCollection).pullRequestContributions);
      const prNodes = arr(prConn.nodes).slice();
      let pageInfo = obj(prConn.pageInfo);
      for (let page = 1; page < MAX_PR_PAGES && pageInfo.hasNextPage === true; page += 1) {
        const after = str(pageInfo.endCursor);
        if (!after) break;
        const next = await this.fetchJson(GITHUB_GRAPHQL_URL, {
          method: "POST",
          headers: {
            Authorization: `bearer ${token}`,
            "Content-Type": "application/json",
            Accept: "application/json",
            "User-Agent": USER_AGENT,
          },
          body: JSON.stringify({ query: PR_PAGE_QUERY, variables: { from, to, after } }),
        });
        const conn = obj(obj(obj(obj(obj(next.body).data).viewer).contributionsCollection).pullRequestContributions);
        if (!next.ok || !Array.isArray(conn.nodes)) break;
        prNodes.push(...conn.nodes);
        pageInfo = obj(conn.pageInfo);
      }
      prConn.nodes = prNodes;
      const recap = buildRecap(viewer, { year: pending.year, includePrivate: pending.includePrivate, nowMs: this.now() });
      const ticketId = crypto.randomBytes(18).toString("base64url");
      this.results.set(ticketId, recap);
      return { ok: true, ticketId };
    } catch (err) {
      console.warn("[dev-receipt] aggregation failed:", err instanceof Error ? err.name : "unknown");
      return { ok: false, error: "github_api_failed" };
    } finally {
      await this.revokeToken(token);
      token = null;
    }
  }

  /** GitHub에 token 폐기를 요청한다 (실패는 무시, token은 로그에 남기지 않음). */
  private async revokeToken(token: string | null): Promise<void> {
    if (!token || !this.clientId || !this.clientSecret) return;
    try {
      const basic = Buffer.from(`${this.clientId}:${this.clientSecret}`, "utf8").toString("base64");
      const res = await this.fetchImpl(`${GITHUB_API_ORIGIN}/applications/${encodeURIComponent(this.clientId)}/token`, {
        method: "DELETE",
        headers: {
          Authorization: `Basic ${basic}`,
          Accept: "application/vnd.github+json",
          "Content-Type": "application/json",
          "User-Agent": USER_AGENT,
          "X-GitHub-Api-Version": "2022-11-28",
        },
        body: JSON.stringify({ access_token: token }),
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      await res.body?.cancel().catch(() => undefined);
    } catch {
      // best effort
    }
  }

  takeResult(ticketId: string): DevReceiptRecap | undefined {
    return this.results.take(ticketId);
  }

  close(): void {
    this.store.close();
  }
}

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------

export interface DevReceiptOptions {
  service: DevReceiptService;
  appDir: string;
  ga4MeasurementId?: string;
  analyticsEnabled?: boolean | (() => boolean);
  adsensePublisherId?: string;
  adsenseEnabled?: boolean | (() => boolean);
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

function sendRedirect(res: ServerResponse, location: string, extraHeaders?: Record<string, string | string[]>): void {
  res.writeHead(302, {
    Location: location,
    "Content-Length": 0,
    "Cache-Control": "no-store",
    ...extraHeaders,
  });
  res.end();
}

function methodNotAllowed(res: ServerResponse, headOnly: boolean, allow: string): void {
  sendJson(res, 405, { error: "Method Not Allowed" }, headOnly, { Allow: allow });
}

function appErrorUrl(code: string): string {
  return `${DEV_RECEIPT_APP_PATH}?error=${encodeURIComponent(code)}`;
}

function stateCookie(value: string, maxAge: number, secure: boolean): string {
  return [
    `${STATE_COOKIE}=${value}`,
    "HttpOnly",
    "SameSite=Lax",
    `Path=${DEV_RECEIPT_OAUTH_PATH}`,
    `Max-Age=${maxAge}`,
    ...(secure ? ["Secure"] : []),
  ].join("; ");
}

function readCookie(header: string | undefined, name: string): string | null {
  if (!header) return null;
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    if (part.slice(0, idx).trim() === name) {
      const value = part.slice(idx + 1).trim();
      return value || null;
    }
  }
  return null;
}

function getClientIp(req: IncomingMessage): string {
  const cfIp = req.headers["cf-connecting-ip"];
  if (typeof cfIp === "string" && cfIp.trim()) return cfIp.trim();
  if (Array.isArray(cfIp) && cfIp[0]?.trim()) return cfIp[0].trim();
  return req.socket.remoteAddress ?? "";
}

type ReadBodyResult = { status: "ok"; text: string } | { status: "too_large" } | { status: "error" };

function readBody(req: IncomingMessage, maxBytes: number): Promise<ReadBodyResult> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const finish = (result: ReadBodyResult) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    const onData = (chunk: Buffer | string) => {
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      total += buf.byteLength;
      if (total > maxBytes) {
        chunks.length = 0;
        req.off("data", onData);
        req.pause();
        finish({ status: "too_large" });
        return;
      }
      chunks.push(buf);
    };
    req.on("data", onData);
    req.on("end", () => finish({ status: "ok", text: Buffer.concat(chunks).toString("utf8") }));
    req.on("error", () => finish({ status: "error" }));
    req.on("aborted", () => finish({ status: "error" }));
  });
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

export function shareTitle(snapshot: DevReceiptRecap): string {
  const who = snapshot.profile.name || snapshot.profile.login;
  return `${who}의 ${snapshot.year} 개발자 영수증`;
}

export function shareDescription(snapshot: DevReceiptRecap): string {
  const parts = [
    `${snapshot.year}년 기여 ${snapshot.contributions.totalContributions.toLocaleString("en-US")}회`,
    `활동 ${snapshot.calendar.activeDays}일`,
    `최장 ${snapshot.calendar.longestStreak}일 연속`,
  ];
  if (snapshot.stampLabel) parts.push(snapshot.stampLabel);
  return parts.join(" · ");
}

/** index.html에 공유 스냅샷 기반 title/og 메타를 주입한다. 없는 og 태그는 `</head>` 앞에 추가한다. */
export function renderShareHtml(indexHtml: string, snapshot: DevReceiptRecap, shareUrl: string): string {
  const title = escapeHtml(shareTitle(snapshot));
  const desc = escapeHtml(shareDescription(snapshot));
  const url = escapeHtml(shareUrl);
  let doc = indexHtml;
  const extra: string[] = [];
  const replaceOrAppend = (pattern: RegExp, tag: string) => {
    if (pattern.test(doc)) doc = doc.replace(pattern, () => tag);
    else extra.push(tag);
  };
  replaceOrAppend(/<title>[^<]*<\/title>/i, `<title>${title}</title>`);
  replaceOrAppend(/<meta\s+property="og:title"[^>]*>/i, `<meta property="og:title" content="${title}">`);
  replaceOrAppend(/<meta\s+property="og:description"[^>]*>/i, `<meta property="og:description" content="${desc}">`);
  replaceOrAppend(/<meta\s+name="description"[^>]*>/i, `<meta name="description" content="${desc}">`);
  replaceOrAppend(/<meta\s+property="og:url"[^>]*>/i, `<meta property="og:url" content="${url}">`);
  // /apps/dev-receipt/s/<id>에서도 상대 경로(./...)가 앱 루트 기준으로 풀리게 한다.
  if (!/<base\s/i.test(doc)) extra.unshift(`<base href="${DEV_RECEIPT_APP_PATH}">`);
  if (extra.length > 0) {
    if (/<head(?:\s[^>]*)?>/i.test(doc)) {
      doc = doc.replace(/<head(?:\s[^>]*)?>/i, (m) => `${m}\n${extra.join("\n")}`);
    } else {
      doc = `${extra.join("\n")}\n${doc}`;
    }
  }
  return doc;
}

function flag(value: boolean | (() => boolean) | undefined): boolean {
  return (typeof value === "function" ? value() : value) !== false;
}

/**
 * `/api/apps/dev-receipt/*` 와 `/apps/dev-receipt/s/:id` 요청을 처리한다. 처리했으면 true.
 */
export function handleDevReceiptRequest(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  method: string,
  headOnly: boolean,
  options: DevReceiptOptions,
): boolean {
  const pathname = url.pathname;
  const service = options.service;
  const isRead = method === "GET" || method === "HEAD";

  if (pathname.startsWith(DEV_RECEIPT_SHARE_PAGE_PREFIX)) {
    if (!isRead) {
      methodNotAllowed(res, headOnly, "GET, HEAD");
      return true;
    }
    const id = /^\/apps\/dev-receipt\/s\/([A-Za-z0-9_-]+)\/?$/.exec(pathname)?.[1];
    let snapshot: DevReceiptRecap | null = null;
    try {
      snapshot = id && SHARE_ID_RE.test(id) ? service.store.get(id) : null;
    } catch (err) {
      console.error("[dev-receipt] failed to read share:", err);
      sendJson(res, 500, { error: "Internal Server Error" }, headOnly);
      return true;
    }
    if (!id || !snapshot) {
      sendRedirect(res, appErrorUrl("share_not_found"));
      return true;
    }
    const shareUrl = `${service.origin}${DEV_RECEIPT_SHARE_PAGE_PREFIX}${id}`;
    const found = snapshot;
    fs.promises
      .readFile(path.join(options.appDir, "index.html"), "utf8")
      .then((doc) => {
        if (res.writableEnded) return;
        let html = renderShareHtml(doc, found, shareUrl);
        if (flag(options.analyticsEnabled)) {
          html = injectAnalytics(html, { measurementId: options.ga4MeasurementId, appName: DEV_RECEIPT_APP });
        }
        if (flag(options.adsenseEnabled)) {
          html = injectAdsenseMeta(html, options.adsensePublisherId);
        }
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Content-Length": Buffer.byteLength(html, "utf8"),
          "Cache-Control": "no-cache",
          "X-Content-Type-Options": "nosniff",
        });
        res.end(headOnly ? undefined : html);
      })
      .catch(() => {
        if (!res.headersSent) sendJson(res, 404, { error: "Not Found" }, headOnly);
        else res.end();
      });
    return true;
  }

  if (pathname !== DEV_RECEIPT_API_PREFIX && !pathname.startsWith(`${DEV_RECEIPT_API_PREFIX}/`)) {
    return false;
  }
  const sub = pathname.slice(DEV_RECEIPT_API_PREFIX.length);
  // KV API는 플랫폼 공통 핸들러에 맡긴다.
  if (sub === "/kv" || sub.startsWith("/kv/")) return false;

  if (sub === "/config") {
    if (!isRead) {
      methodNotAllowed(res, headOnly, "GET, HEAD");
      return true;
    }
    sendJson(res, 200, { configured: service.configured, year: service.currentYear() }, headOnly);
    return true;
  }

  const secureCookie = service.origin.startsWith("https://");

  if (sub === "/oauth/start") {
    // HEAD(링크 프리뷰/프리페치)로 state 쿠키를 발급하지 않는다.
    if (method !== "GET") {
      methodNotAllowed(res, headOnly, "GET");
      return true;
    }
    if (!service.configured) {
      sendRedirect(res, appErrorUrl("not_configured"));
      return true;
    }
    const year = service.parseYear(url.searchParams.get("year"));
    if (year === null) {
      sendRedirect(res, appErrorUrl("invalid_year"));
      return true;
    }
    if (!service.allowStart(getClientIp(req))) {
      sendRedirect(res, appErrorUrl("rate_limited"));
      return true;
    }
    const includePrivate = url.searchParams.get("private") === "1";
    const { state, location } = service.beginAuthorize(year, includePrivate);
    sendRedirect(res, location, {
      "Set-Cookie": stateCookie(state, Math.floor(STATE_TTL_MS / 1000), secureCookie),
    });
    return true;
  }

  if (sub === "/oauth/callback") {
    if (method !== "GET") {
      methodNotAllowed(res, headOnly, "GET");
      return true;
    }
    const clearCookie = { "Set-Cookie": stateCookie("", 0, secureCookie) };
    const pending = service.consumeState(
      url.searchParams.get("state"),
      readCookie(req.headers.cookie, STATE_COOKIE),
    );
    const ghError = url.searchParams.get("error");
    if (ghError) {
      sendRedirect(res, appErrorUrl(ghError === "access_denied" ? "access_denied" : "oauth_error"), clearCookie);
      return true;
    }
    if (!pending) {
      sendRedirect(res, appErrorUrl("invalid_state"), clearCookie);
      return true;
    }
    const code = url.searchParams.get("code");
    if (!code || code.length > 256) {
      sendRedirect(res, appErrorUrl("missing_code"), clearCookie);
      return true;
    }
    void service
      .exchangeAndAggregate(code, pending)
      .catch(() => ({ ok: false as const, error: "github_api_failed" }))
      .then((result) => {
        if (res.writableEnded) return;
        if (!result.ok) {
          sendRedirect(res, appErrorUrl(result.error), clearCookie);
          return;
        }
        sendRedirect(res, `${DEV_RECEIPT_APP_PATH}?ready=${encodeURIComponent(result.ticketId)}`, clearCookie);
      })
      .catch(() => {
        if (!res.headersSent) sendRedirect(res, appErrorUrl("github_api_failed"), clearCookie);
        else if (!res.writableEnded) res.end();
      });
    return true;
  }

  if (sub.startsWith("/result/")) {
    if (!isRead) {
      methodNotAllowed(res, headOnly, "GET, HEAD");
      return true;
    }
    const ticketId = sub.slice("/result/".length);
    // HEAD로는 소비하지 않는다.
    const recap = TICKET_ID_RE.test(ticketId) && !headOnly ? service.takeResult(ticketId) : undefined;
    if (!recap) {
      sendJson(res, 404, { error: "not_found" }, headOnly);
      return true;
    }
    sendJson(res, 200, recap);
    return true;
  }

  if (sub === "/shares") {
    if (method !== "POST") {
      methodNotAllowed(res, headOnly, "POST");
      return true;
    }
    const declared = Number(req.headers["content-length"]);
    if (Number.isFinite(declared) && declared > MAX_SHARE_BODY_BYTES) {
      req.pause();
      sendJson(res, 413, { error: "payload_too_large" }, false, { Connection: "close" });
      return true;
    }
    void readBody(req, MAX_SHARE_BODY_BYTES).then((body) => {
      if (res.writableEnded) return;
      if (body.status === "too_large") {
        sendJson(res, 413, { error: "payload_too_large" }, false, { Connection: "close" });
        return;
      }
      if (body.status === "error") {
        sendJson(res, 400, { error: "bad_request" });
        return;
      }
      let parsed: Record<string, unknown>;
      try {
        const value: unknown = JSON.parse(body.text);
        if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("not object");
        parsed = value as Record<string, unknown>;
      } catch {
        sendJson(res, 400, { error: "invalid_json" });
        return;
      }
      if (parsed.hidePrivateRepoNames !== undefined && typeof parsed.hidePrivateRepoNames !== "boolean") {
        sendJson(res, 400, { error: "invalid_hidePrivateRepoNames" });
        return;
      }
      const hide = parsed.hidePrivateRepoNames !== false;
      // { snapshot: {...}, hidePrivateRepoNames } 또는 리캡 필드를 최상위에 둔 형태 모두 허용
      const rawSnapshot = parsed.snapshot !== undefined ? parsed.snapshot : parsed;
      let snapshot: DevReceiptRecap;
      try {
        snapshot = normalizeShareSnapshot(rawSnapshot, hide, service.currentYear());
      } catch (err) {
        if (err instanceof ShareValidationError) {
          sendJson(res, 400, { error: "invalid_snapshot", detail: err.message });
          return;
        }
        console.error("[dev-receipt] failed to normalize share:", err);
        sendJson(res, 500, { error: "Internal Server Error" });
        return;
      }
      try {
        const result = service.store.create(snapshot, getClientIp(req));
        if (result.status !== 200) {
          sendJson(res, 429, { error: result.error }, false, { "Retry-After": String(SHARE_RATE_LIMIT_WINDOW_SEC) });
          return;
        }
        sendJson(res, 200, { id: result.id, url: `${DEV_RECEIPT_SHARE_PAGE_PREFIX}${result.id}` });
      } catch (err) {
        console.error("[dev-receipt] failed to create share:", err);
        sendJson(res, 500, { error: "Internal Server Error" });
      }
    }).catch((err: unknown) => {
      console.error("[dev-receipt] share request failed:", err);
      if (!res.headersSent) sendJson(res, 500, { error: "Internal Server Error" });
      else if (!res.writableEnded) res.end();
    });
    return true;
  }

  if (sub.startsWith("/shares/")) {
    if (!isRead) {
      methodNotAllowed(res, headOnly, "GET, HEAD");
      return true;
    }
    const id = sub.slice("/shares/".length);
    try {
      const snapshot = SHARE_ID_RE.test(id) ? service.store.get(id) : null;
      if (!snapshot) {
        sendJson(res, 404, { error: "not_found" }, headOnly);
        return true;
      }
      sendJson(res, 200, snapshot, headOnly, { "Cache-Control": "public, max-age=300" });
    } catch (err) {
      console.error("[dev-receipt] failed to read share:", err);
      sendJson(res, 500, { error: "Internal Server Error" }, headOnly);
    }
    return true;
  }

  sendJson(res, 404, { error: "Not Found" }, headOnly);
  return true;
}
