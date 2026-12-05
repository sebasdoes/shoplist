<script lang="ts">
  import type { Item } from '../lib/db';

  let {
    item,
    ontoggle,
    onedit,
    onqty,
    onhandledown,
    onlongpressstart,
    dragging = false,
  }: {
    item: Item;
    ontoggle: (item: Item) => void;
    onedit: (item: Item) => void;
    onqty: (item: Item, delta: number) => void;
    /** feature-004 — pointerdown on the drag handle (unticked rows only).
     * Drag starts ONLY from the handle; long-press edit stays on the row body
     * and the tick checkbox is untouched. */
    onhandledown?: (event: PointerEvent) => void;
    /** feature-007 — long-press on the row body starts the drag instead of
     *  edit (tap still edits). captureEl is the press target element
     *  (event.currentTarget is already nulled when the 500ms timer fires).
     *  When set, the grip handle is NOT rendered; pass onhandledown again
     *  to restore the grip. */
    onlongpressstart?: (item: Item, event: PointerEvent, captureEl: HTMLElement) => void;
    dragging?: boolean;
  } = $props();

  let pressTimer: ReturnType<typeof setTimeout> | undefined;
  /** pointerdown event carried into the long-press callback (drag needs it) */
  let pressEvent: PointerEvent | undefined;
  /** The row-body element, captured AT pointerdown — event.currentTarget is
   *  nulled once dispatch ends, and the drag needs it 500ms later. */
  let pressEl: HTMLElement | undefined;
  /** true right after a long-press fired → swallow the trailing click */
  let longPressFired = false;
  let pressStartX = 0;
  let pressStartY = 0;

  // T030: long-press gesture. feature-007: with onlongpressstart the 500 ms
  // hold starts a DRAG; the trailing click is suppressed so the edit sheet
  // does not open after a drop.
  function pressStart(event: PointerEvent) {
    pressEvent = event;
    pressEl = event.currentTarget as HTMLElement;
    pressStartX = event.clientX;
    pressStartY = event.clientY;
    longPressFired = false;
    window.addEventListener('pointermove', cancelOnMove);
    pressTimer = setTimeout(() => {
      if (onlongpressstart) {
        longPressFired = true;
        onlongpressstart(item, event, pressEl);
      } else {
        onedit(item);
      }
    }, 500);
  }

  function cancelOnMove(event: PointerEvent) {
    // a wobble larger than ~8px means the user intends a scroll, not a press
    if (
      Math.abs(event.clientX - pressStartX) > 8 ||
      Math.abs(event.clientY - pressStartY) > 8
    ) {
      pressEnd();
    }
  }

  function pressEnd() {
    if (pressTimer) {
      clearTimeout(pressTimer);
      pressTimer = undefined;
    }
    window.removeEventListener('pointermove', cancelOnMove);
  }
</script>

<li
  class="item-row"
  class:ticked={item.ticked}
  class:dragging={dragging}
  data-id={item.id}
  data-unticked={!item.ticked}
