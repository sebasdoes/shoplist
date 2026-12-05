// Named timing/measure constants shared across App.svelte, drag.ts, sync.ts,
// main.ts and the components — single source of truth instead of scattered
// magic numbers. Values must stay in sync with the CSS in ItemRow.svelte
// (hole height) and app.css.
export const LONG_PRESS_MS = 420;
export const WOBBLE_PX = 8;
export const DROP_SUPPRESS_MS = 700;
export const HOLE_HEIGHT_PX = 30;
export const GHOST_INDENT_PX = 14;
export const UNDO_MS = 5000;
export const SNACKBAR_MS = UNDO_MS + 300;
export const SYNC_DEBOUNCE_MS = 2000;
export const POLL_INTERVAL_MS = 5000;
export const SSE_MAX_BACKOFF_MS = 60000;
/** Minimum gap between full history reconciles (A2 sync-churn fix). */
export const HISTORY_RECONCILE_MS = 600000;
export const SW_UPDATE_CHECK_MS = 1800000;
