// The undo/redo layer: which box an op is recorded on, guard evaluation, and
// the record/undo/redo entry points. The op algebra itself (applyOp/invertOp
// and the mk* constructors) lives in ops.ts; localStorage persistence lives in
// persistence.ts.

import { findBox, isPointer } from "./model.js";
import type { Box, Guard, Op } from "./model.js";
import { applyOp, invertOp } from "./ops.js";
import { persist } from "./persistence.js";

// The box whose undo stack records this op, or null for ops that are not
// recorded (SetDisplay is navigation-adjacent; BatchOp callers record the
// batch themselves). Geometry changes record on the parent (the container
// whose layout changed); text changes record on the box itself.
function stackBoxId(op: Op, root: Box): string | null {
  switch (op.kind) {
    case "MoveBox":
    case "ResizeBox":
    case "RenameBox":
      return findBox(root, op.id)?.parent?.id ?? op.id;
    case "SetDisplay":
      return null;
    case "ReorderChild":
      return op.parentId;
    case "SetBoxText":
      return op.id;
    case "AddBox":
    case "RemoveBox":
      return op.parentId;
    case "WrapInParent":
    case "UnwrapFromParent":
      return op.childId;
    case "GroupBoxes":
    case "UngroupBoxes":
      return op.worldId;
    case "CollapseBox":
    case "UncollapseBox":
      return op.parentId;
    case "BatchOp":
      return null;
  }
}

function evaluateGuard(guard: Guard, root: Box): boolean {
  switch (guard.kind) {
    case "wrapperIsClean": {
      const wrapper = findBox(root, guard.wrapperId);
      if (!wrapper || isPointer(wrapper)) return true;
      return (
        wrapper.children.length === 1 &&
        wrapper.children[0].box.id === guard.childId &&
        wrapper.undoStack.length === 0
      );
    }
  }
}

function guardForOp(op: Op): Guard | undefined {
  if (op.kind === "WrapInParent") {
    return { kind: "wrapperIsClean", wrapperId: op.wrapperId, childId: op.childId };
  }
  return undefined;
}

export function canUndo(box: Box, root: Box): boolean {
  const entry = box.undoStack[box.undoStack.length - 1];
  if (!entry) return false;
  if (entry.guard && !evaluateGuard(entry.guard, root)) return false;
  return true;
}

export function recordOn(
  root: Box,
  worldId: string,
  op: Op
): { root: Box; worldId: string } {
  const result = applyOp(root, worldId, op);
  const stackId = stackBoxId(op, result.root);
  if (stackId !== null) {
    const stackBox = findBox(result.root, stackId);
    if (stackBox) {
      stackBox.undoStack.push({ op, guard: guardForOp(op) });
      stackBox.redoStack = [];
    }
  }
  persist(result.root, result.worldId);
  return result;
}

export function undoBox(
  box: Box,
  root: Box,
  worldId: string
): { root: Box; worldId: string } {
  const entry = box.undoStack[box.undoStack.length - 1];
  if (!entry) return { root, worldId };
  if (entry.guard && !evaluateGuard(entry.guard, root)) return { root, worldId };
  box.undoStack.pop();
  const result = applyOp(root, worldId, invertOp(entry.op));
  const stackId = stackBoxId(entry.op, result.root);
  if (stackId !== null) {
    const stackBox = findBox(result.root, stackId);
    if (stackBox) {
      stackBox.redoStack.push(entry);
    }
  }
  persist(result.root, result.worldId);
  return result;
}

export function redoBox(
  box: Box,
  root: Box,
  worldId: string
): { root: Box; worldId: string } {
  const entry = box.redoStack.pop();
  if (!entry) return { root, worldId };
  const result = applyOp(root, worldId, entry.op);
  const stackId = stackBoxId(entry.op, result.root);
  if (stackId !== null) {
    const stackBox = findBox(result.root, stackId);
    if (stackBox) {
      stackBox.undoStack.push(entry);
    }
  }
  persist(result.root, result.worldId);
  return result;
}
