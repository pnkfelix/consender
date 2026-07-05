// The op algebra: Op constructors (mk*), the interpreter (applyOp), and the
// inverse (invertOp), plus the subtree serialization that Add/Remove ops carry
// so they can reconstruct what they deleted. Every mutation of the box tree is
// expressed as an Op; invertOp(op) must undo applyOp(op) exactly (see
// tests/ops.test.ts). The undo/redo stacks that consume this algebra live in
// history.ts.

import { findBox, freshId, getBoxTitle, isPointer } from "./model.js";
import type { Box, DisplayMode, NamedChild, Op, OpSubtree, PositionRecord, RegularBox, SerializedBox } from "./model.js";
import { ICON_APPROX_H, ICON_APPROX_W, NEW_BOX_H, NEW_BOX_W, WINDOW_BAR_H } from "./geometry.js";
import { freshBoxPosition } from "./placement.js";

function collectSubtree(box: Box, acc: Record<string, SerializedBox>): void {
  if (isPointer(box)) {
    acc[box.id] = {
      id: box.id,
      display: box.display,
      children: [],
      parentId: box.parent ? box.parent.id : null,
      x: box.x,
      y: box.y,
      w: box.w,
      h: box.h,
      pointerToId: box.pointerToId,
    };
  } else {
    acc[box.id] = {
      id: box.id,
      display: box.display,
      children: box.children.map(({ title, box: c }) => ({ id: c.id, title })),
      parentId: box.parent ? box.parent.id : null,
      x: box.x,
      y: box.y,
      w: box.w,
      h: box.h,
      text: box.text || undefined,
      cursors: box.cursors && box.cursors.length > 0 ? box.cursors : undefined,
    };
    for (const { box: child } of box.children) {
      collectSubtree(child, acc);
    }
  }
}

export function serializeOpSubtree(box: Box): OpSubtree {
  const boxes: Record<string, SerializedBox> = {};
  collectSubtree(box, boxes);
  return { rootId: box.id, boxes };
}

// Shared with persistence.ts, which deserializes the same child shape (plus
// legacy formats) when loading a full stored tree.
export function deserializeChildren(
  s: SerializedBox,
  allBoxes: Record<string, SerializedBox>,
  live: Record<string, Box>
): NamedChild[] {
  const raw = s as any;
  if (raw.childIds) {
    // very old format: titles were on the child boxes themselves
    return (raw.childIds as string[])
      .map((cid: string) => ({ title: (allBoxes[cid] as any)?.label ?? "", box: live[cid] }))
      .filter((nc): nc is NamedChild => nc.box != null);
  }
  if (!Array.isArray(s.children)) return [];
  return s.children
    .map(c => {
      const rc = c as any;
      return { title: rc.title ?? rc.name ?? "", box: live[c.id] };
    })
    .filter((nc): nc is NamedChild => nc.box != null);
}

export function deserializeOpSubtree(subtree: OpSubtree): Box {
  const live: Record<string, Box> = {};
  for (const id of Object.keys(subtree.boxes)) {
    const s = subtree.boxes[id];
    if (s.pointerToId) {
      live[id] = {
        id: s.id,
        display: s.display,
        parent: null,
        x: s.x,
        y: s.y,
        w: s.w,
        h: s.h,
        pointerToId: s.pointerToId,
        undoStack: [],
        redoStack: [],
      };
    } else {
      live[id] = {
        id: s.id,
        display: s.display,
        children: [],
        parent: null,
        x: s.x,
        y: s.y,
        w: s.w,
        h: s.h,
        text: s.text ?? "",
        cursors: s.cursors,
        undoStack: [],
        redoStack: [],
      };
    }
  }
  for (const id of Object.keys(subtree.boxes)) {
    const s = subtree.boxes[id];
    const box = live[id];
    if (!isPointer(box)) {
      box.children = deserializeChildren(s, subtree.boxes, live);
    }
    box.parent = s.parentId ? live[s.parentId] as RegularBox : null;
  }
  return live[subtree.rootId];
}

