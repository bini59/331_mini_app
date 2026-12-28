import {
  APP_PATH,
  CHUNK_COUNT,
  HEAT_ROWS,
  STORAGE_PREFIX,
  barcodeBars,
  buildOauthStartUrl,
  buildReceiptModel,
  describeError,
  formatNumber,
  formatPct,
  hasPrivateRepos,
  isTorn,
  parseRoute,
  pngFileName,
  sampleRecap,
  tearProgress,
  yearOptions,
} from "./helpers.js";
import { renderReceiptPng } from "./png.js";
import { playTear, playTick, unlockSound } from "./sound.js";

const API = "/api/apps/dev-receipt";
const SOUND_KEY = `${STORAGE_PREFIX}sound`;
const RESULT_KEY = `${STORAGE_PREFIX}result`;

const $ = (id) => document.getElementById(id);
const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
const track = (name, params) => window.miniapp?.track?.(name, params);

const state = {
  /** own: 내 결과, demo: 가상 데이터, share: 공유 링크 열람 */
  mode: "own",
  recap: null,
  /** printing(청크 출력 대기/진행) → tearing(절취 대기) → done */
  phase: "printing",
  printed: 0,
  busy: false,
  hidePrivate: true,
  /** 현재 화면에 반영된 공유 ID */
  shareId: null,
  /** 숨김 여부별로 이미 발급한 공유 ID */
  issued: new Map(),
  progress: 0,
};
/** 다시 출력/화면 전환 시 증가. 이전 출력의 비동기 단계가 새 화면을 건드리지 않게 한다. */
let run = 0;

// ---------------------------------------------------------------------------
// 공통
// ---------------------------------------------------------------------------

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function storageGet(storage, key) {
  try {
    return window[storage].getItem(key);
  } catch {
    return null;
  }
}

function storageSet(storage, key, value) {
  try {
    window[storage].setItem(key, value);
  } catch {
    // 저장소를 쓸 수 없어도 출력은 계속된다.
  }
}

function el(tag, className, ...children) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  node.append(...children);
  return node;
}

function showView(name) {
  for (const id of ["loading", "start", "error", "stage"]) $(id).hidden = id !== name;
}

function announce(message) {
  $("live").textContent = message;
}

let toastTimer = 0;
function toast(message) {
  $("toast").textContent = message;
  $("toast").classList.add("show");
  announce(message);
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => $("toast").classList.remove("show"), 2600);
}

// ---------------------------------------------------------------------------
// 효과음 토글
// ---------------------------------------------------------------------------

const savedSound = storageGet("localStorage", SOUND_KEY);
let soundOn = savedSound === null ? !reducedMotion.matches : savedSound === "on";

function renderSound() {
  $("sound").textContent = `SOUND: ${soundOn ? "ON" : "OFF"}`;
  $("sound").setAttribute("aria-pressed", String(soundOn));
}

$("sound").addEventListener("click", () => {
  soundOn = !soundOn;
  storageSet("localStorage", SOUND_KEY, soundOn ? "on" : "off");
  renderSound();
  if (soundOn) void unlockSound().then((ok) => ok && playTick());
});

for (const name of ["pointerup", "click", "keydown"]) {
  window.addEventListener(name, () => soundOn && void unlockSound(), { capture: true, passive: true });
}

// ---------------------------------------------------------------------------
// 영수증 DOM
// ---------------------------------------------------------------------------

function renderBarcode(value) {
  const { bars, modules } = barcodeBars(value);
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", `0 0 ${modules} 52`);
  svg.setAttribute("width", String(modules * 2));
  svg.setAttribute("preserveAspectRatio", "none");
  svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS(ns, "path");
  path.setAttribute("d", bars.map(({ x, w }) => `M${x} 0h${w}v52h-${w}z`).join(""));
  path.setAttribute("fill", "currentColor");
  svg.append(path);
  return el("div", "r-barcode", svg, value);
}

