import { marked } from "marked";
import { isBuiltinCommand, runScript } from "./script.js";
import { parseColorWords, oklchToCss, blendColors, type Oklch } from "./color.js";
import type { Box, Cursor, CursorAnchor, RegularBox } from "./model.js";
import { getBoxTitle, isPointer } from "./model.js";
import {
  canUndo,
  findBox,
  getBoxPathString,
  loadOrInit,
  mkAddBox,
  mkCollapseBox,
  mkGroupBoxes,
  mkMoveBox,
  mkRemoveBox,
  mkRenameBox,
  mkResizeBox,
  mkSetBoxText,
  mkSetDisplay,
  mkWrapInParent,
  persist,
  recordOn,
  redoBox,
  undoBox,
} from "./history.js";

type ToolbarPolicy = "always" | "focus";

const DEBUG = new URLSearchParams(window.location.search).get("debug") === "1";

let appEl!: HTMLElement;
let root!: Box;
let worldId!: string;
const selectedBoxIds = new Set<string>();
type Mode = "select" | "act";
let mode: Mode = "select";
let focusedBoxId: string | null = null;
// The parent of the focused box, highlighted so you can tell which surrounding
// box actually contains the focus vs one it merely overlaps. Kept in sync with
// focusedBoxId by recomputeFocusParent().
let focusedParentBoxId: string | null = null;
let helpEl!: HTMLDivElement;

// Ids of boxes that occlude a sibling, recomputed each render. Children are
// already clipped to their parent, so the only thing behind a box that is not
// its parent is an overlapping sibling painted underneath it. Such boxes cast a
// drop shadow so "floating over a sibling" reads as distinct from "nested in a
// parent"; a box sitting only over its parent stays flat.
let occludingBoxIds = new Set<string>();

// A rectangle in screen pixel coordinates. Passed through the render tree so
// each buildWindow call knows where its parent's body sits on screen. Used for
// viewport culling: we skip rendering a box's children when the box's body rect
// falls entirely outside the screen, which naturally terminates pointer cycles
// (each recursion adds at least WINDOW_BAR_H to the screen-Y).
type ScreenRect = { x: number; y: number; w: number; h: number };

// Approximate footprint of a box in its parent's coordinate space. Windows use
// their stored geometry; icons are measured (see iconWidth) since their width
// depends on the title plus an optional inline ": value".
const ICON_OCCLUSION_W = 120;
const ICON_OCCLUSION_H = 44;

// Shared canvas context for measuring icon label widths in the monospace font.
let measureCtx: CanvasRenderingContext2D | null = null;
function getMeasureCtx(): CanvasRenderingContext2D | null {
  if (measureCtx) return measureCtx;
  const ctx = document.createElement("canvas").getContext("2d");
  if (!ctx) return null;
  ctx.font = `${TEXT_SIZE}px ui-monospace, Menlo, Consolas, monospace`;
  measureCtx = ctx;
  return ctx;
}

// Approximate rendered width of an icon: its title, an optional inline ": value"
// for single-word valued icons, plus padding, the expand button, and the run
// button (present only when the box has a script).
// Overhead breakdown (px): left-pad(10) + expand-btn(26) + gap(6) + right-pad(10) = 52 base;
// run button adds another gap(6) + btn(26) = 32.
function iconWidth(box: Box): number {
  const ctx = getMeasureCtx();
  if (!ctx) return ICON_OCCLUSION_W;
  const v = iconValueWord(box);
  const extra = v !== null ? ctx.measureText(": " + v).width : 0;
  const hasScript = getBoxScript(box) !== null;
  const runExtra = hasScript ? 32 : 0;
  const textW = ctx.measureText(getBoxTitle(box)).width;
  const total = Math.max(80, textW + extra + 52 + runExtra);
  if (DEBUG) {
    console.log(`[iconWidth] "${getBoxTitle(box)}" textW=${textW.toFixed(1)} extra=${extra.toFixed(1)} hasScript=${hasScript} runExtra=${runExtra} → ${total.toFixed(1)}`);
  }
  return total;
}

function boxFootprint(box: Box): { x: number; y: number; w: number; h: number } {
  if (box.display === "window") return { x: box.x, y: box.y, w: box.w, h: box.h };
  return { x: box.x, y: box.y, w: iconWidth(box), h: ICON_OCCLUSION_H };
}

function footprintsOverlap(
  a: { x: number; y: number; w: number; h: number },
  b: { x: number; y: number; w: number; h: number },
): boolean {
  return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
}

// A box occludes a sibling when it overlaps another child painted behind it
// (earlier in its parent's child order, since later children paint on top).
function collectOccluders(box: Box, out: Set<string>): void {
  if (isPointer(box)) return;
  const kids = box.children;
  for (let i = 0; i < kids.length; i++) {
    const fi = boxFootprint(kids[i].box);
    for (let j = 0; j < i; j++) {
      if (footprintsOverlap(fi, boxFootprint(kids[j].box))) {
        out.add(kids[i].box.id);
        break;
      }
    }
  }
  for (const { box: child } of kids) collectOccluders(child, out);
}

// Map box labels to context-sensitive help text shown in the help bar.
const helpMap: Record<string, string> = {
  "toolbarPolicy": "Controls toolbar visibility for sibling boxes. " +
    "Text: \"focus\" hides buttons until a box is tapped; \"always\" keeps them visible. " +
    "Place inside a parent to configure all its children. Walks up the tree if not found. " +
    "A linked box to a toolbarPolicy box counts too.",
  "render": "Child-box property: sets the rendering mode for its parent box. " +
    "Supported text values: \"svg\" — interprets the parent's text as inline SVG markup; " +
    "\"markdown\" — renders the parent's text as formatted Markdown (CommonMark). " +
    "A raw/mode toggle button appears in the parent's title bar to switch between source and rendered views.",
  "script": "Tag: adding a child box named \"script\" marks the parent as a command script box. " +
    "The command list lives in the parent's own text. The child itself needs no content. " +
    "See the builtinCommands entry for available commands.",
  "help": "consender: an infinite canvas of nested boxes. " +
    "Zoom in/out to navigate, create and group boxes, edit text, undo/redo. " +
    "Label child boxes with built-in names to configure behavior — see the builtinLabels entry.",
  "backgroundColor": "Child-box property: sets the parent box's background fill, inherited by all " +
    "descendants until one sets its own backgroundColor. Value: color words in the box's text " +
    "(e.g. \"deep blue\", \"pale pink\", \"bluish green\"), or an \"oklch\" child box carrying L, C, H number boxes.",
  "textColor": "Child-box property: sets the parent box's text color, inherited by all descendants " +
    "until one sets its own textColor. Value: color words in the box's text (e.g. \"dark green\"), " +
    "or an \"oklch\" child box carrying L, C, H number boxes.",
  "oklch": "Color value: as a child of a backgroundColor/textColor box, carries L (0–1), C (0+), and " +
    "H (0–360°) number boxes specifying a color directly in the OKLCH perceptual color space.",
  "builtinLabels": "Built-in labels: world, box, group, toolbarPolicy, render, script, " +
    "backgroundColor, textColor, oklch.",
  "builtinCommands": "Primitive script commands: help, iconify, windowify, clear-selection, link, darkTheme, lightTheme, nudgeBox.",
};

// A box's toolbarPolicy comes from its own children first, then ancestor
// children walking up the chain. Nearer ancestor takes precedence.
function resolveToolbarPolicy(box: Box): ToolbarPolicy {
  let cur: Box | null = box;
  while (cur !== null) {
    if (!isPointer(cur)) {
      const cfg = cur.children.find(c => c.title === "toolbarPolicy");
      if (cfg) {
        // A linked (pointer) toolbarPolicy box is a transclusion of the real
        // config box, so it must govern policy exactly as the target would;
        // resolve through the pointer before reading its text.
        const cfgBox = isPointer(cfg.box)
          ? findBox(root, cfg.box.pointerToId)
          : cfg.box;
        if (cfgBox && !isPointer(cfgBox)) {
          const t = cfgBox.text.trim().toLowerCase();
          if (t === "focus") return "focus";
          if (t === "always") return "always";
        }
      }
    }
    cur = cur.parent;
  }
  return "always";
}

function updateHelpBar(): void {
  const focusedBox = focusedBoxId !== null ? findBox(root, focusedBoxId) : null;
  if (focusedBox !== null && isPointer(focusedBox)) {
    const target = findBox(root, focusedBox.pointerToId);
    if (target !== null) {
      const path: string[] = [];
      let b: Box | null = target;
      while (b) { path.unshift(getBoxTitle(b)); b = b.parent; }
      helpEl.textContent = "link to " + path.join(" › ");
      helpEl.style.display = "block";
      return;
    }
  }
  const lastId = [...selectedBoxIds].at(-1);
  const selectedBox = lastId ? findBox(root, lastId) : null;
  const world = findBox(root, worldId);
  const name = selectedBox != null ? getBoxTitle(selectedBox) : world != null ? getBoxTitle(world) : "";
  const text = helpMap[name];
  helpEl.textContent = text ?? "";
  helpEl.style.display = text != null ? "block" : "none";
}

function deselectSubtree(box: Box): void {
  selectedBoxIds.delete(box.id);
  if (focusedBoxId === box.id) { focusedBoxId = null; }
  if (!isPointer(box)) {
    for (const { box: child } of box.children) deselectSubtree(child);
  }
}

function isMobileLayout(): boolean {
  return window.innerWidth < 600;
}

function updateSelection(): void {
  document.querySelectorAll<HTMLElement>(".box-window, .box-icon, .mobile-card, .mobile-chip").forEach(el => {
    el.classList.toggle("box-selected", selectedBoxIds.has(el.dataset.boxId ?? ""));
  });
  const zoomSelBtn = document.querySelector<HTMLButtonElement>(".zoom-sel-btn");
  if (zoomSelBtn) zoomSelBtn.disabled = selectedBoxIds.size === 0;
  const selectModeBtn = document.querySelector<HTMLButtonElement>(".mode-btn-select");
  if (selectModeBtn) {
    selectModeBtn.textContent = "select";
    if (selectedBoxIds.size > 0) {
      const countSpan = document.createElement("span");
      countSpan.className = "selection-count";
      countSpan.textContent = ` (${selectedBoxIds.size})`;
      selectModeBtn.appendChild(countSpan);
    }
  }
  updateHelpBar();
}