export function invertOp(op: Op): Op {
  switch (op.kind) {
    case "MoveBox":
      return { kind: "MoveBox", id: op.id, x: op.prevX, y: op.prevY, prevX: op.x, prevY: op.y };
    case "ResizeBox":
      return { kind: "ResizeBox", id: op.id, w: op.prevW, h: op.prevH, prevW: op.w, prevH: op.h };
    case "RenameBox":
      return { kind: "RenameBox", id: op.id, label: op.prevLabel, prevLabel: op.label };
    case "SetBoxText":
      return { kind: "SetBoxText", id: op.id, text: op.prevText, prevText: op.text };
    case "SetDisplay":
      return { kind: "SetDisplay", id: op.id, display: op.prevDisplay, prevDisplay: op.display };
    case "ReorderChild":
      return { kind: "ReorderChild", parentId: op.parentId, childId: op.childId, fromIndex: op.toIndex, toIndex: op.fromIndex };
    case "AddBox":
      return { kind: "RemoveBox", parentId: op.parentId, index: op.index, title: op.title, subtree: op.subtree };
    case "RemoveBox":
      return { kind: "AddBox", parentId: op.parentId, index: op.index, title: op.title, subtree: op.subtree };
    case "WrapInParent":
      return { kind: "UnwrapFromParent", wrapperId: op.wrapperId, childId: op.childId, childTitle: op.childTitle, prevX: op.prevX, prevY: op.prevY };
    case "UnwrapFromParent":
      return { kind: "WrapInParent", wrapperId: op.wrapperId, childId: op.childId, childTitle: op.childTitle, prevX: op.prevX, prevY: op.prevY };
    case "GroupBoxes":
      return { ...op, kind: "UngroupBoxes" };
    case "UngroupBoxes":
      return { ...op, kind: "GroupBoxes" };
    case "CollapseBox":
      return { ...op, kind: "UncollapseBox" };
    case "UncollapseBox":
      return { ...op, kind: "CollapseBox" };
    case "BatchOp":
      return { kind: "BatchOp", ops: [...op.ops].reverse().map(invertOp) };
  }
}