>
  {#if !item.ticked && onhandledown}
    <!-- feature-004: the only drag entry point. grip: ⠿ -->
    <button
      type="button"
      class="drag-handle"
      aria-label={`Reorder ${item.name}`}
      data-drag-handle
      onpointerdown={onhandledown}
    >
      <span aria-hidden="true">⠿</span>
    </button>
  {/if}
  <input
    type="checkbox"
    class="tick"
    checked={item.ticked}
    aria-label={item.ticked ? `Untick ${item.name}` : `Tick ${item.name}`}
    onchange={() => ontoggle(item)}
  />
  <button
    class="item-main"
    class:longpress-drag={!!onlongpressstart}
    onclick={() => {
      if (longPressFired) {
        longPressFired = false; // drop just finished — do not open the editor
        return;
      }
      onedit(item);
    }}
    onpointerdown={pressStart}
    onpointerup={pressEnd}
    onpointerleave={pressEnd}
    oncontextmenu={(e) => {
      if (onlongpressstart) e.preventDefault(); // Android long-press menu
    }}
  >
    <span class="name">
      {item.name}
      {#if item.staple}<span class="staple" title="Staple">★</span>{/if}
    </span>
    {#if item.note}<span class="note">{item.note}</span>{/if}
  </button>
  <div class="qty-side">
    <button
      type="button"
      class="step"
      aria-label={`Remove one ${item.name}`}
      disabled={!/^-?\d+/.test(item.quantity ?? '')}
      onclick={() => onqty(item, -1)}
    >−</button>
    <span class="qty" role="spinbutton" aria-label={`Amount of ${item.name}`}>{item.quantity ?? '1'}</span>
    <button
      type="button"
      class="step"
      aria-label={`Add one ${item.name}`}
      onclick={() => onqty(item, 1)}
    >+</button>
  </div>
</li>

<style>
  .item-row {
    display: flex;
    align-items: center;
    gap: 0.75rem;
    background: var(--surface);
    border-radius: var(--radius);
    padding: 0.8rem 0.9rem;
    margin-bottom: 0.6rem;
    border: 1px solid var(--line);
  }
  /* feature-004 — the drag handle lives LEFT of the checkbox. */
  .drag-handle {
    appearance: none;
    -webkit-appearance: none;
    width: 1.4rem;
    height: 2rem;
    flex-shrink: 0;
    margin: 0;
    padding: 0;
    border: none;
    background: none;
    color: var(--muted);
    font-size: 1rem;
    line-height: 1;
    cursor: grab;
    /* pointer capture handles both touch and mouse; never let a touch drag
       scroll the page, and never summon iOS text selection / context menus */
    touch-action: none;
    user-select: none;
    -webkit-user-select: none;
    -webkit-touch-callout: none;
  }
  .drag-handle:active {
    cursor: grabbing;
  }
  .item-row.dragging {
    position: relative;
    z-index: 2;
    opacity: 0.9;
    border-color: var(--brand);
    box-shadow: 0 4px 14px rgb(0 0 0 / 0.35);
  }
  .tick {
    /* Polished custom checkbox: dark surface, brand fill + check when ticked
       (the UA default rendered a jarring white box unchecked on dark). */
    appearance: none;
    -webkit-appearance: none;
    width: 1.6rem;
    height: 1.6rem;
    margin: 0;
    border: 2px solid var(--muted);
    border-radius: 0.5rem;
    background: var(--surface-2);
    cursor: pointer;
    flex-shrink: 0;
    display: inline-grid;
    place-content: center;
    transition:
      background 0.15s ease,
      border-color 0.15s ease;
  }
  .tick::before {
    content: "";
    width: 0.95rem;
    height: 0.95rem;
    transform: scale(0);
    transition: transform 0.12s ease-in-out;
  }
  .tick:checked {
    background: var(--brand);
    border-color: var(--brand);
  }
  .tick:checked::before {
    transform: scale(1);
    background: var(--brand-ink);
    clip-path: polygon(14% 44%, 0 65%, 50% 100%, 100% 16%, 80% 3%, 46% 63%);
  }
  .item-main.longpress-drag {
    /* never let a drag-pending touch scroll the page or select text */
    user-select: none;
    -webkit-user-select: none;
    -webkit-touch-callout: none;
  }
  .item-main {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: 0.45rem;
    background: none;
    border: none;
    padding: 0;
    text-align: left;
    color: inherit;
  }
  .name {
    font-weight: 600;
  }
  .qty {
    color: var(--brand);
    font-weight: 600;
    font-size: 0.85rem;
    min-width: 2.6rem;
    text-align: center;
  }
  .qty-side {
    margin-left: auto;
    display: flex;
    align-items: center;
    gap: 0.15rem;
    flex-shrink: 0;
  }
  .step {
    width: 1.9rem;
    height: 1.9rem;
    border-radius: 999px;
    border: 1px solid var(--line);
    background: var(--surface-2);
    color: var(--ink);
    font: inherit;
    font-size: 1rem;
    line-height: 1;
    padding: 0;
  }
  .step:disabled {
    opacity: 0.35;
  }
  .note {
    color: var(--muted);
    font-size: 0.85rem;
  }
  .staple {
    color: var(--warn);
    font-size: 0.85rem;
  }
  .ticked .name {
    text-decoration: line-through;
    color: var(--muted);
  }
  .ticked {
    opacity: 0.75;
    background: var(--surface);
  }
</style>