// Returns the target box to zoom to for "zoom to selection": the LCA of all
// selected boxes, stepping up one level when the LCA is itself selected.
function findZoomToSelectionTarget(): Box | null {
  if (selectedBoxIds.size === 0) return null;

  function ancestorPath(box: Box): Box[] {
    const path: Box[] = [];
    let cur: Box | null = box;
    while (cur) { path.unshift(cur); cur = cur.parent; }
    return path;
  }

  const paths: Box[][] = [];
  for (const id of selectedBoxIds) {
    const box = findBox(root, id);
    if (box) paths.push(ancestorPath(box));
  }
  if (paths.length === 0) return null;

  let lca: Box = paths[0][0];
  const minLen = Math.min(...paths.map(p => p.length));
  for (let i = 0; i < minLen; i++) {
    const id = paths[0][i].id;
    if (paths.every(p => p[i].id === id)) lca = paths[0][i];
    else break;
  }

  // If the LCA is itself a selected box (e.g. single selection, or one selected
  // box is an ancestor of all others), navigate to its parent instead.
  if (selectedBoxIds.has(lca.id)) return lca.parent ?? null;
  return lca;
}

function recomputeFocusParent(): void {
  const fb = focusedBoxId !== null ? findBox(root, focusedBoxId) : null;
  focusedParentBoxId = fb?.parent?.id ?? null;
}

function updateFocusHighlight(): void {
  recomputeFocusParent();
  document.querySelectorAll<HTMLElement>(".box-window, .box-icon, .mobile-card, .mobile-chip").forEach(el => {
    const id = el.dataset.boxId ?? "";
    el.classList.toggle("box-focused", id === focusedBoxId);
    el.classList.toggle("box-focus-parent", focusedParentBoxId !== null && id === focusedParentBoxId);
  });
  updateHelpBar();
}

function buildModeSwitcher(): HTMLElement {
  const el = document.createElement("div");
  el.className = "mode-switcher";
  for (const m of ["select", "act"] as Mode[]) {
    const btn = document.createElement("button");
    if (m === "select") {
      btn.classList.add("mode-btn-select");
      btn.textContent = "select";
      if (selectedBoxIds.size > 0) {
        const countSpan = document.createElement("span");
        countSpan.className = "selection-count";
        countSpan.textContent = ` (${selectedBoxIds.size})`;
        btn.appendChild(countSpan);
      }
    } else {
      btn.textContent = m;
    }
    if (mode === m) btn.classList.add("mode-btn-active");
    btn.onclick = () => {
      if (mode === m) return;
      mode = m;
      render();
    };
    el.appendChild(btn);
  }
  return el;
}

// Boxes in this set are showing raw source even when a render mode is active.
const rawViewBoxIds = new Set<string>();

const KNOWN_RENDER_MODES = new Set(["svg", "markdown"]);

function getBoxRenderMode(box: Box): string {
  if (isPointer(box)) return "text";
  const renderChild = box.children.find(c => c.title.trim().toLowerCase() === "render");
  if (!renderChild || isPointer(renderChild.box)) return "text";
  const mode = renderChild.box.text.trim().toLowerCase();
  return KNOWN_RENDER_MODES.has(mode) ? mode : "text";
}

// Returns the script text for a box, or null if the box has no runnable script.
//
// Primary form: the box carries a child titled "script" (a structural tag); the
// command list is the parent's own text field.
//
// Fallback (aggressive reinterpretation): if the box has no "script" child but
// its own label IS a single valid command name, treat it as though the user wrote
// that command in the text field and added a "script" child — i.e. return the
// label itself as the script to run.
function getBoxScript(box: Box): string | null {
  if (isPointer(box)) return null;
  if (box.children.some(c => c.title === "script")) return box.text.trim();
  const label = getBoxTitle(box).trim();
  if (label && isBuiltinCommand(label)) return label;
  return null;
}

// Reads a single number from a child box named `name` (case-insensitive),
// whose value is its trimmed text. Used for the L/C/H boxes of an `oklch` value.
function readNumberChild(box: RegularBox, name: string): number | null {
  const child = box.children.find(c => c.title.trim().toLowerCase() === name);
  if (!child || isPointer(child.box)) return null;
  const v = parseFloat(child.box.text.trim());
  return Number.isFinite(v) ? v : null;
}

// Follows an alias (pointer box) to the regular box it ultimately targets,
// guarding against pointer cycles. A non-pointer box is returned unchanged;
// a dangling or looping chain yields null.
function derefBox(box: Box): RegularBox | null {
  const seen = new Set<string>();
  let cur: Box | null = box;
  while (cur && isPointer(cur)) {
    if (seen.has(cur.id)) return null;
    seen.add(cur.id);
    cur = findBox(root, cur.pointerToId);
  }
  return cur && !isPointer(cur) ? cur : null;
}

// Resolves the OKLCH value carried by a backgroundColor/textColor config box.
// Two forms: a structural `oklch` child carrying L/C/H number boxes, or the
// box's own text parsed as compositional color words. An alias to a color box
// is dereferenced first, so a `textColor` alias resolves like the box it points
// at rather than reading as colorless.
function readColorBoxValue(box: Box): Oklch | null {
  const target = derefBox(box);
  if (!target) return null;
  const oklchChild = target.children.find(c => c.title.trim().toLowerCase() === "oklch");
  if (oklchChild && !isPointer(oklchChild.box)) {
    const L = readNumberChild(oklchChild.box, "l");
    const C = readNumberChild(oklchChild.box, "c");
    const H = readNumberChild(oklchChild.box, "h");
    return L !== null && C !== null && H !== null ? { L, C, H } : null;
  }
  return parseColorWords(target.text);
}

// A color attribute (backgroundColor / textColor) is configured by a like-named
// child box. It applies to that box and inherits down to all descendants; the
// nearest level walking up the tree wins, so a child's own setting overrides an
// inherited one. When a box carries several like-named children, their colors
// are composed (blended in OKLab) rather than one being picked — so the result
// is a function of the visible boxes, not of the order they were created or
// whether any of them is an alias. Returns a CSS color string, or null if
// unset/unresolvable.
function resolveColorAttr(box: Box, attr: string): string | null {
  let cur: Box | null = box;
  while (cur !== null) {
    if (!isPointer(cur)) {
      const vals: Oklch[] = [];
      for (const c of cur.children) {
        if (c.title.trim() !== attr) continue;
        const val = readColorBoxValue(c.box);
        if (val) vals.push(val);
      }
      const composed = blendColors(vals);
      if (composed) return oklchToCss(composed);
    }
    cur = cur.parent;
  }
  return null;
}

// Applies a box's resolved background/text colors to its rendered surfaces.
function applyBoxColors(box: Box, bgEl: HTMLElement, fgEl: HTMLElement): void {
  const bg = resolveColorAttr(box, "backgroundColor");
  const fg = resolveColorAttr(box, "textColor");
  if (bg) bgEl.style.background = bg;
  if (fg) fgEl.style.color = fg;
}

function buildSvgLayer(box: RegularBox): HTMLElement {
  const layer = document.createElement("div");
  layer.className = "box-svg-layer";
  layer.innerHTML = box.text;
  return layer;
}

function buildMarkdownLayer(box: RegularBox): HTMLElement {
  const layer = document.createElement("div");
  layer.className = "box-markdown-layer";
  layer.innerHTML = marked.parse(box.text) as string;
  return layer;
}

function buildRenderLayer(box: RegularBox): HTMLElement {
  const mode = getBoxRenderMode(box);
  return mode === "markdown" ? buildMarkdownLayer(box) : buildSvgLayer(box);
}

function buildRenderToggleBtn(box: RegularBox, rawToggleId = box.id): HTMLButtonElement | null {
  const mode = getBoxRenderMode(box);
  if (mode === "text") return null;
  const isRaw = rawViewBoxIds.has(rawToggleId);
  const btn = document.createElement("button");
  btn.title = isRaw ? `render as ${mode}` : "show raw source";
  btn.textContent = isRaw ? mode : "raw";
  if (!isRaw) btn.classList.add("box-btn-rendering");
  btn.onclick = () => {
    if (rawViewBoxIds.has(rawToggleId)) rawViewBoxIds.delete(rawToggleId);
    else rawViewBoxIds.add(rawToggleId);
    render();
  };
  return btn;
}

export function mount(app: HTMLElement): void {
  console.log("[consender] mount called, app el:", app?.id);
  appEl = app;

  helpEl = document.createElement("div");
  helpEl.className = "help-bar";
  helpEl.style.display = "none";
  document.body.appendChild(helpEl);

  let loaded: { root: Box; worldId: string };
  try {
    loaded = loadOrInit();
  } catch (err) {
    console.error("[consender] loadOrInit threw:", err);
    return;
  }
  root = loaded.root;
  worldId = loaded.worldId;
  console.log("[consender] loaded state: worldId=", worldId, "root.id=", root?.id, "root type=", root && ("pointerToId" in root ? "pointer" : "regular"));
  render();

  const layoutMq = window.matchMedia("(min-width: 600px)");
  layoutMq.addEventListener("change", () => render());

  document.addEventListener("keydown", (e: KeyboardEvent) => {
    if (e.ctrlKey && e.key === "z") {
      e.preventDefault();
      const world = findBox(root, worldId);
      if (world) {
        const result = undoBox(world, root, worldId);
        root = result.root;
        worldId = result.worldId;
        selectedBoxIds.clear();
        render();
      }
    } else if (e.ctrlKey && (e.key === "y" || e.key === "Z")) {
      e.preventDefault();
      const world = findBox(root, worldId);
      if (world) {
        const result = redoBox(world, root, worldId);
        root = result.root;
        worldId = result.worldId;
        selectedBoxIds.clear();
        render();
      }
    }
  });
}

function debugLogRenderedWidths(): void {
  requestAnimationFrame(() => {
    document.querySelectorAll<HTMLElement>(".box-icon").forEach(el => {
      const label = el.querySelector(".box-icon-label")?.textContent ?? "?";
      const r = el.getBoundingClientRect();
      console.log(`[box-icon] "${label}" rendered w=${r.width.toFixed(1)} h=${r.height.toFixed(1)}`);
    });
    document.querySelectorAll<HTMLElement>(".mobile-chip").forEach(el => {
      const label = el.querySelector(".mobile-chip-label")?.textContent ?? "?";
      const hasRunBtn = !!el.querySelector(".box-run-btn");
      const r = el.getBoundingClientRect();
      const labelEl = el.querySelector<HTMLElement>(".mobile-chip-label");
      const labelR = labelEl?.getBoundingClientRect();
      console.log(`[mobile-chip] "${label}" hasRunBtn=${hasRunBtn} chip-w=${r.width.toFixed(1)} label-w=${labelR ? labelR.width.toFixed(1) : "?"}`);
    });
  });
}

