<script lang="ts">
  import { onDestroy, onMount } from 'svelte';
  import type { Item, TripDecision } from './lib/db';
  import {
    activeItems,
    activeList, // feature-003 (T008): header shows the ACTIVE list name
    addItem,
    userStore,
    toggleTick,
    deleteItem,
    saveItemEdit,
    bumpQuantity,
    completeTrip,
    loadStoresFromDb,
    wireStoresToSync,
    flushPendingStoreReload,
    syncStatus, // live sync chip state (sync.ts setStatus → syncStatus store)
    reorderItems, // feature-004 (T006)
  } from './lib/stores';
  import {
    animateRowShifts,
    captureTops,
    moveItemToIndex,
    pickRow,
    sequenceChanged,
    type RowRect,
  } from './lib/drag';
  import {
    ghostGrabOffset,
    ghostSettleDelta,
    ghostTopAt,
    nextScrollY,
    pressHoldMs,
    slotAtClientY,
    wobbleExceeded,
  } from './lib/drag-machine';
  import { initSyncTriggers, runSync } from './lib/sync';
  import { initDb } from './lib/db';
  import { bootErr, bootStep, buildId, logBreadcrumb } from './lib/log';
  import { bootstrapServices } from './lib/api';
  import { setDragActive } from './lib/drag-active';
  import { DROP_SUPPRESS_MS, HOLE_HEIGHT_PX } from './lib/timings';
  import * as oidc from './lib/oidc';
  import AddBar from './components/AddBar.svelte';
  import ItemRow from './components/ItemRow.svelte';
  import ItemEditSheet from './components/ItemEditSheet.svelte';
  import TripDoneSheet from './components/TripDoneSheet.svelte';
  import HistoryDrawer from './components/HistoryDrawer.svelte';
  import ListMenu from './components/ListMenu.svelte';

  type AuthState = 'checking' | 'signedOut' | 'signedIn';

  let auth: AuthState = $state('checking');
  let signInError: string | null = $state(null);
  let editing: Item | null = $state(null);
  let tripSheetOpen = $state(false);
  let historyOpen = $state(false);
  let menuOpen = $state(false);

  const untickedItems = $derived($activeItems.filter((i) => !i.ticked));
  const tickedItems = $derived($activeItems.filter((i) => i.ticked));

  // ---- feature-004/007/008 (T006): pointer-drag reorder of the unticked queue ----
  // The drag starts ONLY from a list-level long-press (gap-tolerant pickup;
  // the grip-handle mode was deleted), captures the pointer, and re-renders
  // the list live as the pointer crosses row gaps. Touch and mouse ride the
  // same path; the tick checkbox and qty steppers own their own gestures.
  let dragId = $state<string | null>(null);
  let dragListId = $state('');
  let dragOrder = $state<string[]>([]);
  /** Layout captured once at drag start: stable slot rectangles per unticked
   *  row, in DOCUMENT coordinates (immune to auto-scroll during the drag). */
  let rowRects = $state<RowRect[]>([]);
  /** rAF handle for the edge auto-scroll loop while a drag is active. */
  let scrollRaf = 0;
  let dragPointerY = 0;
  /** Post-drop polite announcement: 'Reordered <name>' — once per commit,
   *  never per preview move (drag a11y, wave 3). */
  let reorderAnnouncement = $state<{ text: string; seq: number } | null>(null);
  let announcementSeq = 0;
  /** feature-009: the lifted row is a fixed-position ghost clone following
   *  the finger; the list shows a blank half-height hole at the drop slot. */
  let ghost: HTMLElement | null = null;
  let ghostGrabOffsetY = 0;
  /** Post-drop display pin: keeps the drag preview on screen while
   *  reorderItems' optimistic store update is still in flight — without it
   *  the list visibly snaps back to the stale store order for a frame. */
  let committedPreview: string[] | null = null;
  let startOrder: string[] = [];
  /** The list <ul> — source of the unticked row rectangles for slot math. */
  let listContainer: HTMLUListElement | null = null;

  const untickedOrder = $derived(untickedItems.map((i) => i.id));
  /** While dragging: the live preview order. Right after a drop: the
   *  committed preview order (pinned until the store catches up). Otherwise
   *  the persisted queue. */
  const untickedDisplay = $derived(
    dragId
      ? dragOrder
      : committedPreview && committedPreview.join('\u0000') !== untickedOrder.join('\u0000')
        ? committedPreview
        : untickedOrder,
  );
  const untickedById = $derived(new Map(untickedItems.map((i) => [i.id, i])));

  /** During an active drag, cancel native touch scrolling: mid-gesture
   *  scrolling would fire pointercancel and abort the drag (long presses
   *  cannot pre-claim touch-action, so this is the reliable block). */
  function blockScrollDuringDrag(event: TouchEvent): void {
    if (dragId) event.preventDefault();
  }

  /** Pending long-press at LIST level (feature-008: gap-tolerant pickup).
   *  The press may land in row padding or BETWEEN rows — pickRow() resolves
   *  the closest row, then the 500ms hold starts the drag. */
  let press: {
    id: string;
    listId: string;
    startX: number;
    startY: number;
    timer: ReturnType<typeof setTimeout>;
  } | null = null;

  function cancelPendingPress(): void {
    if (press) {
      clearTimeout(press.timer);
      press = null;
      detachPendingPressListeners();
    }
  }

  function detachPendingPressListeners(): void {
    window.removeEventListener('pointermove', onPendingPressMove);
    window.removeEventListener('pointerup', cancelPendingPress);
    window.removeEventListener('pointercancel', cancelPendingPress);
    window.removeEventListener('touchcancel', cancelPendingPress);
    window.removeEventListener('contextmenu', preventDefaultWhileDragging);
  }

  function onListPointerDown(event: PointerEvent): void {
    if (dragId || press) return; // already dragging / press pending
    committedPreview = null;
    if (event.button !== 0) return;
    const container = listContainer;
    if (!container || untickedOrder.length < 2) return;
    const target = event.target as HTMLElement;
    // buttons and inputs own their own gestures — never hijack them
    if (target.closest('.tick, .step, .qty-side, button.tick, button.step')) return;

    const rows = [...container.querySelectorAll<HTMLElement>('li[data-unticked="true"]')];
    if (rows.length < 2) return;
    const hitId = pickRow(
      event.clientY,
      rows.map((el) => ({
        id: el.dataset.id!,
        top: el.getBoundingClientRect().top,
        bottom: el.getBoundingClientRect().bottom,
      })),
    );
    if (!hitId) return;
    const hitItem = untickedById.get(hitId);
    if (!hitItem) return;

    // long-press would also hit the row's own tap-to-edit on release — the
    // click-suppressor below swallows exactly that trailing click after a drag
    const timer = setTimeout(() => {
      const started = press;
      press = null;
      detachPendingPressListeners();
      if (!started) return;
      onHandleDown(started.id, started.listId, event, hitRowElement(container, started.id));
    }, pressHoldMs());
    press = {
      id: hitId,
      listId: hitItem.list_id,
      startX: event.clientX,
      startY: event.clientY,
      timer,
    };
    // suppress the Android long-press context menu from press time: Chrome
    // fires its own gesture ~500ms in and pairs it with touchcancel — if it
    // wins the race the DRAG dies right after pickup (seen on-device). The
    // drag-start-time registration was too late.
    window.addEventListener('contextmenu', preventDefaultWhileDragging);
    window.addEventListener('pointermove', onPendingPressMove);
    window.addEventListener('pointerup', cancelPendingPress);
    window.addEventListener('pointercancel', cancelPendingPress);
    window.addEventListener('touchcancel', cancelPendingPress);
  }

  function hitRowElement(container: HTMLElement, id: string): HTMLElement | null {
    return container.querySelector<HTMLElement>(`li[data-id="${CSS.escape(id)}"]`);
  }

  function onPendingPressMove(event: PointerEvent): void {
    if (!press) return;
    // a real scroll intent cancels the press (same wobble rule as rows)
    if (wobbleExceeded(press.startX, press.startY, event.clientX, event.clientY)) {
      cancelPendingPress();
    }
  }

  function onHandleDown(
    id: string,
    listId: string,
    event: PointerEvent,
    captureEl?: HTMLElement | null,
  ): void {
    committedPreview = null;
    if (dragId || event.button !== 0) return; // already dragging / non-primary
    const container = listContainer;
    if (!container || untickedOrder.length < 2) return; // nothing to rearrange
    const rows = [...container.querySelectorAll<HTMLElement>('li[data-unticked="true"]')];
    if (rows.length < 2) return;
    const scrollY = window.scrollY;
    rowRects = rows.map((el) => {
      const r = el.getBoundingClientRect();
      return { top: r.top + scrollY, bottom: r.bottom + scrollY };
    });
    dragId = id;
    dragListId = listId;
    dragOrder = untickedOrder;
    startOrder = untickedOrder;
    dragPointerY = event.clientY;
    // A6 — let stores.ts defer the sync-complete reload until the drop
    setDragActive(true);
    // clear any accidental selection the press created (belt for ::selection)
    window.getSelection?.().removeAllRanges();
    // lift: clone the row out of the list as a floating ghost
    const liEl = hitRowElement(container, id);
    if (liEl) {
      const rect = liEl.getBoundingClientRect();
      ghostGrabOffsetY = ghostGrabOffset(event.clientY, rect.top);
      const clone = liEl.cloneNode(true) as HTMLElement;
      clone.classList.remove('dragging');
      clone.classList.add('drag-ghost');
      // the ghost is pure decoration: the live region announces the reorder,
      // the hole + settle animation show the position — never expose it
      clone.setAttribute('aria-hidden', 'true');
      clone.style.width = `${rect.width}px`;
      clone.style.left = `${rect.left}px`;
      clone.style.top = `${rect.top}px`;
      document.body.appendChild(clone);
      ghost = clone;
    }
    startScrollLoop();
    if (event.pointerType === 'touch') {
      // touch: the browser will pointercancel us at long-press time — ride
      // the un-hijackable touch stream instead (capture is useless here)
      window.addEventListener('touchmove', onTouchMoveDrag, { passive: false });
      window.addEventListener('touchend', onTouchEndDrag);
      window.addEventListener('touchcancel', onTouchCancelDrag);
      window.addEventListener('contextmenu', preventDefaultWhileDragging);
      window.addEventListener('click', suppressDropClick, true);
      dropClickSuppress = true;
    } else {
      // capture: pointermove/up keep flowing even when the pointer leaves the
      // row. For long-press drags the element must be handed over explicitly —
      // event.currentTarget is nulled when dispatch ends.
      const cap = captureEl ?? (event.currentTarget as HTMLElement | null);
      cap?.setPointerCapture(event.pointerId);
      window.addEventListener('pointermove', onDragMove);
      window.addEventListener('pointerup', onDragEnd);
      window.addEventListener('pointercancel', onPointerCancelDrag);
      window.addEventListener('click', suppressDropClick, true);
      dropClickSuppress = true;
    }
    window.addEventListener('touchmove', blockScrollDuringDrag, { passive: false });
  }

  function preventDefaultWhileDragging(event: Event): void {
    if (dragId || press) {
      event.preventDefault();
    }
  }

  /** Some engines start text selection mid-gesture despite user-select: none —
   *  block the event itself while a press or drag is live. */
  function selectstartGuard(event: Event): void {
    if (dragId || press) event.preventDefault();
  }

  /** After a long-press drag the finger-up synthesizes a click on the row —
   *  which would open the edit sheet. One capture-phase swallow, once. */
  let dropClickSuppress = false;

  function suppressDropClick(event: MouseEvent): void {
    if (dropClickSuppress) {
      dropClickSuppress = false;
      event.stopPropagation();
      event.preventDefault();
    }
  }

  /** Edge auto-scroll: keep scrolling while the drag pointer sits near the
   *  viewport top/bottom (pointer-held drags can never reach off-screen rows
   *  otherwise). Stops with the drag. */
  function startScrollLoop(): void {
    cancelAnimationFrame(scrollRaf);
    const tick = () => {
      if (!dragId) return;
      // one auto-scroll frame: apply the edge velocity to the current offset,
      // or stand still outside the zones (drag-machine.nextScrollY)
      const next = nextScrollY(window.scrollY, dragPointerY, window.innerHeight);
      if (next !== window.scrollY) window.scrollTo(0, next);
      scrollRaf = requestAnimationFrame(tick);
    };
    scrollRaf = requestAnimationFrame(tick);
  }

  /** Shared preview update from a pointer/touch y (document-space slots). */
  function updateDragAt(clientY: number): void {
    dragPointerY = clientY;
    if (ghost) ghost.style.top = `${ghostTopAt(clientY, ghostGrabOffsetY)}px`;
    const slot = slotAtClientY(rowRects, clientY, window.scrollY);
    const next = moveItemToIndex(dragOrder, dragId!, slot);
    if (sequenceChanged(dragOrder, next)) dragOrder = next; // live preview
  }

  function onDragMove(event: PointerEvent): void {
    if (!dragId || event.pointerId === undefined) return;
    const before = listContainer ? captureTops(listContainer) : null;
    updateDragAt(event.clientY);
    // FLIP: rows (including the hole) slide into their new slot (feature-008/009)
    requestAnimationFrame(() => {
      if (listContainer && before) animateRowShifts(listContainer, before, null);
    });
  }

  /** feature-007: touch takeover. Chrome/Android fire contextmenu + pointercancel
   *  ~500ms into a long-press, BEFORE the drag can establish touch-action claims —
   *  pointer events alone cannot carry a long-press drag on touch. Touch events,
   *  however, are never hijacked: drive the drag from them (SortableJS pattern). */
  function onTouchMoveDrag(event: TouchEvent): void {
    if (!dragId) return;
    event.preventDefault(); // block native scroll (would otherwise cancel us)
    const before = listContainer ? captureTops(listContainer) : null;
    updateDragAt(event.touches[0]!.clientY);
    requestAnimationFrame(() => {
      if (listContainer && before) animateRowShifts(listContainer, before, null);
    });
  }

  function onPointerCancelDrag(event: PointerEvent): void {
    // touch drags continue via the touch-event path; a chrome pointercancel
    // at long-press time must NOT abort them
    if (event.pointerType !== 'touch') onDragEnd(event);
  }

  const onTouchEndDrag = () => {
    onDragEnd();
  };
  const onTouchCancelDrag = () => {
    onDragEnd();
  };

  function onDragEnd(_event: PointerEvent): void {
    if (!dragId) return;
    window.removeEventListener('pointermove', onDragMove);
    window.removeEventListener('pointerup', onDragEnd);
    window.removeEventListener('pointercancel', onPointerCancelDrag);
    window.removeEventListener('touchmove', blockScrollDuringDrag);
    window.removeEventListener('touchmove', onTouchMoveDrag);
    window.removeEventListener('touchend', onTouchEndDrag);
    window.removeEventListener('touchcancel', onTouchCancelDrag);
    window.removeEventListener('contextmenu', preventDefaultWhileDragging);
    window.removeEventListener('click', suppressDropClick, true);
    setTimeout(() => (dropClickSuppress = false), DROP_SUPPRESS_MS);
    detachPendingPressListeners();
    const finalOrder = dragOrder;
    const listId = dragListId;
    const moved = sequenceChanged(startOrder, finalOrder);
    // choreography: capture the hole-state layout first, then lift state —
    // the ghost flies into the slot & fades, the hole expands back into the
    // real row, and every other row slides to its new spot (FLIP)
    const beforeHole = listContainer ? captureTops(listContainer) : null;
    const droppedId = dragId;
    const holeEl = listContainer?.querySelector<HTMLElement>(
      `li[data-id="${CSS.escape(droppedId)}"]`,
    );
    // commit the preview order to the stores; the DISPLAY stays pinned on the
    // preview (committedPreview) until the store catches up — no snap-back
    committedPreview = finalOrder;
    const commit = moved && listId ? reorderItems(listId, finalOrder) : null;
    if (commit) {
      // successful drop commit → ONE polite announcement (drag a11y)
      const droppedItem = untickedById.get(droppedId);
      if (droppedItem) {
        announcementSeq += 1;
        reorderAnnouncement = { text: `Reordered ${droppedItem.name}`, seq: announcementSeq };
      }
    }
    commit?.then(() => setTimeout(() => (committedPreview = null), 300));
    dragId = null;
    // A6 — drag over: any sync-complete reload deferred during the drag runs now
    setDragActive(false);
    void flushPendingStoreReload();
    cancelAnimationFrame(scrollRaf);
    dragOrder = [];
    rowRects = [];
    startOrder = [];
    requestAnimationFrame(() => {
      if (listContainer && beforeHole) animateRowShifts(listContainer, beforeHole, null);
      if (holeEl) {
        const h = holeEl.getBoundingClientRect().height;
        if (Math.abs(h - HOLE_HEIGHT_PX) > 1) {
          holeEl.animate([{ height: `${HOLE_HEIGHT_PX}px` }, { height: `${h}px` }], {
            duration: 180,
            easing: 'cubic-bezier(0.2, 0.8, 0.25, 1)',
          });
        }
      }
      // ghost settles AFTER the flush, into the real (full-height) row slot
      settleGhostIntoSlot(droppedId);
    });
  }

  /** feature-009: the ghost flies to the drop slot and fades as the real row
   *  materializes beneath it. */
  function settleGhostIntoSlot(id: string): void {
    if (!ghost) return;
    const g = ghost;
    ghost = null;
    const slot = listContainer?.querySelector<HTMLElement>(`li[data-id="${CSS.escape(id)}"]`);
    const cur = g.getBoundingClientRect();
    const target = slot?.getBoundingClientRect();
    const { dx, dy } = ghostSettleDelta(
      { left: cur.left, top: cur.top },
      target ? { left: target.left, top: target.top } : null,
    );
    g.animate(
      [
        { transform: 'translate(0, 0)', opacity: 0.85 },
        { transform: `translate(${dx}px, ${dy}px)`, opacity: 0.85, offset: 0.65 },
        { transform: `translate(${dx}px, ${dy}px) scale(0.9)`, opacity: 0 },
      ],
      { duration: 220, easing: 'cubic-bezier(0.2, 0.8, 0.25, 1)', fill: 'forwards' },
    );
    setTimeout(() => g.remove(), 240);
  }

  onDestroy(() => {
    cancelAnimationFrame(scrollRaf);
    ghost?.remove();
    // A6 — a mid-drag component teardown must not wedge the reload gate
    setDragActive(false);
    window.removeEventListener('selectstart', selectstartGuard);
    window.removeEventListener('contextmenu', preventDefaultWhileDragging);
    window.removeEventListener('pointermove', onPendingPressMove);
    window.removeEventListener('pointerup', cancelPendingPress);
    window.removeEventListener('pointercancel', cancelPendingPress);
    window.removeEventListener('touchcancel', cancelPendingPress);
  });

  onMount(async () => {
    bootStep('onmount');
    // sync-complete → stores reload is wired ONCE, inside stores.ts
    // (wireStoresToSync) — no duplicate onSyncComplete registration here.
    wireStoresToSync();
    // text-selection guard lives exactly as long as the component does
    window.addEventListener('selectstart', selectstartGuard);
    await initDb();
    bootStep('db-opened');
    bootstrapServices();
    // Dedupe: the success path and the recoverable-failure path both activate
    // an existing session the same way (G12).
    const activateSession = (session: { sub: string; name: string }, hasToken: boolean) => {
      userStore.set({ sub: session.sub, name: session.name }); // T022
      auth = 'signedIn';
      return (async () => {
        await loadStoresFromDb(); // render from IndexedDB first, network-independent
        initSyncTriggers();
        if (hasToken) void runSync();
      })();
    };
    try {
      await oidc.handleRedirectIfPresent();
      bootStep('redirect-handled');
      const token = await oidc.ensureFreshToken(); // silent auth (T012)
      const session = await oidc.getSession();
      bootStep('auth-resolved');
      if (session) {
        await activateSession(session, token !== null);
      } else {
        auth = 'signedOut';
      }
    } catch (e) {
      // Never freeze on "Shoplist…": surface the failure and fall back to
      // whatever IndexedDB already holds (a successful earlier exchange).
      const msg = e instanceof Error ? `${e.name}: ${e.message}` : String(e);
      bootErr('startup', msg);
      const fallback = await oidc.getSession().catch(() => null);
      if (fallback) {
        await activateSession(fallback, true);
      } else {
        auth = 'signedOut';
        signInError = `Startup error: ${msg}`;
      }
    }
  });

  async function doSignIn(): Promise<void> {
    signInError = null;
    try {
      await oidc.startLogin();
    } catch (e) {
      const msg = e instanceof Error ? `${e.name}: ${e.message}` : String(e);
      signInError = `Sign-in failed: ${msg}`;
      void logBreadcrumb(`signin-failed ${msg}`);
    }
  }

  function chipLabel(s: 'idle' | 'syncing' | 'offline' | 'error'): string | null {
    if (s === 'error') return 'sync failed — retrying'; // quiet; keeps retrying
    if (s === 'offline') return 'offline — will sync';
    return null;
  }

  function confirmTrip(decisions: TripDecision[]) {
    if (decisions.length > 0) void completeTrip(decisions);
    tripSheetOpen = false;
  }

  function signOut() {
    void oidc.signOut().then(() => {
      auth = 'signedOut';
      userStore.set(null);
    });
  }
