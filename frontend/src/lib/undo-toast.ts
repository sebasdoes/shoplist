// G11 — one shared undo-snackbar helper used by ListMenu, HistoryDrawer and
// (the inlined) QuickAdd: identical UNDO/SNACKBAR window everywhere, with a
// proper destroy() so components can't leak the timer (lifecycle cleanup).
import { writable, get, type Writable } from 'svelte/store';
import { SNACKBAR_MS } from './timings';

export interface UndoToastPayload {
  text: string;
  undo: () => void;
}

export interface UndoToast {
  /** Current snackbar payload (null when hidden) — use as `$toast.message`. */
  message: Writable<UndoToastPayload | null>;
  /** Show the snackbar for SNACKBAR_MS; a second show() replaces the first. */
  show: (text: string, undo: () => void) => void;
  /** User tapped Undo: hide the bar (skipping the rest of the window) and run
   * the payload's undo callback exactly once. */
  undo: () => void;
  /** Timer cleanup for the owning component's onDestroy. */
  destroy: () => void;
}

export function useUndoToast(): UndoToast {
  const message = writable<UndoToastPayload | null>(null);
  let timer: ReturnType<typeof setTimeout> | null = null;

  function clear(): void {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  }

  function show(text: string, undo: () => void): void {
    clear();
    message.set({ text, undo });
    timer = setTimeout(() => {
      timer = null;
      message.set(null);
    }, SNACKBAR_MS);
  }

  function undo(): void {
    clear();
    const current = get(message);
    message.set(null);
    current?.undo();
  }

  function destroy(): void {
    clear();
    message.set(null);
  }

  return { message, show, undo, destroy };
}
