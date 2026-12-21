// 카드 관리 UI. 거래 데이터는 메모리(와 사용자가 켠 경우 IndexedDB)에만 있고, 네트워크로 보내지 않는다.
import { processFile } from "./lib/importer.js";
import {
  CARD_STATUSES,
  RULE_FIELDS,
  UNASSIGNED,
  cardStatus,
  categoryOf,
  findRecurring,
  isEasyPay,
  isExcluded,
  isKrw,
  mergeInto,
  monthOf,
  monthsOf,
  newCard,
  newId,
  normalizeSettings,
  defaultSettings,
  periodOf,
  resolveCard,
  summarizeMonth,
} from "./lib/model.js";
import { isPersistOn, loadState, saveState, wipeAll } from "./lib/store.js";
import { BASELINE, allocationSummary, candidateCards, defaultPeriod, defaultScenarioCardIds, monthRange, simulate, spendPool } from "./lib/simulate.js";

const state = {
  tab: "import",
  txs: new Map(), // id → 거래
  settings: defaultSettings(),
  persist: false,
  month: null,
  results: [], // 가져오기 결과
  pending: new Map(), // 결과 id → File (비밀번호 재입력 대기, 메모리에만)
  busy: 0, // 진행 중인 가져오기 수
  txFilter: { month: "", kind: "all", q: "", limit: 100 },
  open: new Set(), // 펼친 카드 설정
  merchantsAll: false,
  error: "",
  sim: newSimState(),
};

function newSimState() {
  return { from: null, to: null, includeUnassigned: false, sel: BASELINE, open: new Set() };
}

// ───────── 유틸 ─────────

function h(tag, props, ...children) {
  const el = document.createElement(tag);
  let value;
  for (const [k, v] of Object.entries(props ?? {})) {
    if (v == null || v === false) continue;
    if (k === "class") el.className = v;
    else if (k === "value") value = v;
    else if (k === "checked") el.checked = Boolean(v);
    else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? "" : String(v));
  }
  for (const c of children.flat(Infinity)) {
    if (c == null || c === false) continue;
    el.append(c instanceof Node ? c : String(c));
  }
  if (value !== undefined) el.value = value;
  return el;
}

const nf = new Intl.NumberFormat("ko-KR");
const won = (n) => `${nf.format(Math.round(n))}원`;
const monthLabel = (m) => `${m.slice(0, 4)}년 ${Number(m.slice(5, 7))}월`;
const splitList = (s) =>
  String(s ?? "")
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean);
const toNum = (s) => {
  const t = String(s ?? "").replace(/[,\s원%]/g, "");
  if (!t) return null;
  const n = Number(t);
  return Number.isFinite(n) ? n : null;
};
const txList = () => [...state.txs.values()];
const cardById = (id) => state.settings.cards.find((c) => c.id === id);
function cardLabel(key) {
  if (key === UNASSIGNED) return "미지정 (간편결제·결제수단 없음)";
  if (key.startsWith("method:")) return key.slice(7);
  return cardById(key)?.name ?? "(삭제된 카드)";
}
const badge = (text, kind = "") => h("span", { class: `badge ${kind}` }, text);
const sourceBadge = (src) => badge(src, src === "명세서" ? "stmt" : "est");

let saveTimer = 0;
let saving = Promise.resolve();
function persistSoon() {
  if (!state.persist) return;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    if (!state.persist) return;
    saving = saveState({ txs: txList(), settings: state.settings }).catch(() => {
      state.error = "이 기기에 저장하지 못했어요 (저장 공간 또는 브라우저 설정을 확인하세요).";
      render();
    });
  }, 300);
}
/** 예약된·진행 중인 저장을 멈추고 이 기기의 데이터를 지운다(삭제 뒤 저장이 되살리지 않게). */
async function stopAndWipe() {
  state.persist = false;
  clearTimeout(saveTimer);
  await saving;
  await wipeAll();
}
/** 설정·데이터 변경 후 저장 예약. rerender=false는 입력 칸 수정처럼 화면 구조가 안 바뀌는 경우
 *  (다시 그리면 blur 직후의 클릭이 사라진다). */
function changed(rerender = true) {
  persistSoon();
  if (rerender) render();
  else simRefresh?.();
}
/** 비교 탭이 열려 있을 때 결과 영역만 다시 계산·표시한다(render()가 탭을 그릴 때마다 갈아끼움). */
let simRefresh = null;

// ───────── 가져오기 ─────────

async function importFiles(files, password) {
  state.busy++;
  const queued = files.map((file) => ({ file, result: { id: newId("f"), name: file.name } }));
  state.results.unshift(...queued.map((q) => q.result).reverse());
  render();
  for (const { file, result } of queued) {
    await runImport(result, file, password);
    render();
  }
  state.busy--;
  changed();
}

async function runImport(result, file, password) {
  let bytes;
  try {
    bytes = new Uint8Array(await file.arrayBuffer());
  } catch {
    Object.assign(result, { status: "error", error: "파일을 읽을 수 없어요", workbooks: [] });
    return;
  }
  const r = await processFile(file.name, bytes, password || undefined);
  bytes = null;
  Object.assign(result, { status: r.status, error: r.error, workbooks: [] });
  if (r.status === "password" || r.status === "need-password") {
    state.pending.set(result.id, file);
    return;
  }
  state.pending.delete(result.id);
  for (const wb of r.workbooks) {
    const krw = wb.txs.filter(isKrw).length;
    const merged = wb.status === "ok" ? mergeInto(state.txs, wb.txs) : { added: 0, duplicated: 0 };
    result.workbooks.push({
      name: wb.name,
      status: wb.status,
      error: wb.error,
      period: wb.period,
      count: wb.txs.length,
      foreign: wb.txs.length - krw,
      skipped: wb.skipped ?? 0,
      ...merged,
    });
  }
  if (!state.month || !monthsOf(txList()).includes(state.month)) state.month = monthsOf(txList()).at(-1) ?? null;
}

