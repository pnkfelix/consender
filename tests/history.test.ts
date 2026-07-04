// Tests for the undo/redo layer on top of the op algebra: which box an op is
// recorded on, undo/redo stack behavior, guards, and full-tree persistence.

import { describe, expect, it } from "vitest";
import { addChild, createRoot, findBox, getNextId, setNextId } from "../src/model.js";
import type { RegularBox } from "../src/model.js";
import { canUndo, recordOn, redoBox, undoBox } from "../src/history.js";
import { mkAddBox, mkMoveBox, mkSetBoxText, mkWrapInParent } from "../src/ops.js";
import { loadOrInit, persist, serializeFullTree } from "../src/persistence.js";

function buildTree(): { root: RegularBox; a: RegularBox; b: RegularBox } {
  setNextId(1);
  const root = createRoot();
  const a = addChild(root, "a");
  const b = addChild(root, "b");
  [root, a, b].forEach((box, i) => {
    box.x = 10 + i * 40;
    box.y = 20 + i * 15;
  });
  a.text = "hello";
  return { root, a, b };
}

describe("recordOn stack placement", () => {
  it("SetBoxText records on the box itself", () => {
    const { root, a } = buildTree();
    recordOn(root, root.id, mkSetBoxText(a, "changed"));
    expect(a.undoStack).toHaveLength(1);
    expect(root.undoStack).toHaveLength(0);
  });

  it("MoveBox records on the parent", () => {
    const { root, a } = buildTree();
    recordOn(root, root.id, mkMoveBox(a, 99, 88));
    expect(a.undoStack).toHaveLength(0);
    expect(root.undoStack).toHaveLength(1);
  });

  it("AddBox records on the parent", () => {
    const { root } = buildTree();
    recordOn(root, root.id, mkAddBox(root, 500, 400, "new"));
    expect(root.undoStack).toHaveLength(1);
  });
});

describe("undo and redo", () => {
  it("undoBox reverts and moves the entry to the redo stack", () => {
    const { root, a } = buildTree();
    recordOn(root, root.id, mkSetBoxText(a, "changed"));
    expect(a.text).toBe("changed");

    undoBox(a, root, root.id);
    expect(a.text).toBe("hello");
    expect(a.undoStack).toHaveLength(0);
    expect(a.redoStack).toHaveLength(1);

    redoBox(a, root, root.id);
    expect(a.text).toBe("changed");
    expect(a.undoStack).toHaveLength(1);
    expect(a.redoStack).toHaveLength(0);
  });

  it("a new record clears the redo stack", () => {
    const { root, a } = buildTree();
    recordOn(root, root.id, mkSetBoxText(a, "one"));
    undoBox(a, root, root.id);
    expect(a.redoStack).toHaveLength(1);
    recordOn(root, root.id, mkSetBoxText(a, "two"));
    expect(a.redoStack).toHaveLength(0);
  });
});

describe("undo guards", () => {
  it("WrapInParent is undoable only while the wrapper stays clean", () => {
    const { root } = buildTree();
    const originalRootId = root.id;
    const result = recordOn(root, root.id, mkWrapInParent(root));
    const wrapper = result.root as RegularBox;
    const child = findBox(wrapper, originalRootId)!;
    expect(child).not.toBeNull();

    // Clean wrapper: single child, no history of its own.
    expect(canUndo(child, wrapper)).toBe(true);

    // Dirty the wrapper by adding a sibling; the guard must now block undo.
    recordOn(wrapper, result.worldId, mkAddBox(wrapper, 500, 400, "intruder"));
    expect(canUndo(child, wrapper)).toBe(false);

    const blocked = undoBox(child, wrapper, result.worldId);
    expect(blocked.root.id).toBe(wrapper.id); // unwrap did not happen
    expect(child.undoStack).toHaveLength(1); // entry stays put
  });
});

describe("persistence round-trip", () => {
  it("persist + loadOrInit reproduce the tree, worldId, and id counter", () => {
    const { root, a } = buildTree();
    recordOn(root, root.id, mkSetBoxText(a, "kept in the undo stack"));
    const savedNextId = getNextId();
    persist(root, a.id);

    setNextId(999); // clobber, to prove load restores it
    const loaded = loadOrInit();
    expect(loaded.worldId).toBe(a.id);
    expect(serializeFullTree(loaded.root)).toEqual(serializeFullTree(root));
    expect(getNextId()).toBe(savedNextId);
  });

  it("loadOrInit falls back to a fresh root on corrupted storage", () => {
    const { root } = buildTree();
    persist(root, root.id);
    const key = localStorage.key(0)!;
    localStorage.setItem(key, "{not json");

    const loaded = loadOrInit();
    expect(loaded.root.parent).toBeNull();
    expect(loaded.worldId).toBe(loaded.root.id);
    expect(localStorage.getItem(key)).toBeNull(); // bad state was cleared
  });
});