function render(): void {
  console.log("[consender] render: worldId=", worldId);
  const world = findBox(root, worldId);
  if (!world || isPointer(world)) {
    console.warn("[consender] render: world not found or is pointer, worldId=", worldId, "found=", world);
    return;
  }
  occludingBoxIds = new Set();
  collectOccluders(world, occludingBoxIds);
  recomputeFocusParent();
  appEl.innerHTML = "";
  try {
    appEl.appendChild(buildWorld(world));
  } catch (err) {
    console.error("[consender] buildWorld threw:", err);
  }
  updateHelpBar();
  if (DEBUG) debugLogRenderedWidths();
}

function buildWorld(box: RegularBox): HTMLElement {
  console.log("[consender] buildWorld: box.id=", box.id, "children=", !("pointerToId" in box) && box.children.length);
  const el = document.createElement("div");
  el.className = "box-fullscreen";

  const bar = document.createElement("div");
  bar.className = "box-titlebar";

  const crumb = buildCrumb(box);

  const newBtn = document.createElement("button");
  newBtn.textContent = "+ box";
  newBtn.onclick = () => {
    const op = mkAddBox(box, window.innerWidth, window.innerHeight - WINDOW_BAR_H);
    const result = recordOn(root, worldId, op);
    root = result.root;
    worldId = result.worldId;
    render();
  };

  const outBtn = document.createElement("button");
  outBtn.textContent = "zoom out";
  outBtn.onclick = () => {
    if (box.parent) {
      worldId = box.parent.id;
      persist(root, worldId);
      render();
    } else {
      const op = mkWrapInParent(box);
      const result = recordOn(root, worldId, op);
      root = result.root;
      worldId = result.worldId;
      render();
    }
  };

  const zoomSelBtn = document.createElement("button");
  zoomSelBtn.textContent = "zoom sel";
  zoomSelBtn.className = "zoom-sel-btn";
  zoomSelBtn.title = "zoom to selection";
  zoomSelBtn.disabled = selectedBoxIds.size === 0;
  zoomSelBtn.onclick = () => {
    const target = findZoomToSelectionTarget();
    if (!target) return;
    worldId = target.id;
    persist(root, worldId);
    render();
  };

  const worldScript = getBoxScript(box);
  let runBtn: HTMLButtonElement | null = null;
  if (worldScript !== null) {
    runBtn = document.createElement("button");
    runBtn.title = "run script";
    runBtn.textContent = "▶";
    runBtn.disabled = worldScript.length === 0;
    runBtn.addEventListener("pointerdown", (e: PointerEvent) => {
      if (focusedBoxId === null) { focusedBoxId = box.id; updateFocusHighlight(); }
      e.stopPropagation();
    });
    runBtn.onclick = () => {
      if (!worldScript) return;
      if (focusedBoxId === null) { focusedBoxId = box.id; updateFocusHighlight(); }
      const result = runScript(worldScript, root, worldId, selectedBoxIds, focusedBoxId, box.id);
      root = result.root;
      worldId = result.worldId;
      render();
    };
  }

  const isRawMode = getBoxRenderMode(box) === "text" || rawViewBoxIds.has(box.id);
  let undoBtn: HTMLButtonElement | null = null;
  let redoBtn: HTMLButtonElement | null = null;
  if (isRawMode) {
    undoBtn = document.createElement("button");
    undoBtn.title = "undo";
    undoBtn.textContent = "↩";
    undoBtn.disabled = !canUndo(box, root);
    undoBtn.onclick = () => {
      const result = undoBox(box, root, worldId);
      root = result.root;
      worldId = result.worldId;
      selectedBoxIds.clear();
      render();
    };

    redoBtn = document.createElement("button");
    redoBtn.title = "redo";
    redoBtn.textContent = "↪";
    redoBtn.disabled = box.redoStack.length === 0;
    redoBtn.onclick = () => {
      const result = redoBox(box, root, worldId);
      root = result.root;
      worldId = result.worldId;
      selectedBoxIds.clear();
      render();
    };
  }

  const textBtn = document.createElement("button");
  textBtn.title = "edit text";
  textBtn.textContent = "T";
  if (box.text) textBtn.classList.add("box-btn-has-text");

  const renderToggle = buildRenderToggleBtn(box);
  const modeSwitcher = buildModeSwitcher();

  if (isMobileLayout()) {
    bar.classList.add("box-titlebar-mobile");

    const row1 = document.createElement("div");
    row1.className = "mobile-world-bar-row";
    row1.appendChild(crumb);
    row1.appendChild(outBtn);
    row1.appendChild(zoomSelBtn);

    const row2 = document.createElement("div");
    row2.className = "mobile-world-bar-row";
    row2.appendChild(newBtn);
    if (runBtn) row2.appendChild(runBtn);
    if (undoBtn) row2.appendChild(undoBtn);
    if (redoBtn) row2.appendChild(redoBtn);
    row2.appendChild(textBtn);
    if (renderToggle) row2.appendChild(renderToggle);
    row2.appendChild(modeSwitcher);

    bar.appendChild(row1);
    bar.appendChild(row2);
  } else {
    bar.appendChild(crumb);
    bar.appendChild(newBtn);
    bar.appendChild(outBtn);
    bar.appendChild(zoomSelBtn);
    if (runBtn) bar.appendChild(runBtn);
    if (undoBtn) bar.appendChild(undoBtn);
    if (redoBtn) bar.appendChild(redoBtn);
    bar.appendChild(textBtn);
    if (renderToggle) bar.appendChild(renderToggle);
    bar.appendChild(modeSwitcher);
  }

  el.appendChild(bar);

  const content = document.createElement("div");
  content.className = "box-content";
  content.style.touchAction = "none";
  applyBoxColors(box, content, content);

  content.addEventListener("pointerdown", () => {
    if (focusedBoxId !== null) { focusedBoxId = null; updateFocusHighlight(); }
    if (mode === "select" && selectedBoxIds.size > 0) { selectedBoxIds.clear(); updateSelection(); }
  });

  const isRenderedWorld = getBoxRenderMode(box) !== "text" && !rawViewBoxIds.has(box.id);
  if (!isRenderedWorld) {
    if (isMobileLayout()) {
      content.appendChild(buildStackList(box));
    } else {
      // Children in the world use the full viewport as their parent body rect.
      // WINDOW_BAR_H approximates the world title bar height.
      const worldBodyRect: ScreenRect = {
        x: 0, y: WINDOW_BAR_H,
        w: window.innerWidth, h: window.innerHeight - WINDOW_BAR_H,
      };
      for (const { box: child } of box.children) {
        content.appendChild(child.display === "icon" ? buildIcon(child) : buildWindow(child, worldBodyRect));
      }
    }
  }
  if (!isMobileLayout()) {
    makeLassoGesture(content, box);
  }
  if (box.text) {
    if (isRenderedWorld) {
      content.insertBefore(buildRenderLayer(box), content.firstChild);
    } else if (!isMobileLayout()) {
      // Mobile stacking view renders world text inside buildStackList.
      const tl = buildTextLayer(box, window.innerWidth, window.innerHeight - 48);
      tl.dataset.worldTextLayer = "1";
      content.insertBefore(tl, content.firstChild);
    }
  }
  el.appendChild(content);

  textBtn.onclick = () => {
    mountTextEditor(content, box);
  };

  return el;
}

function buildCrumb(box: Box): HTMLElement {
  const el = document.createElement("div");
  el.className = "breadcrumb";

  const path: Box[] = [];
  let b: Box | null = box;
  while (b) { path.unshift(b); b = b.parent; }

  path.forEach((ancestor, i) => {
    if (i > 0) {
      const sep = document.createElement("span");
      sep.className = "crumb-sep";
      sep.textContent = " › ";
      el.appendChild(sep);
    }
    const span = document.createElement("span");
    span.textContent = getBoxTitle(ancestor);
    if (i < path.length - 1) {
      span.className = "crumb-link";
      span.onclick = () => {
        worldId = ancestor.id;
        persist(root, worldId);
        render();
      };
    } else {
      span.className = "crumb-current";
    }
    el.appendChild(span);
  });

  return el;
}

// Returns the single-word text value for icon display, or null if not applicable.
// Only applies when box has no children and its text is exactly one non-whitespace word.
function iconValueWord(box: Box): string | null {
  if (isPointer(box)) return null;
  const trimmed = box.text.trim();
  if (trimmed.length === 0 || /\s/.test(trimmed) || box.children.length > 0) return null;
  return trimmed;
}

function buildIcon(box: Box): HTMLElement {
  const el = document.createElement("div");
  el.className = isPointer(box) ? "box-icon box-pointer" : "box-icon";
  el.style.left = `${box.x}px`;
  el.style.top = `${box.y}px`;

  applyBoxColors(box, el, el);

  const toggleBtn = document.createElement("button");
  toggleBtn.className = "box-expand-toggle";
  toggleBtn.title = "expand";
  toggleBtn.textContent = "›";
  toggleBtn.onclick = () => {
    const result = recordOn(root, worldId, mkSetDisplay(box, "window"));
    root = result.root;
    worldId = result.worldId;
    render();
  };
  el.appendChild(toggleBtn);

  const label = document.createElement("span");
  label.className = "box-icon-label";
  label.textContent = getBoxTitle(box);
  el.appendChild(label);

  const value = iconValueWord(box);
  if (value !== null) {
    const sep = document.createElement("span");
    sep.className = "box-icon-sep";
    sep.textContent = ":";
    el.appendChild(sep);
    const valueSpan = document.createElement("span");
    valueSpan.className = "box-icon-value";
    valueSpan.textContent = value;
    el.appendChild(valueSpan);
  }

  const iconScript = getBoxScript(box);
  if (iconScript !== null) {
    const runBtn = document.createElement("button");
    runBtn.className = "box-run-btn";
    runBtn.title = "run script";
    runBtn.textContent = "▶";
    runBtn.disabled = iconScript.length === 0;
    runBtn.onclick = () => {
      if (!iconScript) return;
      const result = runScript(iconScript, root, worldId, selectedBoxIds, focusedBoxId, box.id);
      root = result.root;
      worldId = result.worldId;
      render();
    };
    el.appendChild(runBtn);
  }

  el.dataset.boxId = box.id;
  const policy = resolveToolbarPolicy(box);
  el.dataset.toolbarPolicy = policy;
  if (selectedBoxIds.has(box.id)) el.classList.add("box-selected");
  if (focusedBoxId === box.id) el.classList.add("box-focused");
  if (focusedParentBoxId === box.id) el.classList.add("box-focus-parent");
  if (occludingBoxIds.has(box.id)) el.classList.add("box-occluding");
  el.addEventListener("pointerdown", (e: PointerEvent) => {
    const onButton = !!(e.target as HTMLElement).closest("button");
    const wasFocused = focusedBoxId === box.id;
    if (!wasFocused && !onButton) { focusedBoxId = box.id; updateFocusHighlight(); }
    if (!onButton && mode === "select") {
      if (selectedBoxIds.has(box.id)) selectedBoxIds.delete(box.id);
      else selectedBoxIds.add(box.id);
      updateSelection();
    }
    // Eat the click so buttons hidden by focus policy don't fire on the focus-gaining tap.
    if (!wasFocused && policy === "focus" && !onButton) {
      el.addEventListener("click", (ce) => ce.stopPropagation(), { capture: true, once: true });
    }
    e.stopPropagation();
  });

  makeDraggable(el, box);
  return el;
}