function renderRow(row) {
  switch (row.t) {
    case "title":
      return el("p", "r-title", row.text);
    case "center":
      return el("p", `r-center${row.bold ? " bold" : ""}`, row.text);
    case "rule":
      return el("div", `r-${row.kind}`);
    case "kv":
    case "repo":
      return el("p", `r-kv${row.sub ? " sub" : ""}`, el("span", "", row.k), el("span", "", row.v));
    case "head":
      return el("p", "r-head", el("span", "", row.l), el("span", "", row.r));
    case "total":
      return el("p", "r-total", el("span", "", row.label), el("strong", "", row.value));
    case "bar": {
      const bar = el("i", "");
      bar.style.setProperty("--pct", `${Math.min(100, row.pct)}%`);
      return el("p", "r-bar", el("span", "", row.label), bar, el("span", "", formatPct(row.pct)));
    }
    case "heat": {
      const heat = el("div", "r-heat");
      heat.setAttribute("role", "img");
      heat.setAttribute(
        "aria-label",
        `월별 기여: ${row.values.map((v, i) => `${i + 1}월 ${formatNumber(v)}`).join(", ")}`,
      );
      row.levels.forEach((level, month) => {
        const col = el("span", "");
        col.title = `${month + 1}월 ${formatNumber(row.values[month])}건`;
        for (let r = HEAT_ROWS; r >= 1; r -= 1) col.append(el("i", r <= level ? "on" : ""));
        col.append(String(month + 1));
        heat.append(col);
      });
      return heat;
    }
    case "text":
      return el("p", `r-text${row.bold ? " bold" : ""}`, row.text);
    case "stamp": {
      const stamp = el(
        "div",
        `stamp${Array.from(row.label).length > 9 ? " long" : ""}`,
        `GITHUB MART ${row.year}`,
        el("strong", "", row.label),
        "위 내역을 확인함",
      );
      return el("div", "r-stamp", stamp);
    }
    case "barcode":
      return renderBarcode(row.value);
    case "url":
      return el("p", "r-url", row.text);
    default:
      throw new Error(`unknown receipt row: ${row.t}`);
  }
}

const shareUrlFor = (id) => new URL(id ? `${APP_PATH}s/${id}` : APP_PATH, location.origin).href;
const shareUrl = () => shareUrlFor(state.shareId);