function renderImport() {
  const pw = h("input", { type: "password", id: "zip-pw", autocomplete: "off", placeholder: "zip 비밀번호 (없으면 비워 두기)" });
  const input = h("input", {
    type: "file",
    multiple: true,
    accept: ".xlsx,.zip",
    disabled: state.busy > 0,
    onchange: () => {
      const files = [...input.files];
      const password = pw.value;
      pw.value = "";
      input.value = "";
      if (files.length) importFiles(files, password);
    },
  });
  const drop = h(
    "label",
    {
      class: "drop",
      ondragover: (e) => {
        e.preventDefault();
        drop.classList.add("over");
      },
      ondragleave: () => drop.classList.remove("over"),
      ondrop: (e) => {
        e.preventDefault();
        drop.classList.remove("over");
        if (state.busy) return;
        const files = [...(e.dataTransfer?.files ?? [])].filter((f) => /\.(xlsx|zip)$/i.test(f.name));
        const password = pw.value;
        pw.value = "";
        if (files.length) importFiles(files, password);
      },
    },
    input,
    h("strong", {}, state.busy ? "처리 중… 끝나면 다시 고를 수 있어요" : "파일 선택 또는 여기로 끌어 놓기"),
    h("div", { class: "muted" }, "뱅크샐러드 내보내기 .xlsx / 비밀번호 .zip, 여러 개 가능"),
  );
  const all = txList();
  const period = periodOf(all);
  return [
    h(
      "section",
      {},
      h("h2", {}, "뱅크샐러드 엑셀 가져오기"),
      h(
        "p",
        { class: "note" },
        "파일은 이 브라우저 안에서만 열어요. 서버로 올리지 않고, 비밀번호와 원본 파일은 저장하지 않아요.",
      ),
      h("label", { class: "field" }, "zip 비밀번호", pw),
      drop,
      h(
        "p",
        { class: "muted" },
        all.length
          ? `불러온 거래 ${nf.format(all.length)}건 · ${period.from} ~ ${period.to}${state.persist ? " · 이 기기에 저장 중" : " · 저장 안 함(탭을 닫으면 사라져요)"}`
          : "아직 불러온 거래가 없어요.",
      ),
    ),
    state.results.length
      ? h(
          "section",
          {},
          h("h2", {}, "가져오기 결과"),
          h("ul", { class: "results" }, state.results.map(renderResult)),
        )
      : null,
  ];
}

const STATUS_TEXT = { ok: "완료", empty: "빈 파일", error: "오류", password: "비밀번호 오류", "need-password": "비밀번호 필요" };

function renderResult(r) {
  if (!r.status) return h("li", {}, h("div", { class: "fname" }, r.name), h("div", { class: "muted" }, "처리 중…"));
  const kind = r.status === "ok" ? "good" : r.status === "empty" ? "" : "bad";
  const items = [h("div", { class: "fname" }, r.name, " ", badge(STATUS_TEXT[r.status] ?? r.status, kind))];
  if (r.status === "password" || r.status === "need-password") {
    const pw = h("input", { type: "password", autocomplete: "off", placeholder: "비밀번호" });
    const retry = async () => {
      const file = state.pending.get(r.id);
      const password = pw.value;
      pw.value = "";
      if (!file || !password) return;
      Object.assign(r, { status: undefined });
      state.busy++;
      render();
      await runImport(r, file, password);
      state.busy--;
      changed();
    };
    items.push(
      r.status === "password" ? h("div", { class: "err" }, "비밀번호가 틀렸어요") : null,
      h(
        "div",
        { class: "row" },
        pw,
        h("button", { type: "button", class: "primary", onclick: retry }, "다시 시도"),
        h(
          "button",
          {
            type: "button",
            onclick: () => {
              state.pending.delete(r.id);
              state.results = state.results.filter((x) => x !== r);
              render();
            },
          },
          "빼기",
        ),
      ),
    );
    pw.addEventListener("keydown", (e) => e.key === "Enter" && retry());
  } else if (r.error && !r.workbooks?.length) {
    items.push(h("div", { class: "err" }, r.error));
  }
  if (r.workbooks?.length) {
    items.push(
      h(
        "ul",
        {},
        r.workbooks.map((w) =>
          h(
            "li",
            {},
            r.workbooks.length > 1 || w.name !== r.name ? `${w.name}: ` : "",
            w.status === "ok"
              ? [
                  `${w.period.from} ~ ${w.period.to} · ${nf.format(w.count)}건 (신규 ${nf.format(w.added)} / 중복 ${nf.format(w.duplicated)})`,
                  w.foreign ? h("span", { class: "err" }, ` · 외화 ${w.foreign}건은 원화 합계 제외`) : null,
                  w.skipped ? h("span", { class: "err" }, ` · 읽지 못한 행 ${w.skipped}개`) : null,
                ]
              : w.status === "empty"
                ? "빈 파일 (거래 없음)"
                : h("span", { class: "err" }, w.error ?? "오류"),
          ),
        ),
      ),
    );
  }
  return h("li", {}, items);
}

// ───────── 대시보드 ─────────

function monthSelect(value, onChange, withAll = false) {
  const months = monthsOf(txList()).reverse();
  return h(
    "select",
    { value, onchange: (e) => onChange(e.target.value), "aria-label": "월 선택" },
    withAll ? h("option", { value: "" }, "전체 기간") : null,
    months.map((m) => h("option", { value: m }, monthLabel(m))),
  );
}

function barList(rows, { highlight = () => false, limit = Infinity } = {}) {
  const max = Math.max(1, ...rows.map((r) => r.amount));
  return h(
    "ul",
    { class: "bars" },
    rows.slice(0, limit).map((r) => {
      const fill = h("div", { class: "fill" });
      fill.style.width = `${Math.max(0, (r.amount / max) * 100)}%`;
      return h(
        "li",
        { class: highlight(r) ? "hl" : "", title: `${r.label ?? r.key}: ${won(r.amount)} (${r.count}건)` },
        h("div", { class: "head" }, h("span", { class: "name" }, r.label ?? r.key, r.extra ?? null), h("span", { class: "amt" }, won(r.amount))),
        h("div", { class: "track" }, fill),
      );
    }),
  );
}