const WINDOW_BAR_H = 44;
const MIN_BODY_W = 120;
const MIN_BODY_H = 50;
const BODY_PAD = 6;
const TEXT_SIZE = 13;
const LINE_H = Math.ceil(TEXT_SIZE * 1.55);

// Returns horizontal free spans [start, end] at a given text-line band,
// after subtracting the footprints of all child boxes (plus a small gap).
function freeSpans(
  lineY: number,
  minX: number, maxX: number,
  regions: Array<{ x: number; y: number; w: number; h: number }>
): Array<[number, number]> {
  const GAP = 4;
  let spans: Array<[number, number]> = [[minX, maxX]];
  for (const r of regions) {
    if (r.y + r.h <= lineY || r.y >= lineY + LINE_H) continue;
    const rx = r.x - GAP, re = r.x + r.w + GAP;
    const next: Array<[number, number]> = [];
    for (const [sx, ex] of spans) {
      if (re <= sx || rx >= ex) { next.push([sx, ex]); continue; }
      if (sx < rx) next.push([sx, rx]);
      if (re < ex) next.push([re, ex]);
    }
    spans = next;
  }
  return spans;
}

// ---- cursors (rendered program counters / edit points) ----

// Fallback color when a cursor carries no color of its own. Per-agent cursors
// will each supply their own color; a lone cursor uses this.
const DEFAULT_CURSOR_COLOR = "#1c7ed6";

// Distance from a text line's top (the `top` we position .box-text spans at) down
// to the glyph baseline, given the .box-text line-height of 1.55. The line box is
// LINE_H tall with the em vertically centered, so the baseline sits at the top
// leading plus the font ascent (~0.8em for our monospace stack).
const TEXT_BASELINE = (LINE_H - TEXT_SIZE) / 2 + TEXT_SIZE * 0.8;
// Staple/U marker geometry: a touch wider than tall so it reads as a staple.
const STAPLE_W = Math.round(TEXT_SIZE * 0.62);
const STAPLE_H = Math.round(TEXT_SIZE * 0.7);
// Clearance kept between a line-start / trailing staple and the adjacent glyph.
const STAPLE_GAP = 2;
// Width of the synthetic hit zone for the leading/trailing insertion gaps.
const GAP_HIT_W = 12;

function wordCount(text: string): number {
  return text.split(/\s+/).filter(Boolean).length;
}

function resolveCursorColor(cursor: Cursor): string {
  if (!cursor.color) return DEFAULT_CURSOR_COLOR;
  const oklch = parseColorWords(cursor.color);
  return oklch ? oklchToCss(oklch) : cursor.color;
}

function anchorsEqual(a: CursorAnchor, b: CursorAnchor): boolean {
  if (a.kind === "gap" && b.kind === "gap") return a.index === b.index;
  if (a.kind === "span" && b.kind === "span") return a.start === b.start && a.end === b.end;
  return false;
}

// Place (or, when it matches the box's existing single cursor, clear) a cursor.
// Cursor placement is navigation, so it persists but is not pushed on the undo
// stack. Replaces any existing cursors — the initial deliverable is single-cursor.
function placeCursor(box: RegularBox, anchor: CursorAnchor): void {
  const existing = box.cursors?.[0];
  if (box.cursors?.length === 1 && existing && anchorsEqual(existing.anchor, anchor)) {
    box.cursors = undefined;
  } else {
    box.cursors = [{ anchor, color: DEFAULT_CURSOR_COLOR }];
  }
  persist(root, worldId);
  render();
}

// After the text changes, keep any cursors addressing valid positions. Word
// indices shift on edit, so clamp gaps into 0..N and drop spans that fall off
// the end; an empty box has no positions, so cursors are cleared.
function clampCursors(box: RegularBox): void {
  if (!box.cursors || box.cursors.length === 0) return;
  const n = wordCount(box.text);
  if (n === 0) { box.cursors = undefined; return; }
  const kept = box.cursors.filter(c => {
    if (c.anchor.kind === "gap") {
      c.anchor.index = Math.max(0, Math.min(c.anchor.index, n));
      return true;
    }
    if (c.anchor.start >= n) return false;
    c.anchor.start = Math.max(0, c.anchor.start);
    c.anchor.end = Math.min(c.anchor.end, n - 1);
    return c.anchor.start <= c.anchor.end;
  });
  box.cursors = kept.length > 0 ? kept : undefined;
}

// ---- cursor <-> text-editor caret bridge ----
//
// The cursor addresses words; the <textarea> addresses characters. These map
// between the two so an edit can start at the cursor and the cursor can follow
// where the edit ends. Word tokenization here (maximal non-space runs) matches
// the whitespace splitting used everywhere else.

function wordCharRanges(text: string): Array<{ start: number; end: number }> {
  const ranges: Array<{ start: number; end: number }> = [];
  const re = /\S+/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) ranges.push({ start: m.index, end: m.index + m[0].length });
  return ranges;
}

// Character range to pre-select in the editor for a cursor: a span selects its
// words; a gap collapses to a caret at the word boundary it sits before.
function cursorToSelection(text: string, cursor: Cursor): [number, number] {
  const r = wordCharRanges(text);
  if (r.length === 0) return [text.length, text.length];
  const a = cursor.anchor;
  if (a.kind === "span") {
    const s = Math.max(0, Math.min(a.start, r.length - 1));
    const e = Math.max(s, Math.min(a.end, r.length - 1));
    return [r[s].start, r[e].end];
  }
  if (a.index <= 0) return [r[0].start, r[0].start];
  if (a.index >= r.length) return [r[r.length - 1].end, r[r.length - 1].end];
  return [r[a.index].start, r[a.index].start];
}

// Where the editor caret/selection ended up, expressed as a cursor: a non-empty
// selection becomes a span over the words it touches; a collapsed caret becomes
// a gap at the nearest word boundary (mid-word snaps to the closer side).
function selectionToCursor(text: string, selStart: number, selEnd: number): CursorAnchor | null {
  const r = wordCharRanges(text);
  if (r.length === 0) return null;

  if (selStart !== selEnd) {
    let first = -1, last = -1;
    for (let i = 0; i < r.length; i++) {
      if (r[i].start < selEnd && selStart < r[i].end) { if (first === -1) first = i; last = i; }
    }
    if (first !== -1) return { kind: "span", start: first, end: last };
    // Selection spans only whitespace: fall through to the collapsed-caret case.
    selEnd = selStart;
  }

  const c = selStart;
  if (c <= r[0].start) return { kind: "gap", index: 0 };
  if (c >= r[r.length - 1].end) return { kind: "gap", index: r.length };
  for (let i = 0; i < r.length; i++) {
    if (c <= r[i].start) return { kind: "gap", index: i };       // in the gap before word i
    if (c < r[i].end) {                                          // inside word i
      return { kind: "gap", index: (c - r[i].start) <= (r[i].end - c) ? i : i + 1 };
    }
  }
  return { kind: "gap", index: r.length };
}

// Opens the desktop text editor for a box, replacing the host's content with a
// <textarea>. The box's cursor (if any) drives the edit: it seeds the caret /
// selection on open, and on commit the final caret / selection becomes the
// box's cursor — so editing at the cursor is the round trip. A box with no
// cursor edits exactly as before. Cursor sync is navigation and is not recorded
// on the undo stack (only the text change is).
function mountTextEditor(host: HTMLElement, box: RegularBox): void {
  const existing = host.querySelector(".box-text-editor") as HTMLTextAreaElement | null;
  if (existing) { existing.focus(); return; }
  host.innerHTML = "";

  const ta = document.createElement("textarea");
  ta.className = "box-text-editor";
  ta.value = box.text;
  ta.placeholder = "Enter text…";

  const prevText = box.text;
  const seedCursor = box.cursors?.[0];
  let done = false;

  const commit = (): void => {
    if (done) return;
    done = true;
    if (ta.value !== prevText) {
      const result = recordOn(root, worldId, mkSetBoxText(box, ta.value));
      root = result.root;
      worldId = result.worldId;
    }
    // When the edit was cursor-driven, the cursor follows the caret to wherever
    // editing ended; otherwise just keep any cursor in valid range.
    if (seedCursor) {
      const anchor = selectionToCursor(box.text, ta.selectionStart, ta.selectionEnd);
      box.cursors = anchor ? [{ anchor, color: seedCursor.color }] : undefined;
    } else {
      clampCursors(box);
    }
    persist(root, worldId);
    render();
  };

  ta.addEventListener("blur", commit);
  ta.addEventListener("keydown", (ke: KeyboardEvent) => {
    ke.stopPropagation();
    if (ke.key === "Escape") { ke.preventDefault(); done = true; render(); }
  });

  host.appendChild(ta);
  ta.focus();
  if (seedCursor) {
    const [s, e] = cursorToSelection(box.text, seedCursor);
    ta.setSelectionRange(s, e);
  }
}

