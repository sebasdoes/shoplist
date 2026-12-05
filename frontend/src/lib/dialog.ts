// Wave-3 a11y: shared dialog action for every modal surface (ItemEditSheet,
// TripDoneSheet, HistoryDrawer, ListMenu). Provides the WAI-ARIA dialog
// pattern: aria-modal, initial focus, Tab cycling within the surface,
// Escape → onclose, and focus restore to the previously focused element on
// close. Backdrop-click close stays with each surface's own handler
// (`closeOnBackdrop` opts a full-screen backdrop node into target===root close).
import type { Action } from 'svelte/action';

const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

export interface DialogOptions {
  /** Called on Escape (the surface's close path — sets its own state). */
  onclose: () => void;
  /** Close when a click lands on the dialog ROOT itself (a full-screen
   *  backdrop element). Clicks inside content are never affected. */
  closeOnBackdrop?: boolean;
}

function focusableIn(root: HTMLElement): HTMLElement[] {
  const found = Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE));
  if (root.matches(FOCUSABLE)) found.unshift(root);
  return found.filter(
    (el) => el.tabIndex >= 0 && (typeof el.checkVisibility !== 'function' || el.checkVisibility()),
  );
}

export const dialog: Action<HTMLElement, DialogOptions> = (node, options) => {
  const previousFocus = document.activeElement as HTMLElement | null;
  node.setAttribute('aria-modal', 'true');

  /** Initial focus: the first focusable element, else the dialog itself. */
  const focusFirst = (): void => {
    const targets = focusableIn(node);
    if (targets.length > 0) {
      targets[0]!.focus();
    } else {
      node.setAttribute('tabindex', '-1');
      node.focus();
    }
  };
  requestAnimationFrame(focusFirst);

  /** Escape closes; Tab cycles within the surface (never escapes into the
   *  inert background page). */
  const onKeydown = (event: KeyboardEvent): void => {
    if (event.key === 'Escape') {
      event.stopPropagation();
      options.onclose();
      return;
    }
    if (event.key !== 'Tab') return;
    const items = focusableIn(node);
    if (items.length === 0) {
      event.preventDefault();
      return;
    }
    const first = items[0]!;
    const last = items[items.length - 1]!;
    const current = document.activeElement;
    // focus left the surface (or never entered): pull it back in
    if (!node.contains(current)) {
      event.preventDefault();
      (event.shiftKey ? last : first).focus();
      return;
    }
    // wrap at the edges only
    if (event.shiftKey && current === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && current === last) {
      event.preventDefault();
      first.focus();
    }
  };

  const onClick = (event: MouseEvent): void => {
    if (event.target === node) options.onclose();
  };

  node.addEventListener('keydown', onKeydown);
  if (options.closeOnBackdrop) node.addEventListener('click', onClick);

  return {
    destroy() {
      node.removeEventListener('keydown', onKeydown);
      if (options.closeOnBackdrop) node.removeEventListener('click', onClick);
      // restore focus to whatever launched the dialog, exactly once
      if (previousFocus && document.contains(previousFocus)) previousFocus.focus();
    },
  };
};