function renderDashboard() {
  const all = txList();
  if (!all.length) return emptyState();
  const months = monthsOf(all);
  if (!state.month || !months.includes(state.month)) state.month = months.at(-1);
  const month = state.month;
  const s = state.settings;
  const sum = summarizeMonth(all, s, month);
  const out = [];

  out.push(
    h(
      "section",
      {},
      h("label", { class: "field" }, "월", monthSelect(month, (m) => ((state.month = m), render()))),
      h(
        "div",
        { class: "tiles" },
        h("div", { class: "tile" }, h("div", { class: "label" }, "원화 지출(환불 차감)"), h("div", { class: "value" }, won(sum.total))),
        h(
          "div",
          { class: `tile ${sum.unassigned ? "alert" : ""}` },
          h("div", { class: "label" }, `미지정 ${sum.unassignedCount}건`),
          h("div", { class: "value" }, won(sum.unassigned)),
          sum.unassignedCount
            ? h(
                "button",
                {
                  type: "button",
                  class: "link",
                  onclick: () => {
                    state.txFilter = { ...state.txFilter, month, kind: "unassigned", limit: 100 };
                    setTab("txs");
                  },
                },
                "카드 연결하기",
              )
            : null,
        ),
      ),
      h("p", { class: "muted" }, `수입·이체·카드대금 등 제외 ${sum.excluded}건 (설정 > 제외 규칙)`),
      sum.foreign.length
        ? h(
            "p",
            { class: "warn" },
            `외화 거래 ${sum.foreign.length}건은 원화 합계에서 빠졌어요: `,
            Object.entries(sum.foreignTotals)
              .map(([cur, v]) => `${cur} ${nf.format(v)}`)
              .join(", "),
          )
        : null,
    ),
  );

  // 카드 실적
  const cards = s.cards.filter((c) => c.status !== "해지" || sum.byCard.some((b) => b.key === c.id));
  out.push(
    h(
      "section",
      {},
      h("h2", {}, "카드별 실적 (이번 달 사용 → 다음 달 혜택 기준)"),
      cards.length
        ? cards.map((c) => renderPerf(c, month))
        : h(
            "p",
            { class: "muted" },
            "등록된 카드가 없어요. ",
            h("button", { type: "button", class: "link", onclick: () => setTab("settings") }, "설정에서 카드 추가"),
          ),
    ),
  );

  out.push(
    h(
      "section",
      {},
      h("h2", {}, "카드별 지출"),
      sum.byCard.length
        ? barList(
            sum.byCard.map((r) => ({
              ...r,
              label: cardLabel(r.key),
              extra: r.key.startsWith("method:") ? [" ", badge("카드 미등록")] : null,
            })),
            { highlight: (r) => r.key === UNASSIGNED },
          )
        : h("p", { class: "muted" }, "이 달 지출이 없어요."),
    ),
    h("section", {}, h("h2", {}, "카테고리별 지출"), barList(sum.byCategory)),
    h(
      "section",
      {},
      h("h2", {}, "가맹점별 지출"),
      barList(sum.byMerchant, { limit: state.merchantsAll ? Infinity : 10 }),
      sum.byMerchant.length > 10
        ? h(
            "button",
            { type: "button", class: "link", onclick: () => ((state.merchantsAll = !state.merchantsAll), render()) },
            state.merchantsAll ? "접기" : `전체 ${sum.byMerchant.length}곳 보기`,
          )
        : null,
    ),
  );

  const rec = findRecurring(all, s, month);
  out.push(
    h(
      "section",
      {},
      h("h2", {}, "정기결제 후보"),
      h("p", { class: "muted" }, "같은 가맹점에서 비슷한 금액(±10%)이 3번 이상, 매월 또는 일정한 주기로 결제된 경우예요."),
      rec.length
        ? h(
            "ul",
            { class: "bars" },
            rec.map((r) =>
              h(
                "li",
                {},
                h("div", { class: "head" }, h("span", { class: "name" }, r.merchant), h("span", { class: "amt" }, `약 ${won(r.amount)}`)),
                h("div", { class: "muted" }, `${r.cadence} · ${r.count}회 · 최근 ${r.lastDate} · ${cardLabel(r.card)}`),
              ),
            ),
          )
        : h("p", { class: "muted" }, "후보가 없어요."),
    ),
  );
  return out;
}

function renderPerf(card, month) {
  const st = cardStatus(txList(), state.settings, card, month);
  const fill = h("div", { class: "fill" });
  fill.style.width = `${(st.progress ?? 0) * 100}%`;
  const key = `${card.id}|${month}`;
  const stmt = state.settings.statements[key] ?? {};
  const perfIn = h("input", { inputmode: "numeric", value: stmt.performance ?? "", placeholder: `추정 ${nf.format(st.estimated)}` });
  const benIn = h("input", { inputmode: "numeric", value: stmt.benefit ?? "", placeholder: "예: 12000" });
  const saveStmt = () => {
    const performance = toNum(perfIn.value);
    const benefit = toNum(benIn.value);
    if (performance == null && benefit == null) delete state.settings.statements[key];
    else state.settings.statements[key] = { performance, benefit };
    changed();
  };
  return h(
    "div",
    { class: `perf ${st.achieved ? "done" : ""}` },
    h(
      "div",
      { class: "title" },
      card.name,
      card.status !== "보유" ? badge(card.status) : null,
      sourceBadge(st.performanceSource),
      st.achieved === true ? badge("달성", "good") : null,
      st.missing.length ? badge(`조건 미입력: ${st.missing.join(", ")}`, "warn") : null,
    ),
    h("div", { class: "meter", role: "progressbar", "aria-valuemin": 0, "aria-valuemax": 100, "aria-valuenow": Math.round((st.progress ?? 0) * 100) }, fill),
    h(
      "div",
      { class: "nums" },
      h("span", {}, `현재 ${won(st.current)}${st.target != null ? ` / 목표 ${won(st.target)}` : ""}`),
      h("span", { class: "left" }, st.target == null ? "목표 미입력" : st.remaining > 0 ? `남은 ${won(st.remaining)}` : "목표 달성"),
    ),
    h(
      "div",
      { class: "nums muted" },
      h(
        "span",
        {},
        "혜택 ",
        won(st.benefit),
        " ",
        sourceBadge(st.benefitSource),
        st.prevAchieved === false && st.benefitSource === "추정" ? " (전월 실적 미달)" : "",
      ),
      h(
        "span",
        {},
        st.prevPerformance == null ? "전월 실적 정보 없음" : `전월 ${won(st.prevPerformance)}${st.prevAchieved == null ? "" : st.prevAchieved ? " 달성" : " 미달"}`,
      ),
    ),
    h(
      "details",
      {},
      h("summary", {}, "명세서 값으로 보정"),
      h("p", { class: "muted" }, `${monthLabel(month)} 카드 명세서의 실적·혜택을 입력하면 추정값 대신 사용해요.`),
      h("div", { class: "grid2" }, h("label", { class: "field" }, "실적(원)", perfIn), h("label", { class: "field" }, "혜택(원)", benIn)),
      h("div", { class: "row" }, h("button", { type: "button", class: "primary", onclick: saveStmt }, "저장"), h("button", {
        type: "button",
        onclick: () => {
          delete state.settings.statements[key];
          changed();
        },
      }, "보정 지우기")),
    ),
  );
}

