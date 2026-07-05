// Central application state and the single dispatch funnel for mutations.
//
// All model mutations flow through here: an Op is applied and recorded via
// recordOn (which also persists), the result becomes the new state, and the
// registered renderer is invoked. Navigation state (world, selection, focus,
// mode, raw-view toggles) lives next to the tree in one AppState value so the
// per-window context is a single reifiable thing rather than globals smeared
// across the view layer — the precondition for first-class activations (see
// docs/programmability-model.md, "multibox focus").
//
// The view layer may still mutate the navigation fields directly (selection
// toggles, focus changes) and trigger its own partial DOM updates; the store
// only insists that *model* mutations go through dispatch/undoOn/redoOn.

import type { Box, Op } from "./model.js";
import { recordOn, redoBox, undoBox } from "./history.js";
import { loadOrInit, persist } from "./persistence.js";
import { runScript } from "./script.js";

export type Mode = "select" | "act";

export interface AppState {
  root: Box;
  worldId: string;
  selectedBoxIds: Set<string>;
  focusedBoxId: string | null;
  mode: Mode;
  // Boxes showing raw source even when a render mode is active.
  rawViewBoxIds: Set<string>;
}

export let state: AppState;

let onChange: () => void = () => {};

export function initStore(render: () => void): void {
  const { root, worldId } = loadOrInit();
  state = {
    root,
    worldId,
    selectedBoxIds: new Set(),
    focusedBoxId: null,
    mode: "select",
    rawViewBoxIds: new Set(),
  };
  onChange = render;
}

// Apply an op and record it for undo, without re-rendering. For compound
// edits that adjust navigation state (e.g. cursor sync after a text commit)
// before triggering their own render; most callers want dispatch().
export function applyAndRecord(op: Op): void {
  const result = recordOn(state.root, state.worldId, op);
  state.root = result.root;
  state.worldId = result.worldId;
}

export function dispatch(op: Op): void {
  applyAndRecord(op);
  onChange();
}

export function undoOn(box: Box): void {
  const result = undoBox(box, state.root, state.worldId);
  state.root = result.root;
  state.worldId = result.worldId;
  state.selectedBoxIds.clear();
  onChange();
}

export function redoOn(box: Box): void {
  const result = redoBox(box, state.root, state.worldId);
  state.root = result.root;
  state.worldId = result.worldId;
  state.selectedBoxIds.clear();
  onChange();
}

// Zoom / crumb navigation. A worldId change is view state — persisted so a
// reload comes back to the same place, but never on the undo stack.
export function navigateTo(worldId: string): void {
  state.worldId = worldId;
  persist(state.root, state.worldId);
  onChange();
}

// Persist without re-rendering, for navigation-state edits (cursor moves).
export function persistView(): void {
  persist(state.root, state.worldId);
}

export function runBoxScript(script: string, callerBoxId: string | null = null): void {
  const result = runScript(
    script,
    state.root,
    state.worldId,
    state.selectedBoxIds,
    state.focusedBoxId,
    callerBoxId
  );
  state.root = result.root;
  state.worldId = result.worldId;
  onChange();
}
