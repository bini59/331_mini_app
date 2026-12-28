/**
 * dev-receipt 순수 헬퍼 (DOM/네트워크 의존 없음).
 *
 * 화면(DOM)과 PNG(Canvas)는 모두 `buildReceiptModel()`이 만든 같은 행(row) 모델을 그린다.
 * 항목을 바꿀 때는 모델만 고치면 두 출력에 함께 반영된다.
 */

export const APP_PATH = "/apps/dev-receipt/";
export const STORAGE_PREFIX = "app:dev-receipt:";
export const CHUNK_COUNT = 4;
export const TEAR_THRESHOLD = 0.85;
export const MIN_YEAR = 2008;

const SHARE_ID_RE = /^[A-Za-z0-9_-]{8,12}$/;
const KST_OFFSET_MS = 9 * 3600 * 1000;
const WEEKDAYS = ["일", "월", "화", "수", "목", "금", "토"];

// ---------------------------------------------------------------------------
// 라우팅
// ---------------------------------------------------------------------------

/** `/apps/dev-receipt/s/<id>` 경로에서 공유 ID를 꺼낸다. 형식이 맞지 않으면 null. */
export function parseSharePath(pathname) {
  const m = /^\/apps\/dev-receipt\/s\/([^/]+)\/?$/.exec(pathname);
  return m && SHARE_ID_RE.test(m[1]) ? m[1] : null;
}

/** 공유 주소의 `?print=1`은 OAuth 직후 진입이라는 뜻이다. 출력 과정을 처음부터 보여준다. */
export function parseRoute(pathname, search = "") {
  const params = new URLSearchParams(search);
  if (pathname.startsWith(`${APP_PATH}s/`)) {
    const id = parseSharePath(pathname);
    return id
      ? { view: "share", id, autoplay: params.get("print") === "1" }
      : { view: "error", code: "share_not_found" };
  }
  const error = params.get("error");
  if (error) return { view: "error", code: error };
  // 영구 주소를 발급하기 전에 쓰던 임시 결과 주소.
  if (params.get("ready")) return { view: "error", code: "result_expired" };
  return { view: "start" };
}

export function buildOauthStartUrl(year, includePrivate) {
  return `/api/apps/dev-receipt/oauth/start?private=${includePrivate ? 1 : 0}&year=${encodeURIComponent(year)}`;
}

/** 선택 가능한 연도 (최근 → 과거). */
export function yearOptions(currentYear) {
  const years = [];
  for (let y = currentYear; y >= MIN_YEAR; y -= 1) years.push(y);
  return years;
}

const ERRORS = {
  access_denied: ["연결이 취소되었습니다", "GitHub 화면에서 승인을 취소했습니다. 저장된 정보는 없습니다."],
  oauth_error: ["GitHub 연결 오류", "GitHub가 연결 요청을 처리하지 못했습니다. 다시 시도해 주세요."],
  invalid_state: ["연결 시간이 만료되었습니다", "연결 요청이 만료되었거나 이미 사용되었습니다. 처음부터 다시 연결해 주세요."],
  missing_code: ["연결 정보가 없습니다", "GitHub에서 받은 응답이 올바르지 않습니다. 다시 연결해 주세요."],
  token_exchange_failed: ["GitHub 인증 실패", "GitHub 인증을 마치지 못했습니다. 잠시 후 다시 시도해 주세요."],
  github_api_failed: ["기여 내역 조회 실패", "GitHub에서 활동 내역을 가져오지 못했습니다. 잠시 후 다시 시도해 주세요."],
  not_configured: ["GitHub 연결 준비 중", "아직 GitHub 연결을 사용할 수 없습니다. 가상 데이터로 먼저 살펴보세요."],
  invalid_year: ["출력할 수 없는 연도", "선택한 연도의 영수증은 출력할 수 없습니다. 연도를 다시 골라 주세요."],
  rate_limited: ["요청이 너무 많습니다", "연결 시도가 많아 잠시 멈췄습니다. 10분쯤 뒤에 다시 시도해 주세요."],
  result_expired: ["영수증이 만료되었습니다", "더 이상 쓰지 않는 임시 주소입니다. 다시 연결하면 여러 번 열 수 있는 주소로 발급됩니다."],
  save_failed: ["영수증을 저장하지 못했습니다", "집계는 끝났지만 영수증을 보관하지 못했습니다. 잠시 뒤 다시 연결해 주세요."],
  network: ["통신 오류", "서버에 연결하지 못했습니다. 네트워크를 확인하고 다시 시도해 주세요."],
  share_not_found: ["없는 영수증입니다", "주소가 잘못되었거나 보관 기간이 지난 영수증입니다."],
};