function emptyState() {
  return h(
    "section",
    { class: "empty" },
    h("p", {}, "먼저 뱅크샐러드 엑셀을 가져와 주세요."),
    h("button", { type: "button", class: "primary", onclick: () => setTab("import") }, "가져오기"),
  );
}

// ───────── 거래 ─────────

function cardSelect(value, onChange, { auto = "자동", includeNone = true } = {}) {
  return h(
    "select",
    { value: value ?? "", onchange: (e) => onChange(e.target.value || null) },
    includeNone ? h("option", { value: "" }, auto) : null,
    state.settings.cards.map((c) => h("option", { value: c.id }, c.name + (c.status !== "보유" ? ` (${c.status})` : ""))),
  );
}

function renderTxs() {
  const all = txList();
  if (!all.length) return emptyState();
  const s = state.settings;
  const f = state.txFilter;
  const q = f.q.trim().toLowerCase();
  const list = all
    .filter((t) => !f.month || monthOf(t) === f.month)
    .filter((t) => {
      const ex = isExcluded(t, s);
      if (f.kind === "spend") return !ex && isKrw(t);
      if (f.kind === "unassigned") return !ex && isKrw(t) && resolveCard(t, s) === UNASSIGNED;
      if (f.kind === "excluded") return ex;
      if (f.kind === "foreign") return !isKrw(t);
      return true;
    })
    .filter((t) => !q || [t.content, t.memo, t.method, t.major, t.minor].some((v) => v.toLowerCase().includes(q)))
    .sort((a, b) => (a.date + a.time < b.date + b.time ? 1 : -1));
  const search = h("input", { type: "search", value: f.q, placeholder: "내용·메모·결제수단 검색" });
  search.addEventListener("change", () => {
    state.txFilter = { ...f, q: search.value, limit: 100 };
    render();
  });
  return h(
    "section",
    {},
    h(
      "div",
      { class: "filters" },
      monthSelect(f.month, (m) => ((state.txFilter = { ...f, month: m, limit: 100 }), render()), true),
      h(
        "select",
        { value: f.kind, onchange: (e) => ((state.txFilter = { ...f, kind: e.target.value, limit: 100 }), render()), "aria-label": "종류" },
        h("option", { value: "all" }, "전체"),
        h("option", { value: "spend" }, "지출 집계 대상"),
        h("option", { value: "unassigned" }, "미지정"),
        h("option", { value: "excluded" }, "제외됨"),
        h("option", { value: "foreign" }, "외화"),
      ),
      search,
    ),
    h("p", { class: "muted" }, `${nf.format(list.length)}건 · 카드를 고르면 그 거래만 직접 연결돼요.`),
    h("ul", { class: "txs" }, list.slice(0, f.limit).map((t) => renderTx(t))),
    list.length > f.limit
      ? h("button", { type: "button", onclick: () => ((state.txFilter = { ...f, limit: f.limit + 200 }), render()) }, "더 보기")
      : null,
  );
}

function renderTx(t) {
  const s = state.settings;
  const ex = isExcluded(t, s);
  const resolved = resolveCard(t, s);
  const easy = isEasyPay(t.method, s);
  return h(
    "li",
    {},
    h(
      "div",
      { class: "l1" },
      h("span", { class: "name" }, t.content || "(내용 없음)"),
      h("span", { class: `amt ${t.amount > 0 ? "plus" : ""}` }, isKrw(t) ? won(t.amount) : `${t.currency} ${nf.format(t.amount)}`),
    ),
    h(
      "div",
      { class: "l2" },
      `${t.date} ${t.time.slice(0, 5)}`,
      "·",
      t.type,
      "·",
      categoryOf(t) + (t.minor ? `/${t.minor}` : ""),
      "·",
      t.method || "결제수단 없음",
      easy ? badge("간편결제") : null,
      ex ? badge("제외") : null,
      !isKrw(t) ? badge("외화", "warn") : null,
      !ex && isKrw(t) && resolved === UNASSIGNED ? badge("미지정", "warn") : null,
      t.memo ? `· ${t.memo}` : null,
    ),
    ex
      ? null
      : cardSelect(
          s.txLinks[t.id] ?? "",
          (v) => {
            if (v) s.txLinks[t.id] = v;
            else delete s.txLinks[t.id];
            changed();
          },
          { auto: `자동: ${cardLabel(s.txLinks[t.id] ? resolveCard({ ...t, id: "" }, s) : resolved)}` },
        ),
  );
}

// ───────── 시뮬레이션 ─────────

const signed = (n) => `${n > 0 ? "+" : n < 0 ? "−" : ""}${won(Math.abs(n))}`;
const simCardLabel = (c) => `${c.name}${c.virtual ? " (가상)" : c.status !== "보유" ? ` (${c.status})` : ""}`;

function renderSim() {
  const all = txList();
  if (!all.length) return emptyState();
  const s = state.settings;
  const sim = state.sim;
  const data = monthsOf(all);
  const months = monthRange(data[0], data.at(-1)); // 거래가 없는 달도 고를 수 있게
  const def = defaultPeriod(all);
  if (!sim.from || !months.includes(sim.from)) sim.from = def.from;
  if (!sim.to || !months.includes(sim.to)) sim.to = def.to;
  if (sim.from > sim.to) [sim.from, sim.to] = [sim.to, sim.from];
  const opts = { from: sim.from, to: sim.to, includeUnassigned: sim.includeUnassigned };

  const periodSel = (value, key) =>
    h(
      "select",
      { value, "aria-label": key === "from" ? "시작 월" : "끝 월", onchange: (e) => ((sim[key] = e.target.value), render()) },
      months.map((m) => h("option", { value: m }, monthLabel(m))),
    );
  // 결과 영역은 입력 칸 수정 때 이 부분만 다시 그린다(편집 칸을 갈아끼우면 blur 직후 클릭이 사라진다)
  const info = h("div");
  const cmp = h("section");
  const detail = h("section");
  const fill = () => {
    const out = simulate(all, s, opts, s.scenarios);
    const { input, current } = out;
    if (sim.sel !== BASELINE && !out.scenarios.some((x) => x.scenario.id === sim.sel)) sim.sel = BASELINE;
    info.replaceChildren(...renderSimInfo(input, current).filter(Boolean));
    cmp.replaceChildren(...renderSimCompare(out).flat(Infinity).filter(Boolean));
    const selected =
      sim.sel === BASELINE
        ? { name: "현재 결제 방식", ...current }
        : (() => {
            const x = out.scenarios.find((y) => y.scenario.id === sim.sel);
            return { name: x.scenario.name, allocation: x.allocation, result: x.result };
          })();
    detail.replaceChildren(...renderSimDetail(selected, input).flat(Infinity).filter(Boolean));
  };
  fill();
  simRefresh = fill;
  return [
    h(
      "section",
      {},
      h("h2", {}, "카드 조합 시뮬레이션"),
      h(
        "p",
        { class: "muted" },
        "같은 지출(환불 반영, 수입·이체·카드대금 제외)을 다른 카드 조합으로 결제했다면 받았을 혜택에서 연회비(연 1회)를 뺀 순혜택을 비교해요. 매달 전월 실적 충족 여부와 월 한도를 반영해요.",
      ),
      h("div", { class: "grid2" }, field("시작", periodSel(sim.from, "from")), field("끝", periodSel(sim.to, "to"))),
      h(
        "label",
        { class: "check" },
        h("input", { type: "checkbox", checked: sim.includeUnassigned, onchange: (e) => ((sim.includeUnassigned = e.target.checked), render()) }),
        "간편결제 미지정 거래 포함",
      ),
      info,
    ),
    cmp,
    renderScenarios(spendPool(all, s, opts)),
    renderSimCards(),
    detail,
    h(
      "p",
      { class: "muted" },
      state.persist
        ? "조합·가상 카드는 설정과 함께 이 기기에 저장돼요. 설정 > 전체 삭제로 함께 지워져요."
        : "조합·가상 카드는 탭을 닫으면 사라져요. 남기려면 설정에서 '이 기기에 저장'을 켜세요.",
    ),
  ];
}

