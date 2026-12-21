// 카드 관리 도메인 로직: 가계부 시트 파싱, 중복 제거 병합, 카드 귀속, 월별 집계, 실적, 정기결제 후보.
// DOM·네트워크와 무관한 순수 함수만 둔다.

export const LEDGER_SHEET = "가계부 내역";
export const STATUS_SHEET = "뱅샐현황";
export const HEADERS = {
  date: "날짜",
  time: "시간",
  type: "타입",
  major: "대분류",
  minor: "소분류",
  content: "내용",
  amount: "금액",
  currency: "화폐",
  method: "결제수단",
  memo: "메모",
};
export const UNASSIGNED = "unassigned";
export const CARD_STATUSES = ["보유", "휴면", "해지"];
export const RULE_FIELDS = { type: "타입", major: "대분류", minor: "소분류", content: "내용", method: "결제수단", memo: "메모" };
export const DEFAULT_EASY_PAY = ["네이버페이", "카카오페이", "토스페이", "페이코", "PAYCO", "스마일페이", "SSG페이", "쿠페이", "쿠팡페이", "L.pay", "엘페이", "11pay"];

// ───────── 값 정규화 ─────────

const pad = (n, w = 2) => String(n).padStart(w, "0");
const norm = (v) => (v == null ? "" : String(v).trim());

/** 엑셀 serial(1900 체계) → { date: "YYYY-MM-DD", seconds } */
function fromSerial(serial) {
  const ms = Math.round(serial * 86400) * 1000;
  const d = new Date(Date.UTC(1899, 11, 30) + ms);
  return {
    date: `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`,
    seconds: d.getUTCHours() * 3600 + d.getUTCMinutes() * 60 + d.getUTCSeconds(),
  };
}