export function applyOp(
  root: Box,
  worldId: string,
  op: Op
): { root: Box; worldId: string } {
  switch (op.kind) {
    case "MoveBox": {
      const box = findBox(root, op.id);
      if (box) { box.x = op.x; box.y = op.y; }
      return { root, worldId };
    }
    case "ResizeBox": {
      const box = findBox(root, op.id);
      if (box) { box.w = op.w; box.h = op.h; }
      return { root, worldId };
    }
    case "RenameBox": {
      const box = findBox(root, op.id);
      if (box?.parent) {
        const nc = box.parent.children.find(c => c.box === box);
        if (nc) nc.title = op.label;
      }
      return { root, worldId };
    }
    case "SetBoxText": {
      const box = findBox(root, op.id);
      if (box && !isPointer(box)) { box.text = op.text; }
      return { root, worldId };
    }
    case "SetDisplay": {
      const box = findBox(root, op.id);
      if (box) { box.display = op.display; }
      return { root, worldId };
    }
    case "AddBox": {
      const parent = findBox(root, op.parentId);
      if (!parent || isPointer(parent)) return { root, worldId };
      const newBox = deserializeOpSubtree(op.subtree);
      newBox.parent = parent;
      parent.children.splice(op.index, 0, { title: op.title, box: newBox });
      return { root, worldId };
    }
    case "RemoveBox": {
      const parent = findBox(root, op.parentId);
      if (!parent || isPointer(parent)) return { root, worldId };
      const nc = parent.children[op.index];
      if (!nc) return { root, worldId };
      parent.children.splice(op.index, 1);
      nc.box.parent = null;
      let newWorldId = worldId;
      if (findBox(nc.box, worldId)) {
        newWorldId = parent.id;
      }
      return { root, worldId: newWorldId };
    }
    case "WrapInParent": {
      const child = findBox(root, op.childId);
      if (!child) return { root, worldId };
      const wrapper: RegularBox = {
        id: op.wrapperId,
        display: "window",
        children: [{ title: op.childTitle, box: child }],
        parent: null,
        x: 0,
        y: 0,
        w: NEW_BOX_W,
        h: NEW_BOX_H,
        text: "",
        undoStack: [],
        redoStack: [],
      };
      child.parent = wrapper;
      child.display = "window";
      child.x = 40;
      child.y = 40;
      let newWorldId = worldId;
      if (worldId === child.id) {
        newWorldId = wrapper.id;
      }
      return { root: wrapper, worldId: newWorldId };
    }
    case "UnwrapFromParent": {
      const wrapper = findBox(root, op.wrapperId) ?? root;
      const child = findBox(wrapper, op.childId);
      if (!child) return { root, worldId };
      child.parent = null;
      child.x = op.prevX;
      child.y = op.prevY;
      let newWorldId = worldId;
      if (worldId === wrapper.id) {
        newWorldId = child.id;
      }
      return { root: child, worldId: newWorldId };
    }
    case "GroupBoxes": {
      const world = findBox(root, op.worldId);
      if (!world || isPointer(world)) return { root, worldId };
      const childNcMap = new Map(world.children.map(nc => [nc.box.id, nc]));
      const toGroup = op.childIds.map(id => childNcMap.get(id)).filter((nc): nc is NamedChild => nc !== undefined);
      if (toGroup.length !== op.childIds.length) return { root, worldId };
      const group: RegularBox = {
        id: op.groupId,
        display: "window",
        children: [],
        parent: world,
        x: op.groupX,
        y: op.groupY,
        w: op.groupW,
        h: op.groupH,
        text: "",
        undoStack: [],
        redoStack: [],
      };
      for (const nc of toGroup) {
        const child = nc.box;
        const newPos = op.newPositions.find(p => p.id === child.id)!;
        child.x = newPos.x;
        child.y = newPos.y;
        child.parent = group;
        group.children.push({ title: nc.title, box: child });
      }
      if (op.groupText !== undefined) {
        world.text = op.worldNewText ?? world.text;
        group.text = op.groupText;
      }
      world.children = world.children.filter(c => !op.childIds.includes(c.box.id));
      world.children.splice(Math.min(op.groupInsertIndex, world.children.length), 0, { title: op.groupTitle, box: group });
      return { root, worldId };
    }
    case "UngroupBoxes": {
      const world = findBox(root, op.worldId);
      if (!world || isPointer(world)) return { root, worldId };
      const groupIdx = world.children.findIndex(c => c.box.id === op.groupId);
      if (groupIdx === -1) return { root, worldId };
      const [groupNc] = world.children.splice(groupIdx, 1);
      const group = groupNc.box;
      if (isPointer(group)) return { root, worldId };
      const restorations = op.childIds
        .map((id, i) => ({
          id,
          index: op.childIndices[i],
          prevPos: op.prevPositions.find(p => p.id === id)!,
        }))
        .sort((a, b) => a.index - b.index);
      for (const r of restorations) {
        const nc = group.children.find(c => c.box.id === r.id);
        if (!nc) continue;
        const child = nc.box;
        child.x = r.prevPos.x;
        child.y = r.prevPos.y;
        child.parent = world;
        world.children.splice(r.index, 0, { title: nc.title, box: child });
      }
      if (op.worldPrevText !== undefined) {
        world.text = op.worldPrevText;
      }
      let newWorldId = worldId;
      if (worldId === op.groupId) newWorldId = op.worldId;
      return { root, worldId: newWorldId };
    }
    case "CollapseBox": {
      const parent = findBox(root, op.parentId);
      const box = findBox(root, op.boxId);
      if (!parent || isPointer(parent) || !box || isPointer(box)) return { root, worldId };
      parent.children.splice(op.boxIndex, 1);
      for (let i = 0; i < op.childIds.length; i++) {
        const nc = box.children.find(c => c.box.id === op.childIds[i]);
        if (!nc) continue;
        const child = nc.box;
        const newPos = op.newPositions.find(p => p.id === child.id)!;
        child.x = newPos.x;
        child.y = newPos.y;
        child.parent = parent;
        parent.children.splice(op.boxIndex + i, 0, { title: nc.title, box: child });
      }
      parent.text = op.parentNewText;
      let newWorldId = worldId;
      if (worldId === op.boxId) newWorldId = op.parentId;
      return { root, worldId: newWorldId };
    }
    case "ReorderChild": {
      const parent = findBox(root, op.parentId);
      if (parent && !isPointer(parent)) {
        const [item] = parent.children.splice(op.fromIndex, 1);
        parent.children.splice(op.toIndex, 0, item);
      }
      return { root, worldId };
    }
    case "BatchOp": {
      let cur = { root, worldId };
      for (const subOp of op.ops) {
        cur = applyOp(cur.root, cur.worldId, subOp);
      }
      return cur;
    }
    case "UncollapseBox": {
      const parent = findBox(root, op.parentId);
      if (!parent || isPointer(parent)) return { root, worldId };
      const childrenToMove = op.childIds
        .map(id => parent.children.find(c => c.box.id === id))
        .filter((nc): nc is NamedChild => nc !== undefined);
      parent.children = parent.children.filter(c => !op.childIds.includes(c.box.id));
      const sBox = op.subtree.boxes[op.boxId];
      const box: RegularBox = {
        id: sBox.id,
        display: sBox.display,
        children: [],
        parent: parent,
        x: sBox.x,
        y: sBox.y,
        w: sBox.w,
        h: sBox.h,
        text: sBox.text ?? "",
        undoStack: [],
        redoStack: [],
      };
      for (const nc of childrenToMove) {
        const child = nc.box;
        const prevPos = op.prevPositions.find(p => p.id === child.id)!;
        child.x = prevPos.x;
        child.y = prevPos.y;
        child.parent = box;
        box.children.push({ title: nc.title, box: child });
      }
      parent.children.splice(op.boxIndex, 0, { title: op.boxTitle, box });
      parent.text = op.parentPrevText;
      return { root, worldId };
    }
  }
}

