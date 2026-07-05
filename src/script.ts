import { applyOp, mkAddBox, mkAddPointer, mkMoveBox, mkReorderChild, mkResizeBox, mkSetDisplay } from "./ops.js";
import { persist } from "./persistence.js";
import type { Box, Op, RegularBox } from "./model.js";
import { findBox, getBoxTitle, isPointer } from "./model.js";
import { produce, receive } from "./channels.js";

// The context one script run executes in. Ops are applied eagerly as words
// emit them, so successive words observe each other's effects — two produces
// from the same stack-box pop two different items — and the applied list is
// recorded at the end as a single BatchOp undo entry.
interface ScriptContext {
  root: Box;
  worldId: string;
  focusedBoxId: string | null;
  selectedBoxIds: Set<string>;
  callerBox: Box | null;
  // The working register: produce leaves a value here; send reads it. Scoped
  // to one run for now — the per-window slot machinery comes later (see
  // docs/programmability-model.md, "the per-window evaluation machine").
  working: string | null;
  emit(op: Op): void;
}

// Follows a pointer box to the regular box it targets, if any. Chains have
// length 1 by invariant (pointers always reference RegularBoxes).
function asRegular(ctx: ScriptContext, box: Box | null): RegularBox | null {
  if (!box) return null;
  if (!isPointer(box)) return box;
  const target = findBox(ctx.root, box.pointerToId);
  return target && !isPointer(target) ? target : null;
}

// Resolves a named parameter by walking the caller's lexical chain and asking
// the first box with that name to *produce* a value — a parameter's default
// is its resting produce value (docs/coupled-pairs-and-dialogue.md). A plain
// or cell box yields its text; a stack box pops, so a stack of values feeds
// successive invocations. A box that produces nothing (underflow) or a
// non-number is skipped and the walk continues outward.
function resolveParam(ctx: ScriptContext, name: string, defaultVal = 0): number {
  let current: Box | null = ctx.callerBox;
  while (current !== null) {
    if (!isPointer(current)) {
      const found = current.children.find(c => c.title === name);
      if (found && !isPointer(found.box)) {
        const r = produce(found.box);
        if (r !== null) {
          const n = parseFloat(r.value);
          if (!isNaN(n)) {
            for (const op of r.ops) ctx.emit(op);
            return n;
          }
        }
      }
    }
    current = current.parent;
  }
  return defaultVal;
}

type Word = (ctx: ScriptContext) => void;

const THEME_KEY = "consender-theme";