// Builds the text overlay layer for a box that has text content.
// Child boxes keep their absolute positions; text fills the gaps.
// bodyW/bodyH default to the box's own stored size; pass larger values for fullscreen.
function buildTextLayer(box: RegularBox, bodyW = box.w, bodyH = box.h - WINDOW_BAR_H): HTMLElement {
  const layer = document.createElement("div");
  layer.style.cssText = "position:absolute;inset:0;overflow:hidden;pointer-events:none;";

  // Use canvas for accurate monospace glyph measurement.
  const cvs = document.createElement("canvas");
  const ctx = cvs.getContext("2d");
  if (!ctx) return layer;
  ctx.font = `${TEXT_SIZE}px ui-monospace, Menlo, Consolas, monospace`;

  const regions = box.children.map(({ box: c }) => ({
    x: c.x,
    y: c.y,
    w: c.display === "window" ? c.w : iconWidth(c),
    h: c.display === "window" ? c.h : ICON_OCCLUSION_H,
  }));

  // Split into paragraphs on newlines; each paragraph word-wraps independently.
  const paraWords = box.text.replace(/\r\n|\r/g, "\n").split("\n").map(p => p.split(/\s+/).filter(Boolean));
  let pIdx = 0;
  let wIdx = 0;

  // Pixel x-range and line-top of each rendered word, indexed by its flat word
  // index (the same index cursors and computeTextMigration use). Words clipped
  // by overflow are left undefined; cursors on them simply don't render.
  const wordPositions: Array<{ x0: number; x1: number; y: number } | undefined> = [];
  const totalWords = paraWords.reduce((n, p) => n + p.length, 0);
  let gIdx = 0;

  // In "act" mode the text becomes an edit surface: tapping a word puts the
  // cursor on it (underline), tapping a between-word gap puts the cursor there
  // (staple). Decorations always render; only the hit zones are mode-gated.
  const interactive = mode === "act";
  const addHit = (x: number, w: number, top: number, anchor: CursorAnchor): void => {
    if (w <= 0) return;
    const hz = document.createElement("div");
    hz.className = "box-cursor-hit";
    hz.style.cssText = `position:absolute;left:${x}px;top:${top}px;width:${w}px;height:${LINE_H}px;pointer-events:auto;cursor:pointer;`;
    hz.addEventListener("pointerdown", e => e.stopPropagation());
    hz.addEventListener("click", e => { e.stopPropagation(); placeCursor(box, anchor); });
    layer.appendChild(hz);
  };

  for (let y = BODY_PAD; pIdx < paraWords.length && y + LINE_H <= bodyH - BODY_PAD; y += LINE_H) {
    if (paraWords[pIdx].length === 0) { pIdx++; continue; }
    const spans = freeSpans(y, BODY_PAD, bodyW - BODY_PAD, regions);
    for (const [sx, ex] of spans) {
      const avail = ex - sx;
      if (avail < TEXT_SIZE * 2) continue;
      const lineWords: string[] = [];
      const lineMeta: Array<{ index: number; x0: number; x1: number }> = [];
      let lineW = 0;
      while (wIdx < paraWords[pIdx].length) {
        const word = paraWords[pIdx][wIdx];
        const sep = lineWords.length > 0 ? " " : "";
        const cw = ctx.measureText(sep + word).width;
        if (lineWords.length > 0 && lineW + cw > avail) break;
        const sepW = lineWords.length > 0 ? ctx.measureText(" ").width : 0;
        const x0 = sx + lineW + sepW;
        const x1 = x0 + (cw - sepW);
        lineMeta.push({ index: gIdx, x0, x1 });
        wordPositions[gIdx] = { x0, x1, y };
        gIdx++;
        wIdx++;
        lineWords.push(word);
        lineW += cw;
      }
      const endOfParagraph = wIdx >= paraWords[pIdx].length;
      if (endOfParagraph) { pIdx++; wIdx = 0; }
      if (lineWords.length > 0) {
        const s = document.createElement("span");
        s.className = "box-text";
        s.style.cssText = `position:absolute;left:${sx}px;top:${y}px;white-space:nowrap;`;
        s.textContent = lineWords.join(" ");
        layer.appendChild(s);
      }
      if (interactive && lineMeta.length > 0) {
        for (const m of lineMeta) addHit(m.x0, m.x1 - m.x0, y, { kind: "span", start: m.index, end: m.index });
        // Each between-word gap belongs to the word to its right (gap index ==
        // right word's index), so it is emitted exactly once across all lines.
        for (let k = 1; k < lineMeta.length; k++) {
          addHit(lineMeta[k - 1].x1, lineMeta[k].x0 - lineMeta[k - 1].x1, y, { kind: "gap", index: lineMeta[k].index });
        }
        const first = lineMeta[0];
        if (first.index === 0) addHit(Math.max(0, first.x0 - GAP_HIT_W), Math.min(GAP_HIT_W, first.x0), y, { kind: "gap", index: 0 });
        const last = lineMeta[lineMeta.length - 1];
        if (last.index === totalWords - 1) addHit(last.x1, GAP_HIT_W, y, { kind: "gap", index: totalWords });
      }
      if (endOfParagraph || pIdx >= paraWords.length) break;
    }
  }

  for (const cursor of box.cursors ?? []) {
    const color = resolveCursorColor(cursor);
    const a = cursor.anchor;
    if (a.kind === "span") {
      for (let i = a.start; i <= a.end; i++) {
        const wp = wordPositions[i];
        if (!wp) continue;
        const u = document.createElement("div");
        u.className = "box-cursor-underline";
        u.style.cssText = `left:${wp.x0}px;top:${wp.y + TEXT_BASELINE + 1}px;width:${Math.max(1, wp.x1 - wp.x0)}px;background:${color};`;
        layer.appendChild(u);
      }
    } else {
      // Sit the staple in the whitespace the gap represents, not on a glyph.
      const at = wordPositions[a.index];        // word after the gap, if any
      const prev = wordPositions[a.index - 1];  // word before the gap, if any
      let cx: number, gy: number;
      if (at && prev && at.y === prev.y) {
        cx = (prev.x1 + at.x0) / 2;                   // centered in the space between two words
        gy = at.y;
      } else if (at) {
        cx = at.x0 - STAPLE_W / 2 - STAPLE_GAP;       // line start (leading gap or a wrap): just before the word
        gy = at.y;
      } else if (prev) {
        cx = prev.x1 + STAPLE_W / 2 + STAPLE_GAP;     // trailing gap: just after the last word
        gy = prev.y;
      } else {
        continue;
      }
      const st = document.createElement("div");
      st.className = "box-cursor-staple";
      st.style.cssText = `left:${cx - STAPLE_W / 2}px;top:${gy + TEXT_BASELINE - STAPLE_H}px;width:${STAPLE_W}px;height:${STAPLE_H}px;border-color:${color};`;
      layer.appendChild(st);
    }
  }

  return layer;
}