/** 에러 코드 → 안내 문구. URL에서 온 모르는 코드는 화면에 그대로 내보내지 않는다. */
export function describeError(code) {
  const known = Object.hasOwn(ERRORS, code);
  const [title, message] = known
    ? ERRORS[code]
    : ["출력 오류", "알 수 없는 문제가 발생했습니다. 처음부터 다시 시도해 주세요."];
  return {
    code: known ? (code === "share_not_found" ? "404 NOT FOUND" : code.toUpperCase()) : "UNKNOWN",
    title,
    message,
    notFound: code === "share_not_found",
  };
}

// ---------------------------------------------------------------------------
// 포맷터
// ---------------------------------------------------------------------------

export function formatNumber(value) {
  return Number.isFinite(value) ? Math.trunc(value).toLocaleString("en-US") : "0";
}

export function formatPct(value) {
  return `${Number.isInteger(value) ? value : value.toFixed(1)}%`;
}

/** ISO 시각 → KST `YYYY-MM-DD`. 잘못된 값이면 null. */
export function kstDate(iso) {
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? new Date(ms + KST_OFFSET_MS).toISOString().slice(0, 10) : null;
}

/** 귀속기간. 발급일이 해당 연도 안이면 발급일까지, 지난 연도면 12.31까지. */
export function formatPeriod(year, generatedAt) {
  const issued = kstDate(generatedAt);
  const end = issued && issued.startsWith(`${year}-`) ? issued : `${year}-12-31`;
  return `${year}.01.01 - ${end.replaceAll("-", ".")}`;
}

export function formatPeakDay(peakDay) {
  if (!peakDay) return "-";
  const [y, m, d] = peakDay.date.split("-").map(Number);
  const dow = WEEKDAYS[new Date(Date.UTC(y, m - 1, d)).getUTCDay()];
  return `${String(m).padStart(2, "0")}.${String(d).padStart(2, "0")}(${dow}) ${formatNumber(peakDay.count)}건`;
}

/** 같은 스냅샷이면 언제나 같은 발급번호 (FNV-1a). */
export function issueNumber(recap) {
  let h = 0x811c9dc5;
  for (const ch of `${recap.profile.login}|${recap.year}|${recap.generatedAt}`) {
    h = Math.imul(h ^ ch.codePointAt(0), 0x01000193) >>> 0;
  }
  return `${recap.year}-${(h & 0xffffff).toString(16).toUpperCase().padStart(6, "0")}`;
}

export function pngFileName(recap) {
  return `dev-receipt-${recap.profile.login.replace(/[^A-Za-z0-9-]/g, "") || "receipt"}-${recap.year}.png`;
}

// ---------------------------------------------------------------------------
// 바코드 (Code 128-B)
// ---------------------------------------------------------------------------

const CODE128 = (
  "212222 222122 222221 121223 121322 131222 122213 122312 132212 221213 221312 231212 112232 122132 122231 " +
  "113222 123122 123221 223211 221132 221231 213212 223112 312131 311222 321122 321221 312212 322112 322211 " +
  "212123 212321 232121 111323 131123 131321 112313 132113 132311 211313 231113 231311 112133 112331 132131 " +
  "113123 113321 133121 313121 211331 231131 213113 213311 213131 311123 311321 331121 312113 312311 332111 " +
  "314111 221411 431111 111224 111422 121124 121421 141122 141221 112214 112412 122114 122411 142112 142211 " +
  "241211 221114 413111 241112 134111 111242 121142 121241 114212 124112 124211 411212 421112 421211 212141 " +
  "214121 412121 111143 111341 131141 114113 114311 411113 411311 113141 114131 311141 411131 211412 211214 " +
  "211232 2331112"
).split(" ");
const START_B = 104;
const STOP = 106;