function currentModel() {
  return buildReceiptModel(state.recap, {
    hidePrivate: state.hidePrivate,
    shareId: state.shareId,
    shareUrl: shareUrl().replace(/^https?:\/\//, ""),
    sample: state.mode === "demo",
  });
}

function renderPaper(visibleChunks) {
  $("paper").replaceChildren(
    ...currentModel().map((rows, i) => {
      const chunk = el("section", "chunk", ...rows.map(renderRow));
      chunk.hidden = i >= visibleChunks;
      return chunk;
    }),
  );
}

// ---------------------------------------------------------------------------
// 출력 단계
// ---------------------------------------------------------------------------

function renderStage() {
  const { phase, printed, busy, mode } = state;
  const stage = $("stage");
  stage.className = `${phase}${mode === "share" ? " shared" : ""}`;

  $("model-name").textContent = `GH-POS ${state.recap.year}`;
  $("led").className = `led${busy ? " busy" : ""}`;
  $("printer-status").textContent = busy
    ? "PRINTING"
    : phase === "done"
      ? "COMPLETE"
      : phase === "tearing"
        ? "TEAR OFF"
        : "READY";
  const step = printed + (phase === "done" ? 1 : 0);
  Array.from($("cells").children).forEach((cell, i) => cell.classList.toggle("on", i < step));
  $("cells").setAttribute("aria-label", `진행 ${step}/${CHUNK_COUNT + 1}`);

  $("stub").hidden = printed === 0 && !busy;
  $("paper-shadow").hidden = printed === 0 && !busy;
  $("tear").hidden = phase !== "tearing";

  $("feed-panel").hidden = phase !== "printing";
  $("tear-panel").hidden = phase !== "tearing";
  $("done-panel").hidden = phase !== "done";
  $("feed").disabled = busy;
  $("feed").textContent = busy ? "출력 중…" : `FEED ▼ 다음 출력 (${Math.min(printed + 1, CHUNK_COUNT)}/${CHUNK_COUNT})`;

  $("hide-row").hidden = !(mode !== "share" && hasPrivateRepos(state.recap));
  $("hide-private").checked = state.hidePrivate;
  $("share").hidden = mode !== "own";
  $("cta").hidden = mode === "own";
  $("cta").textContent = mode === "demo" ? "내 영수증 뽑으러 가기" : "나도 내 개발자 영수증 뽑기";
  $("reconnect").hidden = mode !== "own";
  $("replay").textContent = mode === "share" ? "프린터로 출력 과정 보기" : "다시 출력";
  $("share-url").hidden = mode !== "own" || !state.shareId;
  $("share-url").value = shareUrl();
}

/** 새로 나온 종이 끝이 하단 조작부에 가리지 않게 따라간다. */
function followPaper() {
  const limit = window.innerHeight - $("dock").offsetHeight - 16;
  const overflow = $("paper").getBoundingClientRect().bottom - limit;
  if (overflow > 0) window.scrollBy(0, overflow);
}

/** 한 줄(8px)씩 끊어서 종이를 밀어낸다. */
function growPaper(from, to, token) {
  const paper = $("paper");
  if (reducedMotion.matches) return Promise.resolve();
  return new Promise((resolve) => {
    const line = 8;
    const msPerLine = 26;
    const startedAt = performance.now();
    let shown = 0;
    paper.style.height = `${from}px`;
    const frame = (now) => {
      if (token !== run) return resolve();
      const lines = Math.max(0, Math.floor((now - startedAt) / msPerLine));
      const height = Math.min(to, from + lines * line);
      if (lines > shown) {
        shown = lines;
        paper.style.height = `${height}px`;
        followPaper();
        if (soundOn) playTick();
      }
      if (height >= to) return resolve();
      requestAnimationFrame(frame);
    };
    requestAnimationFrame(frame);
  });
}

async function feed() {
  if (state.phase !== "printing" || state.busy || $("stage").hidden) return;
  const token = run;
  const index = state.printed;
  const paper = $("paper");
  const from = index === 0 ? 0 : paper.offsetHeight;
  state.busy = true;
  renderStage();

  const chunk = paper.children[index];
  chunk.hidden = false;
  const stamp = chunk.querySelector(".stamp");
  stamp?.classList.add("waiting");
  paper.style.height = "auto";
  await growPaper(from, paper.offsetHeight, token);
  if (token !== run) return;
  paper.style.height = "";
  followPaper();

  if (stamp) {
    if (!reducedMotion.matches) await wait(260);
    if (token !== run) return;
    stamp.classList.replace("waiting", "slam");
  }

  state.printed += 1;
  state.busy = false;
  if (state.printed === CHUNK_COUNT) {
    state.phase = "tearing";
    setProgress(0);
    renderStage();
    announce("출력이 끝났습니다. 절취선을 찢어 주세요.");
    void revealTearLine(token);
  } else {
    renderStage();
    announce(`${state.printed}/${CHUNK_COUNT} 출력 완료`);
  }
}

/** 도장을 볼 시간을 준 뒤 절취선이 있는 프린터 출구로 올라간다. 사용자가 직접 스크롤하면 그만둔다. */
async function revealTearLine(token) {
  let interrupted = false;
  const stop = () => {
    interrupted = true;
  };
  const events = ["wheel", "touchstart", "pointerdown", "keydown"];
  for (const name of events) window.addEventListener(name, stop, { passive: true, once: true });
  await wait(1700);
  for (const name of events) window.removeEventListener(name, stop);
  if (interrupted || token !== run || state.phase !== "tearing") return;
  scrollToTop();
}

function scrollToTop() {
  window.scrollTo({ top: 0, behavior: reducedMotion.matches ? "auto" : "smooth" });
}

/** 처음부터 출력한다. 첫 청크는 자동으로 나온다. */
function startPrinting() {
  run += 1;
  Object.assign(state, { phase: "printing", printed: 0, busy: false });
  $("paper").style.height = "";
  setProgress(0);
  renderPaper(0);
  renderStage();
  showView("stage");
  window.scrollTo(0, 0);
  void feed();
}

/** 이미 찢어진 완성 영수증을 바로 보여준다 (공유 링크). */
function showFinished() {
  run += 1;
  Object.assign(state, { phase: "done", printed: CHUNK_COUNT, busy: false });
  renderPaper(CHUNK_COUNT);
  renderStage();
  showView("stage");
}

// ---------------------------------------------------------------------------
// 절취선
// ---------------------------------------------------------------------------

function tearTravel() {
  return $("tear").clientWidth - $("scissors").offsetWidth;
}

function setProgress(progress) {
  state.progress = progress;
  const pct = Math.round(progress * 100);
  $("tear").style.setProperty("--cut", `${progress * Math.max(0, tearTravel())}px`);
  $("tear-pct").textContent = `${pct}%`;
  $("scissors").setAttribute("aria-valuenow", String(pct));
  // 왼쪽부터 떨어지므로 오른쪽 위를 축으로 왼쪽이 처진다.
  $("paper-shadow").style.transform = progress > 0 ? `rotate(${(-1.8 * progress).toFixed(3)}deg)` : "";
}

let drag = null;

$("scissors").addEventListener("pointerdown", (event) => {
  if (state.phase !== "tearing" || drag || event.button !== 0) return;
  drag = { id: event.pointerId, x: event.clientX, from: state.progress };
  $("scissors").setPointerCapture(event.pointerId);
});

$("scissors").addEventListener("pointermove", (event) => {
  if (!drag || drag.id !== event.pointerId || state.phase !== "tearing") return;
  const before = state.progress;
  setProgress(tearProgress(drag.from, event.clientX - drag.x, tearTravel()));
  if (soundOn && Math.floor(before * 14) < Math.floor(state.progress * 14)) playTick();
  if (isTorn(state.progress)) tearOff("drag");
});

for (const name of ["pointerup", "pointercancel", "lostpointercapture"]) {
  $("scissors").addEventListener(name, (event) => {
    if (drag?.id === event.pointerId) drag = null;
  });
}

$("scissors").addEventListener("keydown", (event) => {
  if (state.phase !== "tearing") return;
  const step = { ArrowRight: 0.1, ArrowUp: 0.1, ArrowLeft: -0.1, ArrowDown: -0.1, End: 1, Home: -1 }[event.key];
  if (step === undefined) return;
  event.preventDefault();
  setProgress(tearProgress(state.progress, step, 1));
  if (isTorn(state.progress)) tearOff("key");
});

$("tear-btn").addEventListener("click", () => tearOff("button"));

function tearOff(method) {
  if (state.phase !== "tearing") return;
  drag = null;
  const shadow = $("paper-shadow");
  const angle = -1.8 * state.progress;
  const beforeTop = shadow.offsetTop;
  setProgress(0);
  state.phase = "done";
  if (soundOn) void playTear();
  renderStage();
  window.scrollTo(0, 0);
  announce("영수증을 찢었습니다. 이제 저장하거나 공유할 수 있습니다.");
  // 사라진 버튼에 있던 포커스를 다음 행동으로 옮긴다.
  $("save-png").focus({ preventScroll: true });
  track("receipt_torn", { method, mode: state.mode });

  if (reducedMotion.matches) return;
  const drop = beforeTop - shadow.offsetTop;
  shadow.animate(
    [
      { transform: `translateY(${drop}px) rotate(${angle}deg) scale(1.03)`, easing: "cubic-bezier(0.55, 0, 0.9, 0.5)" },
      { transform: "translateY(14px) rotate(1.4deg) scale(1)", offset: 0.55, easing: "ease-out" },
      { transform: "translateY(-5px) rotate(-1.1deg)", offset: 0.76, easing: "ease-in" },
      { transform: "translateY(0) rotate(-0.5deg)" },
    ],
    { duration: 620 },
  );
}

// ---------------------------------------------------------------------------
// 저장 / 공유
// ---------------------------------------------------------------------------

$("save-png").addEventListener("click", async () => {
  const button = $("save-png");
  if (button.disabled) return;
  button.disabled = true;
  try {
    const blob = await renderReceiptPng(currentModel());
    const url = URL.createObjectURL(blob);
    const link = el("a", "");
    link.href = url;
    link.download = pngFileName(state.recap);
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
    toast("PNG 이미지를 저장했습니다");
    track("receipt_png_saved", { mode: state.mode });
  } catch {
    toast("이미지를 만들지 못했습니다. 다시 시도해 주세요");
  } finally {
    button.disabled = false;
  }
});

/**
 * 클릭 핸들러 안에서 바로 불러야 한다. Safari는 네트워크 응답을 기다린 뒤의 복사를 막으므로,
 * 아직 발급 중인 주소를 Promise째로 클립보드에 예약한다. 실패하면 false.
 */
async function reserveCopy(textPromise) {
  try {
    const blob = textPromise.then((text) => new Blob([text], { type: "text/plain" }));
    blob.catch(() => {});
    await navigator.clipboard.write([new ClipboardItem({ "text/plain": blob })]);
    return true;
  } catch {
    return false;
  }
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const field = $("share-url");
    field.focus({ preventScroll: true });
    field.select();
    try {
      return document.execCommand("copy");
    } catch {
      return false;
    }
  }
}

