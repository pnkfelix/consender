// Property-style tests for the op algebra: every Op carries enough data that
// invertOp(op) undoes applyOp(op) exactly, and invertOp is an involution.
// These invariants are what the per-box undo stacks rely on.

import { describe, expect, it } from "vitest";
import { addChild, createRoot, isPointer, setNextId } from "../src/model.js";
import type { Box, Op, RegularBox } from "../src/model.js";
import {
  applyOp,
  deserializeOpSubtree,
  findBox,
  invertOp,
  mkAddBox,
  mkAddPointer,
  mkCollapseBox,
  mkGroupBoxes,
  mkMoveBox,
  mkRemoveBox,
  mkRenameBox,
  mkReorderChild,
  mkResizeBox,
  mkSetBoxText,
  mkSetDisplay,
  mkWrapInParent,
  serializeOpSubtree,
} from "../src/history.js";

// A small deterministic tree:
//   root ─ a ─ a1
//        ├ b
//        └ c
function buildTree(): { root: RegularBox; a: RegularBox; b: RegularBox; c: RegularBox; a1: RegularBox } {
  setNextId(1);
  const root = createRoot();
  const a = addChild(root, "a");
  const b = addChild(root, "b");
  const c = addChild(root, "c");
  const a1 = addChild(a, "a1");
  [root, a, b, c, a1].forEach((box, i) => {
    box.x = 10 + i * 40;
    box.y = 20 + i * 15;
  });
  a.text = "alpha words here";
  b.text = "beta";
  root.text = "top level prose";
  return { root, a, b, c, a1 };
}

function snapshot(root: Box) {
  return structuredClone(serializeOpSubtree(root));
}

// Applies op then its inverse and asserts the tree (and worldId) round-trip.
function expectRoundTrip(root: Box, worldId: string, op: Op): void {
  const before = snapshot(root);
  let cur = applyOp(root, worldId, op);
  cur = applyOp(cur.root, cur.worldId, invertOp(op));
  expect(snapshot(cur.root)).toEqual(before);
  expect(cur.worldId).toBe(worldId);
}

describe("invertOp is an involution", () => {
  it("invert(invert(op)) equals op for every kind", () => {
    const { root, a, b } = buildTree();
    const reorder = mkReorderChild(b, 1);
    expect(reorder).not.toBeNull();
    const samples: Op[] = [
      mkMoveBox(a, 99, 88),
      mkResizeBox(a, 300, 200),
      mkRenameBox(a, "renamed"),
      mkSetBoxText(a, "new text"),
      mkSetDisplay(a, "icon"),
      reorder!,
      mkAddBox(root, 500, 400, "new"),
      mkRemoveBox(b),
      mkWrapInParent(root),
      mkGroupBoxes(root, [a, b]),
      mkCollapseBox(a),
      { kind: "BatchOp", ops: [mkMoveBox(a, 1, 2), mkSetBoxText(a, "x")] },
    ];
    for (const op of samples) {
      expect(invertOp(invertOp(op))).toEqual(op);
    }
  });
});

describe("applyOp / invertOp round-trips", () => {
  it("MoveBox", () => {
    const { root, a } = buildTree();
    expectRoundTrip(root, root.id, mkMoveBox(a, 111, 222));
  });

  it("ResizeBox", () => {
    const { root, a } = buildTree();
    expectRoundTrip(root, root.id, mkResizeBox(a, 400, 250));
  });

  it("RenameBox", () => {
    const { root, a } = buildTree();
    expectRoundTrip(root, root.id, mkRenameBox(a, "other"));
  });

  it("SetBoxText", () => {
    const { root, a } = buildTree();
    expectRoundTrip(root, root.id, mkSetBoxText(a, "replacement text"));
  });

  it("SetDisplay", () => {
    const { root, a } = buildTree();
    expectRoundTrip(root, root.id, mkSetDisplay(a, "icon"));
  });

  it("ReorderChild", () => {
    const { root, b } = buildTree();
    const op = mkReorderChild(b, 1);
    expect(op).not.toBeNull();
    expectRoundTrip(root, root.id, op!);
  });

  it("AddBox", () => {
    const { root } = buildTree();
    expectRoundTrip(root, root.id, mkAddBox(root, 500, 400, "new"));
  });

  it("RemoveBox restores the subtree at its index", () => {
    const { root, a } = buildTree();
    // a is at index 0 and carries a child + text, the interesting case.
    expectRoundTrip(root, root.id, mkRemoveBox(a));
  });

  it("AddBox of a pointer (mkAddPointer)", () => {
    const { root, a } = buildTree();
    expectRoundTrip(root, root.id, mkAddPointer(root, a.id, "alias-a", 3));
  });

  it("WrapInParent / UnwrapFromParent, including worldId", () => {
    const { root } = buildTree();
    const before = snapshot(root);
    const op = mkWrapInParent(root);
    let cur = applyOp(root, root.id, op);
    expect(cur.root.id).not.toBe(root.id); // wrapper became the new tree root
    expect(cur.worldId).toBe(cur.root.id); // world followed the wrap
    cur = applyOp(cur.root, cur.worldId, invertOp(op));
    expect(cur.root.id).toBe(root.id);
    expect(cur.worldId).toBe(root.id);
    expect(snapshot(cur.root)).toEqual(before);
  });

  it("GroupBoxes / UngroupBoxes without text migration", () => {
    const { root, a, b } = buildTree();
    expectRoundTrip(root, root.id, mkGroupBoxes(root, [a, b]));
  });

  it("GroupBoxes / UngroupBoxes with text migration", () => {
    const { root, a } = buildTree();
    expectRoundTrip(root, root.id, mkGroupBoxes(root, [a], "top prose", "level"));
  });

  it("GroupBoxes of a non-contiguous selection restores child indices", () => {
    const { root, a, c } = buildTree();
    expectRoundTrip(root, root.id, mkGroupBoxes(root, [a, c]));
  });

  it("CollapseBox / UncollapseBox merges and unmerges text and children", () => {
    const { root, a } = buildTree();
    expectRoundTrip(root, root.id, mkCollapseBox(a));
  });

  it("BatchOp applies in order and inverts in reverse", () => {
    const { root, a, b } = buildTree();
    const batch: Op = {
      kind: "BatchOp",
      ops: [mkSetBoxText(a, "first"), mkMoveBox(b, 7, 9), mkRemoveBox(b)],
    };
    expectRoundTrip(root, root.id, batch);
  });
});

