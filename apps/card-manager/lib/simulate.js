// 카드 조합 시뮬레이션: 같은 소비를 다른 카드 조합으로 결제했을 때 연회비 차감 후 순혜택.
// DOM·네트워크와 무관한 순수 함수만 둔다. 집계 규칙(환불 차감, 제외 규칙, 원화만)은 model.js를 재사용한다.
import { UNASSIGNED, categoryOf, isExcluded, isKrw, isPerformanceExcluded, monthOf, monthsOf, periodOf, prevMonth, resolveCard, spendOf } from "./model.js";

const pad = (n) => String(n).padStart(2, "0");
const lc = (s) => String(s ?? "").toLowerCase();
const has = (hay, needle) => Boolean(needle) && lc(hay).includes(lc(needle));
const isNum = (v) => typeof v === "number" && Number.isFinite(v);

export const BASELINE = "current";

const monthIdx = (m) => Number(m.slice(0, 4)) * 12 + Number(m.slice(5, 7)) - 1;
export function addMonths(month, n) {
  const i = monthIdx(month) + n;
  return `${Math.floor(i / 12)}-${pad((i % 12) + 1)}`;
}
/** from..to(포함) 월 목록 */
export function monthRange(from, to) {
  const out = [];
  for (let i = monthIdx(from); i <= monthIdx(to); i++) out.push(addMonths(from, i - monthIdx(from)));
  return out;
}

/** 기본 기간: 데이터의 마지막 달까지 최근 12개월(데이터가 짧으면 첫 달부터). */
export function defaultPeriod(txs) {
  const months = monthsOf(txs);
  if (!months.length) return null;
  const to = months.at(-1);
  const back = addMonths(to, -11);
  return { from: back > months[0] ? back : months[0], to };
}

/** 연회비 부과 횟수: 연 1회(월할 아님). 12개월 이하 1회, 13~24개월 2회… */
export const feeCount = (monthCount) => Math.max(1, Math.ceil(monthCount / 12));

// ───────── 조건 ─────────

const RATE_KIND = { all: "전체", category: "카테고리", merchant: "가맹점" };
export function rateRowIssue(r) {
  if (r.kind !== "all" && !String(r.match ?? "").trim()) return "대상 미입력";
  if (!isNum(r.discount) && !isNum(r.points)) return "비율 미입력";
  return null;
}

/**
 * 카드 조건 점검. 비어 있는 조건은 0으로 가정하지 않고 missing에 담는다.
 * missing이 하나라도 있으면 그 카드의 혜택·연회비는 조합 합계에 넣지 않는다(미반영).
 */
export function cardConditions(card) {
  const missing = [];
  if (!isNum(card.target)) missing.push("실적 기준");
  const ex = card.excludes ?? {};
  if (!card.excludesNone && !ex.categories?.length && !ex.merchants?.length && !ex.keywords?.length) missing.push("실적 제외 항목");
  const rowIssues = [];
  for (const r of card.rates ?? []) {
    const issue = rateRowIssue(r);
    if (issue) rowIssues.push(`할인·적립 행 '${r.kind === "all" ? "전체" : r.match || RATE_KIND[r.kind] || r.kind}' ${issue}`);
  }
  if (!(card.rates ?? []).some((r) => !rateRowIssue(r))) missing.push("할인·적립률");
  if (!card.limitNone && !(isNum(card.monthlyLimit) && card.monthlyLimit > 0)) missing.push("월 한도");
  if (!isNum(card.annualFee)) missing.push("연회비");
  return { missing, rowIssues, complete: missing.length === 0 };
}

/** 거래에 맞는 (할인+적립)% 중 최댓값. 미입력 행은 쓰지 않는다. */
export function txRate(tx, card) {
  let best = 0;
  for (const r of card.rates ?? []) {
    if (rateRowIssue(r)) continue;
    const ok = r.kind === "all" || (r.kind === "merchant" ? has(tx.content, r.match) : has(tx.major, r.match) || has(tx.minor, r.match));
    if (!ok) continue;
    best = Math.max(best, (Number(r.discount) || 0) + (Number(r.points) || 0));
  }
  return best;
}

