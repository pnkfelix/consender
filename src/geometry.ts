// Shared layout constants: the single source of truth for dimensions that the
// model layer (op constructors, placement heuristics) and the view layer must
// agree on. Previously these were duplicated across history.ts and view.ts
// (BAR_H vs WINDOW_BAR_H, ICON_APPROX_* vs ICON_OCCLUSION_*, plus bare
// literals in the group/lasso geometry).

// Height of a window's title bar. Must match .box-window-bar min-height in
// styles.css.
export const WINDOW_BAR_H = 44;

// Default size of a newly created box.
export const NEW_BOX_W = 180;
export const NEW_BOX_H = 130;

// Approximate footprint of an icon-mode box in its parent's coordinate space,
// used wherever the exact rendered width (which depends on the label text) is
// not available: occlusion detection, placement, and group-bounds math.
export const ICON_APPROX_W = 120;
export const ICON_APPROX_H = 44;