function renderSimInfo(input, current) {
  return [
    h("p", { class: "muted" }, `${current.result.months.length}개월 · 연회비 ${current.result.feeCount}회 차감 · 대상 지출 ${won(current.result.spend)}`),
    input.unassigned.count
      ? h(
          "p",
          { class: input.unassigned.included ? "muted" : "warn" },
          `원카드를 모르는 간편결제 등 미지정 ${nf.format(input.unassigned.count)}건 · ${won(input.unassigned.amount)}`,
          input.unassigned.included ? "을 조합 배분에 포함했어요 (현재 결제 방식에서는 어느 카드 혜택에도 들어가지 않아요)." : "은 기본으로 빠졌어요.",
        )
      : null,
    current.result.offCard
      ? h("p", { class: "muted" }, `현재 결제 방식에서 등록 카드가 아닌 결제수단 지출 ${won(current.result.offCard)}은 혜택 없이 계산해요.`)
      : null,
  ];
}

function renderSimCompare({ current, scenarios }) {
  const sim = state.sim;
  const rows = [
    { id: BASELINE, name: "현재 결제 방식", result: current.result, diff: null },
    ...scenarios.map((x) => ({ id: x.scenario.id, name: x.scenario.name, result: x.result, diff: x.diff, empty: !x.cards.length })),
  ];
  return [
    h("h2", {}, "조합 비교"),
    h(
      "div",
      { class: "scroll" },
      h(
        "table",
        { class: "cmp" },
        h("thead", {}, h("tr", {}, h("th", {}, "조합"), h("th", {}, "혜택"), h("th", {}, "연회비"), h("th", {}, "순혜택"), h("th", {}, "현재 대비"))),
        h(
          "tbody",
          {},
          rows.map((r) =>
            h(
              "tr",
              { class: r.id === sim.sel ? "sel" : "" },
              h(
                "td",
                {},
                h("button", { type: "button", class: "link", onclick: () => ((sim.sel = r.id), render()) }, r.name),
                r.empty ? h("div", {}, badge("카드 없음", "warn")) : null,
                r.result.partial ? h("div", {}, badge(`조건 미입력 — 결과에 미반영: ${r.result.ignored.map((x) => x.name).join(", ")}`, "warn")) : null,
                r.result.cards.some((c) => c.complete && c.estimated) ? badge("추정", "est") : null,
              ),
              h("td", { class: "num" }, won(r.result.benefit)),
              h("td", { class: "num" }, won(r.result.fee)),
              h("td", { class: `num ${r.result.net < 0 ? "neg" : ""}` }, won(r.result.net)),
              h("td", { class: `num ${r.diff > 0 ? "pos" : r.diff < 0 ? "neg" : ""}` }, r.diff == null ? "기준" : signed(r.diff)),
            ),
          ),
        ),
      ),
    ),
    rows.some((r) => r.result.partial)
      ? h("p", { class: "muted" }, "미반영 카드는 혜택·연회비 모두 합계에 넣지 않았어요. 설정에서 조건을 채우면 반영돼요.")
      : null,
  ];
}