function validDate(y, m, d) {
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

/** 날짜 셀(serial 숫자 또는 문자열) → "YYYY-MM-DD" | null */
export function parseDate(v) {
  if (typeof v === "number") return v > 0 && v < 2958466 ? fromSerial(v).date : null;
  const s = norm(v);
  if (!s) return null;
  let m = /^(\d{4})[-./년\s]+(\d{1,2})[-./월\s]+(\d{1,2})/.exec(s) ?? /^(\d{4})(\d{2})(\d{2})(?!\d)/.exec(s);
  if (m) {
    const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
    return validDate(y, mo, d) ? `${y}-${pad(mo)}-${pad(d)}` : null;
  }
  if (/^\d+(\.\d+)?$/.test(s)) return parseDate(Number(s));
  return null;
}

/** 시간 셀(하루의 분수, 날짜 포함 serial, 문자열) → "HH:MM:SS" | "" */
export function parseTime(v) {
  if (typeof v === "number") {
    if (!(v >= 0)) return "";
    const secs = Math.round((v - Math.floor(v)) * 86400) % 86400;
    return `${pad(Math.floor(secs / 3600))}:${pad(Math.floor((secs % 3600) / 60))}:${pad(secs % 60)}`;
  }
  const s = norm(v);
  if (!s) return "";
  const m = /(오전|오후|AM|PM)?\s*(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)?/i.exec(s);
  if (!m) return /^\d*\.\d+$/.test(s) ? parseTime(Number(s)) : "";
  let h = Number(m[2]);
  const ampm = (m[1] ?? m[5] ?? "").toUpperCase();
  if ((ampm === "오후" || ampm === "PM") && h < 12) h += 12;
  if ((ampm === "오전" || ampm === "AM") && h === 12) h = 0;
  if (h > 23) return "";
  return `${pad(h)}:${m[3]}:${m[4] ?? "00"}`;
}

export function parseAmount(v) {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  const s = norm(v).replace(/[,\s원₩]/g, "");
  if (!s || !/^[-+]?\d+(\.\d+)?$/.test(s)) return null;
  return Number(s);
}

// ───────── 시트 파싱 ─────────

/**
 * `가계부 내역` 시트 행 → 거래 목록. 헤더는 이름으로 찾는다(열 순서 무관).
 * @returns {{ txs: object[], error?: string, skipped: number }}
 */
export function parseLedgerRows(rows, { date1904 = false } = {}) {
  const want = Object.entries(HEADERS);
  let headerIdx = -1;
  let col = null;
  let bestMissing = null;
  for (let r = 0; r < Math.min(rows.length, 20); r++) {
    const cells = (rows[r] ?? []).map(norm);
    if (!cells.some(Boolean)) continue;
    const map = {};
    for (const [key, label] of want) map[key] = cells.indexOf(label);
    const missing = want.filter(([key]) => map[key] < 0).map(([, label]) => label);
    if (missing.length === 0) {
      headerIdx = r;
      col = map;
      break;
    }
    if (missing.length < want.length && (!bestMissing || missing.length < bestMissing.length)) bestMissing = missing;
  }
  if (headerIdx < 0) {
    const dataRows = rows.filter((row) => (row ?? []).some((c) => norm(c)));
    if (dataRows.length === 0) return { txs: [], skipped: 0, empty: true };
    return { txs: [], skipped: 0, error: `헤더 누락: ${(bestMissing ?? want.map(([, l]) => l)).join(", ")}` };
  }
  const txs = [];
  let skipped = 0;
  for (const row of rows.slice(headerIdx + 1)) {
    if (!row || !row.some((c) => norm(c))) continue;
    const get = (key) => {
      const v = row[col[key]];
      // 1904 날짜 체계 워크북은 serial에 1462일을 더해 1900 체계로 맞춘다(시간 열은 하루의 분수라 그대로)
      return date1904 && key === "date" && typeof v === "number" ? v + 1462 : v;
    };
    const date = parseDate(get("date"));
    const amount = parseAmount(get("amount"));
    if (!date || amount == null) {
      skipped++;
      continue;
    }
    const rawTime = get("time");
    // 날짜 셀에 시간이 같이 들어 있고 시간 열이 비어 있으면 날짜 serial의 소수부를 쓴다
    const rawDate = get("date");
    const time = parseTime(rawTime ?? "") || (typeof rawDate === "number" ? parseTime(rawDate) : /:/.test(norm(rawDate)) ? parseTime(rawDate) : "");
    txs.push({
      date,
      time,
      type: norm(get("type")),
      major: norm(get("major")),
      minor: norm(get("minor")),
      content: norm(get("content")),
      amount,
      currency: norm(get("currency")).toUpperCase() || "KRW",
      method: norm(get("method")),
      memo: norm(get("memo")),
    });
  }
  return { txs, skipped, empty: txs.length === 0 && skipped === 0 };
}

/** 워크북(시트 목록) → 가계부 결과. `뱅샐현황` 시트는 거래로 읽지 않는다. */
export function parseWorkbook(workbook) {
  const sheet = workbook.sheets.find((s) => norm(s.name) === LEDGER_SHEET);
  if (!sheet) return { txs: [], skipped: 0, error: `'${LEDGER_SHEET}' 시트가 없어요` };
  return parseLedgerRows(sheet.rows, { date1904: Boolean(workbook.date1904) });
}

// ───────── 중복 제거 ─────────

/** 거래 키: 메모·분류는 제외(재분류해도 중복이 생기지 않게). */
export function txKey(tx) {
  return [tx.date, tx.time, tx.type, tx.content, tx.amount, tx.currency, tx.method].join("\u001f");
}

/** 한 파일 안의 같은 키 n건에 0..n-1 순번을 붙여 id를 만든다. */
export function withIds(txs) {
  const seen = new Map();
  return txs.map((tx) => {
    const key = txKey(tx);
    const k = seen.get(key) ?? 0;
    seen.set(key, k + 1);
    return { ...tx, id: `${key}\u001e${k}` };
  });
}

/**
 * 파일 하나의 거래를 저장소(Map id→tx)에 병합한다.
 * 키별 건수 = 각 파일에서의 건수 중 최댓값 → 재업로드·겹친 구간은 늘지 않는다.
 * 이미 있는 거래는 분류·메모를 최신 값으로 갱신한다.
 */
export function mergeInto(store, txs) {
  let added = 0;
  let duplicated = 0;
  for (const tx of withIds(txs)) {
    if (store.has(tx.id)) duplicated++;
    else added++;
    store.set(tx.id, tx);
  }
  return { added, duplicated };
}

export function periodOf(txs) {
  if (txs.length === 0) return null;
  let min = txs[0].date;
  let max = txs[0].date;
  for (const t of txs) {
    if (t.date < min) min = t.date;
    if (t.date > max) max = t.date;
  }
  return { from: min, to: max };
}

// ───────── 설정 ─────────

let seq = 0;
export const newId = (prefix) => `${prefix}${Date.now().toString(36)}${(seq++).toString(36)}`;

export function defaultSettings() {
  return {
    cards: [],
    methodMap: {}, // 결제수단 → cardId
    merchantRules: [], // { id, match, cardId }
    txLinks: {}, // 거래 id → cardId
    easyPay: [...DEFAULT_EASY_PAY],
    excludeRules: [
      { id: "r-income", field: "type", op: "equals", value: "수입" },
      { id: "r-transfer", field: "type", op: "equals", value: "이체" },
      { id: "r-cardbill-minor", field: "minor", op: "contains", value: "카드대금" },
      { id: "r-cardbill-content", field: "content", op: "contains", value: "카드대금" },
    ],
    statements: {}, // `${cardId}|${YYYY-MM}` → { performance?, benefit? }
    simCards: [], // 시뮬레이션 전용 가상 카드(카드 귀속에는 쓰지 않음)
    scenarios: [], // { id, name, cardIds, pins: { categories: {대분류: cardId}, merchants: [{ id, match, cardId }] } }
  };
}

export function newCard(name = "새 카드") {
  return {
    id: newId("c"),
    name,
    match: [],
    status: "보유",
    annualFee: null,
    target: null, // 전월 실적 기준(원)
    excludes: { categories: [], merchants: [], keywords: [] },
    excludesNone: false, // "제외 항목 없음"을 사용자가 확인함
    rates: [], // { id, kind: "all"|"category"|"merchant", match, discount, points } (%)
    monthlyLimit: null,
    limitNone: false, // "월 한도 없음"을 사용자가 확인함
  };
}

/** 저장된 설정을 현재 스키마에 맞춰 보정한다. */
export function normalizeSettings(raw) {
  const base = defaultSettings();
  if (!raw || typeof raw !== "object") return base;
  const s = { ...base, ...raw };
  const cards = (list) => (Array.isArray(list) ? list.filter((c) => c && typeof c === "object").map((c) => ({ ...newCard(), ...c, excludes: { ...newCard().excludes, ...c.excludes } })) : []);
  s.cards = cards(raw.cards);
  s.simCards = cards(raw.simCards).map((c) => ({ ...c, virtual: true, match: [] }));
  for (const k of ["methodMap", "txLinks", "statements"]) s[k] = raw[k] && typeof raw[k] === "object" ? raw[k] : {};
  for (const k of ["merchantRules", "easyPay", "excludeRules"]) s[k] = Array.isArray(raw[k]) ? raw[k] : base[k];
  s.scenarios = Array.isArray(raw.scenarios)
    ? raw.scenarios.filter((sc) => sc && typeof sc === "object").map((sc) => ({
        id: newId("s"),
        name: "조합",
        ...sc,
        cardIds: Array.isArray(sc.cardIds) ? sc.cardIds : [],
        pins: {
          categories: sc.pins?.categories && typeof sc.pins.categories === "object" ? sc.pins.categories : {},
          merchants: Array.isArray(sc.pins?.merchants) ? sc.pins.merchants : [],
        },
      }))
    : [];
  return s;
}

// ───────── 분류 ─────────

const lc = (s) => String(s ?? "").toLowerCase();
const has = (hay, needle) => Boolean(needle) && lc(hay).includes(lc(needle));

export function matchesRule(tx, rule) {
  const v = tx[rule.field];
  if (!rule.value) return false;
  return rule.op === "equals" ? lc(v).trim() === lc(rule.value).trim() : has(v, rule.value);
}

/** 수입·이체·카드대금 등 지출/실적 집계에서 빠지는 거래인지. */
export function isExcluded(tx, settings) {
  return settings.excludeRules.some((r) => matchesRule(tx, r));
}

export function isEasyPay(method, settings) {
  return settings.easyPay.some((p) => has(method, p));
}

/**
 * 거래의 카드 귀속. 우선순위: 거래별 직접 연결 > (간편결제가 아닌) 카드 매칭 문자열 > 가맹점 규칙 > 결제수단 매핑.
 * 가맹점 규칙은 카드를 모르는 거래(간편결제·미등록 결제수단)에만 적용해 실제 카드 결제를 옮기지 않는다.
 * 간편결제인데 원카드를 모르면 미지정, 그 밖의 등록 안 된 결제수단은 `method:<결제수단>`.
 * @returns {string} cardId | "unassigned" | "method:<결제수단>"
 */
export function resolveCard(tx, settings) {
  const cardIds = new Set(settings.cards.map((c) => c.id));
  const linked = settings.txLinks[tx.id];
  if (linked && cardIds.has(linked)) return linked;
  const easy = isEasyPay(tx.method, settings);
  const mapped = settings.methodMap[tx.method];
  if (!easy) {
    const card = settings.cards.find((c) => c.match.some((m) => has(tx.method, m)));
    if (card) return card.id;
    // 간편결제가 아닌 결제수단의 명시적 매핑은 가맹점 규칙보다 우선
    if (mapped && cardIds.has(mapped)) return mapped;
  }
  const rule = settings.merchantRules.find((r) => r.cardId && cardIds.has(r.cardId) && has(tx.content, r.match));
  if (rule) return rule.cardId;
  if (mapped && cardIds.has(mapped)) return mapped;
  return easy || !tx.method ? UNASSIGNED : `method:${tx.method}`;
}

export const monthOf = (tx) => tx.date.slice(0, 7);
export const isKrw = (tx) => tx.currency === "KRW";
/** 지출 기여액: 지출(음수)은 양수로, 환불(양수)은 음수로. */
export const spendOf = (tx) => -tx.amount;
export const categoryOf = (tx) => tx.major || "미분류";

export function prevMonth(month) {
  const [y, m] = month.split("-").map(Number);
  return m === 1 ? `${y - 1}-12` : `${y}-${pad(m - 1)}`;
}
const monthIndex = (month) => {
  const [y, m] = month.split("-").map(Number);
  return y * 12 + m - 1;
};

export function monthsOf(txs) {
  return [...new Set(txs.map(monthOf))].sort();
}

// ───────── 월 집계 ─────────

function addTo(map, key, amount, extra) {
  const cur = map.get(key) ?? { key, amount: 0, count: 0, ...extra };
  cur.amount += amount;
  cur.count += 1;
  map.set(key, cur);
}
const sorted = (map) => [...map.values()].sort((a, b) => b.amount - a.amount);

/**
 * 선택한 월의 지출 요약. 원화(KRW)만 합산, 제외 규칙에 걸린 거래는 빠진다.
 * 환불(지출 타입 양수)은 같은 카드·가맹점·카테고리의 환불 월에서 차감된다.
 */
export function summarizeMonth(txs, settings, month) {
  const byCard = new Map();
  const byMerchant = new Map();
  const byCategory = new Map();
  const foreign = [];
  let total = 0;
  let excluded = 0;
  let unassigned = 0;
  let unassignedCount = 0;
  for (const tx of txs) {
    if (monthOf(tx) !== month) continue;
    if (isExcluded(tx, settings)) {
      excluded++;
      continue;
    }
    if (!isKrw(tx)) {
      foreign.push(tx);
      continue;
    }
    const amt = spendOf(tx);
    const card = resolveCard(tx, settings);
    total += amt;
    if (card === UNASSIGNED) {
      unassigned += amt;
      unassignedCount++;
    }
    addTo(byCard, card, amt);
    addTo(byMerchant, tx.content || "(내용 없음)", amt);
    addTo(byCategory, categoryOf(tx), amt);
  }
  const foreignTotals = {};
  for (const tx of foreign) foreignTotals[tx.currency] = (foreignTotals[tx.currency] ?? 0) + spendOf(tx);
  return {
    month,
    total,
    excluded,
    unassigned,
    unassignedCount,
    foreign,
    foreignTotals,
    byCard: sorted(byCard),
    byMerchant: sorted(byMerchant),
    byCategory: sorted(byCategory),
  };
}

// ───────── 실적·혜택 ─────────

const listHas = (list, value) => list.some((x) => has(value, x));

/** 카드의 실적 제외 항목에 걸리는지 (카테고리=대/소분류, 가맹점=내용, 키워드=내용·메모·소분류). */
export function isPerformanceExcluded(tx, card) {
  const ex = card.excludes;
  return (
    listHas(ex.categories, tx.major) ||
    listHas(ex.categories, tx.minor) ||
    listHas(ex.merchants, tx.content) ||
    ex.keywords.some((k) => has(tx.content, k) || has(tx.memo, k) || has(tx.minor, k))
  );
}

function bestRate(tx, card) {
  let best = null;
  for (const r of card.rates) {
    const ok =
      r.kind === "all" ||
      (r.kind === "merchant" ? has(tx.content, r.match) : has(tx.major, r.match) || has(tx.minor, r.match));
    if (!ok) continue;
    const total = (Number(r.discount) || 0) + (Number(r.points) || 0);
    if (!best || total > best.total) best = { ...r, total };
  }
  return best;
}

const isNum = (v) => typeof v === "number" && Number.isFinite(v);

/** 카드×월 추정 실적(제외 항목 반영). */
export function estimatePerformance(txs, settings, card, month) {
  let value = 0;
  for (const tx of txs) {
    if (monthOf(tx) !== month || !isKrw(tx) || isExcluded(tx, settings)) continue;
    if (resolveCard(tx, settings) !== card.id || isPerformanceExcluded(tx, card)) continue;
    value += spendOf(tx);
  }
  return value;
}

/**
 * 카드×월 실적·혜택. 명세서 보정값이 있으면 그것을 우선한다.
 * remaining = max(0, 목표 - 현재), achieved = 현재 >= 목표.
 */
export function cardStatus(txs, settings, card, month) {
  const stmt = settings.statements[`${card.id}|${month}`] ?? {};
  const estimated = estimatePerformance(txs, settings, card, month);
  const perfFromStatement = isNum(stmt.performance);
  const current = perfFromStatement ? stmt.performance : estimated;
  const target = isNum(card.target) ? card.target : null;
  const missing = [];
  if (target == null) missing.push("실적 기준");
  const ex = card.excludes;
  if (!card.excludesNone && !ex.categories.length && !ex.merchants.length && !ex.keywords.length) missing.push("실적 제외 항목");
  if (!card.rates.length) missing.push("할인·적립률");

  // 전월 실적: 명세서 값 우선
  const prev = prevMonth(month);
  const prevStmt = settings.statements[`${card.id}|${prev}`] ?? {};
  // 가져온 기간이 전월 1일부터를 덮어야 전월 실적을 안다고 본다(중간부터 가져온 달은 모름)
  const period = periodOf(txs);
  const hasPrevData = Boolean(period) && period.from <= `${prev}-01` && period.to >= `${prev}-01`;
  const prevPerf = isNum(prevStmt.performance) ? prevStmt.performance : hasPrevData ? estimatePerformance(txs, settings, card, prev) : null;
  const prevAchieved = target == null || prevPerf == null ? null : prevPerf >= target;

  let benefitEst = 0;
  for (const tx of txs) {
    if (monthOf(tx) !== month || !isKrw(tx) || isExcluded(tx, settings)) continue;
    if (resolveCard(tx, settings) !== card.id) continue;
    const rate = bestRate(tx, card);
    if (rate) benefitEst += (spendOf(tx) * rate.total) / 100;
  }
  benefitEst = Math.max(0, Math.round(benefitEst));
  if (isNum(card.monthlyLimit) && card.monthlyLimit > 0) benefitEst = Math.min(benefitEst, card.monthlyLimit);
  if (prevAchieved === false) benefitEst = 0;
  const benefitFromStatement = isNum(stmt.benefit);

  return {
    current,
    estimated,
    performanceSource: perfFromStatement ? "명세서" : "추정",
    target,
    remaining: target == null ? null : Math.max(0, target - current),
    achieved: target == null ? null : current >= target,
    progress: target ? Math.max(0, Math.min(1, current / target)) : null,
    missing,
    prevPerformance: prevPerf,
    prevAchieved,
    benefit: benefitFromStatement ? stmt.benefit : benefitEst,
    benefitSource: benefitFromStatement ? "명세서" : "추정",
  };
}

// ───────── 정기결제 후보 ─────────

const dayNum = (date) => Date.UTC(Number(date.slice(0, 4)), Number(date.slice(5, 7)) - 1, Number(date.slice(8, 10))) / 86400000;
const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
};