/** 실제로 스캔되는 Code 128-B 막대. `bars`는 module 단위 { x, w }, `modules`는 전체 폭. */
export function barcodeBars(text) {
  const codes = [START_B];
  let checksum = START_B;
  Array.from(text).forEach((ch, i) => {
    const code = ch.charCodeAt(0) - 32;
    if (ch.length !== 1 || code < 0 || code > 94) throw new RangeError("barcode supports printable ASCII only");
    codes.push(code);
    checksum += code * (i + 1);
  });
  codes.push(checksum % 103, STOP);

  const bars = [];
  let x = 0;
  for (const code of codes) {
    Array.from(CODE128[code]).forEach((digit, i) => {
      const w = Number(digit);
      if (i % 2 === 0) bars.push({ x, w });
      x += w;
    });
  }
  return { bars, modules: x };
}

// ---------------------------------------------------------------------------
// 영수증 모델
// ---------------------------------------------------------------------------

export const HEAT_ROWS = 6;

/** 월별 기여 → 도트 단수 (0~rows). 기여가 있으면 최소 1칸. */
export function heatLevels(monthly, rows = HEAT_ROWS) {
  const max = Math.max(0, ...monthly);
  return monthly.map((v) => (max > 0 && v > 0 ? Math.max(1, Math.round((v / max) * rows)) : 0));
}

/** 서버 `normalizeShareSnapshot`과 같은 규칙으로 비공개 레포 이름을 가린다. */
export function maskPrivateRepos(topRepos, hide) {
  let n = 0;
  return topRepos.map((repo) => {
    if (!hide || !repo.isPrivate) return repo;
    n += 1;
    return { ...repo, nameWithOwner: `Private Repo #${n}` };
  });
}

const VERDICTS = {
  "휴면 개발자": "쉬어간 해도 이력입니다. 내년 영수증을 기대합니다.",
  "올빼미 개발자": "남들 잘 때 커밋했습니다. 내년엔 잠도 챙기세요.",
  "스트릭 장인": "하루도 끊기지 않으려는 고집이 보입니다.",
  "개근상 개발자": "꾸준함으로는 이길 사람이 없습니다.",
  "주말 전사": "주말에도 에디터를 닫지 못했습니다.",
  "리뷰 요정": "내 코드만큼 남의 코드를 읽은 한 해입니다.",
  "머지 마스터": "열었으면 닫습니다. 믿고 맡기는 PR입니다.",
  "이슈 헌터": "문제를 먼저 발견하는 사람입니다.",
  "몰아치기 장인": "마감이 다가올수록 빨라졌습니다.",
  "성실한 커미터": "화려하지 않아도 쌓인 커밋은 남습니다.",
};

export function verdictFor(stampLabel) {
  return Object.hasOwn(VERDICTS, stampLabel) ? VERDICTS[stampLabel] : "올 한 해도 수고하셨습니다.";
}

/**
 * 리캡 → 4개 청크의 행 모델.
 * options: { hidePrivate, shareId, shareUrl(표시용 주소), sample }
 */