function renderScenarios(input) {
  const s = state.settings;
  const cands = candidateCards(s);
  const cats = [...new Set(input.pool.filter((t) => monthOf(t) >= input.from).map(categoryOf))];
  return h(
    "section",
    {},
    h("h2", {}, "조합"),
    h(
      "p",
      { class: "muted" },
      "고른 카드끼리 자동 배분해요: 가맹점별로 혜택(남은 월 한도 안에서)이 큰 카드 우선, 전월 실적이 모자란 카드는 손실이 가장 적은 지출부터 옮겨 실적을 먼저 채워요. 카테고리·가맹점을 직접 지정하면 그게 우선이에요.",
    ),
    s.scenarios.map((sc) => {
      const inCombo = cands.filter((c) => sc.cardIds.includes(c.id));
      const comboSelect = (value, onChange) =>
        h(
          "select",
          { value: value ?? "", onchange: (e) => onChange(e.target.value || null) },
          h("option", { value: "" }, "자동"),
          inCombo.map((c) => h("option", { value: c.id }, c.name)),
        );
      const title = h("span", {}, sc.name);
      const details = h(
        "details",
        {
          class: "cardedit",
          open: state.sim.open.has(sc.id),
          ontoggle: () => (details.open ? state.sim.open.add(sc.id) : state.sim.open.delete(sc.id)),
        },
        h("summary", {}, title, " ", badge(`${inCombo.length}장`)),
        field(
          "이름",
          textIn(sc.name, (v) => {
            sc.name = v.trim() || "이름 없는 조합";
            title.textContent = sc.name;
            changed(false);
          }),
        ),
        h("h3", {}, "카드"),
        cands.length
          ? cands.map((c) =>
              h(
                "label",
                { class: "check" },
                h("input", {
                  type: "checkbox",
                  checked: sc.cardIds.includes(c.id),
                  onchange: (e) => {
                    sc.cardIds = e.target.checked ? [...sc.cardIds, c.id] : sc.cardIds.filter((id) => id !== c.id);
                    changed();
                  },
                }),
                simCardLabel(c),
              ),
            )
          : h("p", { class: "muted" }, "카드가 없어요. 설정에서 카드를 추가하거나 아래에서 가상 카드를 만드세요."),
        h("h3", {}, "카테고리 지정"),
        cats.map((cat) =>
          h(
            "label",
            { class: "field inline" },
            cat,
            comboSelect(sc.pins.categories[cat], (v) => {
              if (v) sc.pins.categories[cat] = v;
              else delete sc.pins.categories[cat];
              changed();
            }),
          ),
        ),
        h("h3", {}, "가맹점 지정 (카테고리보다 우선)"),
        sc.pins.merchants.map((p) =>
          h(
            "div",
            { class: "row" },
            textIn(p.match, (v) => ((p.match = v.trim()), changed(false)), { placeholder: "가맹점 포함 문자열", "aria-label": "가맹점" }),
            comboSelect(p.cardId, (v) => ((p.cardId = v), changed())),
            h("button", { type: "button", "aria-label": "지정 삭제", onclick: () => ((sc.pins.merchants = sc.pins.merchants.filter((x) => x !== p)), changed()) }, "×"),
          ),
        ),
        h(
          "div",
          { class: "row" },
          h("button", { type: "button", onclick: () => (sc.pins.merchants.push({ id: newId("p"), match: "", cardId: null }), changed()) }, "+ 가맹점 지정"),
          h(
            "button",
            {
              type: "button",
              class: "danger",
              onclick: () => {
                if (!confirm(`'${sc.name}' 조합을 삭제할까요?`)) return;
                s.scenarios = s.scenarios.filter((x) => x !== sc);
                changed();
              },
            },
            "조합 삭제",
          ),
        ),
      );
      return details;
    }),
    h(
      "button",
      {
        type: "button",
        class: "primary",
        onclick: () => {
          const sc = { id: newId("s"), name: `조합 ${s.scenarios.length + 1}`, cardIds: defaultScenarioCardIds(s), pins: { categories: {}, merchants: [] } };
          s.scenarios.push(sc);
          state.sim.open.add(sc.id);
          state.sim.sel = sc.id;
          changed();
        },
      },
      "+ 조합 추가",
    ),
  );
}

function renderSimCards() {
  const s = state.settings;
  return h(
    "section",
    {},
    h("h2", {}, "가상 카드"),
    h("p", { class: "muted" }, "아직 없는 카드의 조건을 넣어 조합에 넣어 볼 수 있어요. 해지 카드는 조합에서 직접 고를 때만 들어가요."),
    s.simCards.map((c) => renderCardEdit(c, { virtual: true })),
    h(
      "button",
      {
        type: "button",
        onclick: () => {
          const c = { ...newCard(`가상 카드 ${s.simCards.length + 1}`), virtual: true };
          s.simCards.push(c);
          state.open.add(c.id);
          changed();
        },
      },
      "+ 가상 카드",
    ),
  );
}

function renderSimDetail(sel, input) {
  const r = sel.result;
  const cardName = (id) => (id == null ? "카드 없음" : candidateCards(state.settings).find((c) => c.id === id)?.name ?? "(삭제된 카드)");
  return [
    h("h2", {}, `상세: ${sel.name}`),
    r.cards.length ? null : h("p", { class: "muted" }, "조합에 카드가 없어요."),
    r.cards.map((cr) =>
      h(
        "div",
        { class: "perf" },
        h(
          "div",
          { class: "title" },
          cr.card.name,
          cr.card.virtual ? badge("가상") : cr.card.status !== "보유" ? badge(cr.card.status) : null,
          cr.complete ? null : badge(`조건 미입력 — 결과에 미반영: ${cr.missing.join(", ")}`, "warn"),
        ),
        cr.rowIssues.length ? h("p", { class: "warn" }, `${cr.rowIssues.join(" · ")} (이 행은 계산에서 빠졌어요)`) : null,
        h(
          "div",
          { class: "nums" },
          h("span", {}, `사용 ${won(cr.spend)}`),
          h(
            "span",
            { class: "left" },
            cr.complete ? `혜택 ${won(cr.benefit)} − 연회비 ${won(cr.fee)} = ${won(cr.net)}` : `미반영 (참고: 계산된 달 혜택 ${won(cr.benefitKnownPart)})`,
          ),
        ),
        h(
          "div",
          { class: "scroll" },
          h(
            "table",
            { class: "months" },
            h("thead", {}, h("tr", {}, h("th", {}, "월"), h("th", {}, "사용"), h("th", {}, "실적"), h("th", {}, "전월 실적"), h("th", {}, "혜택"))),
            h(
              "tbody",
              {},
              cr.months.map((m) =>
                h(
                  "tr",
                  {},
                  h("td", {}, m.month),
                  h("td", { class: "num" }, won(m.spend)),
                  h("td", { class: "num" }, won(m.perf), m.perfSource === "명세서" ? [" ", sourceBadge("명세서")] : null),
                  h(
                    "td",
                    { class: "num" },
                    won(m.prevPerf),
                    m.prevAssumed ? [" ", badge("전월 없음·같은 달로 가정", "est")] : null,
                    " ",
                    m.eligible == null ? badge("기준 미입력", "warn") : m.eligible ? badge("충족", "good") : badge("미달", "bad"),
                  ),
                  h(
                    "td",
                    { class: "num" },
                    m.benefit == null ? "미반영" : won(m.benefit),
                    " ",
                    sourceBadge(m.source),
                    m.capped && m.source === "추정" && m.eligible ? [" ", badge("한도")] : null,
                  ),
                ),
              ),
            ),
          ),
        ),
      ),
    ),
    h("h3", {}, "카테고리별 배분"),
    h(
      "ul",
      { class: "bars" },
      allocationSummary(input, sel.allocation)
        .slice(0, 12)
        .map((x) =>
          h(
            "li",
            {},
            h("div", { class: "head" }, h("span", { class: "name" }, x.category), h("span", { class: "amt" }, won(x.total))),
            h("div", { class: "muted" }, x.byCard.map((b) => `${cardName(b.cardId)} ${won(b.amount)}`).join(" · ")),
          ),
        ),
    ),
  ];
}

// ───────── 설정 ─────────