describe("op-subtree serialization", () => {
  it("serialize/deserialize round-trips a tree with cursors and pointers", () => {
    const { root, a } = buildTree();
    a.cursors = [{ anchor: { kind: "gap", index: 1 }, color: "deep blue" }];
    const withPointer = applyOp(root, root.id, mkAddPointer(root, a.id, "alias-a", 3));
    const subtree = serializeOpSubtree(withPointer.root);
    const rebuilt = deserializeOpSubtree(structuredClone(subtree));
    expect(serializeOpSubtree(rebuilt)).toEqual(subtree);
  });
});

// ---- randomized sequences ----

// Deterministic PRNG so failures are reproducible from the seed.
function mulberry32(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function walk(box: Box, out: Box[] = []): Box[] {
  out.push(box);
  if (!isPointer(box)) {
    for (const { box: child } of box.children) walk(child, out);
  }
  return out;
}

function pick<T>(rng: () => number, items: T[]): T {
  return items[Math.floor(rng() * items.length)];
}

// Builds one applicable random op against the current tree, or null when the
// picked kind has no valid target (caller just skips that step).
function randomOp(rng: () => number, root: RegularBox, step: number): Op | null {
  const all = walk(root);
  const regular = all.filter((b): b is RegularBox => !isPointer(b));
  const nonRoot = all.filter(b => b.parent !== null);
  const kind = pick(rng, [
    "move", "resize", "rename", "text", "display", "reorder", "add", "remove",
  ] as const);
  switch (kind) {
    case "move": {
      const box = pick(rng, all);
      return mkMoveBox(box, Math.floor(rng() * 500), Math.floor(rng() * 400));
    }
    case "resize": {
      const box = pick(rng, all);
      return mkResizeBox(box, 120 + Math.floor(rng() * 400), 80 + Math.floor(rng() * 300));
    }
    case "rename": {
      if (nonRoot.length === 0) return null;
      return mkRenameBox(pick(rng, nonRoot), `title-${step}`);
    }
    case "text": {
      const box = pick(rng, regular);
      return mkSetBoxText(box, `text ${step} ${Math.floor(rng() * 1000)}`);
    }
    case "display": {
      const box = pick(rng, nonRoot);
      if (!box) return null;
      return mkSetDisplay(box, rng() < 0.5 ? "icon" : "window");
    }
    case "reorder": {
      if (nonRoot.length === 0) return null;
      return mkReorderChild(pick(rng, nonRoot), rng() < 0.5 ? -1 : 1);
    }
    case "add": {
      const parent = pick(rng, regular);
      return mkAddBox(parent, 600, 500, `box-${step}`);
    }
    case "remove": {
      if (nonRoot.length === 0) return null;
      return mkRemoveBox(pick(rng, nonRoot));
    }
  }
}

describe("randomized op sequences", () => {
  for (const seed of [1, 2, 3, 4]) {
    it(`applying N ops then their inverses in reverse restores the tree (seed ${seed})`, () => {
      const { root } = buildTree();
      const worldId = root.id;
      const rng = mulberry32(seed);
      const before = snapshot(root);

      const applied: Op[] = [];
      let cur = { root: root as Box, worldId };
      for (let step = 0; step < 80; step++) {
        const op = randomOp(rng, cur.root as RegularBox, step);
        if (!op) continue;
        cur = applyOp(cur.root, cur.worldId, op);
        applied.push(op);
      }
      expect(applied.length).toBeGreaterThan(40);

      for (const op of [...applied].reverse()) {
        cur = applyOp(cur.root, cur.worldId, invertOp(op));
      }
      expect(snapshot(cur.root)).toEqual(before);
      expect(findBox(cur.root, cur.worldId)).not.toBeNull();
    });
  }
});