export function buildReceiptModel(recap, options) {
  const { contributions: c, calendar: cal, pullRequests: pr } = recap;
  const issueNo = issueNumber(recap);
  const dash = { t: "rule", kind: "dash" };
  const double = { t: "rule", kind: "double" };

  const header = [
    { t: "title", text: "GITHUB MART" },
    { t: "center", text: "개발자 연간 활동 영수증" },
    ...(options.sample ? [{ t: "center", text: "*** SAMPLE / 가상 데이터 ***", bold: true }] : []),
    double,
    { t: "kv", k: "발급번호", v: issueNo },
    { t: "kv", k: "고객", v: `@${recap.profile.login}` },
    { t: "kv", k: "귀속기간", v: formatPeriod(recap.year, recap.generatedAt) },
    { t: "kv", k: "SCOPE", v: recap.includePrivate ? "PUBLIC + PRIVATE" : "PUBLIC ONLY" },
    dash,
    { t: "total", label: "TOTAL CONTRIBUTIONS", value: formatNumber(c.totalContributions) },
    { t: "kv", k: "활동 일수", v: `${formatNumber(cal.activeDays)} / ${formatNumber(cal.totalDays)}일` },
    { t: "kv", k: "최장 연속 잔디", v: `${formatNumber(cal.longestStreak)}일` },
  ];

  const languages = recap.topLanguages.map((l) => ({ t: "bar", label: l.name, pct: l.percentage }));
  const rest = Math.round((100 - recap.topLanguages.reduce((sum, l) => sum + l.percentage, 0)) * 10) / 10;
  if (languages.length > 0 && rest >= 1) languages.push({ t: "bar", label: "기타", pct: rest });

  const items = [
    dash,
    { t: "head", l: "품목", r: "수량" },
    { t: "kv", k: "Commits", v: formatNumber(c.totalCommitContributions) },
    { t: "kv", k: "Pull Requests", v: formatNumber(c.totalPullRequestContributions) },
    ...(pr.mergeRatePct === null
      ? []
      : [{ t: "kv", k: "└ 머지율", v: formatPct(pr.mergeRatePct), sub: true }]),
    { t: "kv", k: "Code Reviews", v: formatNumber(c.totalPullRequestReviewContributions) },
    { t: "kv", k: "Issues", v: formatNumber(c.totalIssueContributions) },
    ...(c.restrictedContributionsCount > 0
      ? [{ t: "kv", k: "비공개 기여(내역 미표시)", v: formatNumber(c.restrictedContributionsCount), sub: true }]
      : []),
    dash,
    { t: "head", l: "사용 언어", r: "비율" },
    ...(languages.length > 0 ? languages : [{ t: "center", text: "집계된 언어가 없습니다" }]),
  ];

  const repos = maskPrivateRepos(recap.topRepos, options.hidePrivate).map((repo, i) => ({
    t: "repo",
    k: `${i + 1}. ${repo.nameWithOwner}`,
    v: formatNumber(repo.commitCount),
  }));
  const rhythm = [
    dash,
    { t: "head", l: "상위 기여 레포", r: "커밋" },
    ...(repos.length > 0 ? repos : [{ t: "center", text: "커밋한 레포가 없습니다" }]),
    dash,
    { t: "head", l: "월별 기여", r: "1월 - 12월" },
    { t: "heat", levels: heatLevels(cal.monthly), values: cal.monthly },
    ...(recap.nightPct === null || recap.nightPct === undefined
      ? []
      : [{ t: "kv", k: "야간 할증 (22-04시)", v: formatPct(recap.nightPct) }]),
    { t: "kv", k: "주말 특근", v: `${formatNumber(cal.weekendDays)}일` },
    { t: "kv", k: "최다 기여일", v: formatPeakDay(cal.peakDay) },
  ];

  const summary = [
    double,
    { t: "head", l: "결산", r: `FY${recap.year}` },
    { t: "text", text: recap.summaryLine },
    { t: "text", text: `"${verdictFor(recap.stampLabel)}"`, bold: true },
    { t: "stamp", label: recap.stampLabel || "확인", year: String(recap.year) },
    dash,
    { t: "barcode", value: options.shareId || issueNo },
    { t: "url", text: options.shareUrl },
    { t: "center", text: "교환·환불 불가 / 이용해 주셔서 감사합니다" },
  ];

  return [header, items, rhythm, summary];
}

// ---------------------------------------------------------------------------
// 절취선
// ---------------------------------------------------------------------------

export function tearProgress(startProgress, dx, travel) {
  if (!(travel > 0)) return startProgress;
  return Math.min(1, Math.max(0, startProgress + dx / travel));
}

export function isTorn(progress) {
  return progress >= TEAR_THRESHOLD;
}

// ---------------------------------------------------------------------------
// Canvas 레이아웃
// ---------------------------------------------------------------------------

/** 폭을 넘으면 말줄임표로 자른다. */
export function fitText(text, maxWidth, measure) {
  if (measure(text) <= maxWidth) return text;
  const chars = Array.from(text);
  while (chars.length > 0 && measure(`${chars.join("")}…`) > maxWidth) chars.pop();
  return `${chars.join("")}…`;
}