async function createShare(recap, hidePrivateRepoNames) {
  const res = await fetch(`${API}/shares`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ snapshot: recap, hidePrivateRepoNames }),
  });
  if (res.status === 429) throw new Error("공유 링크를 너무 많이 만들었습니다. 10분쯤 뒤에 다시 시도해 주세요");
  if (res.status === 400) throw new Error("이 영수증은 공유 링크로 만들 수 없습니다. PNG로 저장해 주세요");
  if (!res.ok) throw new Error("공유 링크를 만들지 못했습니다. 다시 시도해 주세요");
  return (await res.json()).id;
}

$("share").addEventListener("click", async () => {
  const button = $("share");
  if (button.disabled) return;
  const hide = state.hidePrivate;
  button.disabled = true;
  $("hide-private").disabled = true;
  $("replay").disabled = true;
  try {
    const isNew = !state.issued.has(hide);
    const pending = isNew ? createShare(state.recap, hide) : Promise.resolve(state.issued.get(hide));
    const reserved = reserveCopy(pending.then(shareUrlFor));
    const id = await pending;
    if (isNew) track("receipt_share_created", { hide_private: hide });
    state.issued.set(hide, id);
    state.shareId = id;
    renderPaper(CHUNK_COUNT);
    renderStage();
    const copied = (await reserved) || (await copyText(shareUrl()));
    toast(copied ? "공유 링크를 복사했습니다" : "링크가 발급되었습니다. 아래 주소를 복사해 주세요");
  } catch (err) {
    toast(err instanceof TypeError ? "서버에 연결하지 못했습니다. 다시 시도해 주세요" : err.message);
  } finally {
    button.disabled = false;
    $("hide-private").disabled = false;
    $("replay").disabled = false;
  }
});