const limitOf = (card) => (!card.limitNone && isNum(card.monthlyLimit) && card.monthlyLimit > 0 ? card.monthlyLimit : Infinity);

// ───────── 입력(지출 풀) ─────────

/**
 * 기간의 실제 지출(원화, 제외 규칙 반영, 환불 포함). 첫 달의 전월 실적을 위해 전월도 담는다.
 * 미지정(간편결제 등 원카드 모름) 거래는 includeUnassigned가 아니면 빼고 따로 센다.
 */
export function spendPool(txs, settings, { from, to, includeUnassigned = false }) {
  const first = addMonths(from, -1);
  const pool = [];
  const unassigned = { amount: 0, count: 0, included: includeUnassigned };
  for (const tx of txs) {
    const m = monthOf(tx);
    if (m < first || m > to || !isKrw(tx) || isExcluded(tx, settings)) continue;
    if (resolveCard(tx, settings) === UNASSIGNED) {
      if (m >= from) {
        unassigned.amount += spendOf(tx);
        unassigned.count++;
      }
      if (!includeUnassigned) continue;
    }
    pool.push(tx);
  }
  // 가져온 기간이 전월 1일부터를 덮어야 첫 달의 전월 실적을 안다(model.cardStatus와 같은 기준)
  const period = periodOf(txs);
  const hasPrevData = Boolean(period) && period.from <= `${first}-01` && period.to >= `${first}-01`;
  return { pool, unassigned, hasPrevData, from, to };
}

// ───────── 배분 ─────────

/** 수동 지정: 가맹점(포함 문자열) 우선, 그다음 카테고리(대분류). */
export function pinFor(group, pins, ids) {
  for (const p of pins?.merchants ?? []) if (p.cardId && ids.has(p.cardId) && has(group.merchant, p.match)) return p.cardId;
  const c = pins?.categories?.[group.category];
  return c && ids.has(c) ? c : null;
}

const maxRate = (c) => Math.max(0, ...(c.rates ?? []).filter((r) => !rateRowIssue(r)).map((r) => (Number(r.discount) || 0) + (Number(r.points) || 0)));

/** 한 달의 가맹점 묶음(같은 달 같은 가맹점 거래와 환불은 한 단위). */
function monthGroups(txs, cards, pins, ids) {
  const groups = new Map();
  for (const tx of txs) {
    const merchant = tx.content || "(내용 없음)";
    if (!groups.has(merchant)) groups.set(merchant, { merchant, txs: [], net: 0, top: tx });
    const g = groups.get(merchant);
    g.txs.push(tx);
    g.net += spendOf(tx);
    if (spendOf(tx) > spendOf(g.top)) g.top = tx;
  }
  const list = [...groups.values()];
  for (const g of list) {
    g.category = categoryOf(g.top);
    g.value = new Map(cards.map((c) => [c.id, g.txs.reduce((s, t) => s + (spendOf(t) * txRate(t, c)) / 100, 0)]));
    g.perf = new Map(cards.map((c) => [c.id, g.txs.reduce((s, t) => s + (isPerformanceExcluded(t, c) ? 0 : spendOf(t)), 0)]));
    g.pinned = pinFor(g, pins, ids);
  }
  return list;
}

const sumBy = (plan, cards, field) => {
  const m = new Map(cards.map((c) => [c.id, 0]));
  for (const [g, id] of plan) m.set(id, m.get(id) + g[field].get(id));
  return m;
};
/** 배분안의 이번 달 혜택 합(월 한도 캡, 이번 달 혜택 자격이 없는 카드는 0). */
function planBenefit(plan, cards, eligible) {
  const value = sumBy(plan, cards, "value");
  return cards.reduce((s, c) => s + (eligible.get(c.id) ? Math.min(Math.max(0, value.get(c.id)), limitOf(c)) : 0), 0);
}

