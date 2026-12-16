import assert from "node:assert/strict";
import path from "node:path";
import { describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import { loadApps } from "./apps.js";

const appsDir = path.resolve("apps");
const rules: any = await import(pathToFileURL(path.join(appsDir, "chess-yut/rules.js")).href);
const { DICE_FACES, ROUTES, apply, cellOf, chooseAction, createGame, legalActions } = rules;

// 말 순서: 0 킹, 1·2 폰, 3 나이트, 4 룩
function setup(places: Record<string, Record<string, unknown>>, extra: Record<string, unknown> = {}) {
  const s = createGame(0);
  for (const [id, place] of Object.entries(places)) {
    Object.assign(s.pieces.find((p: { id: string }) => p.id === id), { at: "board", ...place });
  }
  return Object.assign(s, extra);
}
const get = (s: any, id: string) => s.pieces.find((p: { id: string }) => p.id === id);
const move = (s: any, id: string, route = "outer") => apply(s, { kind: "move", id, route });

describe("chess-yut", () => {
  it("is registered", () => {
    assert.ok([...loadApps(appsDir).values()].some((a) => a.manifest.name === "chess-yut"));
  });

  it("has a 20-face die from -3 to 3 and routes sharing start and end", () => {
    assert.equal(DICE_FACES.length, 20);
    assert.deepEqual([...new Set(DICE_FACES)], [-3, -2, -1, 0, 1, 2, 3]);
    assert.equal(ROUTES.outer.at(-1), ROUTES.diag.at(-1));
  });

  it("adds 1 for the rook only", () => {
    const s = setup({}, { phase: "move", roll: 2 });
    assert.equal(cellOf(get(move(s, "0-4"), "0-4")), 2);
    assert.equal(cellOf(get(move(s, "0-1"), "0-1")), 1);
  });

  it("offers the shortcut only when stopped on the corner", () => {
    const at = (i: number) =>
      legalActions(setup({ "0-1": { i } }, { phase: "move", roll: 1 })).filter((a: any) => a.id === "0-1");
    assert.equal(at(7).length, 2);
    assert.equal(at(6).length, 1);
    const s = setup({ "0-1": { i: 7 } }, { phase: "move", roll: 1 });
    assert.equal(cellOf(get(move(s, "0-1", "diag"), "0-1")), 22);
  });

  it("skips the owner's turn when a leading king is captured", () => {
    const s = move(setup({ "0-1": { i: 3 }, "1-0": { i: 5 } }, { phase: "move", roll: 2 }), "0-1");
    assert.equal(get(s, "1-0").at, "wait");
    assert.equal(s.turn, 0);
    assert.deepEqual(s.skip, [0, 0]);
  });

  it("uses only the front piece's ability in a stack", () => {
    const s = setup({ "1-1": { i: 5, ord: 0 }, "1-0": { i: 5, ord: 1 }, "0-1": { i: 3 } }, { phase: "move", roll: 2 });
    const captured = move(s, "0-1");
    assert.equal(get(captured, "1-0").at, "wait");
    assert.equal(captured.turn, 1);
    const stacked = move(setup({ "0-4": { i: 2 }, "0-1": { i: 4 } }, { phase: "move", roll: 1 }), "0-4");
    const next = legalActions({ ...stacked, turn: 0, phase: "move", roll: 1 }).filter((a: any) => ["0-1", "0-4"].includes(a.id));
    assert.deepEqual(next.map((a: any) => [a.id, a.steps]), [["0-1", 1]]);
  });

  it("protects a hidden knight until it moves", () => {
    const hid = apply(setup({ "0-3": { i: 5 } }), { kind: "hide", id: "0-3" });
    assert.equal(hid.turn, 1);
    Object.assign(get(hid, "1-1"), { at: "board", i: 3 });
    const passed = move({ ...hid, phase: "move", roll: 2 }, "1-1");
    assert.equal(get(passed, "0-3").at, "board");
    const out = move({ ...passed, phase: "move", roll: 1 }, "0-3");
    assert.equal(get(out, "0-3").hidden, false);
  });

  it("lets a finishing king bring one piece", () => {
    const s = move(setup({ "0-0": { i: 21 } }, { phase: "move", roll: 1 }), "0-0");
    assert.equal(s.phase, "bring");
    const done = apply(s, { kind: "bring", id: "0-4" });
    assert.equal(done.pieces.filter((p: any) => p.at === "done").length, 2);
    assert.equal(done.turn, 1);
  });

  it("keeps the earlier piece in front after a king takes one out of the stack", () => {
    const s = setup(
      { "0-0": { i: 21 }, "0-3": { i: 5, ord: 0 }, "0-4": { i: 5, ord: 1 }, "0-1": { i: 4 } },
      { phase: "move", roll: 1 },
    );
    const brought = apply(move(s, "0-0"), { kind: "bring", id: "0-3" });
    const joined = move({ ...brought, turn: 0, phase: "move", roll: 1 }, "0-1");
    const next = legalActions({ ...joined, turn: 0, phase: "move", roll: 1 }).filter((a: any) => ["0-1", "0-4"].includes(a.id));
    assert.deepEqual(next.map((a: any) => [a.id, a.steps]), [["0-4", 2]]);
  });

  it("rejects illegal actions", () => {
    assert.throws(() => apply(createGame(0), { kind: "move", id: "0-1", route: "outer" }));
    assert.throws(() => apply(createGame(0), { kind: "bring", id: "1-0" }));
  });

  it("always reaches a winner", () => {
    let seed = 7;
    const random = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
    for (let g = 0; g < 20; g++) {
      let s = createGame(g % 2);
      for (let n = 0; n < 4000 && s.phase !== "over"; n++) s = apply(s, chooseAction(s), random);
      assert.equal(s.phase, "over");
    }
  });
});
