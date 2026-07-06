// Channel policies: a box's receive/produce behavior, declared by a child box
// titled "channelPolicy" (the same structural-tag convention as `render` and
// `toolbarPolicy`). Policies come from this small fixed set rather than being
// arbitrary per-box handlers — that is the legibility mitigation from
// docs/programmability-model.md ("the one standing danger").
//
// Policies in this first slice (items are always the non-empty lines of the
// box's text):
//
//   plain (no channelPolicy child) — receive: discard, the total, silent
//       sink identity; produce: yield the box's text. Produce-at-rest is
//       what makes any plain box usable as a parameter carrying a default
//       value (docs/coupled-pairs-and-dialogue.md).
//   cell — receive: replace the box's text; produce: yield it.
//   stack — receive: push a line; produce: pop the last line (LIFO).
//   queue — receive: push a line; produce: remove the first line (FIFO).
//   cycle — receive: push a line; produce: yield lines in order WITHOUT
//       removing them, advancing a cursor. The cursor is itself a box — a
//       child titled "next" holding the 1-based line number produce yields
//       next — so it is visible, hand-editable, and undoable like all other
//       state. It is created on first produce.
//
// An empty stack/queue/cycle signals underflow by producing null, per the
// model's "source identity is underflow".
//
// Mutations are returned as Ops, never applied here, so callers route them
// through the script batch / undo machinery and the policies stay pure.

import type { Op, RegularBox, SerializedBox } from "./model.js";
import { freshId, isPointer } from "./model.js";
import { mkSetBoxText } from "./ops.js";
import { NEW_BOX_H, NEW_BOX_W, WINDOW_BAR_H } from "./geometry.js";
import { freshBoxPosition } from "./placement.js";

export type ChannelPolicy = "plain" | "stack" | "queue" | "cycle" | "cell";

const KNOWN_POLICIES = new Set(["stack", "queue", "cycle", "cell"]);

export function getChannelPolicy(box: RegularBox): ChannelPolicy {
  const policyChild = box.children.find(c => c.title.trim().toLowerCase() === "channelpolicy");
  if (!policyChild || isPointer(policyChild.box)) return "plain";
  const policy = policyChild.box.text.trim().toLowerCase();
  return KNOWN_POLICIES.has(policy) ? (policy as ChannelPolicy) : "plain";
}

// A box's items: the non-empty lines of its text. For a stack, index 0 is the
// bottom and the last item is the top.
function stackItems(box: RegularBox): string[] {
  return box.text.split("\n").map(line => line.trim()).filter(Boolean);
}

// The cycle cursor child: first non-pointer child titled "next".
const CYCLE_CURSOR_TITLE = "next";

function cycleCursorChild(box: RegularBox): RegularBox | null {
  for (const c of box.children) {
    if (c.title.trim().toLowerCase() === CYCLE_CURSOR_TITLE && !isPointer(c.box)) return c.box;
  }
  return null;
}

// Creates the cycle cursor as an icon child carrying `text` (a 1-based line
// number), so it renders compactly as `next: N`.
function mkAddCycleCursor(box: RegularBox, text: string): Op {
  const id = freshId();
  const { x, y } = freshBoxPosition(box, box.w, Math.max(0, box.h - WINDOW_BAR_H));
  const serialized: SerializedBox = {
    id,
    display: "icon",
    children: [],
    parentId: box.id,
    x,
    y,
    w: NEW_BOX_W,
    h: NEW_BOX_H,
    text,
  };
  return {
    kind: "AddBox",
    parentId: box.id,
    index: box.children.length,
    title: CYCLE_CURSOR_TITLE,
    subtree: { rootId: id, boxes: { [id]: serialized } },
  };
}

// Ask `box` to produce a value. Returns null when there is nothing to
// produce: a stack/queue/cycle underflow, or an empty plain/cell box.
export function produce(box: RegularBox): { value: string; ops: Op[] } | null {
  switch (getChannelPolicy(box)) {
    case "stack": {
      const items = stackItems(box);
      if (items.length === 0) return null;
      return {
        value: items[items.length - 1],
        ops: [mkSetBoxText(box, items.slice(0, -1).join("\n"))],
      };
    }
    case "queue": {
      const items = stackItems(box);
      if (items.length === 0) return null;
      return {
        value: items[0],
        ops: [mkSetBoxText(box, items.slice(1).join("\n"))],
      };
    }
    case "cycle": {
      const items = stackItems(box);
      if (items.length === 0) return null;
      const cursor = cycleCursorChild(box);
      const k = cursor ? parseInt(cursor.text.trim(), 10) : 1;
      // 1-based cursor, wrapped into range; anything unparsable means "start".
      const idx = Number.isFinite(k) ? (((k - 1) % items.length) + items.length) % items.length : 0;
      const nextText = String(((idx + 1) % items.length) + 1);
      return {
        value: items[idx],
        ops: [cursor ? mkSetBoxText(cursor, nextText) : mkAddCycleCursor(box, nextText)],
      };
    }
    case "cell":
    case "plain": {
      const value = box.text.trim();
      return value === "" ? null : { value, ops: [] };
    }
  }
}

// Send `value` to `box`. Returns the ops realizing the box's receive policy;
// an empty array means the value was discarded (the plain-box sink identity).
export function receive(box: RegularBox, value: string): Op[] {
  switch (getChannelPolicy(box)) {
    case "stack":
    case "queue":
    case "cycle":
      return [mkSetBoxText(box, [...stackItems(box), value].join("\n"))];
    case "cell":
      return [mkSetBoxText(box, value)];
    case "plain":
      return [];
  }
}