function buildStackCard(box: Box): HTMLElement {
  let pointerTarget: RegularBox | null = null;
  let effectiveBox: RegularBox | null;
  if (isPointer(box)) {
    const found = findBox(root, box.pointerToId);
    pointerTarget = (found && !isPointer(found)) ? found : null;
    effectiveBox = pointerTarget;
    if (pointerTarget) box.pointerPath = getBoxPathString(pointerTarget);
  } else {
    effectiveBox = box;
  }

  const card = document.createElement("div");
  card.className = isPointer(box) ? "mobile-card mobile-card-pointer" : "mobile-card";
  card.dataset.boxId = box.id;
  if (selectedBoxIds.has(box.id)) card.classList.add("box-selected");
  if (focusedBoxId === box.id) card.classList.add("box-focused");
  if (focusedParentBoxId === box.id) card.classList.add("box-focus-parent");

  card.addEventListener("pointerdown", (e: PointerEvent) => {
    const onButton = !!(e.target as HTMLElement).closest("button");
    if (!onButton) {
      const wasFocused = focusedBoxId === box.id;
      if (!wasFocused) { focusedBoxId = box.id; updateFocusHighlight(); }
      if (mode === "select") {
        if (selectedBoxIds.has(box.id)) selectedBoxIds.delete(box.id);
        else selectedBoxIds.add(box.id);
        updateSelection();
      }
    }
    e.stopPropagation();
  });

  const bar = document.createElement("div");
  bar.className = "mobile-card-bar";

  const cardToggleBtn = document.createElement("button");
  cardToggleBtn.className = "box-expand-toggle";
  if (box.display === "icon") {
    cardToggleBtn.title = "expand";
    cardToggleBtn.textContent = "›";
    cardToggleBtn.onclick = () => {
      const result = recordOn(root, worldId, mkSetDisplay(box, "window"));
      root = result.root;
      worldId = result.worldId;
      render();
    };
  } else {
    cardToggleBtn.title = "collapse";
    cardToggleBtn.textContent = "⌄";
    cardToggleBtn.onclick = () => {
      const result = recordOn(root, worldId, mkSetDisplay(box, "icon"));
      root = result.root;
      worldId = result.worldId;
      render();
    };
  }
  bar.appendChild(cardToggleBtn);

  if (isPointer(box)) {
    const glyph = document.createElement("span");
    glyph.className = "box-pointer-glyph";
    glyph.textContent = "→";
    bar.appendChild(glyph);
  }

  const label = document.createElement("span");
  label.className = "mobile-card-label";
  label.textContent = getBoxTitle(box);
  bar.appendChild(label);

  const ribbon = document.createElement("div");
  ribbon.className = "box-ribbon";

  const mobileScript = effectiveBox && !isPointer(box) ? getBoxScript(effectiveBox) : null;
  if (mobileScript !== null) {
    const runBtn = document.createElement("button");
    runBtn.title = "run script";
    runBtn.textContent = "▶";
    runBtn.disabled = mobileScript.length === 0;
    runBtn.addEventListener("pointerdown", (e: PointerEvent) => {
      if (focusedBoxId === null) { focusedBoxId = box.id; updateFocusHighlight(); }
      e.stopPropagation();
    });
    runBtn.onclick = () => {
      if (!mobileScript) return;
      if (focusedBoxId === null) { focusedBoxId = box.id; updateFocusHighlight(); }
      const result = runScript(mobileScript, root, worldId, selectedBoxIds, focusedBoxId);
      root = result.root;
      worldId = result.worldId;
      render();
    };
    ribbon.appendChild(runBtn);
  }

  const fullBtn = document.createElement("button");
  if (isPointer(box) && pointerTarget) {
    fullBtn.title = "go to referenced box";
    fullBtn.textContent = "⤢";
    fullBtn.onclick = () => {
      worldId = pointerTarget!.parent ? pointerTarget!.parent.id : pointerTarget!.id;
      focusedBoxId = pointerTarget!.id;
      persist(root, worldId);
      render();
    };
  } else {
    fullBtn.title = "zoom in";
    fullBtn.textContent = "⛶";
    fullBtn.onclick = () => {
      worldId = box.id;
      persist(root, worldId);
      render();
    };
  }
  ribbon.appendChild(fullBtn);

  const renameBtn = document.createElement("button");
  renameBtn.title = "rename";
  renameBtn.textContent = "✎";
  renameBtn.onclick = () => {
    const newTitle = window.prompt("Title:", getBoxTitle(box));
    if (newTitle !== null) {
      const result = recordOn(root, worldId, mkRenameBox(box, newTitle.trim()));
      root = result.root;
      worldId = result.worldId;
      render();
    }
  };
  ribbon.appendChild(renameBtn);

  let textBtn: HTMLButtonElement | null = null;
  if (effectiveBox && box.display !== "icon") {
    textBtn = document.createElement("button");
    textBtn.title = "edit text";
    textBtn.textContent = "T";
    if (effectiveBox.text) textBtn.classList.add("box-btn-has-text");
    ribbon.appendChild(textBtn);
  }

  const renderToggle = (effectiveBox && box.display !== "icon") ? buildRenderToggleBtn(effectiveBox, box.id) : null;
  if (renderToggle) ribbon.appendChild(renderToggle);

  const delBtn = document.createElement("button");
  delBtn.title = isPointer(box) ? "unlink" : "delete";
  delBtn.textContent = "✕";
  delBtn.onclick = () => {
    if (!box.parent) return;
    deselectSubtree(box);
    const op = mkRemoveBox(box);
    const result = recordOn(root, worldId, op);
    root = result.root;
    worldId = result.worldId;
    render();
  };
  ribbon.appendChild(delBtn);

  bar.appendChild(ribbon);
  card.appendChild(bar);

  if (box.display === "icon") {
    card.classList.add("mobile-card-collapsed");
    return card;
  }

  const body = document.createElement("div");
  body.className = "mobile-card-body";

  if (isPointer(box) && !pointerTarget) {
    const msg = document.createElement("div");
    msg.className = "box-pointer-missing";
    msg.textContent = "⚠ reference not found";
    if (box.pointerPath) {
      const pathEl = document.createElement("div");
      pathEl.className = "box-pointer-missing-path";
      pathEl.textContent = box.pointerPath;
      msg.appendChild(pathEl);
    }
    body.appendChild(msg);
  } else if (effectiveBox) {
    applyBoxColors(box, body, body);
    const isRendered = getBoxRenderMode(effectiveBox) !== "text" && !rawViewBoxIds.has(box.id);

    if (effectiveBox.text) {
      if (isRendered) {
        body.appendChild(buildRenderLayer(effectiveBox));
      } else {
        const textEl = document.createElement("div");
        textEl.className = "mobile-card-text";
        textEl.textContent = effectiveBox.text;
        body.appendChild(textEl);
      }
    }

    if (effectiveBox.children.length > 0) {
      const nested = document.createElement("div");
      nested.className = "mobile-card-children";
      for (const { box: child } of effectiveBox.children) {
        nested.appendChild(child.display === "icon" ? buildStackChip(child) : buildStackCard(child));
      }
      body.appendChild(nested);
    }

    if (textBtn) {
      const textTarget = effectiveBox;
      textBtn.onclick = () => {
        const existing = body.querySelector(".box-text-editor") as HTMLTextAreaElement | null;
        if (existing) { existing.focus(); return; }
        body.innerHTML = "";

        const ta = document.createElement("textarea");
        ta.className = "box-text-editor mobile-text-editor";
        ta.value = textTarget.text;
        ta.placeholder = "Enter text…";

        const prevText = textTarget.text;
        let done = false;

        const commit = () => {
          if (done) return;
          done = true;
          if (ta.value !== prevText) {
            const result = recordOn(root, worldId, mkSetBoxText(textTarget, ta.value));
            root = result.root;
            worldId = result.worldId;
            clampCursors(textTarget);
            persist(root, worldId);
          }
          render();
        };

        ta.addEventListener("blur", commit);
        ta.addEventListener("keydown", (ke: KeyboardEvent) => {
          ke.stopPropagation();
          if (ke.key === "Escape") { ke.preventDefault(); done = true; render(); }
        });

        body.appendChild(ta);
        ta.focus();
      };
    }
  }

  card.appendChild(body);
  return card;
}

function buildStackChip(box: Box): HTMLElement {
  let pointerTarget: RegularBox | null = null;
  let effectiveBox: RegularBox | null;
  if (isPointer(box)) {
    const found = findBox(root, box.pointerToId);
    pointerTarget = (found && !isPointer(found)) ? found : null;
    effectiveBox = pointerTarget;
    if (pointerTarget) box.pointerPath = getBoxPathString(pointerTarget);
  } else {
    effectiveBox = box;
  }

  const chip = document.createElement("div");
  chip.className = isPointer(box) ? "mobile-chip mobile-chip-pointer" : "mobile-chip";
  chip.dataset.boxId = box.id;
  if (selectedBoxIds.has(box.id)) chip.classList.add("box-selected");
  if (focusedBoxId === box.id) chip.classList.add("box-focused");

  chip.addEventListener("pointerdown", (e: PointerEvent) => {
    const onButton = !!(e.target as HTMLElement).closest("button");
    if (!onButton) {
      const wasFocused = focusedBoxId === box.id;
      if (!wasFocused) { focusedBoxId = box.id; updateFocusHighlight(); }
      if (mode === "select") {
        if (selectedBoxIds.has(box.id)) selectedBoxIds.delete(box.id);
        else selectedBoxIds.add(box.id);
        updateSelection();
      }
    }
    e.stopPropagation();
  });

  if (isPointer(box)) {
    const glyph = document.createElement("span");
    glyph.textContent = "→";
    chip.appendChild(glyph);
  }

  const expandBtn = document.createElement("button");
  expandBtn.className = "box-expand-toggle";
  expandBtn.title = "expand";
  expandBtn.textContent = "›";
  expandBtn.onclick = () => {
    const result = recordOn(root, worldId, mkSetDisplay(box, "window"));
    root = result.root;
    worldId = result.worldId;
    render();
  };
  chip.appendChild(expandBtn);

  const label = document.createElement("span");
  label.className = "mobile-chip-label";
  label.textContent = getBoxTitle(box);
  chip.appendChild(label);

  const chipScript = effectiveBox ? getBoxScript(effectiveBox) : null;
  if (chipScript !== null) {
    const runBtn = document.createElement("button");
    runBtn.className = "box-run-btn";
    runBtn.textContent = "▶";
    runBtn.title = "run script";
    runBtn.disabled = chipScript.length === 0;
    runBtn.onclick = () => {
      if (!chipScript) return;
      const result = runScript(chipScript, root, worldId, selectedBoxIds, focusedBoxId);
      root = result.root;
      worldId = result.worldId;
      render();
    };
    chip.appendChild(runBtn);
  }

  return chip;
}

function buildStackList(parent: RegularBox): HTMLElement {
  const el = document.createElement("div");
  el.className = "mobile-stack";
  applyBoxColors(parent, el, el);

  if (parent.text) {
    const textEl = document.createElement("div");
    textEl.className = "mobile-world-text";
    textEl.textContent = parent.text;
    el.appendChild(textEl);
  }

  for (const { box: child } of parent.children) {
    el.appendChild(child.display === "icon" ? buildStackChip(child) : buildStackCard(child));
  }

  return el;
}

