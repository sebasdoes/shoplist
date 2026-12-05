// feature-009 wave-2 prep — pure, parameterized drag-machine helpers.
// Wave 3 moves the App.svelte drag controller over; these functions already
// encapsulate every bit of DRAG MATH that today lives inline in the component
// (ghost positioning, auto-scroll application, pending-press timing and
// document-space slot resolution) so the rewiring is a straight call swap.
// They call into src/lib/drag.ts — behavior is identical to the inline
// expressions they will replace; nothing in the component changes yet.
import { scrollVelocity, slotIndexAt, type RowRect } from './drag';
import { LONG_PRESS_MS, WOBBLE_PX, GHOST_INDENT_PX } from './timings';

export interface Rect {
  left: number;
  top: number;
}

// ---- pending-press timing (feature-008 gap-tolerant pickup) ----

/** A pointer move larger than the wobble threshold in EITHER axis cancels the
 * pending long-press — it was real scroll intent, not a hold. */
export function wobbleExceeded(
  startX: number,
  startY: number,
  clientX: number,
  clientY: number,
  wobble: number = WOBBLE_PX,
): boolean {
  return Math.abs(clientX - startX) > wobble || Math.abs(clientY - startY) > wobble;
}

/**
 * Long-press duration at list level (ms). The press may land in row padding
 * or BETWEEN rows — the caller first resolves the row via drag.pickRow().
 */
export function pressHoldMs(): number {
  return LONG_PRESS_MS;
}

// ---- slot resolution (document-space, immune to auto-scroll) ----

/**
 * Insertion slot for a pointer at viewport `clientY` against row rects
 * captured at drag start in DOCUMENT coordinates: add the window scroll so
 * the pointer reads in the same space. Pure wrapper around drag.slotIndexAt.
 */
export function slotAtClientY(rowRects: RowRect[], clientY: number, scrollY: number): number {
  return slotIndexAt(rowRects, clientY + scrollY);
}

// ---- auto-scroll velocity application ----

/**
 * One auto-scroll frame: the component's rAF tick resolves to exactly this —
 * scroll by the edge velocity for the current pointer position, or stand
 * still outside the zones. Returns the NEXT scroll offset.
 */
export function nextScrollY(
  scrollY: number,
  clientY: number,
  viewportHeight: number,
  edge = 72,
  maxSpeed = 16,
): number {
  return scrollY + scrollVelocity(clientY, viewportHeight, edge, maxSpeed);
}

// ---- ghost positioning arithmetic ----

/**
 * Grab offset captured at lift time: distance from the row's top (viewport
 * space) to the pointer — the ghost keeps this offset while it follows the
 * finger.
 */
export function ghostGrabOffset(clientY: number, rowTop: number): number {
  return clientY - rowTop;
}

/** Fixed-position ghost top while following the pointer at `clientY`. */
export function ghostTopAt(clientY: number, grabOffsetY: number): number {
  return clientY - grabOffsetY;
}

/**
 * Fly-to-slot deltas for the settle animation: the ghost lands on the real
 * row's slot, nudged by the display indent (px), from its current position.
 * A missing target (row not rendered) leaves the ghost where it is.
 */
export function ghostSettleDelta(
  ghostRect: Rect,
  targetRect: Rect | null,
  indentPx: number = GHOST_INDENT_PX,
): { dx: number; dy: number } {
  if (!targetRect) return { dx: 0, dy: 0 };
  return {
    dx: targetRect.left + indentPx - ghostRect.left,
    dy: targetRect.top - ghostRect.top,
  };
}
