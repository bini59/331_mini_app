// 체스윷놀이 규칙 엔진. DOM과 무관한 순수 함수만 둔다.

/** 정이십면체 20면. -3~3을 배분하고, 말이 나아가도록 양수를 많이 둔다. */
export const DICE_FACES = [-3, -2, -1, 0, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3];

export const TYPES = { king: "킹", pawn: "폰", knight: "나이트", rook: "룩" };
const LINEUP = ["king", "pawn", "pawn", "knight", "rook"];

/** 칸 번호 -> [행, 열]. 0~21은 ㄷ자 바깥길, 22~27은 대각선 지름길. */
export const CELLS = [
  ...Array.from({ length: 8 }, (_, k) => [7 - k, 0]),
  ...Array.from({ length: 6 }, (_, k) => [0, k + 1]),
  ...Array.from({ length: 8 }, (_, k) => [k, 7]),
  ...Array.from({ length: 6 }, (_, k) => [k + 1, k + 1]),
];
export const CORNER = 7;
export const ROUTES = {
  outer: Array.from({ length: 22 }, (_, k) => k),
  diag: [0, 1, 2, 3, 4, 5, 6, 7, 22, 23, 24, 25, 26, 27, 21],
};

export const cellOf = (p) => (p.at === "board" ? ROUTES[p.route][p.i] : null);

export function createGame(first = 0) {
  const pieces = [0, 1].flatMap((owner) =>
    LINEUP.map((type, k) => ({
      id: `${owner}-${k}`, owner, type, at: "wait", route: "outer", i: -1, ord: 0, hidden: false,
    })),
  );
  return { turn: first, phase: "roll", roll: null, skip: [0, 0], pieces, winner: null, log: [], seq: 0 };
}

/** 함께 움직이는 말 묶음. 첫 원소가 맨 앞 말이며 묶음의 능력을 정한다. */
export function groupOf(state, piece) {
  if (piece.at !== "board") return [piece];
  const cell = cellOf(piece);
  return state.pieces
    .filter((p) => p.owner === piece.owner && cellOf(p) === cell && p.hidden === piece.hidden)
    .sort((a, b) => a.ord - b.ord);
}

function leaders(state, owner) {
  let pawnWaiting = false;
  return state.pieces.filter((p) => {
    if (p.owner !== owner || p.at === "done") return false;
    if (p.at === "wait" && p.type === "pawn") {
      if (pawnWaiting) return false;
      pawnWaiting = true;
    }
    return groupOf(state, p)[0] === p;
  });
}

/** 현재 차례에 가능한 행동 목록. */
export function legalActions(state) {
  if (state.phase === "roll") {
    const hides = leaders(state, state.turn)
      .filter((p) => p.type === "knight" && p.at === "board" && !p.hidden)
      .map((p) => ({ kind: "hide", id: p.id }));
    return [{ kind: "roll" }, ...hides];
  }
  if (state.phase === "bring") {
    return state.pieces
      .filter((p) => p.owner === state.turn && p.at !== "done")
      .map((p) => ({ kind: "bring", id: p.id }));
  }
  if (state.phase !== "move") return [];
  const out = [];
  for (const p of leaders(state, state.turn)) {
    const steps = state.roll + (p.type === "rook" ? 1 : 0);
    if (steps === 0 || (p.at === "wait" && steps < 0)) continue;
    const routes = p.at === "board" && p.i === CORNER && steps > 0 ? ["diag", "outer"] : [p.route];
    for (const route of routes) {
      const i = p.i + steps;
      const to = i < 0 ? "wait" : i >= ROUTES[route].length ? "done" : ROUTES[route][i];
      out.push({ kind: "move", id: p.id, route, steps, to });
    }
  }
  return out;
}

function say(state, text, owner = state.turn) {
  state.seq += 1;
  state.log = [...state.log.slice(-29), { n: state.seq, owner, text }];
}

function endTurn(state) {
  state.roll = null;
  if (state.pieces.every((p) => p.owner !== state.turn || p.at === "done")) {
    state.phase = "over";
    state.winner = state.turn;
    say(state, "말을 모두 내보냈습니다. 승리!");
    return;
  }
  state.phase = "roll";
  const next = 1 - state.turn;
  if (state.skip[next] > 0) {
    state.skip[next] -= 1;
    say(state, "킹을 잃어 한 턴 쉽니다.", next);
  } else {
    state.turn = next;
  }
}

function reset(p, at) {
  Object.assign(p, { at, route: "outer", i: -1, ord: 0, hidden: false });
}

const same = (a, b) => a.kind === b.kind && a.id === b.id && (a.kind !== "move" || a.route === b.route);