$("share-url").addEventListener("focus", () => $("share-url").select());

$("hide-private").addEventListener("change", () => {
  state.hidePrivate = $("hide-private").checked;
  // 이전 설정으로 발급한 주소가 새 화면에 남지 않게 한다.
  state.shareId = state.issued.get(state.hidePrivate) ?? null;
  renderPaper(CHUNK_COUNT);
  renderStage();
});

$("replay").addEventListener("click", startPrinting);
$("feed").addEventListener("click", feed);

document.addEventListener("keydown", (event) => {
  if (event.key !== "Enter" && event.key !== " ") return;
  if ($("stage").hidden || state.phase !== "printing") return;
  if (event.ctrlKey || event.metaKey || event.altKey) return;
  // 버튼·링크에 포커스가 있으면 브라우저 기본 동작(클릭)에 맡긴다.
  if (event.target instanceof Element && event.target.closest("a, button, input, select")) return;
  event.preventDefault();
  if (!event.repeat) void feed();
});

window.addEventListener("resize", () => {
  if (state.phase === "tearing") setProgress(state.progress);
});

// ---------------------------------------------------------------------------
// 화면 진입
// ---------------------------------------------------------------------------

function load(mode, recap, shareId = null) {
  Object.assign(state, { mode, recap, shareId, hidePrivate: mode !== "share", issued: new Map() });
}