/** 수동 지정 + 그리디: 이번 달 혜택 자격이 있는 카드 중 (남은 한도 안의) 혜택이 큰 카드. 같으면 실적 미달 카드. */
function greedyPlan(list, cards, eligible) {
  const plan = new Map();
  const perf = new Map(cards.map((c) => [c.id, 0]));
  const used = new Map(cards.map((c) => [c.id, 0]));
  const put = (g, id) => {
    plan.set(g, id);
    perf.set(id, perf.get(id) + g.perf.get(id));
    used.set(id, used.get(id) + g.value.get(id));
  };
  const unmet = (c) => isNum(c.target) && perf.get(c.id) < c.target;
  for (const g of list) if (g.pinned) put(g, g.pinned);
  const free = list.filter((g) => !g.pinned && g.net > 0).sort((a, b) => Math.max(...b.value.values()) - Math.max(...a.value.values()) || b.net - a.net);
  for (const g of free) {
    let best = null;
    for (const c of cards) {
      const gain = eligible.get(c.id) ? Math.max(0, Math.min(g.value.get(c.id), limitOf(c) - used.get(c.id))) : 0;
      if (!best || gain > best.gain || (gain === best.gain && unmet(c) && !unmet(best.card))) best = { card: c, gain };
    }
    put(g, best.card.id);
  }
  return plan;
}

/**
 * 조합 카드에 지출을 배분한다. 단위는 월×가맹점. 달마다 앞 달 배분의 실적으로 이번 달 혜택 자격을 정하고
 * 1) 수동 지정(가맹점 > 카테고리) 2) 자격 있는 카드 중 혜택(남은 월 한도 안) 큰 카드 우선
 * 3) 실적 미달 카드는 손실 대비 실적이 큰 지출부터 옮겨 실적을 채운다. 단, 채울 수 있고, 다음 달 얻는 혜택
 *    (같은 지출 패턴 가정)이 이번 달 손실보다 클 때만, 이미 채운 카드를 미달로 만들지 않게, 기간 마지막 달은 제외.
 * 환불만 있는 가맹점은 직전에 쓰던 카드로. 전월 데이터가 없는 첫 달은 같은 달 실적으로 자격을 본다(evaluate와 같은 가정).
 * 월 목록·전월 데이터 기준은 evaluate와 같다: from..to 연속 월(거래 없는 달은 실적 0)에 hasPrevData면 직전 월을 앞에 둔다.
 * @param {{ pool: object[], from: string, to: string, hasPrevData: boolean }} input spendPool 결과
 * @returns {Map<string, string>} 거래 id → cardId
 */