function buildWindow(box: Box, parentBodyRect: ScreenRect): HTMLElement {
  // Resolve effective content source: for a pointer box it's the target; for a
  // regular box it's itself. null means the pointer target wasn't found.
  let effectiveBox: RegularBox | null;
  let pointerTarget: RegularBox | null = null;
  if (isPointer(box)) {
    const found = findBox(root, box.pointerToId);
    pointerTarget = (found && !isPointer(found)) ? found : null;
    effectiveBox = pointerTarget;
    if (pointerTarget) {
      box.pointerPath = getBoxPathString(pointerTarget);
    }
  } else {
    effectiveBox = box;
  }

  // Screen rect of this box's body (below the title bar). Used to skip
  // children that fall outside the viewport, which terminates pointer cycles.
  const bodyRect: ScreenRect = {
    x: parentBodyRect.x + box.x,
    y: parentBodyRect.y + box.y + WINDOW_BAR_H,
    w: box.w,
    h: box.h - WINDOW_BAR_H,
  };
  const bodyVisible = (
    bodyRect.x < window.innerWidth && bodyRect.x + bodyRect.w > 0 &&
    bodyRect.y < window.innerHeight && bodyRect.y + bodyRect.h > 0
  );

  const el = document.createElement("div");
  el.className = isPointer(box) ? "box-window box-pointer" : "box-window";
  el.dataset.boxId = box.id;
  const policy = resolveToolbarPolicy(box);
  el.dataset.toolbarPolicy = policy;
  if (selectedBoxIds.has(box.id)) el.classList.add("box-selected");
  if (focusedBoxId === box.id) el.classList.add("box-focused");
  if (focusedParentBoxId === box.id) el.classList.add("box-focus-parent");
  if (occludingBoxIds.has(box.id)) el.classList.add("box-occluding");
  el.style.left = `${box.x}px`;
  el.style.top = `${box.y}px`;
  el.style.width = `${box.w}px`;
  el.style.height = `${box.h}px`;

  el.addEventListener("pointerdown", (e: PointerEvent) => {
    const onButton = !!(e.target as HTMLElement).closest("button");
    const wasFocused = focusedBoxId === box.id;
    if (!wasFocused && !onButton) { focusedBoxId = box.id; updateFocusHighlight(); }
    if (!onButton && mode === "select") {
      if (selectedBoxIds.has(box.id)) selectedBoxIds.delete(box.id);
      else selectedBoxIds.add(box.id);
      updateSelection();
    }
    // Eat the click so buttons hidden by focus policy don't fire on the focus-gaining tap.
    if (!wasFocused && policy === "focus" && !onButton) {
      el.addEventListener("click", (ce) => ce.stopPropagation(), { capture: true, once: true });
    }
    e.stopPropagation();
  });

  const bar = document.createElement("div");
  bar.className = "box-titlebar box-window-bar";

  const winToggleBtn = document.createElement("button");
  winToggleBtn.className = "box-expand-toggle";
  winToggleBtn.title = "collapse";
  winToggleBtn.textContent = "⌄";
  winToggleBtn.onclick = () => {
    const result = recordOn(root, worldId, mkSetDisplay(box, "icon"));
    root = result.root;
    worldId = result.worldId;
    render();
  };
  bar.appendChild(winToggleBtn);

  if (isPointer(box)) {
    const glyph = document.createElement("span");
    glyph.className = "box-pointer-glyph";
    glyph.textContent = "→";
    bar.appendChild(glyph);
  }

  const label = document.createElement("span");
  label.className = "box-label";
  label.textContent = getBoxTitle(box);
  bar.appendChild(label);

  const ribbon = document.createElement("div");
  ribbon.className = "box-ribbon";

  // For non-pointer boxes, expose the script run button if tagged.
  const windowScript = !isPointer(box) && effectiveBox ? getBoxScript(effectiveBox) : null;
  if (windowScript !== null) {
    const runBtn = document.createElement("button");
    runBtn.title = "run script";
    runBtn.textContent = "▶";
    runBtn.disabled = windowScript.length === 0;
    runBtn.addEventListener("pointerdown", (e: PointerEvent) => {
      if (focusedBoxId === null) { focusedBoxId = box.id; updateFocusHighlight(); }
      e.stopPropagation();
    });
    runBtn.onclick = () => {
      if (!windowScript) return;
      if (focusedBoxId === null) { focusedBoxId = box.id; updateFocusHighlight(); }
      const result = runScript(windowScript, root, worldId, selectedBoxIds, focusedBoxId, effectiveBox!.id);
      root = result.root;
      worldId = result.worldId;
      render();
    };
    ribbon.appendChild(runBtn);
  }

  const renameBtn = document.createElement("button");
  renameBtn.title = "rename";
  renameBtn.textContent = "✎";
  renameBtn.onclick = () => {
    const newTitle = window.prompt("Title:", getBoxTitle(box));
    if (newTitle !== null) {
      const result = recordOn(root, worldId, mkRenameBox(box, newTitle.trim()));
      root = result.root;
      worldId = result.worldId;
      render();
    }
  };
  ribbon.appendChild(renameBtn);

  const fullBtn = document.createElement("button");
  if (isPointer(box) && pointerTarget) {
    fullBtn.title = "go to referenced box";
    fullBtn.textContent = "⤢";
    fullBtn.onclick = () => {
      worldId = pointerTarget.parent ? pointerTarget.parent.id : pointerTarget.id;
      focusedBoxId = pointerTarget.id;
      persist(root, worldId);
      render();
    };
  } else {
    fullBtn.title = "zoom in";
    fullBtn.textContent = "⛶";
    fullBtn.onclick = () => {
      worldId = box.id;
      persist(root, worldId);
      render();
    };
  }
  ribbon.appendChild(fullBtn);

  const isRawModeW = !effectiveBox || getBoxRenderMode(effectiveBox) === "text" || rawViewBoxIds.has(box.id);

  if (isRawModeW) {
    const undoBtn = document.createElement("button");
    undoBtn.title = "undo";
    undoBtn.textContent = "↩";
    undoBtn.disabled = !canUndo(box, root);
    undoBtn.onclick = () => {
      const result = undoBox(box, root, worldId);
      root = result.root;
      worldId = result.worldId;
      selectedBoxIds.clear();
      render();
    };
    ribbon.appendChild(undoBtn);

    const redoBtn = document.createElement("button");
    redoBtn.title = "redo";
    redoBtn.textContent = "↪";
    redoBtn.disabled = box.redoStack.length === 0;
    redoBtn.onclick = () => {
      const result = redoBox(box, root, worldId);
      root = result.root;
      worldId = result.worldId;
      selectedBoxIds.clear();
      render();
    };
    ribbon.appendChild(redoBtn);
  }

  const renderToggleW = effectiveBox ? buildRenderToggleBtn(effectiveBox, box.id) : null;
  if (renderToggleW) ribbon.appendChild(renderToggleW);

  // regularBox is non-null only when box is a RegularBox; captured in closures below.
  const regularBox = isPointer(box) ? null : box;
  let textBtn: HTMLButtonElement | null = null;
  if (effectiveBox) {
    textBtn = document.createElement("button");
    textBtn.title = "edit text";
    textBtn.textContent = "T";
    if (effectiveBox.text) textBtn.classList.add("box-btn-has-text");
    ribbon.appendChild(textBtn);

    if (isRawModeW && regularBox) {
      const collapseBtn = document.createElement("button");
      collapseBtn.title = "collapse into parent";
      collapseBtn.textContent = "⤵";
      collapseBtn.onclick = () => {
        if (!regularBox.parent) return;
        selectedBoxIds.delete(regularBox.id);
        const op = mkCollapseBox(regularBox);
        const result = recordOn(root, worldId, op);
        root = result.root;
        worldId = result.worldId;
        render();
      };
      ribbon.appendChild(collapseBtn);
    }
  }

  const delBtn = document.createElement("button");
  delBtn.title = isPointer(box) ? "unlink" : "delete";
  delBtn.textContent = "✕";
  delBtn.onclick = () => {
    if (!box.parent) return;
    deselectSubtree(box);
    const op = mkRemoveBox(box);
    const result = recordOn(root, worldId, op);
    root = result.root;
    worldId = result.worldId;
    render();
  };
  ribbon.appendChild(delBtn);

  bar.appendChild(ribbon);
  el.appendChild(bar);

  const body = document.createElement("div");
  body.className = "box-body";
  applyBoxColors(box, body, body);

  if (isPointer(box) && !pointerTarget) {
    const msg = document.createElement("div");
    msg.className = "box-pointer-missing";
    msg.textContent = "⚠ reference not found";
    body.appendChild(msg);
    if (box.pointerPath) {
      const pathEl = document.createElement("div");
      pathEl.className = "box-pointer-missing-path";
      pathEl.textContent = box.pointerPath;
      body.appendChild(pathEl);
    }
  } else if (effectiveBox) {
    const tooSmall = box.w < MIN_BODY_W || (box.h - WINDOW_BAR_H) < MIN_BODY_H;
    const isRenderedWindow = getBoxRenderMode(effectiveBox) !== "text" && !rawViewBoxIds.has(box.id);

    if (!isRenderedWindow && bodyVisible) {
      for (const { box: child } of effectiveBox.children) {
        body.appendChild((tooSmall || child.display === "icon") ? buildIcon(child) : buildWindow(child, bodyRect));
      }
    }
    if (effectiveBox.text) {
      const layer = isRenderedWindow ? buildRenderLayer(effectiveBox) : buildTextLayer(effectiveBox);
      if (!isRenderedWindow) layer.dataset.worldTextLayer = "1";
      body.insertBefore(layer, body.firstChild);
    }
  }
  body.style.touchAction = "none";
  if (effectiveBox) makeLassoGesture(body, effectiveBox, true);

  if (textBtn && effectiveBox) {
    const textTarget = effectiveBox;
    textBtn.onclick = () => {
      mountTextEditor(body, textTarget);
    };
  }

  el.appendChild(body);

  const resizeHandle = document.createElement("div");
  resizeHandle.className = "box-resize";
  el.appendChild(resizeHandle);

  makeDraggable(bar, box, el);
  makeResizable(resizeHandle, box, el);
  return el;
}

function makeDraggable(handle: HTMLElement, box: Box, mover?: HTMLElement): void {
  const target = mover ?? handle;

  handle.addEventListener("pointerdown", (e: PointerEvent) => {
    if ((e.target as HTMLElement).closest("button")) return;
    e.preventDefault();
    handle.setPointerCapture(e.pointerId);

    const startX = e.clientX;
    const startY = e.clientY;
    const startBoxX = box.x;
    const startBoxY = box.y;
    const containerH = target.parentElement?.clientHeight ?? Infinity;
    // For windows (mover provided), only the titlebar must stay in view.
    // For icons (no mover), the whole element must stay in view.
    const barH = mover !== undefined ? WINDOW_BAR_H : target.offsetHeight;

    const clamp = (rawX: number, rawY: number): [number, number] => [
      Math.max(0, rawX),
      Math.max(0, Math.min(rawY, containerH - barH)),
    ];

    const onMove = (ev: PointerEvent): void => {
      [box.x, box.y] = clamp(startBoxX + (ev.clientX - startX), startBoxY + (ev.clientY - startY));
      target.style.left = `${box.x}px`;
      target.style.top = `${box.y}px`;
    };

    const onUp = (ev: PointerEvent): void => {
      const [newX, newY] = clamp(startBoxX + (ev.clientX - startX), startBoxY + (ev.clientY - startY));
      if (newX !== startBoxX || newY !== startBoxY) {
        box.x = startBoxX;
        box.y = startBoxY;
        const op = mkMoveBox(box, newX, newY);
        const result = recordOn(root, worldId, op);
        root = result.root;
        worldId = result.worldId;
        render();
      }
      handle.removeEventListener("pointermove", onMove);
      handle.removeEventListener("pointerup", onUp);
      handle.removeEventListener("pointercancel", onCancel);
    };

    const onCancel = (): void => {
      box.x = startBoxX;
      box.y = startBoxY;
      target.style.left = `${box.x}px`;
      target.style.top = `${box.y}px`;
      handle.removeEventListener("pointermove", onMove);
      handle.removeEventListener("pointerup", onUp);
      handle.removeEventListener("pointercancel", onCancel);
    };

    handle.addEventListener("pointermove", onMove);
    handle.addEventListener("pointerup", onUp);
    handle.addEventListener("pointercancel", onCancel);
  });
}

