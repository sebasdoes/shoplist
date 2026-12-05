<script lang="ts">
  import type { Item } from '../lib/db';

  let {
    item,
    ontoggle,
    onedit,
    onqty,
    onhandledown,
    longPressDrag = false,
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
    /** feature-007/008 — the LIST owns the long-press→drag; this row only
     *  needs to know: no own edit long-press, no text selection, no Android
     *  context menu. Grip mode (onhandledown) keeps the old edit long-press. */
    longPressDrag?: boolean;
    dragging?: boolean;
  } = $props();

  let pressTimer: ReturnType<typeof setTimeout> | undefined;

  // T030: long-press opens the edit sheet — in grip mode only. In
  // long-press-drag mode (feature-007/008) the LIST owns the gesture.
  function pressStart() {
    if (longPressDrag) return;
    pressTimer = setTimeout(() => onedit(item), 500);
  }

  function pressEnd() {
    if (pressTimer) {
      clearTimeout(pressTimer);
      pressTimer = undefined;
    }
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
    class:longpress-drag={longPressDrag}
    onclick={() => onedit(item)}
    onpointerdown={pressStart}
    onpointerup={pressEnd}
    onpointerleave={pressEnd}
    oncontextmenu={(e) => {
      if (longPressDrag) e.preventDefault(); // Android long-press menu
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
    /* pickup/drop transitions: the lift and the settle-back are animated here;
       the push-aside of OTHER rows uses FLIP (Web Animations) in drag.ts */
    transition:
      transform 180ms cubic-bezier(0.2, 0.8, 0.25, 1),
      box-shadow 180ms ease,
      opacity 140ms ease,
      border-color 180ms ease;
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
  /* feature-009: while dragging, the picked row's slot in the list renders as
     a BLANK half-height hole — the lifted row is a fixed-position ghost clone
     that follows the finger. Rows part around the hole, which slides like
     every other row. */
  .item-row.dragging {
    height: 30px;
    min-height: 30px;
    margin: 0.3rem 0;
    padding: 0 0.9rem;
    background: transparent;
    border-color: transparent;
    box-shadow: none;
  }
  .item-row.dragging > * {
    visibility: hidden;
  }
  .item-row.drag-ghost {
    position: fixed;
    z-index: 60;
    margin: 0;
    pointer-events: none;
    opacity: 0.85;
    transform: translateX(14px);
    border-color: var(--brand);
    box-shadow:
      0 10px 30px rgb(0 0 0 / 0.45),
      0 2px 6px rgb(0 0 0 / 0.3);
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