export function allocate(input, cards, pins = {}, settings = null) {
  const { pool, from, to, hasPrevData } = input;
  const actual = settings ? actualTxIds(pool, settings) : new Map();
  const out = new Map();
  if (!cards.length) return out;
  const ids = new Set(cards.map((c) => c.id));
  const byMonth = new Map();
  for (const tx of pool) {
    const m = monthOf(tx);
    if (!byMonth.has(m)) byMonth.set(m, []);
    byMonth.get(m).push(tx);
  }
  const months = monthRange(from, to);
  const span = hasPrevData ? [addMonths(from, -1), ...months] : months;
  const lastCard = new Map(); // 가맹점 → 최근 배분 카드
  let prevPerf = null; // 앞 달 카드별 실적
  for (const month of span) {
    const list = monthGroups(byMonth.get(month) ?? [], cards, pins, ids);
    // 실적 기준을 모르는 카드는 배분에서는 자격 있다고 본다(결과는 미반영으로 표시)
    const eligible = new Map(cards.map((c) => [c.id, !prevPerf || !isNum(c.target) || prevPerf.get(c.id) >= c.target]));
    let plan = greedyPlan(list, cards, eligible);
    // 전월 데이터가 없는 달은 evaluate처럼 같은 달 실적으로 자격을 본다: 이 배분으로 미달인 카드는 자격 없음으로 다시 배분
    // (자격을 끄면 그 카드 실적은 더 줄기만 하므로 카드 수 이내에 수렴)
    while (!prevPerf) {
      const perf = sumBy(plan, cards, "perf");
      const off = cards.filter((c) => eligible.get(c.id) && isNum(c.target) && perf.get(c.id) < c.target);
      if (!off.length) break;
      for (const c of off) eligible.set(c.id, false);
      plan = greedyPlan(list, cards, eligible);
    }
    const isLast = month === to;
    const fillers = cards.filter((c) => isNum(c.target) && c.target > 0 && maxRate(c) > 0).sort((a, b) => maxRate(b) - maxRate(a));
    for (const c of isLast ? [] : fillers) {
      const perf = sumBy(plan, cards, "perf");
      if (perf.get(c.id) >= c.target) continue;
      const cands = [...plan.keys()]
        .filter((g) => !g.pinned && g.net > 0 && plan.get(g) !== c.id && g.perf.get(c.id) > 0)
        .sort((a, b) => (a.value.get(plan.get(a)) - a.value.get(c.id)) / a.perf.get(c.id) - (b.value.get(plan.get(b)) - b.value.get(c.id)) / b.perf.get(c.id));
      if (cands.reduce((s, g) => s + g.perf.get(c.id), 0) < c.target - perf.get(c.id)) continue;
      const next = new Map(plan);
      for (const g of cands) {
        if (perf.get(c.id) >= c.target) break;
        const d = cards.find((x) => x.id === next.get(g));
        const donorMet = isNum(d.target) && perf.get(d.id) >= d.target;
        if (donorMet && perf.get(d.id) - g.perf.get(d.id) < d.target) continue;
        perf.set(d.id, perf.get(d.id) - g.perf.get(d.id));
        perf.set(c.id, perf.get(c.id) + g.perf.get(c.id));
        next.set(g, c.id);
      }
      if (perf.get(c.id) < c.target) continue;
      const loss = planBenefit(plan, cards, eligible) - planBenefit(next, cards, eligible);
      const on = new Map(eligible).set(c.id, true);
      const off = new Map(eligible).set(c.id, false);
      const gainNext = planBenefit(greedyPlan(list, cards, on), cards, on) - planBenefit(greedyPlan(list, cards, off), cards, off);
      if (gainNext > loss) plan = next;
    }
    // 환불만 있는 가맹점
    for (const g of list) {
      if (plan.has(g)) continue;
      const prev = lastCard.get(g.merchant);
      plan.set(g, prev && ids.has(prev) ? prev : cards[0].id);
    }
    for (const [g, id] of plan) {
      if (g.net > 0) lastCard.set(g.merchant, id);
      for (const tx of g.txs) out.set(tx.id, id);
    }
    prevPerf = sumBy(plan, cards, "perf");
    // evaluate와 같이: 배분이 실제 결제와 같으면 명세서 실적을 쓴다
    for (const c of cards) {
      const stmt = settings?.statements?.[`${c.id}|${month}`];
      if (!isNum(stmt?.performance)) continue;
      const mine = new Set([...plan].filter(([, id]) => id === c.id).flatMap(([g]) => g.txs.map((t) => t.id)));
      if (sameIds(mine, actual.get(`${c.id}|${month}`))) prevPerf.set(c.id, stmt.performance);
    }
  }
  return out;
}

/** 카드|월 → 실제 귀속 거래 id 집합(등록 카드만) */
function actualTxIds(pool, settings) {
  const realIds = new Set(settings.cards.map((c) => c.id));
  const out = new Map();
  for (const tx of pool) {
    const r = resolveCard(tx, settings);
    if (!realIds.has(r)) continue;
    const k = `${r}|${monthOf(tx)}`;
    if (!out.has(k)) out.set(k, new Set());
    out.get(k).add(tx.id);
  }
  return out;
}
const sameIds = (a, b = new Set()) => a.size === b.size && [...a].every((id) => b.has(id));