function renderSettings() {
  const s = state.settings;
  return [
    renderStorage(),
    h(
      "section",
      {},
      h("h2", {}, "카드"),
      h("p", { class: "muted" }, "모든 값은 직접 입력해요. 실적 기준·제외 항목·할인율을 비워 두면 대시보드에 '조건 미입력'으로 표시돼요."),
      s.cards.map(renderCardEdit),
      h(
        "button",
        {
          type: "button",
          class: "primary",
          onclick: () => {
            const c = newCard(`카드 ${s.cards.length + 1}`);
            s.cards.push(c);
            state.open.add(c.id);
            changed();
          },
        },
        "+ 카드 추가",
      ),
    ),
    renderMethodMap(),
    renderMerchantRules(),
    renderExcludeRules(),
    h(
      "section",
      {},
      h("h2", {}, "간편결제 패턴"),
      h("p", { class: "muted" }, "결제수단에 이 문자열이 들어가면 원카드를 모르는 간편결제로 보고, 매핑이 없으면 미지정으로 둬요. 쉼표로 구분."),
      h("textarea", {
        rows: 3,
        value: s.easyPay.join(", "),
        onchange: (e) => {
          s.easyPay = splitList(e.target.value);
          changed(false);
        },
      }),
    ),
  ];
}

function renderStorage() {
  return h(
    "section",
    {},
    h("h2", {}, "저장"),
    state.error ? h("p", { class: "warn" }, state.error) : null,
    h(
      "label",
      { class: "check" },
      h("input", {
        type: "checkbox",
        checked: state.persist,
        onchange: async (e) => {
          if (e.target.checked) {
            state.persist = true;
            state.error = "";
            try {
              await saveState({ txs: txList(), settings: state.settings });
            } catch {
              state.error = "이 기기에 저장하지 못했어요.";
              state.persist = false;
            }
          } else {
            if (!confirm("이 기기에 저장된 거래·설정을 지울까요? 지금 화면의 데이터는 탭을 닫을 때까지 남아 있어요.")) {
              e.target.checked = true;
              return;
            }
            await stopAndWipe();
          }
          render();
        },
      }),
      "이 기기에 저장",
    ),
    h(
      "p",
      { class: "muted" },
      "끄면(기본) 탭을 닫을 때 모두 사라져요. 켜면 정규화된 거래와 설정만 이 브라우저(IndexedDB)에 저장하고, 원본 파일과 비밀번호는 저장하지 않아요.",
    ),
    h(
      "button",
      {
        type: "button",
        class: "danger",
        onclick: async () => {
          if (!confirm("불러온 거래, 카드 설정, 이 기기에 저장된 데이터를 모두 지울까요? 되돌릴 수 없어요.")) return;
          await stopAndWipe();
          Object.assign(state, {
            txs: new Map(),
            settings: defaultSettings(),
            persist: false,
            month: null,
            sim: newSimState(),
            results: [],
            pending: new Map(),
            error: "",
          });
          render();
        },
      },
      "전체 삭제",
    ),
  );
}

function field(label, input) {
  return h("label", { class: "field" }, label, input);
}
function textIn(value, onChange, props = {}) {
  return h("input", { value: value ?? "", ...props, onchange: (e) => onChange(e.target.value) });
}
function numIn(value, onChange, placeholder = "") {
  return h("input", { inputmode: "numeric", value: value ?? "", placeholder, onchange: (e) => onChange(toNum(e.target.value)) });
}

function renderCardEdit(c, { virtual = false } = {}) {
  const set =
    (k, rerender = false) =>
    (v) => {
      c[k] = v;
      changed(rerender);
    };
  const setEx = (k) => (v) => {
    c.excludes[k] = splitList(v);
    changed(false);
  };
  const title = h("span", {}, c.name);
  const details = h(
    "details",
    {
      class: "cardedit",
      open: state.open.has(c.id),
      ontoggle: () => (details.open ? state.open.add(c.id) : state.open.delete(c.id)),
    },
    h("summary", {}, title, " ", virtual ? badge("가상") : badge(c.status)),
    field(
      "이름",
      textIn(c.name, (v) => {
        set("name")(v.trim() || "이름 없는 카드");
        title.textContent = c.name;
      }),
    ),
    virtual
      ? h("p", { class: "muted" }, "시뮬레이션에만 쓰는 카드예요. 실제 거래의 카드 귀속에는 쓰지 않아요.")
      : field(
          "결제수단 매칭 문자열 (쉼표 구분, 뱅크샐러드 결제수단에 포함되면 이 카드)",
          textIn(c.match.join(", "), (v) => set("match")(splitList(v)), { placeholder: "예: 가상카드 체크" }),
        ),
    h(
      "div",
      { class: "grid2" },
      virtual
        ? null
        : field(
            "상태",
            h(
              "select",
              { value: c.status, onchange: (e) => set("status", true)(e.target.value) },
              CARD_STATUSES.map((st) => h("option", { value: st }, st)),
            ),
          ),
      field("연회비(원)", numIn(c.annualFee, set("annualFee"))),
      field("전월 실적 기준(원)", numIn(c.target, set("target"), "예: 300000")),
      field("월 혜택 한도(원)", numIn(c.monthlyLimit, set("monthlyLimit"))),
    ),
    h(
      "label",
      { class: "check" },
      h("input", { type: "checkbox", checked: c.limitNone, onchange: (e) => set("limitNone")(e.target.checked) }),
      "월 한도 없음 (확인함)",
    ),
    h("h3", {}, "실적 제외 항목"),
    field("카테고리 (대/소분류, 쉼표)", textIn(c.excludes.categories.join(", "), setEx("categories"))),
    field("가맹점 (내용, 쉼표)", textIn(c.excludes.merchants.join(", "), setEx("merchants"))),
    field("키워드 (내용·메모·소분류, 쉼표)", textIn(c.excludes.keywords.join(", "), setEx("keywords"))),
    h(
      "label",
      { class: "check" },
      h("input", { type: "checkbox", checked: c.excludesNone, onchange: (e) => set("excludesNone")(e.target.checked) }),
      "제외 항목 없음 (확인함)",
    ),
    h("h3", {}, "할인율·적립률 (%)"),
    h("p", { class: "muted" }, "거래마다 맞는 행 중 (할인+적립)이 가장 큰 것을 적용해요. '전체'는 모든 가맹점."),
    c.rates.map((r) =>
      h(
        "div",
        { class: "rate" },
        h(
          "select",
          {
            value: r.kind,
            "aria-label": "종류",
            onchange: (e) => {
              r.kind = e.target.value;
              changed();
            },
          },
          h("option", { value: "all" }, "전체"),
          h("option", { value: "category" }, "카테고리"),
          h("option", { value: "merchant" }, "가맹점"),
        ),
        textIn(r.match, (v) => ((r.match = v.trim()), changed(false)), { placeholder: "대상", "aria-label": "대상", disabled: r.kind === "all" }),
        numIn(r.discount, (v) => ((r.discount = v), changed(false)), "할인"),
        numIn(r.points, (v) => ((r.points = v), changed(false)), "적립"),
        h("button", { type: "button", "aria-label": "행 삭제", onclick: () => ((c.rates = c.rates.filter((x) => x !== r)), changed()) }, "×"),
      ),
    ),
    h(
      "div",
      { class: "row" },
      h(
        "button",
        {
          type: "button",
          onclick: () => {
            c.rates.push({ id: newId("r"), kind: "category", match: "", discount: null, points: null });
            changed();
          },
        },
        "+ 할인·적립 행",
      ),
      h(
        "button",
        {
          type: "button",
          class: "danger",
          onclick: () => {
            if (!confirm(`'${c.name}' 카드를 삭제할까요?`)) return;
            const s = state.settings;
            if (virtual) s.simCards = s.simCards.filter((x) => x !== c);
            else s.cards = s.cards.filter((x) => x !== c);
            for (const sc of s.scenarios) sc.cardIds = sc.cardIds.filter((id) => id !== c.id);
            changed();
          },
        },
        "카드 삭제",
      ),
    ),
  );
  return details;
}