const BUILTINS: Record<string, Word> = {
  darkTheme: (_ctx) => {
    document.documentElement.dataset.theme = "dark";
    localStorage.setItem(THEME_KEY, "dark");
  },
  lightTheme: (_ctx) => {
    delete document.documentElement.dataset.theme;
    localStorage.removeItem(THEME_KEY);
  },
  iconify: (ctx) => {
    for (const id of ctx.selectedBoxIds) {
      const box = findBox(ctx.root, id);
      if (box && box.display !== "icon") ctx.emit(mkSetDisplay(box, "icon"));
    }
  },
  windowify: (ctx) => {
    for (const id of ctx.selectedBoxIds) {
      const box = findBox(ctx.root, id);
      if (box && box.display !== "window") ctx.emit(mkSetDisplay(box, "window"));
    }
  },
  "clear-selection": (ctx) => {
    ctx.selectedBoxIds.clear();
  },
  "help": (ctx) => {
    if (!ctx.focusedBoxId) return;
    // If the focused box is a pointer, insert into the target so the result
    // is visible (the UI renders the target's children, not the pointer's).
    const destBox = asRegular(ctx, findBox(ctx.root, ctx.focusedBoxId));
    if (!destBox) return;
    // Ops apply eagerly, so each mkAddBox sees the previously added boxes as
    // real children and places itself clear of them.
    for (const label of ["help", "builtinLabels", "builtinCommands"] as const) {
      ctx.emit(mkAddBox(destBox, undefined, undefined, label));
    }
  },
  nudgeBox: (ctx) => {
    if (!ctx.callerBox) return;
    const dx = resolveParam(ctx, "dx");
    const dy = resolveParam(ctx, "dy");
    const dwidth = resolveParam(ctx, "dwidth");
    const dheight = resolveParam(ctx, "dheight");
    const dlayer = resolveParam(ctx, "dlayer");
    for (const id of ctx.selectedBoxIds) {
      const box = findBox(ctx.root, id);
      if (!box) continue;
      if (dx !== 0 || dy !== 0) ctx.emit(mkMoveBox(box, box.x + dx, box.y + dy));
      if (dwidth !== 0 || dheight !== 0) ctx.emit(mkResizeBox(box, box.w + dwidth, box.h + dheight));
      if (dlayer !== 0) {
        const op = mkReorderChild(box, dlayer);
        if (op) ctx.emit(op);
      }
    }
  },
  "link": (ctx) => {
    if (!ctx.focusedBoxId) return;
    // If the focused box is a pointer, insert into the target so the result is
    // visible (the UI renders the target's children, not the pointer's own).
    const destBox = asRegular(ctx, findBox(ctx.root, ctx.focusedBoxId));
    if (!destBox) return;
    const destId = destBox.id;
    let insertIdx = destBox.children.length;
    const newIds: string[] = [];
    for (const id of ctx.selectedBoxIds) {
      const found = findBox(ctx.root, id);
      const resolved = found && isPointer(found) ? findBox(ctx.root, found.pointerToId) : found;
      if (!resolved || resolved.id === destId) continue;
      const op = mkAddPointer(destBox, resolved.id, getBoxTitle(resolved), insertIdx++);
      if (op.kind === "AddBox") newIds.push(op.subtree.rootId);
      ctx.emit(op);
    }
    ctx.selectedBoxIds.clear();
    for (const id of newIds) ctx.selectedBoxIds.add(id);
  },
  // Ask the focused box to produce a value into the working register: a
  // stack-box pops its top line, a cell or plain box yields its text. On
  // underflow (nothing to produce) the register is left untouched.
  "produce": (ctx) => {
    if (!ctx.focusedBoxId) return;
    const box = asRegular(ctx, findBox(ctx.root, ctx.focusedBoxId));
    if (!box) return;
    const r = produce(box);
    if (r === null) return;
    for (const op of r.ops) ctx.emit(op);
    ctx.working = r.value;
  },
  // Send the working register's value to every selected box via its receive
  // policy: a stack-box pushes it, a cell-box replaces its text, a plain box
  // discards it. An empty register sends nothing.
  "send": (ctx) => {
    if (ctx.working === null) return;
    for (const id of ctx.selectedBoxIds) {
      const target = asRegular(ctx, findBox(ctx.root, id));
      if (!target) continue;
      for (const op of receive(target, ctx.working)) ctx.emit(op);
    }
  },
};

export function isBuiltinCommand(word: string): boolean {
  return Object.prototype.hasOwnProperty.call(BUILTINS, word);
}

export function runScript(
  scriptText: string,
  root: Box,
  worldId: string,
  selectedBoxIds: Set<string>,
  focusedBoxId: string | null = null,
  callerBoxId: string | null = null
): { root: Box; worldId: string } {
  const tokens = scriptText.trim().split(/\s+/).filter(Boolean);
  const callerBox = callerBoxId ? findBox(root, callerBoxId) ?? null : null;
  const applied: Op[] = [];
  const ctx: ScriptContext = {
    root,
    worldId,
    focusedBoxId,
    selectedBoxIds,
    callerBox,
    working: null,
    emit(op: Op): void {
      const result = applyOp(this.root, this.worldId, op);
      this.root = result.root;
      this.worldId = result.worldId;
      applied.push(op);
    },
  };

  for (const token of tokens) {
    const word = BUILTINS[token];
    if (word) word(ctx);
  }

  if (applied.length === 0) return { root: ctx.root, worldId: ctx.worldId };

  // The ops were applied eagerly as they were emitted; record the whole run
  // as a single BatchOp undo entry on the world box.
  const batch: Op = { kind: "BatchOp", ops: applied };
  const worldBox = findBox(ctx.root, ctx.worldId);
  if (worldBox) {
    worldBox.undoStack.push({ op: batch });
    worldBox.redoStack = [];
  }
  persist(ctx.root, ctx.worldId);
  return { root: ctx.root, worldId: ctx.worldId };
}