/** 현재 결제 방식: 실제 귀속(model.resolveCard) 그대로. 등록 카드가 아닌 거래는 배분 없음. */
export function currentAllocation(pool, settings) {
  const ids = new Set(settings.cards.map((c) => c.id));
  const out = new Map();
  for (const tx of pool) {
    const c = resolveCard(tx, settings);
    if (ids.has(c)) out.set(tx.id, c);
  }
  return out;
}

// ───────── 평가 ─────────

/**
 * 배분 결과로 카드×월 실적·혜택을 계산한다.
 * 월별: 전월 실적 충족(목표 이상) → 할인·적립률 → 월 한도 캡. 연간 합산 − 연회비(연 1회) = 순혜택.
 * 명세서 보정값은 그 달 그 카드의 배분이 실제 결제와 같을 때만 쓴다(다르면 추정).
 */
export function evaluate(input, allocation, cards, settings) {
  const { pool, from, to, hasPrevData } = input;
  const months = monthRange(from, to);
  const first = addMonths(from, -1);
  const span = hasPrevData ? [first, ...months] : months;
  const fees = feeCount(months.length);
  const realIds = new Set(settings.cards.map((c) => c.id));

  // 카드×월 배분 거래, 실제 귀속 거래
  const key = (id, m) => `${id}|${m}`;
  const assigned = new Map();
  for (const tx of pool) {
    const m = monthOf(tx);
    const a = allocation.get(tx.id);
    if (a) (assigned.get(key(a, m)) ?? assigned.set(key(a, m), []).get(key(a, m))).push(tx);
  }
  const actual = actualTxIds(pool, settings);
  const sameAsActual = (id, m) => realIds.has(id) && sameIds(new Set((assigned.get(key(id, m)) ?? []).map((t) => t.id)), actual.get(key(id, m)));

  let allocated = 0;
  const cardResults = cards.map((card) => {
    const cond = cardConditions(card);
    const limit = limitOf(card);
    const perfOf = new Map();
    const rows = new Map();
    for (const m of span) {
      const txs = assigned.get(key(card.id, m)) ?? [];
      const stmt = sameAsActual(card.id, m) ? settings.statements?.[key(card.id, m)] ?? {} : {};
      let spend = 0;
      let perf = 0;
      let raw = 0;
      for (const t of txs) {
        spend += spendOf(t);
        if (!isPerformanceExcluded(t, card)) perf += spendOf(t);
        raw += (spendOf(t) * txRate(t, card)) / 100;
      }
      const perfStmt = isNum(stmt.performance);
      perfOf.set(m, perfStmt ? stmt.performance : perf);
      rows.set(m, { month: m, spend, perf: perfStmt ? stmt.performance : perf, perfSource: perfStmt ? "명세서" : "추정", raw, stmtBenefit: isNum(stmt.benefit) ? stmt.benefit : null });
    }
    const monthsOut = months.map((m) => {
      const row = rows.get(m);
      allocated += row.spend;
      const prevKnown = perfOf.has(prevMonth(m));
      // 전월 데이터가 없으면 같은 달 실적이 이어진다고 가정한다(표시: prevAssumed)
      const prevPerf = prevKnown ? perfOf.get(prevMonth(m)) : row.perf;
      const eligible = isNum(card.target) ? prevPerf >= card.target : null;
      const rawRounded = Math.max(0, Math.round(row.raw));
      const capped = Math.min(rawRounded, limit);
      let benefit;
      let source = "추정";
      if (row.stmtBenefit != null) {
        benefit = row.stmtBenefit;
        source = "명세서";
      } else if (eligible === false) benefit = 0;
      else if (eligible == null) benefit = null;
      else benefit = capped;
      return {
        ...row,
        prevPerf,
        prevAssumed: !prevKnown,
        eligible,
        capped: capped < rawRounded,
        benefit,
        source,
      };
    });
    const known = monthsOut.reduce((s, r) => s + (r.benefit ?? 0), 0);
    const fee = isNum(card.annualFee) ? card.annualFee * fees : null;
    return {
      card,
      ...cond,
      months: monthsOut,
      spend: monthsOut.reduce((s, r) => s + r.spend, 0),
      benefit: cond.complete ? known : null,
      benefitKnownPart: known,
      fee,
      net: cond.complete ? known - fee : null,
      estimated: monthsOut.some((r) => r.source === "추정"),
    };
  });
  const counted = cardResults.filter((r) => r.complete);
  const benefit = counted.reduce((s, r) => s + r.benefit, 0);
  const fee = counted.reduce((s, r) => s + r.fee, 0);
  const spend = pool.reduce((s, t) => s + (monthOf(t) >= from ? spendOf(t) : 0), 0);
  return {
    months,
    feeCount: fees,
    cards: cardResults,
    benefit,
    fee,
    net: benefit - fee,
    ignored: cardResults.filter((r) => !r.complete).map((r) => ({ name: r.card.name, missing: r.missing })),
    partial: cardResults.some((r) => !r.complete),
    spend,
    offCard: spend - allocated,
  };
}