function renderMethodMap() {
  const s = state.settings;
  const counts = new Map();
  for (const t of txList()) if (t.method) counts.set(t.method, (counts.get(t.method) ?? 0) + 1);
  const methods = [...counts.entries()].sort((a, b) => b[1] - a[1]);
  return h(
    "section",
    {},
    h("h2", {}, "결제수단 → 카드 매핑"),
    h("p", { class: "muted" }, "간편결제처럼 원카드를 알 수 없는 결제수단을 특정 카드로 연결해요. '자동'은 카드 매칭 문자열을 따라가요."),
    methods.length
      ? methods.map(([m, n]) =>
          h(
            "label",
            { class: "field" },
            m,
            " ",
            isEasyPay(m, s) ? badge("간편결제") : null,
            ` · ${n}건`,
            cardSelect(s.methodMap[m], (v) => {
              if (v) s.methodMap[m] = v;
              else delete s.methodMap[m];
              changed();
            }),
          ),
        )
      : h("p", { class: "muted" }, "거래를 가져오면 결제수단 목록이 나타나요."),
  );
}

function renderMerchantRules() {
  const s = state.settings;
  return h(
    "section",
    {},
    h("h2", {}, "가맹점 규칙"),
    h("p", { class: "muted" }, "내용에 문자열이 들어간 거래를 카드에 연결해요 (결제수단 매핑보다 우선)."),
    s.merchantRules.map((r) =>
      h(
        "div",
        { class: "row" },
        textIn(r.match, (v) => ((r.match = v.trim()), changed(false)), { placeholder: "가맹점 포함 문자열", "aria-label": "가맹점" }),
        cardSelect(r.cardId, (v) => ((r.cardId = v), changed()), { auto: "카드 선택" }),
        h("button", { type: "button", "aria-label": "규칙 삭제", onclick: () => ((s.merchantRules = s.merchantRules.filter((x) => x !== r)), changed()) }, "×"),
      ),
    ),
    h(
      "button",
      { type: "button", onclick: () => (s.merchantRules.push({ id: newId("m"), match: "", cardId: null }), changed()) },
      "+ 가맹점 규칙",
    ),
  );
}

function renderExcludeRules() {
  const s = state.settings;
  return h(
    "section",
    {},
    h("h2", {}, "지출·실적 제외 규칙"),
    h("p", { class: "muted" }, "하나라도 맞으면 지출·실적에서 빠져요. 카드 사용과 카드대금이 두 번 잡히지 않게 기본으로 수입·이체·카드대금을 제외해요."),
    s.excludeRules.map((r) =>
      h(
        "div",
        { class: "rule" },
        h(
          "select",
          { value: r.field, "aria-label": "항목", onchange: (e) => ((r.field = e.target.value), changed()) },
          Object.entries(RULE_FIELDS).map(([k, label]) => h("option", { value: k }, label)),
        ),
        h(
          "select",
          { value: r.op, "aria-label": "조건", onchange: (e) => ((r.op = e.target.value), changed()) },
          h("option", { value: "equals" }, "같음"),
          h("option", { value: "contains" }, "포함"),
        ),
        textIn(r.value, (v) => ((r.value = v.trim()), changed(false)), { "aria-label": "값" }),
        h("button", { type: "button", "aria-label": "규칙 삭제", onclick: () => ((s.excludeRules = s.excludeRules.filter((x) => x !== r)), changed()) }, "×"),
      ),
    ),
    h(
      "div",
      { class: "row" },
      h(
        "button",
        { type: "button", onclick: () => (s.excludeRules.push({ id: newId("x"), field: "content", op: "contains", value: "" }), changed()) },
        "+ 제외 규칙",
      ),
      h(
        "button",
        {
          type: "button",
          onclick: () => {
            if (!confirm("제외 규칙을 기본값으로 되돌릴까요?")) return;
            s.excludeRules = defaultSettings().excludeRules;
            changed();
          },
        },
        "기본값으로",
      ),
    ),
  );
}

// ───────── 렌더/부트 ─────────

const VIEWS = { import: renderImport, dashboard: renderDashboard, txs: renderTxs, sim: renderSim, settings: renderSettings };

function setTab(tab) {
  state.tab = tab;
  render();
  window.scrollTo(0, 0);
}

function render() {
  for (const b of document.querySelectorAll(".tabs button")) b.setAttribute("aria-selected", String(b.dataset.tab === state.tab));
  const view = document.getElementById("view");
  simRefresh = null;
  const nodes = [VIEWS[state.tab]()].flat(Infinity).filter(Boolean);
  view.replaceChildren(...nodes);
}

async function boot() {
  for (const b of document.querySelectorAll(".tabs button")) b.addEventListener("click", () => setTab(b.dataset.tab));
  if (isPersistOn()) {
    try {
      const saved = await loadState();
      state.persist = true;
      state.settings = normalizeSettings(saved.settings);
      for (const t of saved.txs) if (t && t.id) state.txs.set(t.id, t);
      if (state.txs.size) state.tab = "dashboard";
    } catch {
      state.error = "저장된 데이터를 불러오지 못했어요.";
    }
  }
  render();
}

boot();
