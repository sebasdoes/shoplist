// feature-004 (T006) — pure pointer-drag math for the unticked queue.
// Kept out of the .svelte components so vitest (node env) can cover it:
// the component glue only forwards pointer events + row rects into these.
export interface RowRect {
  top: number;
  bottom: number;
}

/**
 * Insertion slot under a pointer y, in "gap" semantics against the layout
 * captured at drag start:
 *   top half of slot i   → insert before slot i       (index i)
 *   bottom half of slot i → insert after slot i        (index i + 1)
 * Below the last slot centre → index rects.length (after the last row).
 */
export function slotIndexAt(rects: RowRect[], y: number): number {
  for (let i = 0; i < rects.length; i++) {
    const height = rects[i].bottom - rects[i].top;
    if (y < rects[i].top + height / 2) return i;
  }
  return rects.length;
}

/**
 * New ordering with `id` moved to `index` (a slot index in the
 * without-the-dragged-item coordinate space, clamped to the valid range).
 */
export function moveItemToIndex(order: string[], id: string, index: number): string[] {
  const next = order.filter((x) => x !== id);
  const clamped = Math.max(0, Math.min(index, next.length));
  next.splice(clamped, 0, id);
  return next;
}

/** Whether two orderings differ (used to skip no-op drags — no mutation, no op). */
export function sequenceChanged(before: string[], after: string[]): boolean {
  return before.join('\u0000') !== after.join('\u0000');
}


/** Edge auto-scroll velocity (px/frame) for an active drag.
 *  Within `edge` px of the top/bottom the scroll speeds up linearly to
 *  `maxSpeed`; outside the zones the returned velocity is 0. Negative moves up. */
export function scrollVelocity(
  clientY: number,
  viewportHeight: number,
  edge: number = 72,
  maxSpeed: number = 16,
): number {
  if (clientY <= edge) return -Math.round(maxSpeed * (1 - clientY / edge) * 100) / 100;
  const fromBottom = viewportHeight - clientY;
  if (fromBottom <= edge) return Math.round(maxSpeed * (1 - fromBottom / edge) * 100) / 100;
  return 0;
}


/** feature-008 — gap tolerance: which unticked row does a press at viewport y
 *  belong to? Rows are checked top-to-bottom with their trailing gap included
 *  (so a press BETWEEN two rows resolves to the row above); outside all rows
 *  the nearest wins (handles overscroll areas). */
export function pickRow(
  y: number,
  rows: { id: string; top: number; bottom: number }[],
  gap = 14,
): string | null {
  for (const r of rows) {
    if (y >= r.top - gap && y <= r.bottom + gap) return r.id;
  }
  let best: string | null = null;
  let bestDist = Infinity;
  for (const r of rows) {
    const dist = y < r.top ? r.top - y : y > r.bottom ? y - r.bottom : 0;
    if (dist < bestDist) {
      bestDist = dist;
      best = r.id;
    }
  }
  return best;
}

/** FLIP helpers — capture row tops before a preview reorder, then animate the
 *  shift so rows SLIDE into their new spot instead of snapping. */
export function captureTops(container: HTMLElement): Map<string, number> {
  const map = new Map<string, number>();
  container
    .querySelectorAll<HTMLElement>('li[data-unticked="true"]')
    .forEach((el) => map.set(el.dataset.id!, el.getBoundingClientRect().top));
  return map;
}

export function animateRowShifts(
  container: HTMLElement,
  before: Map<string, number>,
  excludeId: string | null,
  durationMs = 180,
): void {
  container
    .querySelectorAll<HTMLElement>('li[data-unticked="true"]')
    .forEach((el) => {
      const old = before.get(el.dataset.id!);
      if (old === undefined || el.dataset.id === excludeId) return;
      const delta = old - el.getBoundingClientRect().top;
      if (Math.abs(delta) < 1) return;
      // slight overshoot at the tail end — rows 'settle' into the pushed-open
      // gap instead of stopping dead, matching the picked row's spring back
      el.animate(
        [
          { transform: `translateY(${delta}px)` },
          { transform: 'translateY(0)', offset: 0.85 },
          { transform: 'translateY(-2px)', offset: 0.95 },
          { transform: 'translateY(0)' },
        ],
        { duration: durationMs, easing: 'ease-out' },
      );
    });
}