/** 행동을 적용한 새 상태를 돌려준다. 규칙에 없는 행동이면 예외. */
export function apply(prev, action, random = Math.random) {
  const legal = legalActions(prev).find((a) => same(a, action));
  if (!legal) throw new Error("illegal action");
  const s = structuredClone(prev);
  const piece = s.pieces.find((p) => p.id === legal.id);

  if (legal.kind === "roll") {
    s.roll = DICE_FACES[Math.floor(random() * DICE_FACES.length)];
    s.phase = "move";
    if (legalActions(s).length === 0) {
      say(s, `주사위 ${s.roll}. 움직일 말이 없어 넘어갑니다.`);
      const rolled = s.roll;
      endTurn(s);
      s.lastRoll = rolled;
    } else {
      s.lastRoll = s.roll;
    }
    return s;
  }

  if (legal.kind === "hide") {
    for (const p of groupOf(s, piece)) p.hidden = true;
    say(s, "나이트가 옆칸에 숨었습니다.");
    endTurn(s);
    return s;
  }

  if (legal.kind === "bring") {
    reset(piece, "done");
    say(s, `킹이 ${TYPES[piece.type]}을 데리고 나갔습니다.`.replace("나이트을", "나이트를"));
    endTurn(s);
    return s;
  }

  const group = groupOf(s, piece);
  const label = TYPES[piece.type] + (group.length > 1 ? ` 외 ${group.length - 1}개` : "");
  if (legal.to === "wait" || legal.to === "done") {
    for (const p of group) reset(p, legal.to);
    say(s, legal.to === "done" ? `${label} 나갔습니다.` : `${label} 출발 전으로 돌아갔습니다.`);
    const left = s.pieces.some((p) => p.owner === s.turn && p.at !== "done");
    if (legal.to === "done" && piece.type === "king" && left) {
      s.phase = "bring";
      s.roll = null;
      return s;
    }
    endTurn(s);
    return s;
  }

  const here = s.pieces.filter((p) => cellOf(p) === legal.to && !p.hidden && !group.includes(p));
  const enemies = here.filter((p) => p.owner !== s.turn).sort((a, b) => a.ord - b.ord);
  const friends = here.filter((p) => p.owner === s.turn).sort((a, b) => a.ord - b.ord);
  // 모서리 이전 칸은 두 길이 같으므로 바깥길로 통일한다.
  const index = piece.i + legal.steps;
  const spot = friends[0]
    ? { route: friends[0].route, i: friends[0].i }
    : { route: index <= CORNER ? "outer" : legal.route, i: index };
  // 킹이 묶음 중간의 말을 데려가면 ord가 비므로, 개수가 아니라 마지막 ord 뒤에 잇는다.
  const ord = friends.length ? friends.at(-1).ord + 1 : 0;
  group.forEach((p, k) => Object.assign(p, { at: "board", hidden: false, ord: ord + k, ...spot }));
  say(s, `${label} ${Math.abs(legal.steps)}칸 ${legal.steps > 0 ? "전진" : "후퇴"}.`);
  if (friends.length) say(s, `${TYPES[friends[0].type]} 뒤에 업었습니다.`);
  if (enemies.length) {
    const kingDied = enemies[0].type === "king";
    for (const p of enemies) reset(p, "wait");
    say(s, `상대 말 ${enemies.length}개를 잡았습니다.`);
    if (kingDied) s.skip[1 - s.turn] += 1;
  }
  endTurn(s);
  return s;
}

const remaining = (p) =>
  p.at === "done" ? 0 : p.at === "wait" ? 23 : ROUTES[p.route].length - p.i - (p.route === "outer" && p.i === CORNER ? 7 : 0);

/** 상대가 다음 주사위 한 번으로 이 칸을 잡을 확률. */
function danger(state, owner, cell) {
  const foe = { ...state, turn: 1 - owner, phase: "move" };
  const hit = DICE_FACES.filter((roll) => legalActions({ ...foe, roll }).some((a) => a.to === cell));
  return hit.length / DICE_FACES.length;
}

function evaluate(state, me) {
  let score = 0;
  for (const p of state.pieces) score += (p.owner === me ? -1 : 1) * remaining(p);
  for (const p of state.pieces) {
    if (p.owner !== me || p.at !== "board" || p.hidden) continue;
    score -= danger(state, me, cellOf(p)) * (23 - remaining(p) + (groupOf(state, p)[0].type === "king" ? 6 : 0));
  }
  return score + 6 * (state.skip[1 - me] - state.skip[me]);
}

/** 컴퓨터의 선택: 한 수 앞만 보고 평가가 가장 높은 행동을 고른다. */
export function chooseAction(state) {
  const me = state.turn;
  const actions = legalActions(state);
  if (state.phase === "roll") {
    const hide = actions.find((a) => a.kind === "hide");
    if (hide) {
      const group = groupOf(state, state.pieces.find((p) => p.id === hide.id));
      const loss = group.reduce((sum, p) => sum + 23 - remaining(p), 0);
      if (danger(state, me, cellOf(group[0])) * loss > 4) return hide;
    }
    return { kind: "roll" };
  }
  return actions
    .map((a) => ({ a, v: evaluate(apply(state, a), me) }))
    .reduce((x, y) => (y.v > x.v ? y : x)).a;
}