</script>

{#if auth === 'checking'}
  <div class="center-screen">
    <p>Shoplist…</p>
    <p class="build-id">{buildId().slice(0, 7)}</p>
  </div>
{:else if auth === 'signedOut'}
  <div class="center-screen">
    <span class="brand-logo" aria-label="Shoplist">
      <svg
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="1.8"
        stroke-linecap="round"
        stroke-linejoin="round"
        aria-hidden="true"
      >
        <path d="M5.5 9h13l-1.2 8.6a2.8 2.8 0 0 1-2.8 2.4H9.5a2.8 2.8 0 0 1-2.8-2.4L5.5 9Z" />
        <path d="M9 9 12 3.5 15 9" />
        <path d="M9.7 12.5v4.6M12 12.5v4.6M14.3 12.5v4.6" />
      </svg>
    </span>
    <p>One shared grocery list for the household.</p>
    <button class="btn-primary" onclick={() => void doSignIn()}>Sign in</button>
    {#if signInError}
      <p class="sync-chip" data-status="error">{signInError}</p>
    {/if}
  </div>
{:else}
  <!-- only surface the sync state when attention is actually needed:
       offline or a sync error. Routine 'syncing…' is noise. -->
  {#if $syncStatus === 'offline' || $syncStatus === 'error'}
    <div class="sync-chip" data-status={$syncStatus}>{chipLabel($syncStatus)}</div>
  {/if}

  <header class="app-header">
    <div class="brand-side">
      <!-- T009: the basket logo doubles as the LEFT hamburger menu button.
           feature-003 (T008): the active list name sits beside it — the header
           shows NO user name / Sign out (those live in the drawer now). -->
      <button
        class="brand-logo"
        aria-label="Lists"
        aria-haspopup="true"
        aria-expanded={menuOpen}
        onclick={() => {
          menuOpen = true;
        }}
      >
        <svg
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="1.8"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <path d="M5.5 9h13l-1.2 8.6a2.8 2.8 0 0 1-2.8 2.4H9.5a2.8 2.8 0 0 1-2.8-2.4L5.5 9Z" />
          <path d="M9 9 12 3.5 15 9" />
          <path d="M9.7 12.5v4.6M12 12.5v4.6M14.3 12.5v4.6" />
        </svg>
      </button>
      {#if $activeList}
        <span class="active-list-name">{$activeList.name}</span>
      {/if}
    </div>
    <!-- feature-005: Trip done is the only primary action — top-right on the
         list-name row; the fixed footer is gone and the list gets the space. -->
    <button class="btn-primary trip-done" onclick={() => (tripSheetOpen = true)}>Trip done</button>
  </header>

  <AddBar onadd={(name, quantity) => void addItem({ name, quantity })} />

  <ul class="list" bind:this={listContainer} onpointerdown={onListPointerDown}>
    {#if $activeItems.length === 0}
      <li class="empty-hint">Nothing here yet — add the first item above.</li>
    {:else}
      {#each untickedDisplay as id (id)}
        {@const untickedItem = untickedById.get(id)}
        {#if untickedItem}
          <ItemRow
            item={untickedItem}
            dragging={dragId === id}
            ontoggle={(i) => void toggleTick(i)}
            onedit={(i) => (editing = i)}
            onqty={(i, d) => void bumpQuantity(i, d)}
          />
        {/if}
      {/each}
      {#each tickedItems as item (item.id)}
        <ItemRow
          {item}
          ontoggle={(i) => void toggleTick(i)}
          onedit={(i) => (editing = i)}
          onqty={(i, d) => void bumpQuantity(i, d)}
        />
      {/each}
    {/if}
  </ul>

  {#if editing}
    {#key editing.id}
      <ItemEditSheet
        item={editing}
        onsave={(draft) => {
          void saveItemEdit(editing!, draft);
          editing = null;
        }}
        ondelete={() => {
          void deleteItem(editing!.id);
          editing = null;
        }}
        onclose={() => (editing = null)}
      />
    {/key}
  {/if}

  $: if (tripSheetOpen) void logBreadcrumb(`trip-sheet open: ticked=${tickedItems.length} unticked=${untickedItems.length}`);
  {#if tripSheetOpen}
    <TripDoneSheet
      ticked={tickedItems}
      unticked={untickedItems}
      onconfirm={confirmTrip}
      onclose={() => (tripSheetOpen = false)}
    />
  {/if}

  {#if historyOpen}
    <HistoryDrawer onclose={() => (historyOpen = false)} />
  {/if}

  {#if menuOpen}
    <ListMenu
      onclose={() => (menuOpen = false)}
      onsignout={signOut}
      onhistory={() => {
        menuOpen = false;
        historyOpen = true;
      }}
    />
  {/if}

  <!-- drag a11y: ONE polite live region announcing 'Reordered <name>' once per
       drop commit. {#key} remounts the region per announcement so identical
       item names re-announce instead of being swallowed. -->
  {#if reorderAnnouncement}
    {#key reorderAnnouncement.seq}
      <div class="visually-hidden" aria-live="polite">{reorderAnnouncement.text}</div>
    {/key}
  {/if}
{/if}
