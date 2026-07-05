// Placement heuristics for newly created boxes: continue the trend of the two
// most recent siblings, else scan for a clear spot, else fall back to a
// random jitter near the top-left.

import type { Box, DisplayMode, RegularBox } from "./model.js";
import { ICON_APPROX_H, ICON_APPROX_W, NEW_BOX_H, NEW_BOX_W } from "./geometry.js";

function boxFitsInParent(x: number, y: number, w: number, h: number, pw: number, ph: number): boolean {
  return x >= 0 && y >= 0 && x + w <= pw && y + h <= ph;
}

function overlapsAny(x: number, y: number, w: number, h: number, siblings: Box[]): boolean {
  for (const s of siblings) {
    const sw = s.display === "window" ? s.w : ICON_APPROX_W;
    const sh = s.display === "window" ? s.h : ICON_APPROX_H;
    if (x < s.x + sw && x + w > s.x && y < s.y + sh && y + h > s.y) return true;
  }
  return false;
}

function findClearSpot(
  siblings: Box[],
  pw: number,
  ph: number,
  w: number,
  h: number
): { x: number; y: number } | null {
  const STEP = 10;
  for (let scanY = 0; scanY + h <= ph; scanY += STEP) {
    for (let scanX = 0; scanX + w <= pw; scanX += STEP) {
      if (!overlapsAny(scanX, scanY, w, h, siblings)) return { x: scanX, y: scanY };
    }
  }
  return null;
}

export function freshBoxPosition(
  parent: RegularBox,
  pw: number,
  ph: number,
  extraSiblings: Array<{ x: number; y: number; w: number; h: number; display: DisplayMode }> = []
): { x: number; y: number } {
  const kids = parent.children.map(nc => nc.box);
  const all = extraSiblings.length > 0 ? ([...kids, ...extraSiblings] as Box[]) : kids;

  if (all.length >= 2) {
    const last = all[all.length - 1];
    const prev = all[all.length - 2];
    const lx = last.x + (last.x - prev.x);
    const ly = last.y + (last.y - prev.y);
    if (boxFitsInParent(lx, ly, NEW_BOX_W, NEW_BOX_H, pw, ph)) {
      return { x: lx, y: ly };
    }
  }

  const spot = findClearSpot(all, pw, ph, NEW_BOX_W, NEW_BOX_H);
  if (spot) return spot;

  return { x: 20 + Math.random() * 80, y: 20 + Math.random() * 60 };
}
