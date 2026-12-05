# Shoplist — Living Behavior Spec

**Status**: canonical behavior record · **Last updated**: 2026-12-05
**Wire contract**: see `docs/api.md`. Historical feature specs live in `specs/archive/` (superseded, read-only).
Rules and change procedure: `.specify/memory/constitution.md`.

This document describes the CURRENT, deployed behavior. Change the spec before changing the code. Requirements are numbered FRs; acceptance scenarios are Given/When/Then. Prose bullets are used only where Given/When/Then would be silly (implementation-detail behaviors).

---

## 1. Sync model (offline-first, outbox, triggers, isolation)

The client is offline-first: every mutation is written to IndexedDB before it touches the network, and the outbox replays on reconnect. Sync is best-effort and quiet — the sync chip surfaces only offline/error states, never routine syncing.

- **FR-1**: Every user mutation MUST be persisted to durable local storage (IndexedDB) before any network interaction, and MUST survive an app restart while queued.
- **FR-2**: A push applies its mutations in order. Failures are ISOLATED PER MUTATION: a poison mutation is reported in `rejected[]` as `{index, op, detail}` while the rest of the batch still commits. Rejected entries are inert — the client drops them at `index` and beacons the detail; the batch is never retried as a whole.
- **FR-3**: AT MOST ONE trip mutation is allowed per push. If a batch carries a second `trip` op, the server rejects the extra via `rejected[]` with `detail: "only one trip per push"`.
- **FR-4**: Sync triggers are ONLY: the browser `online` event, window focus, `visibilitychange`/visibility resumption, a 5-second visible poll (while the page is visible AND only while the SSE stream is down), SSE `changed` events from the other device, and the background-sync service-worker message. There is no routine polling while the SSE stream is up, and none while the page is hidden.
- **FR-5**: The first sync of a device is a watermark-0 pull (full lists + items + history snapshot); afterwards the client pulls rows with `rev > watermark`. The client is the final authority on item/list order: it sends the complete desired sequences with each reorder op.
- **FR-6**: Any sync failure is recoverable without data loss: failed entries stay queued (rejected[]-dropped entries excepted — they are poisoned mutations, dropped deliberately), and a 401 anywhere routes through silent PKCE re-auth before a retry.

**Acceptance scenarios**:

1. **Given** airplane mode, **When** User A adds an item, **Then** it renders instantly from IndexedDB with no spinner or error, and is still there after closing and reopening the PWA.
2. **Given** connectivity restored and a non-empty outbox, **When** the client syncs, **Then** the queued mutations land on the server and User B's device shows them within ~10 seconds.
3. **Given** a batch whose third mutation references a tombstoned list, **When** the server processes the push, **Then** it returns `rejected: [{index: 2, op, detail}]` and the OTHER mutations in the batch are applied; the client removes the rejected entry from the outbox.
4. **Given** a batch containing two `trip` ops, **When** the server processes the push, **Then** the first trip applies and the second returns a rejection with `detail: "only one trip per push"`.
5. **Given** the SSE stream is up on both devices, **When** User A pushes a change, **Then** User B's open PWA receives a `changed` event and pulls within ~5 seconds — no polling required.
6. **Given** the SSE stream is down and the page visible, **When** 5 seconds elapse, **Then** the client polls (push + pull). **Given** the page is hidden, **When** 5 seconds elapse, **Then** it does not poll.
7. **Given** an expired access token mid-session, **When** any sync returns 401, **Then** the client re-authenticates via PKCE and replays the outbox without user interaction.

---

## 2. Items

