// Persistence: serializing the full live tree (including per-box undo/redo
// stacks) to localStorage and loading it back, with migration shims for data
// stored by older versions of the app.

import { createRoot, getNextId, isPointer, setNextId } from "./model.js";
import type { Box, Op, RegularBox, SerializedBox, StackEntry } from "./model.js";
import { deserializeChildren } from "./ops.js";

// Mainline key is stable for backward compatibility with existing stored data.
const MAINLINE_KEY = "consender-state";

// Each deployment (mainline vs. each preview PR) gets its own storage slot so
// that preview-only op kinds in undo stacks can't corrupt other deployments.
// import.meta.env.BASE_URL is a Vite compile-time constant:
//   mainline  → "/consender/"
//   preview   → "/consender/preview/pr-123/"
function storageKey(): string {
  const base = import.meta.env.BASE_URL;
  return base === "/consender/" ? MAINLINE_KEY : `consender-state:${base}`;
}

interface PersistedSerializedBox extends SerializedBox {
  undoStack: StackEntry[];
  redoStack: StackEntry[];
}

// Version of the persisted format written by this build. Bump it when the
// stored shape changes incompatibly, and add a migration step to MIGRATIONS.
export const PERSIST_VERSION = 1;

interface PersistedState {
  version: number;
  tree: { rootId: string; boxes: Record<string, PersistedSerializedBox> };
  worldId: string;
  nextId: number;
}

// Migrations indexed by the version they upgrade FROM; each returns data at
// that version + 1. Data stored before the version field existed is version 0.
const MIGRATIONS: Record<number, (state: any) => any> = {
  // v0 → v1: make the version explicit. The v0 shapes that differ from v1
  // (bare-op stack entries, `name`/`childIds` child formats, old op field
  // names) are normalized by the tolerant readers below (migrateStackEntries,
  // deserializeChildren) rather than eagerly rewritten here, because the same
  // legacy shapes can appear nested inside op subtrees on undo stacks.
  0: state => ({ ...state, version: 1 }),
};

// Runs parsed stored data through the migration pipeline up to
// PERSIST_VERSION. Returns null when the data is unusable: written by a newer
// build (version > PERSIST_VERSION) or no migration path exists.
function upgradeToCurrent(state: any): PersistedState | null {
  let version: number = typeof state?.version === "number" ? state.version : 0;
  if (version > PERSIST_VERSION) return null;
  let cur = state;
  while (version < PERSIST_VERSION) {
    const step = MIGRATIONS[version];
    if (!step) return null;
    cur = step(cur);
    version = typeof cur.version === "number" ? cur.version : version + 1;
  }
  return cur as PersistedState;
}

function tryLoadFromKey(key: string): { root: Box; worldId: string } | null {
  const raw = localStorage.getItem(key);
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    localStorage.removeItem(key);
    return null;
  }
  const state = upgradeToCurrent(parsed);
  // Unsupported version (probably written by a newer deployment): start fresh
  // but leave the stored data in place rather than destroying it.
  if (!state) return null;
  try {
    setNextId(state.nextId);
    return { root: deserializeFullTree(state.tree), worldId: state.worldId };
  } catch {
    localStorage.removeItem(key);
    return null;
  }
}

function collectPersistedSubtree(
  box: Box,
  acc: Record<string, PersistedSerializedBox>
): void {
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
      pointerPath: box.pointerPath,
      undoStack: box.undoStack,
      redoStack: box.redoStack,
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
      undoStack: box.undoStack,
      redoStack: box.redoStack,
    };
    for (const { box: child } of box.children) {
      collectPersistedSubtree(child, acc);
    }
  }
}

export function serializeFullTree(
  root: Box
): PersistedState["tree"] {
  const boxes: Record<string, PersistedSerializedBox> = {};
  collectPersistedSubtree(root, boxes);
  return { rootId: root.id, boxes };
}

function migrateStackEntries(raw: any[]): StackEntry[] {
  return raw.map(e => {
    const entry: StackEntry = 'op' in e ? e as StackEntry : { op: e as Op };
    const op = entry.op as any;
    if (op.kind === "AddBox" || op.kind === "RemoveBox") {
      if (op.title === undefined) op.title = op.name ?? "";
    }
    if (op.kind === "WrapInParent" || op.kind === "UnwrapFromParent") {
      if (op.childTitle === undefined) op.childTitle = op.childName ?? "";
    }
    if (op.kind === "GroupBoxes" || op.kind === "UngroupBoxes") {
      if (op.groupTitle === undefined) op.groupTitle = op.groupName ?? "group";
    }
    if (op.kind === "CollapseBox" || op.kind === "UncollapseBox") {
      if (op.boxTitle === undefined) op.boxTitle = op.boxName ?? "";
    }
    return entry;
  });
}

export function deserializeFullTree(data: PersistedState["tree"]): Box {
  const live: Record<string, Box> = {};
  for (const id of Object.keys(data.boxes)) {
    const s = data.boxes[id];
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
        pointerPath: s.pointerPath,
        undoStack: migrateStackEntries(s.undoStack ?? []),
        redoStack: migrateStackEntries(s.redoStack ?? []),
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
        undoStack: migrateStackEntries(s.undoStack ?? []),
        redoStack: migrateStackEntries(s.redoStack ?? []),
      };
    }
  }
  for (const id of Object.keys(data.boxes)) {
    const s = data.boxes[id];
    const box = live[id];
    if (!isPointer(box)) {
      box.children = deserializeChildren(s, data.boxes, live);
    }
    box.parent = s.parentId ? live[s.parentId] as RegularBox : null;
  }
  return live[data.rootId];
}

export function persist(root: Box, worldId: string): void {
  const state: PersistedState = {
    version: PERSIST_VERSION,
    tree: serializeFullTree(root),
    worldId,
    nextId: getNextId(),
  };
  localStorage.setItem(storageKey(), JSON.stringify(state));
}

export function loadOrInit(): { root: Box; worldId: string } {
  const key = storageKey();
  const loaded = tryLoadFromKey(key);
  if (loaded) return loaded;

  if (key !== MAINLINE_KEY) {
    // First visit to this preview: seed from mainline so the user starts from
    // their real state rather than a blank canvas.  Persist immediately to
    // claim the preview key; future mutations stay isolated from mainline.
    const seeded = tryLoadFromKey(MAINLINE_KEY);
    if (seeded) {
      persist(seeded.root, seeded.worldId);
      return seeded;
    }
  }

  const root = createRoot();
  return { root, worldId: root.id };
}
