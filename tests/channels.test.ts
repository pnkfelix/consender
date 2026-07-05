// Unit tests for channel policies: declaration via a `channelPolicy` child,
// and the receive/produce behavior of stack, cell, and plain boxes.

import { describe, expect, it } from "vitest";
import { addChild, createRoot, setNextId } from "../src/model.js";
import type { Box, RegularBox } from "../src/model.js";
import { applyOp } from "../src/ops.js";
import { getChannelPolicy, produce, receive } from "../src/channels.js";

function mkBox(): { root: RegularBox; box: RegularBox } {
  setNextId(1);
  const root = createRoot();
  const box = addChild(root, "b");
  return { root, box };
}

function declarePolicy(box: RegularBox, policy: string): void {
  const policyChild = addChild(box, "channelPolicy");
  policyChild.text = policy;
}

// Applies the ops a policy returned, against the tree they came from.
function apply(root: Box, ops: ReturnType<typeof receive>): void {
  for (const op of ops) applyOp(root, root.id, op);
}

describe("getChannelPolicy", () => {
  it("defaults to plain without a channelPolicy child", () => {
    const { box } = mkBox();
    expect(getChannelPolicy(box)).toBe("plain");
  });

  it("reads stack and cell from the channelPolicy child's text", () => {
    const { box } = mkBox();
    const policyChild = addChild(box, "channelPolicy");
    policyChild.text = "stack";
    expect(getChannelPolicy(box)).toBe("stack");
    policyChild.text = "cell";
    expect(getChannelPolicy(box)).toBe("cell");
  });

  it("is case- and whitespace-insensitive", () => {
    const { box } = mkBox();
    declarePolicy(box, "  Stack \n");
    expect(getChannelPolicy(box)).toBe("stack");
  });

  it("treats an unknown policy as plain", () => {
    const { box } = mkBox();
    declarePolicy(box, "teleporter");
    expect(getChannelPolicy(box)).toBe("plain");
  });

  it("ignores a pointer channelPolicy child", () => {
    const { box } = mkBox();
    const ptr: Box = {
      id: "ptr1", display: "window", parent: box,
      x: 0, y: 0, w: 10, h: 10,
      pointerToId: "nowhere", undoStack: [], redoStack: [],
    };
    box.children.push({ title: "channelPolicy", box: ptr });
    expect(getChannelPolicy(box)).toBe("plain");
  });
});

describe("plain box (discard / produce-at-rest)", () => {
  it("produces its trimmed text", () => {
    const { box } = mkBox();
    box.text = "  resting value  ";
    expect(produce(box)).toEqual({ value: "resting value", ops: [] });
  });

  it("produces nothing when empty", () => {
    const { box } = mkBox();
    expect(produce(box)).toBeNull();
  });

  it("discards what it receives", () => {
    const { root, box } = mkBox();
    box.text = "keep";
    const ops = receive(box, "incoming");
    expect(ops).toEqual([]);
    apply(root, ops);
    expect(box.text).toBe("keep");
  });
});

describe("cell box (replace / yield)", () => {
  it("receive replaces the text via an op", () => {
    const { root, box } = mkBox();
    declarePolicy(box, "cell");
    box.text = "old";
    apply(root, receive(box, "new"));
    expect(box.text).toBe("new");
  });

  it("produce yields the text without consuming it", () => {
    const { box } = mkBox();
    declarePolicy(box, "cell");
    box.text = "held";
    expect(produce(box)).toEqual({ value: "held", ops: [] });
    expect(produce(box)).toEqual({ value: "held", ops: [] });
  });
});

describe("stack box (push / pop)", () => {
  it("receive pushes lines; produce pops them LIFO", () => {
    const { root, box } = mkBox();
    declarePolicy(box, "stack");

    apply(root, receive(box, "first"));
    apply(root, receive(box, "second"));
    expect(box.text).toBe("first\nsecond");

    const pop1 = produce(box)!;
    expect(pop1.value).toBe("second");
    apply(root, pop1.ops);
    expect(box.text).toBe("first");

    const pop2 = produce(box)!;
    expect(pop2.value).toBe("first");
    apply(root, pop2.ops);
    expect(box.text).toBe("");
  });

  it("underflows (null) when empty", () => {
    const { box } = mkBox();
    declarePolicy(box, "stack");
    expect(produce(box)).toBeNull();
    box.text = "   \n  ";
    expect(produce(box)).toBeNull();
  });

  it("produce without applying the pop op does not mutate", () => {
    const { box } = mkBox();
    declarePolicy(box, "stack");
    box.text = "a\nb";
    const r = produce(box)!;
    expect(r.value).toBe("b");
    expect(box.text).toBe("a\nb"); // policies are pure; ops carry the change
  });

  it("normalizes blank lines when pushing", () => {
    const { root, box } = mkBox();
    declarePolicy(box, "stack");
    box.text = "a\n\n  b  \n";
    apply(root, receive(box, "c"));
    expect(box.text).toBe("a\nb\nc");
  });
});