/** 공백 우선 줄바꿈. 한 단어가 폭보다 길면 글자 단위로 끊는다. */
export function wrapText(text, maxWidth, measure) {
  const lines = [];
  let line = "";
  for (const word of text.split(/\s+/).filter(Boolean)) {
    const next = line ? `${line} ${word}` : word;
    if (measure(next) <= maxWidth) {
      line = next;
      continue;
    }
    if (line) lines.push(line);
    line = "";
    for (const ch of word) {
      if (line && measure(line + ch) > maxWidth) {
        lines.push(line);
        line = "";
      }
      line += ch;
    }
  }
  if (line) lines.push(line);
  return lines;
}

/** 톱니 엣지 꼭짓점 (시계 방향, 닫힌 다각형). */
export function serratedOutline(x, y, width, height, tooth = 8) {
  const count = Math.max(1, Math.round(width / (tooth * 2)));
  const step = width / count;
  const points = [];
  for (let i = 0; i < count; i += 1) {
    points.push([x + i * step, y + tooth], [x + (i + 0.5) * step, y]);
  }
  points.push([x + width, y + tooth], [x + width, y + height - tooth]);
  for (let i = count - 1; i >= 0; i -= 1) {
    points.push([x + (i + 0.5) * step, y + height], [x + i * step, y + height - tooth]);
  }
  return points;
}

export const PAPER_WIDTH = 380;
export const PAPER_MARGIN = 28;
const PAPER_PAD_X = 26;
const PAPER_PAD_Y = 30;

/**
 * 행 모델 → 그리기 명령. 좌표는 1x 논리 픽셀.
 * `measure(text, size, bold)`는 글자 폭을 돌려준다 (브라우저: ctx.measureText, 테스트: 고정폭 가짜).
 */
export function layoutReceipt(model, measure) {
  const left = PAPER_MARGIN + PAPER_PAD_X;
  const inner = PAPER_WIDTH - PAPER_PAD_X * 2;
  const right = left + inner;
  const center = left + inner / 2;
  const ops = [];
  let y = PAPER_MARGIN + PAPER_PAD_Y;

  /** 높이 h인 줄 가운데에 글자를 놓는다. */
  const text = (str, x, size, h, { align = "left", bold = false, color = "ink", top = y } = {}) =>
    ops.push({ op: "text", text: str, x, y: top + h / 2, size, bold, align, color });
  const pair = (k, v, size, h, bold = false, color = "ink") => {
    const value = fitText(v, inner * 0.7, (s) => measure(s, size, bold));
    const room = inner - measure(value, size, bold) - 10;
    text(fitText(k, room, (s) => measure(s, size, bold)), left, size, h, { bold, color });
    text(value, right, size, h, { align: "right", bold, color });
    y += h;
  };

  for (const row of model.flat()) {
    switch (row.t) {
      case "title":
        text(row.text, center, 26, 36, { align: "center", bold: true });
        y += 36;
        break;
      case "center":
        text(row.text, center, 12, 22, { align: "center", bold: row.bold });
        y += 22;
        break;
      case "rule":
        ops.push({ op: "rule", kind: row.kind, x: left, y: y + 10, w: inner });
        y += 20;
        break;
      case "kv":
      case "repo":
        pair(row.k, row.v, row.sub ? 12 : 13, 22, false, row.sub ? "faint" : "ink");
        break;
      case "head":
        pair(row.l, row.r, 12, 24, true);
        break;
      case "total":
        ops.push({ op: "box", x: left, y: y + 4, w: inner, h: 78 });
        text(row.label, center, 12, 20, { align: "center", bold: true, color: "paper", top: y + 14 });
        text(row.value, center, 34, 40, { align: "center", bold: true, color: "paper", top: y + 34 });
        y += 92;
        break;
      case "bar": {
        const barX = left + 108;
        const barW = inner - 108 - 54;
        text(fitText(row.label, 100, (s) => measure(s, 12, false)), left, 12, 22);
        ops.push({ op: "bar", x: barX, y: y + 6, w: barW, h: 10, fill: (barW * Math.min(100, row.pct)) / 100 });
        text(formatPct(row.pct), right, 12, 22, { align: "right" });
        y += 22;
        break;
      }
      case "heat": {
        const col = inner / row.levels.length;
        row.levels.forEach((level, i) => {
          for (let r = 0; r < HEAT_ROWS; r += 1) {
            ops.push({
              op: "dot",
              x: left + col * (i + 0.5),
              y: y + 10 + (HEAT_ROWS - 1 - r) * 10,
              r: 3.6,
              on: r < level,
            });
          }
          text(String(i + 1), left + col * (i + 0.5), 10, 16, { align: "center", top: y + HEAT_ROWS * 10 + 6 });
        });
        y += HEAT_ROWS * 10 + 30;
        break;
      }
      case "text": {
        const lines = wrapText(row.text, inner, (s) => measure(s, 13, Boolean(row.bold)));
        for (const line of lines) {
          text(line, left, 13, 21, { bold: row.bold });
          y += 21;
        }
        y += 4;
        break;
      }
      case "stamp": {
        // 긴 라벨은 글자를 줄여 도장 안에 맞춘다.
        const room = 168;
        const natural = measure(row.label, 20, true);
        const size = natural > room ? Math.max(9, (20 * room) / natural) : 20;
        const label = fitText(row.label, room, (s) => measure(s, size, true));
        ops.push({ op: "stamp", x: center, y: y + 58, w: 200, h: 78, label, size, year: row.year });
        y += 116;
        break;
      }
      case "barcode": {
        const { bars, modules } = barcodeBars(row.value);
        const unit = Math.min(2, inner / modules);
        const x0 = left + (inner - modules * unit) / 2;
        for (const bar of bars) ops.push({ op: "rect", x: x0 + bar.x * unit, y: y + 6, w: bar.w * unit, h: 52 });
        text(row.value, center, 12, 20, { align: "center", top: y + 60 });
        y += 82;
        break;
      }
      case "url":
        for (const line of wrapText(row.text, inner, (s) => measure(s, 11, false))) {
          text(line, center, 11, 17, { align: "center" });
          y += 17;
        }
        y += 5;
        break;
      default:
        throw new Error(`unknown receipt row: ${row.t}`);
    }
  }

  const paperHeight = y + PAPER_PAD_Y - PAPER_MARGIN;
  return {
    width: PAPER_WIDTH + PAPER_MARGIN * 2,
    height: Math.ceil(paperHeight + PAPER_MARGIN * 2),
    paper: { x: PAPER_MARGIN, y: PAPER_MARGIN, w: PAPER_WIDTH, h: paperHeight },
    ops,
  };
}