function makeResizable(handle: HTMLElement, box: Box, el: HTMLElement): void {
  handle.addEventListener("pointerdown", (e: PointerEvent) => {
    e.preventDefault();
    e.stopPropagation();
    handle.setPointerCapture(e.pointerId);

    const startX = e.clientX;
    const startY = e.clientY;
    const startW = box.w;
    const startH = box.h;

    const onMove = (ev: PointerEvent): void => {
      box.w = Math.max(120, startW + (ev.clientX - startX));
      box.h = Math.max(80, startH + (ev.clientY - startY));
      el.style.width = `${box.w}px`;
      el.style.height = `${box.h}px`;
    };

    const onUp = (ev: PointerEvent): void => {
      const newW = Math.max(120, startW + (ev.clientX - startX));
      const newH = Math.max(80, startH + (ev.clientY - startY));
      if (newW !== startW || newH !== startH) {
        box.w = startW;
        box.h = startH;
        const op = mkResizeBox(box, newW, newH);
        const result = recordOn(root, worldId, op);
        root = result.root;
        worldId = result.worldId;
        render();
      }
      handle.removeEventListener("pointermove", onMove);
      handle.removeEventListener("pointerup", onUp);
      handle.removeEventListener("pointercancel", onCancel);
    };

    const onCancel = (): void => {
      box.w = startW;
      box.h = startH;
      el.style.width = `${box.w}px`;
      el.style.height = `${box.h}px`;
      handle.removeEventListener("pointermove", onMove);
      handle.removeEventListener("pointerup", onUp);
      handle.removeEventListener("pointercancel", onCancel);
    };

    handle.addEventListener("pointermove", onMove);
    handle.addEventListener("pointerup", onUp);
    handle.addEventListener("pointercancel", onCancel);
  });
}

// ---- text migration helpers for lasso gesture ----

function computeTextMigration(
  content: HTMLElement,
  polygon: Pt[],
  worldText: string
): { groupText: string; worldNewText: string } {
  if (!worldText) return { groupText: "", worldNewText: "" };
  const tl = content.querySelector<HTMLElement>("[data-world-text-layer]");
  if (!tl) return { groupText: "", worldNewText: worldText };

  const contentRect = content.getBoundingClientRect();
  const allWords = worldText.split(/\s+/).filter(Boolean);
  const encircledIndices = new Set<number>();

  let wordIdx = 0;
  for (const span of tl.querySelectorAll<HTMLElement>(".box-text")) {
    const spanWords = (span.textContent ?? "").split(/\s+/).filter(Boolean);
    const spanStart = wordIdx;
    wordIdx += spanWords.length;
    const r = span.getBoundingClientRect();
    const cx = r.left - contentRect.left + r.width / 2;
    const cy = r.top - contentRect.top + r.height / 2;
    if (pointInPolygon(cx, cy, polygon)) {
      for (let i = spanStart; i < spanStart + spanWords.length; i++) encircledIndices.add(i);
    }
  }

  return {
    groupText: allWords.filter((_, i) => encircledIndices.has(i)).join(" "),
    worldNewText: allWords.filter((_, i) => !encircledIndices.has(i)).join(" "),
  };
}

// ---- lasso gesture: draw a closed loop to group encircled boxes ----

type Pt = { x: number; y: number };

function makeLassoGesture(content: HTMLElement, world: RegularBox, constrainToContent = false): void {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.style.cssText =
    "position:absolute;inset:0;width:100%;height:100%;pointer-events:none;overflow:hidden;z-index:1000;";
  content.appendChild(svg);

  const pathEl = document.createElementNS("http://www.w3.org/2000/svg", "path");
  pathEl.setAttribute("fill", "rgba(80,130,255,0.1)");
  pathEl.setAttribute("stroke", "rgba(80,130,255,0.75)");
  pathEl.setAttribute("stroke-width", "2");
  pathEl.setAttribute("stroke-dasharray", "6 3");
  pathEl.setAttribute("stroke-linecap", "round");
  svg.appendChild(pathEl);

  const ghostEl = document.createElementNS("http://www.w3.org/2000/svg", "rect");
  ghostEl.setAttribute("fill", "rgba(80,130,255,0.06)");
  ghostEl.setAttribute("stroke", "rgba(80,130,255,0.55)");
  ghostEl.setAttribute("stroke-width", "1.5");
  ghostEl.setAttribute("stroke-dasharray", "8 4");
  ghostEl.setAttribute("rx", "4");
  ghostEl.setAttribute("visibility", "hidden");
  svg.appendChild(ghostEl);

  let activePtId: number | null = null;
  let points: Pt[] = [];
  let cancelled = false;

  content.addEventListener("pointerdown", (e: PointerEvent) => {
    if (activePtId !== null) return;
    if ((e.target as HTMLElement) !== content) return;
    e.preventDefault();
    content.setPointerCapture(e.pointerId);
    activePtId = e.pointerId;
    cancelled = false;
    const rect = content.getBoundingClientRect();
    points = [{ x: e.clientX - rect.left, y: e.clientY - rect.top }];
    setPath(pathEl, points, false);
  });

  content.addEventListener("pointermove", (e: PointerEvent) => {
    if (activePtId !== e.pointerId) return;
    const rect = content.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    if (!constrainToContent && (x < 0 || y < 0 || x > rect.width || y > rect.height)) cancelled = true;
    points.push({ x, y });
    setPath(pathEl, points, false);
    const bf = constrainToContent ? { w: content.clientWidth, h: content.clientHeight } : undefined;
    updateGhostBox(ghostEl, world, points, cancelled, bf);
  });

  content.addEventListener("pointerup", (e: PointerEvent) => {
    if (activePtId !== e.pointerId) return;
    activePtId = null;
    const rect = content.getBoundingClientRect();
    points.push({ x: e.clientX - rect.left, y: e.clientY - rect.top });

    ghostEl.setAttribute("visibility", "hidden");

    if (!cancelled && isClosedLasso(points)) {
      const bf = constrainToContent ? { w: content.clientWidth, h: content.clientHeight } : undefined;
      const encircled = findEncircledBoxes(world, points, bf);
      const { groupText, worldNewText } = computeTextMigration(content, points, world.text);
      const xs = points.map(p => p.x);
      const ys = points.map(p => p.y);
      const center = {
        x: (Math.min(...xs) + Math.max(...xs)) / 2,
        y: (Math.min(...ys) + Math.max(...ys)) / 2,
      };
      let op = mkGroupBoxes(world, encircled, groupText, worldNewText, center);
      if (constrainToContent && op.kind === "GroupBoxes") {
        const bw = content.clientWidth;
        const bh = content.clientHeight;
        const clampedX = Math.max(0, Math.min(op.groupX, bw - op.groupW));
        const clampedY = Math.max(0, Math.min(op.groupY, bh - op.groupH));
        const dx = clampedX - op.groupX;
        const dy = clampedY - op.groupY;
        if (dx !== 0 || dy !== 0) {
          op = { ...op, groupX: clampedX, groupY: clampedY,
                 newPositions: op.newPositions.map(p => ({ ...p, x: p.x - dx, y: p.y - dy })) };
        }
      }
      const result = recordOn(root, worldId, op);
      root = result.root;
      worldId = result.worldId;
      render();
      return;
    }

    points = [];
    setPath(pathEl, points, false);
  });

  content.addEventListener("pointercancel", (e: PointerEvent) => {
    if (activePtId !== e.pointerId) return;
    activePtId = null;
    points = [];
    setPath(pathEl, points, false);
    ghostEl.setAttribute("visibility", "hidden");
  });
}

function setPath(pathEl: SVGPathElement, points: Pt[], close: boolean): void {
  if (points.length < 2) { pathEl.setAttribute("d", ""); return; }
  let d = `M ${points[0].x} ${points[0].y}`;
  for (let i = 1; i < points.length; i++) {
    d += ` L ${points[i].x} ${points[i].y}`;
  }
  if (close) d += " Z";
  pathEl.setAttribute("d", d);
}

function isClosedLasso(points: Pt[]): boolean {
  if (points.length < 10) return false;
  let len = 0;
  for (let i = 1; i < points.length; i++) {
    const dx = points[i].x - points[i - 1].x;
    const dy = points[i].y - points[i - 1].y;
    len += Math.sqrt(dx * dx + dy * dy);
  }
  if (len < 150) return false;
  const dx = points[points.length - 1].x - points[0].x;
  const dy = points[points.length - 1].y - points[0].y;
  return Math.sqrt(dx * dx + dy * dy) < 60;
}

function findEncircledBoxes(world: RegularBox, polygon: Pt[], boundsFilter?: { w: number; h: number }): Box[] {
  return world.children
    .filter(({ box: child }) => {
      const cx = child.x + (child.display === "window" ? child.w / 2 : 60);
      const cy = child.y + (child.display === "window" ? child.h / 2 : 22);
      if (boundsFilter && (cx < 0 || cy < 0 || cx > boundsFilter.w || cy > boundsFilter.h)) return false;
      return pointInPolygon(cx, cy, polygon);
    })
    .map(({ box }) => box);
}

function pointInPolygon(x: number, y: number, polygon: Pt[]): boolean {
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const xi = polygon[i].x, yi = polygon[i].y;
    const xj = polygon[j].x, yj = polygon[j].y;
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) {
      inside = !inside;
    }
  }
  return inside;
}

function computePreviewRect(world: RegularBox, points: Pt[], boundsFilter?: { w: number; h: number }): { x: number; y: number; w: number; h: number } {
  const encircled = findEncircledBoxes(world, points, boundsFilter);
  const PADDING = 20;
  if (encircled.length > 0) {
    const minX = Math.min(...encircled.map(b => b.x));
    const minY = Math.min(...encircled.map(b => b.y));
    const maxX = Math.max(...encircled.map(b => b.x + (b.display === "window" ? b.w : 120)));
    const maxY = Math.max(...encircled.map(b => b.y + (b.display === "window" ? b.h : 44)));
    return {
      x: minX - PADDING,
      y: minY - PADDING - WINDOW_BAR_H,
      w: Math.max(180, maxX - minX + 2 * PADDING),
      h: Math.max(130, WINDOW_BAR_H + maxY - minY + 2 * PADDING),
    };
  }
  const xs = points.map(p => p.x);
  const ys = points.map(p => p.y);
  const cx = (Math.min(...xs) + Math.max(...xs)) / 2;
  const cy = (Math.min(...ys) + Math.max(...ys)) / 2;
  const w = 180;
  const h = WINDOW_BAR_H + 130;
  return { x: cx - w / 2, y: cy - h / 2, w, h };
}

function updateGhostBox(ghostEl: SVGRectElement, world: RegularBox, points: Pt[], cancelled: boolean, boundsFilter?: { w: number; h: number }): void {
  if (!cancelled && isClosedLasso(points)) {
    const r = computePreviewRect(world, points, boundsFilter);
    ghostEl.setAttribute("x", String(r.x));
    ghostEl.setAttribute("y", String(r.y));
    ghostEl.setAttribute("width", String(r.w));
    ghostEl.setAttribute("height", String(r.h));
    ghostEl.setAttribute("visibility", "visible");
  } else {
    ghostEl.setAttribute("visibility", "hidden");
  }
}