function showError(code) {
  const info = describeError(code);
  $("error-title").textContent = info.title;
  $("error-code").textContent = info.code;
  $("error-message").textContent = info.message;
  // 통신 오류는 같은 주소를 다시 연다. 공유 링크나 아직 유효한 결과를 잃지 않게 한다.
  $("error-retry").href = code === "network" ? location.href : APP_PATH;
  $("error-retry").textContent = info.notFound ? "나도 내 개발자 영수증 뽑기" : "다시 시도";
  showView("error");
  $("error-title").focus({ preventScroll: true });
}

function startDemo(year) {
  track("receipt_start", { mode: "demo" });
  load("demo", sampleRecap(year));
  startPrinting();
}

function kstYearNow() {
  return new Date(Date.now() + 9 * 3600 * 1000).getUTCFullYear();
}

async function fetchConfig() {
  try {
    const res = await fetch(`${API}/config`);
    if (!res.ok) throw new Error("config");
    return await res.json();
  } catch {
    // 설정 조회 실패는 연결을 막지 않는다. 서버가 /oauth/start에서 다시 판단한다.
    return { configured: true, year: kstYearNow() };
  }
}

async function showStart() {
  const config = await fetchConfig();
  $("year").replaceChildren(...yearOptions(config.year).map((y) => new Option(`${y}년`, String(y))));
  $("connect-btn").disabled = !config.configured;
  $("unconfigured").hidden = config.configured;
  renderScopeNote();
  showView("start");
}

function renderScopeNote() {
  $("scope-note").textContent = $("private").checked
    ? "repo 권한을 요청합니다. GitHub에는 읽기 전용 권한이 없어 쓰기까지 표시되지만 조회에만 씁니다."
    : "선택하지 않으면 공개 프로필 권한(read:user)만 요청합니다.";
}

$("private").addEventListener("change", renderScopeNote);
$("connect").addEventListener("submit", (event) => {
  event.preventDefault();
  track("receipt_start", { mode: "github" });
  location.assign(buildOauthStartUrl($("year").value, $("private").checked));
});
$("demo-btn").addEventListener("click", () => startDemo(Number($("year").value)));
$("error-demo").addEventListener("click", () => startDemo(kstYearNow()));

/** 결과는 서버에서 한 번만 꺼낼 수 있으므로, 새로고침해도 다시 볼 수 있게 이 탭에만 보관한다. */
async function loadResult(ticketId) {
  try {
    const saved = JSON.parse(storageGet("sessionStorage", RESULT_KEY) ?? "null");
    if (saved?.ticketId === ticketId) return { recap: saved.recap };
  } catch {
    // 손상된 값은 무시하고 서버에서 받는다.
  }
  const result = await fetchRecap(`${API}/result/${encodeURIComponent(ticketId)}`, "result_expired");
  if (result.recap) storageSet("sessionStorage", RESULT_KEY, JSON.stringify({ ticketId, recap: result.recap }));
  return result;
}

async function fetchRecap(url, notFoundCode) {
  try {
    const res = await fetch(url);
    if (res.status === 404) return { error: notFoundCode };
    if (!res.ok) return { error: "network" };
    return { recap: await res.json() };
  } catch {
    return { error: "network" };
  }
}

async function main() {
  renderSound();
  const route = parseRoute(location.pathname, location.search);
  if (route.view === "start") return showStart();
  if (route.view === "error") return showError(route.code);
  if (route.view === "share") {
    const { recap, error } = await fetchRecap(`${API}/shares/${route.id}`, "share_not_found");
    if (error) return showError(error);
    load("share", recap, route.id);
    return showFinished();
  }
  const { recap, error } = await loadResult(route.ticketId);
  if (error) return showError(error);
  load("own", recap);
  startPrinting();
}

void main();
