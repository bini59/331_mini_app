import { CELLS, CORNER, TYPES, apply, cellOf, chooseAction, createGame, groupOf, legalActions } from "./rules.js";
import { host, join, newSecret } from "./net.js";

const $ = (id) => document.getElementById(id);
const SVG = "http://www.w3.org/2000/svg";
const svg = (tag, attrs = {}, text) => {
  const el = document.createElementNS(SVG, tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  if (text !== undefined) el.textContent = text;
  return el;
};

// 말 그림. 원점 중심, 약 8x8 크기.
const BASE = "M-3 3.6H3V2.5H-3Z";
const ART = {
  pawn: `${BASE}M-2 2.5C-1 1.4-.9.4-.9-.4H.9C.9.4 1 1.4 2 2.5ZM0-3.2A1.5 1.5 0 1 1 0-.2 1.5 1.5 0 1 1 0-3.2Z`,
  rook: `${BASE}M-2.2 2.5L-1.7-1.3H1.7L2.2 2.5ZM-2.5-1.3V-3.7H-1.4V-2.8H-.6V-3.7H.6V-2.8H1.4V-3.7H2.5V-1.3Z`,
  knight: `${BASE}M-2.1 2.5C-2 .9-.4.3-.3-.8-1.1-.6-1.6.2-2.4.2-3 .1-3.1-.6-2.8-1.1L-1.5-2.9-1.3-4-.4-3.3C1.8-3.2 2.7-.8 2.2 2.5Z`,
  king: `${BASE}M-1.9 2.5L-2.8-.6C-2.4-2-.7-1.9 0-.9.7-1.9 2.4-2 2.8-.6L1.9 2.5ZM-.4-1.5V-2.6H-1.2V-3.4H-.4V-4.2H.4V-3.4H1.2V-2.6H.4V-1.5Z`,
};

let state = null;
let mode = null;
let me = 0; // 온라인에서 내 편. ai와 local은 0.
let link = null;
let timer = 0;

const myTurn = () => state.phase !== "over" && (mode === "local" || state.turn === me);
const nameOf = (side) => {
  if (mode === "local") return side === 0 ? "흰 말" : "검은 말";
  if (side === me) return "나";
  return mode === "ai" ? "컴퓨터" : "상대";
};

const center = (cell) => [CELLS[cell][1] * 10 + 5, CELLS[cell][0] * 10 + 5];
/** 숨은 나이트가 있을 옆칸의 중심. */
function nook(cell) {
  const [x, y] = center(cell);
  if (cell <= CORNER) return [x - 9, y];
  if (cell < 14) return [x, y - 9];
  if (cell < 22) return [x + 9, y];
  return [x, y + 10];
}

const board = $("board");
const marks = svg("g");
const pieceLayer = svg("g");
const pieceEls = new Map();

function drawBoard() {
  for (let r = 0; r < 8; r++) {
    for (let c = 0; c < 8; c++) {
      const cell = CELLS.findIndex(([y, x]) => y === r && x === c);
      const kind = cell < 0 ? "" : cell < 22 ? "outer" : "diag";
      board.append(svg("rect", { x: c * 10, y: r * 10, width: 10, height: 10, class: `cell ${kind} ${cell === CORNER ? "corner" : ""}` }));
    }
  }
  board.append(svg("text", { x: 5, y: 85, class: "hint" }, "출발 ↑"), svg("text", { x: 75, y: 85, class: "hint" }, "↓ 나감"));
  board.append(marks, pieceLayer);
}

function drawPieces(actions) {
  const seen = new Set();
  for (const p of state.pieces) {
    if (p.at !== "board") continue;
    const group = groupOf(state, p);
    if (group[0] !== p) continue;
    seen.add(p.id);
    let el = pieceEls.get(p.id);
    if (!el) {
      el = svg("g");
      el.append(svg("circle", { r: 4.7, class: "halo" }), svg("path", { d: ART[p.type] }), svg("g", { class: "stack" }));
      el.addEventListener("click", () => clickPiece(p.id));
      pieceEls.set(p.id, el);
      pieceLayer.append(el);
    }
    const [x, y] = p.hidden ? nook(cellOf(p)) : center(cellOf(p));
    el.style.transform = `translate(${x}px, ${y}px)`;
    const can = actions.some((a) => a.id === p.id);
    el.setAttribute("class", `piece side-${p.owner} ${can ? "can" : ""}`);
    const stack = el.lastChild;
    stack.replaceChildren();
    if (group.length > 1) {
      stack.append(svg("circle", { cx: 3.3, cy: -3.1, r: 2.1, class: "badge" }), svg("text", { x: 3.3, y: -1.9, class: "count" }, group.length));
    }
    const title = svg("title", {}, group.map((g) => TYPES[g.type]).join(", ") + (p.hidden ? " (숨음)" : ""));
    stack.append(title);
  }
  for (const [id, el] of pieceEls) {
    if (!seen.has(id)) {
      el.remove();
      pieceEls.delete(id);
    }
  }
}

function drawTray(side, slot) {
  const tray = $(`tray-${slot}`);
  const mine = state.pieces.filter((p) => p.owner === side);
  const who = document.createElement("span");
  who.className = "who";
  who.textContent = nameOf(side);
  const pieces = document.createElement("span");
  pieces.className = "pieces";
  for (const p of mine.filter((q) => q.at === "wait")) {
    const icon = svg("svg", { viewBox: "-5 -5 10 10", class: `side-${side}`, role: "img", "aria-label": `${TYPES[p.type]} 대기` });
    icon.append(svg("path", { d: ART[p.type], "stroke-width": ".5" }));
    pieces.append(icon);
  }
  const out = document.createElement("span");
  out.className = "out";
  out.textContent = `나간 말 ${mine.filter((p) => p.at === "done").length}/5`;
  tray.replaceChildren(who, pieces, out);
  tray.classList.toggle("on", state.phase !== "over" && state.turn === side);
}

function mark(action) {
  marks.replaceChildren();
  if (typeof action?.to !== "number") return;
  const [x, y] = center(action.to);
  marks.append(svg("rect", { x: x - 4.3, y: y - 4.3, width: 8.6, height: 8.6, rx: 1, class: "mark" }));
}

function labelOf(a) {
  if (a.kind === "roll") return "주사위 굴리기";
  if (a.kind === "hide") return "굴리지 않고 나이트 숨기기";
  const p = state.pieces.find((q) => q.id === a.id);
  const name = TYPES[p.type];
  if (a.kind === "bring") return `${name} 데리고 나가기 (${p.at === "wait" ? "출발 전" : "판 위"})`;
  if (a.to === "done") return `${name} 내보내기`;
  if (a.to === "wait") return `${name} 출발 전으로 후퇴`;
  const way = p.at === "wait" ? "새로 출발, " : "";
  const branch = p.at === "board" && p.i === CORNER && a.steps > 0 ? (a.route === "diag" ? "지름길로 " : "바깥길로 ") : "";
  const here = state.pieces.filter((q) => cellOf(q) === a.to && !q.hidden);
  const effect = here.some((q) => q.owner !== p.owner) ? " (잡기)" : here.length ? " (업기)" : "";
  return `${name} ${way}${branch}${Math.abs(a.steps)}칸 ${a.steps > 0 ? "앞으로" : "뒤로"}${effect}`;
}

function clickPiece(id) {
  if (!myTurn()) return;
  const options = legalActions(state).filter((a) => a.id === id);
  if (options.length === 1) act(options[0]);
  else if (options.length > 1) $("turn").textContent = "지름길과 바깥길 중 하나를 골라 주세요.";
}

function statusText() {
  if (state.phase === "over") {
    if (mode === "local") return `${nameOf(state.winner)} 승리!`;
    return state.winner === me ? "이겼습니다!" : "졌습니다.";
  }
  const who = mode === "local" ? `${nameOf(state.turn)} 차례` : state.turn === me ? "내 차례" : `${nameOf(state.turn)} 차례`;
  if (!myTurn()) return who;
  if (state.phase === "move") return `${who}. 움직일 말을 고르세요.`;
  if (state.phase === "bring") return `${who}. 킹이 데리고 나갈 말을 고르세요.`;
  return who;
}

function render() {
  const actions = myTurn() ? legalActions(state) : [];
  mark(null);
  drawPieces(actions);
  drawTray(me, 0);
  drawTray(1 - me, 1);
  $("turn").textContent = statusText();
  const roll = state.lastRoll;
  $("die-value").textContent = roll === undefined ? "?" : roll > 0 ? `+${roll}` : String(roll);

  const box = $("actions");
  box.replaceChildren();
  for (const a of actions) {
    const b = document.createElement("button");
    b.type = "button";
    b.textContent = labelOf(a);
    if (a.kind === "roll") b.className = "primary";
    b.addEventListener("click", () => act(a));
    b.addEventListener("pointerenter", () => mark(a));
    b.addEventListener("focus", () => mark(a));
    b.addEventListener("pointerleave", () => mark(null));
    box.append(b);
  }
  if (state.phase === "over" && mode !== "guest") {
    const again = document.createElement("button");
    again.type = "button";
    again.className = "primary";
    again.textContent = "한 판 더";
    again.addEventListener("click", () => update(createGame(1 - state.winner)));
    box.append(again);
  }

  $("log").replaceChildren(
    ...[...state.log].reverse().map((entry) => {
      const li = document.createElement("li");
      li.textContent = `${nameOf(entry.owner)}: ${entry.text}`;
      return li;
    }),
  );
}

const fairRandom = () => crypto.getRandomValues(new Uint32Array(1))[0] / 2 ** 32;

function spinDie() {
  const die = $("die");
  die.classList.remove("spin");
  die.getBoundingClientRect();
  die.classList.add("spin");
}

/** 새 상태를 화면과 상대에게 반영한다. */
function update(next, rolled = false) {
  state = next;
  if (rolled) spinDie();
  render();
  if (mode === "host") link.send({ t: "state", state, rolled });
  if (state.phase === "over") window.miniapp?.track("game_finish", { mode });
  clearTimeout(timer);
  if (mode === "ai" && state.phase !== "over" && state.turn === 1) {
    timer = setTimeout(() => commit(chooseAction(state)), 900);
  }
}

function commit(action) {
  update(apply(state, action, fairRandom), action.kind === "roll");
}

function act(action) {
  if (!myTurn()) return;
  if (mode === "guest") {
    $("actions").replaceChildren();
    link.send({ t: "act", action: { kind: action.kind, id: action.id, route: action.route } });
  } else {
    commit(action);
  }
}

function showGame() {
  $("menu").hidden = true;
  $("game").hidden = false;
}

function start(nextMode) {
  mode = nextMode;
  me = mode === "guest" ? 1 : 0;
  showGame();
  window.miniapp?.track("game_start", { mode });
  if (mode !== "guest") update(createGame(fairRandom() < 0.5 ? 0 : 1));
}

function toMenu(note = "") {
  clearTimeout(timer);
  link?.close();
  link = null;
  state = null;
  mode = null;
  $("game").hidden = true;
  $("menu").hidden = false;
  $("invite").hidden = true;
  $("cancel").hidden = true;
  document.querySelector(".modes").hidden = false;
  $("menu-note").textContent = note;
  if (location.hash) history.replaceState(null, "", location.pathname + location.search);
}

function waiting(note) {
  document.querySelector(".modes").hidden = true;
  $("cancel").hidden = false;
  $("menu-note").textContent = note;
}

const onClose = () => toMenu("상대와 연결이 끊겼습니다. 다시 초대해 주세요.");

async function hostGame() {
  waiting("방을 만드는 중입니다.");
  const secret = newSecret();
  const mine = host(secret, {
    onOpen: () => start("host"),
    onClose,
    onMessage(msg) {
      if (msg?.t !== "act" || !state || state.turn !== 1 || !msg.action) return;
      let next;
      try {
        next = apply(state, msg.action, fairRandom);
      } catch {
        return;
      }
      update(next, msg.action.kind === "roll");
    },
  });
  link = mine;
  try {
    await mine.ready;
    if (link !== mine || mode) return;
    $("invite-url").value = `${location.origin}${location.pathname}#join=${secret}`;
    $("invite").hidden = false;
    $("menu-note").textContent = "상대를 기다리는 중입니다.";
  } catch {
    if (link === mine) toMenu("방을 만들지 못했습니다. 잠시 뒤 다시 시도해 주세요.");
  }
}

async function joinGame(secret) {
  waiting("상대와 연결하는 중입니다.");
  const mine = join(secret, {
    onOpen: () => start("guest"),
    onClose,
    onMessage(msg) {
      if (msg?.t !== "state" || !Array.isArray(msg.state?.pieces)) return;
      state = msg.state;
      if (msg.rolled) spinDie();
      render();
    },
  });
  link = mine;
  try {
    await mine.ready;
  } catch (err) {
    if (link === mine) toMenu(err.message);
  }
}

drawBoard();
for (const b of document.querySelectorAll("[data-mode]")) {
  b.addEventListener("click", () => (b.dataset.mode === "host" ? hostGame() : start(b.dataset.mode)));
}
$("cancel").addEventListener("click", () => toMenu());
$("quit").addEventListener("click", () => toMenu());
$("open-rules").addEventListener("click", () => $("rules").showModal());
$("copy").addEventListener("click", async () => {
  $("invite-url").select();
  try {
    await navigator.clipboard.writeText($("invite-url").value);
    $("copy").textContent = "복사됨";
  } catch {
    $("menu-note").textContent = "자동 복사가 막혀 있습니다. 선택된 링크를 직접 복사해 주세요.";
  }
});

function joinFromHash() {
  const invited = location.hash.match(/^#join=([\w-]+)$/);
  if (invited && !mode && !link) joinGame(invited[1]);
}
addEventListener("hashchange", joinFromHash); // 이미 열린 탭에 초대 링크를 붙여 넣은 경우
joinFromHash();