- **FR-7**: Items have a name (required after trim, 1–200 chars), optional quantity ("2x", "500g"), optional short note, a staple flag, and a status (active / completed / dropped). Quantity is editable per row via a +/− stepper.
- **FR-8**: Duplicates are ALLOWED: two same-named items on one list are independent rows with independent ids — no dedupe, no merge, no survivor (constitution IV). The normalized `name_key` is retained only as a display/search helper for type-to-search and quick-add aggregation.
- **FR-9**: Conflicts resolve by per-field last-write-wins on server-received timestamps; tombstones win; a tombstoned row never resurrects. Client clocks are never trusted for ordering.
- **FR-10**: Deletions are tombstones. An item added and deleted offline propagates as a tombstone and never appears on the server.
- **FR-11**: A new active item enters at the TOP of its list's unticked queue (sort_order one below the current minimum). Ticking moves the row out of the unticked queue; its sort_order stays unused while ticked.
- **FR-12**: Items can be reordered within a list by long-press drag (see §5); the new order propagates via the `reorder_items` op and rev bumps.

**Acceptance scenarios**:

1. **Given** both users added "melk" offline, **When** both sync, **Then** two independent "melk" rows exist.
2. **Given** User A edits quantity offline and User B edits the note on the same item offline, **When** both sync, **Then** both edits survive.
3. **Given** a tombstoned item, **When** another device pushes a field edit for the same id, **Then** the mutation is rejected in `rejected[]` (tombstone wins, no resurrection) and the rest of the batch commits.
4. **Given** an item added while online, **When** it appears on partner devices, **Then** it enters at the top of the unticked queue.
5. **Given** a drag on User A's phone, **When** the drop commits, **Then** User B's device shows the new order within ~10 seconds.
6. **Given** User A ticks an item on her phone, **When** the tick syncs, **Then** User B's device shows the row ticked within ~10 seconds; **given** User B then unticks it, **When** that syncs, **Then** the row is unticked on User A's device too (newer write wins).

---

## 3. Lists

- **FR-13**: Multiple named lists per household are supported; the hamburger drawer lists them, with "+ New list" and a per-list delete. Names are trimmed, 1–100 chars, NOT unique — reuse after deletion is allowed.
- **FR-14**: The active-list selection persists per device (IndexedDB) and falls back to the first remaining live list when the selection vanishes. Everything on a list — items, add bar, Trip done, staples — switches with the selection.
- **FR-15**: Trips, staples, ticked-item archiving, and keep/drop operate per list and never cross lists.
- **FR-16**: Deleting a list tombstones the list AND all its live items (each item with its own rev so offline devices receive them); its history rows survive in the global suggestion pool. Deleting the LAST live list is refused (409 "cannot delete the last list"); deleting an already-deleted list is a no-op success.
- **FR-17**: The drawer's list order reorders by long-press drag (§5); the `reorder_lists` op carries the full desired sequence.
- **FR-18**: List create/delete/reorder ride the same offline-first outbox as items, in the same push batch.

**Acceptance scenarios**:

1. **Given** two lists with items, **When** User A completes a trip on list 1, **Then** list 2's ticked items stay active and list 2's staples do not re-add.
2. **Given** only one live list remains, **When** delete is attempted, **Then** it is refused with a visible reason.
3. **Given** a deleted list's name, **When** a new list is created with the same name, **Then** it succeeds.
4. **Given** a list reordered by drag, **When** the drop commits, **Then** the order syncs to the other device.

---

## 4. History & trips

- **FR-19**: "Trip done" is ONE idempotent, per-list server event that atomically: (a) archives ticked items to history with timestamp, quantity, note, buyer and outcome; (b) applies one-tap keep/drop decisions for unticked items; (c) re-adds staple items not currently active, with their last quantity and note. A duplicate trip id is a no-op success — no second trip event, no duplicate staple.
- **FR-20**: Purchase history is kept forever and is the household-global suggestion pool across lists. Every history entry is permanently deletable (hard delete, no tombstone).
- **FR-21**: QuickAdd's ✕ deletes the WHOLE aggregate of history rows behind a display name — the name's aggregated suggestion disappears from the pool, not a single row — with a 5-second undo snackbar; undo restores the aggregate.
- **FR-22**: Staple re-add and re-add-from-history create the item ON the current list with the history's remembered quantity and note.

**Acceptance scenarios**:

1. **Given** items ticked, unticked, and marked staple, **When** "Trip done" is pressed offline, **Then** the trip event, history entries, and staple re-adds land on the server as one consistent batch on reconnect, and a second "Trip done" from the same trip id is a no-op.
2. **Given** three ticked items, **When** "Trip done" completes, **Then** they leave the list and appear in history with timestamp, quantity, note, and buyer.
3. **Given** a suggestion aggregated from four past purchases, **When** its ✕ is tapped, **Then** all four rows are removed from the pool (5s undo restores them) and it never suggests again until undo.
4. **Given** a staple "koffie" last bought as "2x" with a note, **When** it is not on the active list after a trip, **Then** it re-enters the list as "2x" with the note.

---

## 5. Drag reorder UX (items and lists)

Long-press drag replaces drag handles on both the item list and the list drawer. Mechanics details are prose bullets (they are implementation behaviors, not user-visible contracts):

- The trigger is a 420 ms long-press. At pickup the row lifts as a ghost: a floating clone (right-indented, elevated) follows the finger, while its source slot renders as a blank half-row hole that moves with the list.
- Pickup is gap-tolerant and list-level: pressing in a gap grabs the nearest row, so the press target never has to be the row itself.
- The preview slot math runs in document space, so scrolling during drag keeps the preview correct; dragging near the top/bottom edge auto-scrolls the list.
- Sibling rows FLIP-slide out of the way with overshoot; the drop is choreographed (ghost settles into the post-flush slot with a spring settle-back).
- On Android the pointer stream is pointercancelled at long-press, so drag rides the touch-event stream; the press element is captured for pointer capture; the long-press contextmenu is suppressed from press time (race with pointercancel).
- Interference is suppressed: no text selection app-wide while drag is live (`selectstart` guard, ::selection transparent), no tap-highlight flashes, no click dispatched on drop.
- The preview order is PINNED across the optimistic commit: drop → IndexedDB FIRST → one `reorder_items` (or `reorder_lists`) outbox op → scheduled sync, with no snap-back jump between the optimistic and server-echo views.

- **FR-23**: A 420 ms long-press lifts a row/list into a drag; moving and dropping reorders the list, persists the new order locally FIRST, then syncs exactly one reorder op.
- **FR-24**: During a drag, sibling rows push aside (FLIP + overshoot), edges auto-scroll, and the dragged row's slot renders as a blank half-row hole.
- **FR-25**: A drag that is interrupted (pointercancel, contextmenu race, scroll takeover) never commits a partial or wrong order: the row returns and no op is emitted.
- **FR-26**: Drag must not conflict with adjacent gestures: no text selection, no tap-highlight, no suppressed row ticks, and no click fires on drop.

**Acceptance scenarios**:

1. **Given** a row, **When** the user holds 420 ms and moves, **Then** the row lifts as a floating ghost, its old slot shows a blank half-row hole, and sibling rows slide aside as the ghost hovers.
2. **Given** a drag near the bottom edge of a long list, **When** the ghost is held there, **Then** the list auto-scrolls and the preview stays in the correct position while scrolling.
3. **Given** a drop, **When** the ghost settles, **Then** the new order persists across an app restart and syncs to the partner device.
4. **Given** an Android long-press producing a pointercancel/contextmenu race, **When** the drag starts, **Then** the drag continues on the touch stream with no context menu shown and no text selected.
5. **Given** an interrupted drag (cancel mid-move), **When** the pointer is released, **Then** the row returns to its slot and no `reorder_items` op is enqueued.

---

## 6. Quick-add & type-to-search

- **FR-27**: The add bar offers type-to-search over purchase history: partial names suggest past purchases, ranked by decayed frequency (recent purchases weigh more), each carrying the remembered quantity and note. Selecting a suggestion re-adds the item on the current list.
- **FR-28**: The suggestion pool is HOUSEHOLD-GLOBAL across lists; suggestions whose names are already active on the CURRENT list are suppressed.
- **FR-29**: New items are added name-first (quantity defaults to 1, editable per row via the stepper).

**Acceptance scenarios**:

1. **Given** "koffie" in history, **When** "kof" is typed in the add bar, **Then** the "koffie" suggestion appears with its last quantity/note and one tap adds it.
2. **Given** a trip completed on list 1, **When** quick-add opens on list 2, **Then** the bought item is offered there (global pool) and adds to list 2.
3. **Given** a name already active on the current list, **When** the suggestions render, **Then** that name is suppressed.
4. **Given** more "koffie" purchases than "thee" purchases in the last month, **When** neither is on the list and both are typed as prefixes, **Then** "koffie" ranks above "thee".

---

## 7. Diagnostics & auth

- **FR-30**: Authentication is Pocket ID only (OIDC public client + PKCE). The app stores no passwords, no roles, no users.
- **FR-31**: The server verifies JWTs against Pocket ID's JWKS on every authenticated request. The JWKS cache has a TTL, refreshes on an unknown key id, and keeps a 60-second negative cache for failed key lookups.
- **FR-32**: Unauthenticated surfaces are ONLY: `GET /health`, `GET /api/v1/config`, and the diagnostics beacon `POST /api/v1/log` (the beacon's auth exception is approved — see constitution appendix). The beacon stores nothing; it prints one sanitized line to the server log.
- **FR-33**: The beacon is hardened: fixed-window rate limit of 30 requests/min per client IP (X-Forwarded-For aware), a 4 KB body cap, control-chars/newlines neutralized before printing (anti log-forging), and `Retry-After` on the 429.
- **FR-34**: Server push is SSE at `GET /api/v1/events?token=…` — EventSource cannot set headers, so the JWT rides the query string on the HTTPS endpoint; short-lived tokens limit exposure. A `changed` event carries no data; it only says "pull now" and `/sync/pull` enforces auth itself. The stream sends a keep-alive comment every ~20 s so proxies don't idle it out, and it CLOSES when the token expires.
- **FR-35**: The database schema is FLAT v6: fresh installs build v6 directly; v5 databases upgrade in place (two added `items` columns — `ticked` INTEGER DEFAULT 0 and `ticked_at` TEXT) with data preserved; databases older than v5 are refused at startup with a "schema v6 required, restore from backup" error.
- **FR-36**: Ticking is a synced per-item value (Items §2): a tick (check/uncheck) enqueues an `upsert_item` op carrying the `ticked` / `ticked_at` pair, which rides the normal per-field LWW push field-set; partner devices receive the tick state within seconds via the §1 triggers. `ticked_at` is null whenever the row is unticked. Ticks remain the INPUT to Trip done only — the trip (§4) is still the sole archiving event: applying bought/not_bought decisions clears the synced tick state server-side, and nothing is ever archived by a tick alone.

**Acceptance scenarios**:

1. **Given** 31 beacon posts in one minute from one IP, **When** the 31st arrives, **Then** it gets 429 with a `Retry-After` header.
2. **Given** a beacon body containing newline/control characters, **When** the server prints the message, **Then** the line stays a single sanitized log line (no forged entries).
3. **Given** a beacon body over 4 KB, **When** posted, **Then** it is refused, not printed.
4. **Given** the JWKS rotated on Pocket ID, **When** a token with an unknown kid is verified, **Then** the server refreshes the JWKS and validates correctly; a persistently unknown kid is negative-cached for 60 s instead of hammering the IdP.
5. **Given** an open SSE stream, **When** its token expires, **Then** the stream closes and the client falls back to the visible 5 s poll until re-auth.
6. **Given** a server DB at schema v4, **When** the server starts, **Then** it refuses to run and directs the operator to restore from backup (naming schema v6 as required).
7. **Given** any authenticated API request without a valid token, **When** served, **Then** it is rejected 401.
8. **Given** a v5 database, **When** the server starts, **Then** it upgrades in place (ticked/ticked_at columns added) and every existing item row is retained.

---

## Permanently rejected (constitution III)

Aisles/category grouping, recipe integration, sharing beyond the household, reminders, notifications, merge/conflict UIs, CRDTs.