/** 카테고리별 배분 요약(기간 합계): [{ category, total, byCard: [{ cardId, amount }] }] */
export function allocationSummary(input, allocation) {
  const map = new Map();
  for (const tx of input.pool) {
    if (monthOf(tx) < input.from) continue;
    const cat = categoryOf(tx);
    const cur = map.get(cat) ?? { category: cat, total: 0, cards: new Map() };
    const id = allocation.get(tx.id) ?? null;
    cur.total += spendOf(tx);
    cur.cards.set(id, (cur.cards.get(id) ?? 0) + spendOf(tx));
    map.set(cat, cur);
  }
  return [...map.values()]
    .sort((a, b) => b.total - a.total)
    .map((x) => ({ category: x.category, total: x.total, byCard: [...x.cards.entries()].map(([cardId, amount]) => ({ cardId, amount })).sort((a, b) => b.amount - a.amount) }));
}

// ───────── 조합 ─────────

/** 시뮬레이션 후보 카드: 보유·휴면 + 가상 카드, 해지 카드는 고른 경우에만. */
export function candidateCards(settings) {
  return [...settings.cards, ...(settings.simCards ?? [])];
}
export function defaultScenarioCardIds(settings) {
  return [...settings.cards.filter((c) => c.status !== "해지").map((c) => c.id), ...(settings.simCards ?? []).map((c) => c.id)];
}
export function scenarioCards(settings, scenario) {
  const all = candidateCards(settings);
  return (scenario.cardIds ?? []).map((id) => all.find((c) => c.id === id)).filter(Boolean);
}
/** 현재 결제 방식에 들어가는 카드: 보유·휴면 카드 전부(연회비를 내고 있으므로) + 기간에 쓴 해지 카드. */
export function currentCards(settings, allocation) {
  const usedIds = new Set(allocation.values());
  return settings.cards.filter((c) => c.status !== "해지" || usedIds.has(c.id));
}

/**
 * 시뮬레이션 실행: 현재 결제 방식 + 각 조합.
 * @returns {{ input, current, scenarios: { scenario, cards, allocation, result, diff }[] }}
 */
export function simulate(txs, settings, opts, scenarios = []) {
  const input = spendPool(txs, settings, opts);
  const curAlloc = currentAllocation(input.pool, settings);
  const current = { allocation: curAlloc, result: evaluate(input, curAlloc, currentCards(settings, curAlloc), settings) };
  const out = scenarios.map((scenario) => {
    const cards = scenarioCards(settings, scenario);
    const allocation = allocate(input, cards, scenario.pins, settings);
    const result = evaluate(input, allocation, cards, settings);
    return { scenario, cards, allocation, result, diff: result.net - current.result.net };
  });
  return { input, current, scenarios: out };
}