/**
 * 정기결제 후보: 같은 가맹점이 비슷한 금액(±10%)으로 3회 이상, 연속 월 또는 근사 주기로 반복.
 * month(포함)까지의 거래만 보고, 마지막 결제가 그 달 또는 전달인 것만 돌려준다.
 */
export function findRecurring(txs, settings, month) {
  const groups = new Map();
  for (const tx of txs) {
    if (monthOf(tx) > month || !isKrw(tx) || tx.amount >= 0 || isExcluded(tx, settings)) continue;
    const key = tx.content;
    if (!key) continue;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(tx);
  }
  const out = [];
  const minMonth = monthIndex(month) - 1;
  for (const [merchant, list] of groups) {
    if (list.length < 3) continue;
    let best = null;
    for (const anchor of list) {
      const a = spendOf(anchor);
      const set = list.filter((t) => Math.abs(spendOf(t) - a) <= a * 0.1);
      if (set.length < 3) continue;
      const cand = evaluateCadence(set);
      if (cand && (!best || cand.count > best.count)) best = cand;
    }
    if (!best || monthIndex(monthOf(best.last)) < minMonth) continue;
    out.push({
      merchant,
      amount: Math.round(median(best.txs.map(spendOf))),
      count: best.count,
      cadence: best.cadence,
      lastDate: best.last.date,
      card: resolveCard(best.last, settings),
    });
  }
  return out.sort((x, y) => y.amount - x.amount);
}