// ---- Op constructors ----

export function mkMoveBox(
  box: Box,
  newX: number,
  newY: number
): Op {
  return { kind: "MoveBox", id: box.id, x: newX, y: newY, prevX: box.x, prevY: box.y };
}

export function mkResizeBox(
  box: Box,
  newW: number,
  newH: number
): Op {
  return { kind: "ResizeBox", id: box.id, w: newW, h: newH, prevW: box.w, prevH: box.h };
}

export function mkReorderChild(box: Box, dlayer: number): Op | null {
  if (!box.parent || dlayer === 0) return null;
  const parent = box.parent;
  const fromIndex = parent.children.findIndex(c => c.box === box);
  if (fromIndex === -1) return null;
  const toIndex = Math.max(0, Math.min(parent.children.length - 1, fromIndex + dlayer));
  if (toIndex === fromIndex) return null;
  return { kind: "ReorderChild", parentId: parent.id, childId: box.id, fromIndex, toIndex };
}

export function mkRenameBox(
  box: Box,
  newLabel: string
): Op {
  return { kind: "RenameBox", id: box.id, label: newLabel, prevLabel: getBoxTitle(box) };
}

export function mkSetDisplay(
  box: Box,
  newDisplay: DisplayMode
): Op {
  return { kind: "SetDisplay", id: box.id, display: newDisplay, prevDisplay: box.display };
}

export function mkAddBox(
  parent: RegularBox,
  parentW?: number,
  parentH?: number,
  title = "",
  extraSiblings: Array<{ x: number; y: number; w: number; h: number; display: DisplayMode }> = []
): Op {
  const id = freshId();
  const pw = parentW ?? parent.w;
  const ph = parentH ?? Math.max(0, parent.h - WINDOW_BAR_H);
  const { x, y } = freshBoxPosition(parent, pw, ph, extraSiblings);
  const serialized: SerializedBox = {
    id,
    display: "window",
    children: [],
    parentId: parent.id,
    x,
    y,
    w: NEW_BOX_W,
    h: NEW_BOX_H,
  };
  const subtree: OpSubtree = {
    rootId: id,
    boxes: { [id]: serialized },
  };
  return {
    kind: "AddBox",
    parentId: parent.id,
    index: parent.children.length + extraSiblings.length,
    title,
    subtree,
  };
}

export function mkAddPointer(
  parent: RegularBox,
  targetId: string,
  title: string,
  index: number
): Op {
  const id = freshId();
  const pw = parent.w;
  const ph = Math.max(0, parent.h - WINDOW_BAR_H);
  const { x, y } = freshBoxPosition(parent, pw, ph);
  const serialized: SerializedBox = {
    id,
    display: "window",
    children: [],
    parentId: parent.id,
    x,
    y,
    w: NEW_BOX_W,
    h: NEW_BOX_H,
    pointerToId: targetId,
  };
  return {
    kind: "AddBox",
    parentId: parent.id,
    index,
    title,
    subtree: { rootId: id, boxes: { [id]: serialized } },
  };
}

