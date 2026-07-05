// Tests for the persisted-schema versioning: current writes are stamped with
// PERSIST_VERSION, legacy (versionless) data migrates on load, and data from
// a newer build is refused without being destroyed.

import { describe, expect, it } from "vitest";
import { createRoot, getNextId, isPointer, setNextId } from "../src/model.js";
import { undoBox } from "../src/history.js";
import { PERSIST_VERSION, loadOrInit, persist } from "../src/persistence.js";

// The storage key depends on import.meta.env.BASE_URL, so discover it by
// persisting once into the (empty, stubbed) storage.
function discoverStorageKey(): string {
  setNextId(1);
  const root = createRoot();
  persist(root, root.id);
  const key = localStorage.key(0)!;
  localStorage.clear();
  return key;
}

describe("persisted schema version", () => {
  it("persist stamps the current version", () => {
    setNextId(1);
    const root = createRoot();
    persist(root, root.id);
    const raw = JSON.parse(localStorage.getItem(localStorage.key(0)!)!);
    expect(raw.version).toBe(PERSIST_VERSION);
  });

  it("legacy versionless data loads, migrates, and its undo stack works", () => {
    const key = discoverStorageKey();
    // A pre-versioning blob: no `version` field, child entries keyed by
    // `name` instead of `title`, and a bare op (no {op} wrapper) on the undo
    // stack still using the old `name` field.
    const legacy = {
      tree: {
        rootId: "b1",
        boxes: {
          b1: {
            id: "b1", display: "window", parentId: null,
            children: [{ id: "b2", name: "old-name" }],
            x: 0, y: 0, w: 500, h: 400,
            undoStack: [
              {
                kind: "AddBox", parentId: "b1", index: 0, name: "old-name",
                subtree: {
                  rootId: "b2",
                  boxes: {
                    b2: {
                      id: "b2", display: "window", parentId: "b1",
                      children: [], x: 10, y: 10, w: 180, h: 130,
                    },
                  },
                },
              },
            ],
            redoStack: [],
          },
          b2: {
            id: "b2", display: "window", parentId: "b1", children: [],
            x: 10, y: 10, w: 180, h: 130, text: "hi",
            undoStack: [], redoStack: [],
          },
        },
      },
      worldId: "b1",
      nextId: 3,
    };
    localStorage.setItem(key, JSON.stringify(legacy));

    const loaded = loadOrInit();
    expect(loaded.worldId).toBe("b1");
    expect(getNextId()).toBe(3);
    const root = loaded.root;
    expect(isPointer(root)).toBe(false);
    if (isPointer(root)) return;

    // Child title migrated from the legacy `name` field.
    expect(root.children).toHaveLength(1);
    expect(root.children[0].title).toBe("old-name");

    // Stack entry normalized to {op} shape with `title` populated.
    expect(root.undoStack).toHaveLength(1);
    const op = root.undoStack[0].op as { kind: string; title?: string };
    expect(op.kind).toBe("AddBox");
    expect(op.title).toBe("old-name");

    // The migrated op is actually usable: undoing removes the added box.
    const undone = undoBox(root, root, loaded.worldId);
    expect(isPointer(undone.root)).toBe(false);
    if (!isPointer(undone.root)) expect(undone.root.children).toHaveLength(0);

    // The re-persist from undoBox stamped the current version.
    const raw = JSON.parse(localStorage.getItem(key)!);
    expect(raw.version).toBe(PERSIST_VERSION);
  });

  it("data from a newer build is refused but not destroyed", () => {
    const key = discoverStorageKey();
    const fromTheFuture = JSON.stringify({ version: PERSIST_VERSION + 1, mystery: true });
    localStorage.setItem(key, fromTheFuture);

    const loaded = loadOrInit();
    expect(loaded.root.parent).toBeNull(); // fresh session state
    expect(localStorage.getItem(key)).toBe(fromTheFuture); // data left in place
  });
});
