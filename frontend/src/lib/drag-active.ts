// A6 — tiny drag-liveness flag shared between App.svelte (the drag
// choreography) and stores.ts (defer the sync-complete store reload while a
// drag is on screen: reloading mid-drag would visibly move rows around).
let active = false;

export function isDragActive(): boolean {
  return active;
}

/** Called at drag start / drop by the drag choreography in App.svelte. */
export function setDragActive(v: boolean): void {
  active = v;
}
