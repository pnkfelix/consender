// The box-kind vocabulary: a box's receive/produce policies, declared by a
// child box titled "kind" (the same structural-tag convention as `render`).
// Policies come from this small fixed set rather than being arbitrary per-box
// handlers — that is the legibility mitigation from
// docs/programmability-model.md ("the one standing danger").
//
// Kinds in this first slice:
//
//   plain (no kind child) — receive: discard, the total, silent sink
//       identity; produce: yield the box's text. Produce-at-rest is what
//       makes any plain box usable as a parameter carrying a default value
//       (docs/coupled-pairs-and-dialogue.md).
//   cell — receive: replace the box's text; produce: yield it.
//   stack — items are the non-empty lines of the box's text, last line on
//       top. receive: push a line; produce: pop the last line. An empty
//       stack signals underflow by producing null, per the model's "source
//       identity is underflow".
//
// Mutations are returned as Ops, never applied here, so callers route them
// through the script batch / undo machinery and the policies stay pure.

import type { Op, RegularBox } from "./model.js";
import { isPointer } from "./model.js";
import { mkSetBoxText } from "./ops.js";

export type BoxKind = "plain" | "stack" | "cell";

const KNOWN_KINDS = new Set(["stack", "cell"]);

export function getBoxKind(box: RegularBox): BoxKind {
  const kindChild = box.children.find(c => c.title.trim().toLowerCase() === "kind");
  if (!kindChild || isPointer(kindChild.box)) return "plain";
  const kind = kindChild.box.text.trim().toLowerCase();
  return KNOWN_KINDS.has(kind) ? (kind as BoxKind) : "plain";
}

// A stack-box's items: the non-empty lines of its text, index 0 at the
// bottom, last item on top.
function stackItems(box: RegularBox): string[] {
  return box.text.split("\n").map(line => line.trim()).filter(Boolean);
}

// Ask `box` to produce a value. Returns null when there is nothing to
// produce: a stack underflow, or an empty plain/cell box.
export function produce(box: RegularBox): { value: string; ops: Op[] } | null {
  switch (getBoxKind(box)) {
    case "stack": {
      const items = stackItems(box);
      if (items.length === 0) return null;
      return {
        value: items[items.length - 1],
        ops: [mkSetBoxText(box, items.slice(0, -1).join("\n"))],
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
  switch (getBoxKind(box)) {
    case "stack":
      return [mkSetBoxText(box, [...stackItems(box), value].join("\n"))];
    case "cell":
      return [mkSetBoxText(box, value)];
    case "plain":
      return [];
  }
}