// ---------------------------------------------------------------------------
// 가상 데이터
// ---------------------------------------------------------------------------

export function sampleRecap(year) {
  const monthly = [96, 118, 143, 87, 162, 204, 131, 74, 189, 231, 176, 138];
  return {
    version: 1,
    year,
    generatedAt: `${year}-12-31T12:00:00.000Z`,
    includePrivate: true,
    profile: { login: "sample-dev", name: "샘플 개발자", avatarUrl: null },
    contributions: {
      totalContributions: 1749,
      totalCommitContributions: 1312,
      totalPullRequestContributions: 214,
      totalPullRequestReviewContributions: 167,
      totalIssueContributions: 56,
      restrictedContributionsCount: 0,
    },
    calendar: {
      activeDays: 231,
      totalDays: year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0) ? 366 : 365,
      longestStreak: 27,
      peakDay: { date: `${year}-10-17`, count: 42 },
      monthly,
      weekendDays: 38,
    },
    topRepos: [
      { nameWithOwner: "sample-dev/night-deploy", commitCount: 486, isPrivate: false, primaryLanguage: "TypeScript" },
      { nameWithOwner: "sample-dev/secret-sauce", commitCount: 341, isPrivate: true, primaryLanguage: "Go" },
      { nameWithOwner: "sample-org/design-tokens", commitCount: 192, isPrivate: false, primaryLanguage: "CSS" },
      { nameWithOwner: "sample-dev/dotfiles", commitCount: 88, isPrivate: false, primaryLanguage: "Shell" },
    ],
    topLanguages: [
      { name: "TypeScript", percentage: 54.2 },
      { name: "Go", percentage: 23.8 },
      { name: "CSS", percentage: 11.5 },
      { name: "Shell", percentage: 6.1 },
      { name: "Python", percentage: 4.4 },
    ],
    pullRequests: { mergedPrCount: 195, totalPrCount: 214, mergeRatePct: 91 },
    nightPct: 43,
    stampLabel: "올빼미 개발자",
    summaryLine: `${year}년 231일 동안 1,749번 기여, 최장 27일 연속`,
  };
}