export function mkRemoveBox(box: Box): Op {
  if (!box.parent) throw new Error("Cannot remove root box");
  const index = box.parent.children.findIndex(c => c.box === box);
  return {
    kind: "RemoveBox",
    parentId: box.parent.id,
    index,
    title: getBoxTitle(box),
    subtree: serializeOpSubtree(box),
  };
}

export function mkCollapseBox(box: RegularBox): Op {
  if (!box.parent) throw new Error("Cannot collapse root box");
  const parent = box.parent;
  const boxIndex = parent.children.findIndex(c => c.box === box);
  const childIds = box.children.map(nc => nc.box.id);
  const prevPositions: PositionRecord[] = box.children.map(nc => ({ id: nc.box.id, x: nc.box.x, y: nc.box.y }));
  const newPositions: PositionRecord[] = box.children.map(nc => ({
    id: nc.box.id,
    x: box.x + nc.box.x,
    y: box.y + WINDOW_BAR_H + nc.box.y,
  }));
  const parentNewText = box.text
    ? (parent.text ? parent.text + " " + box.text : box.text)
    : parent.text;
  return {
    kind: "CollapseBox",
    boxId: box.id,
    parentId: parent.id,
    boxIndex,
    boxTitle: getBoxTitle(box),
    subtree: serializeOpSubtree(box),
    childIds,
    prevPositions,
    newPositions,
    parentPrevText: parent.text,
    parentNewText,
  };
}

export function mkWrapInParent(box: Box): Op {
  const wrapperId = freshId();
  return {
    kind: "WrapInParent",
    wrapperId,
    childId: box.id,
    childTitle: getBoxTitle(box),
    prevX: box.x,
    prevY: box.y,
  };
}

export function mkSetBoxText(box: RegularBox, newText: string): Op {
  return { kind: "SetBoxText", id: box.id, text: newText, prevText: box.text };
}

export function mkGroupBoxes(world: RegularBox, toGroup: Box[], groupText = "", worldNewText = world.text, fallbackCenter?: { x: number; y: number }): Op {
  const PADDING = 20;
  let groupX: number, groupY: number, groupW: number, groupH: number;

  if (toGroup.length > 0) {
    const minX = Math.min(...toGroup.map(b => b.x));
    const minY = Math.min(...toGroup.map(b => b.y));
    const maxX = Math.max(...toGroup.map(b => b.x + (b.display === "window" ? b.w : ICON_APPROX_W)));
    const maxY = Math.max(...toGroup.map(b => b.y + (b.display === "window" ? b.h : ICON_APPROX_H)));
    groupX = minX - PADDING;
    groupY = minY - PADDING - WINDOW_BAR_H;
    groupW = Math.max(NEW_BOX_W, maxX - minX + 2 * PADDING);
    groupH = Math.max(NEW_BOX_H, WINDOW_BAR_H + maxY - minY + 2 * PADDING);
  } else {
    groupW = NEW_BOX_W;
    groupH = WINDOW_BAR_H + NEW_BOX_H;
    const cx = fallbackCenter?.x ?? PADDING + groupW / 2;
    const cy = fallbackCenter?.y ?? PADDING + groupH / 2;
    groupX = cx - groupW / 2;
    groupY = cy - groupH / 2;
  }

  const groupId = freshId();
  const childIds = toGroup.map(b => b.id);
  const childIndices = toGroup.map(b => world.children.findIndex(nc => nc.box === b));
  const prevPositions: PositionRecord[] = toGroup.map(b => ({ id: b.id, x: b.x, y: b.y }));
  const newPositions: PositionRecord[] = toGroup.map(b => ({
    id: b.id,
    x: b.x - groupX,
    y: b.y - groupY - WINDOW_BAR_H,
  }));

  return {
    kind: "GroupBoxes",
    worldId: world.id,
    groupId,
    groupTitle: "group",
    childIds,
    childIndices,
    prevPositions,
    newPositions,
    groupX,
    groupY,
    groupW,
    groupH,
    groupInsertIndex: childIndices.length > 0 ? Math.min(...childIndices) : world.children.length,
    worldPrevText: world.text,
    worldNewText,
    groupText,
  };
}