function evaluateCadence(set) {
  const txs = [...set].sort((a, b) => (a.date + a.time < b.date + b.time ? -1 : 1));
  const last = txs[txs.length - 1];
  // 1) 연속 월: 서로 다른 달이 3개월 이상 연달아. 한 달에 여러 건이면 중앙값에 가장 가까운 1건만 본다.
  const med = median(txs.map(spendOf));
  const perMonth = new Map();
  for (const t of txs) {
    const mi = monthIndex(monthOf(t));
    const cur = perMonth.get(mi);
    if (!cur || Math.abs(spendOf(t) - med) < Math.abs(spendOf(cur) - med)) perMonth.set(mi, t);
  }
  const months = [...perMonth.keys()].sort((a, b) => a - b);
  let run = 1;
  let bestRun = 1;
  for (let i = 1; i < months.length; i++) {
    run = months[i] === months[i - 1] + 1 ? run + 1 : 1;
    bestRun = Math.max(bestRun, run);
  }
  // 주간 결제처럼 한 달에 여러 번 찍히는 가맹점은 월 단위가 아니라 주기로 판단한다
  if (bestRun >= 3 && perMonth.size * 2 > txs.length) {
    return { txs: [...perMonth.values()], count: perMonth.size, cadence: "매월", last };
  }
  // 2) 근사 주기: 간격이 중앙값 ±25% 안 (5일 이상)
  const days = txs.map((t) => dayNum(t.date));
  const gaps = days.slice(1).map((d, i) => d - days[i]);
  const gapMed = median(gaps);
  if (gapMed >= 5 && gaps.every((g) => Math.abs(g - gapMed) <= gapMed * 0.25)) {
    return { txs, count: txs.length, cadence: `약 ${Math.round(gapMed)}일마다`, last };
  }
  return null;
}
