# Shoplist — Changelog

Dated entries derived from git history. Dates UTC.

---

## Unreleased — current round (2026-12-05)

Working toward v1.4.0.

- **Synced ticking (schema v6)**: ticks are no longer device-local — `setTick` persists the tick and queues one `upsert_item` op carrying the `ticked` / `ticked_at` pair, which rides the normal per-field LWW push field-set; partner devices see ticks/unchecks within seconds. Pull applies server tick state (locally-pending tick ops still win until confirmed). Server: flat schema v6 (v5 DBs upgrade in place with two added `items` columns, data preserved; older DBs still refused — "schema v6 required"); trips clear ticked/ticked_at on completed/dropped — Trip done remains the sole archiving event.

- **Drag UX / ghost lift**: drag-by-long-press replaces the grip handle; ghost-lift clone floats free following the finger with its slot rendering as a blank half-row hole; float pickup (right-indent, elevation, transition into lift + spring settle-back); gap-tolerant pickup with press ownership moved to list level; FLIP push-aside with overshoot on sibling rows; edge auto-scroll; slot math in document space (scroll-proof preview). Touch-event stream takeover on Android (its pointer stream is pointercancelled at long-press); long-press contextmenu suppressed from press time (pointercancel race). Item reorder first: 2026-12-01 (`20c3bc5`, edge auto-scroll + document-space slot math) then 2026-12-05 (`97eb418`…`5e57a92`).
- **No-select hardening**: no text selection app-wide while drag is live (`selectstart` guard during press/drag, transparent `::selection` in list, selection cleared at pickup), no tap-highlight flash on rows — fixes long-press interference and the Android highlight flash; ghost styles moved to global CSS after Svelte pruning (`90766b8`, `b0b21bb`, `6dd096d`).
- **Drop stability**: preview order pinned across the optimistic commit (no snap-back jump); ghost settles into the post-flush slot (`c51d482`).
- **Sync chip gating**: visible only for offline/error — routine syncing no longer surfaces (`891d2b4`).
- **Diagnostics beacon hardening**: unauthenticated `POST /api/v1/log` gains a per-IP fixed-window rate limit (30 req/min, X-Forwarded-For aware, 429 + Retry-After), a 4 KB body cap, and log-forging sanitization (control chars/newlines neutralized, msg clamped). Drag-diagnostics breadcrumbs through the long-press lifecycle ride the beacon (`4fba076`).
- **Auth hardening**: JWKS provider gains negative cache + refresh-on-unknown-kid hardening round (`006c6d7`, extended this round).
- **Schema collapse**: database schema collapsed to FLAT v5 — no migration chain; fresh installs build v5 directly; DBs older than v5 are refused with a restore-from-backup error.
- **Wire cleanup**: `merged_into` (dedupe survivor), `full_snapshot` (pull snapshot flag) and `include_history` (pull request flag) removed from the wire format; `docs/api.md` is the consolidated contract.
- Also: PWA background service-worker update without forced page reload (no more interrupted menus after deploys) (`d60709b`); test-suite sandbox fixture + connect busy_timeout (`f33106d`).

## v1.3.0 — 2026-11-21

- **Dedupe removal (constitution v1.3.0)**: auto-dedupe of identical names is REMOVED — two same-named rows on one list coexist as independent items; the `name_key` uniqueness index is dropped (schema v5 direction begins here); pushes never fold onto a survivor (`ca25bc8`, `7eba824`).
- **Per-mutation rejection**: poison mutations report `rejected[]` per index instead of failing the whole push batch with a 400 — kills the infinite-retry loop when a mutation referenced a list tombstoned elsewhere; client drops rejections at their indices and beacons (`ef6845b`).
- **Review hardening sweep**: server log-beacon rate limit, JWKS negative cache, name contract, rejected[] detail sanitization, migrate/connect race fixes; frontend sync chip, sign-in error, list-remove error, DB upgrade guards; CI gates; Dockerfile /data ownership + HEALTHCHECK (`006c6d7`).
- PWA: background service-worker pattern introduced.

## v1.2 — 2026-11-21

- **List reorder (constitution v1.2.0 amendment)**: schema v3 adds `lists.sort_order`; `reorder_lists` op (flat wire shape) propagates the per-device-visible drawer order through the household; SSE/pull rev bumps carry the order (`e49e573`).
- Menu polish: schema v3 drawer account section (History replaces the user name, Sign out stays right [`56348b5`, `3e69c6c`]), header list name, empty-hint padding, custom checkbox without the white UA box (`6af70f2`), hamburger tap-highlight suppression (`0e33cfd`).

## v1.1 — 2026-11-21

- **Multiple lists (constitution v1.1.0 amendment)**: schema v2 adds per-household named lists (default "Boodschappen" seeded once); hamburger drawer list switching with per-device remembering; each list owns its Trip done, staple pool, and keep/drop flow; deleting a list cascade-tombstones its items; last list undeletable (`c591ccd`).
- Quick-add pool stays household-global across lists; names active on the current list suppressed.
- Trip ownership: Trip done moves to the header top-right (list owns full height) (`f61edde`).

## v1.0 — 2026-11-21

MVP: offline-first shared grocery list for User A + User B (initial merge `032c7cf`, spec-kit scaffold `741a48c`).

- FastAPI + SQLite sync server, single container behind Caddy; Svelte 5 + Vite PWA, dark theme by default.
- Offline-first outbox: IndexedDB before network; tombstone deletions; per-field LWW on server-received timestamps.
- Push/pull sync contract: batch push with applied echoes, watermark pull (0 → full snapshot), 500-row delta cap.
- **SSE fast-sync**: `GET /api/v1/events?token=` server push (auth via query token) + 5 s poll fallback (`f9f6363`) — partner devices' open PWAs pull within ~0.5–5 s.
- Pocket ID auth: OIDC public client + PKCE, runtime `/api/v1/config` adoption (`8f215ad`), state param, error surfacing + diagnostic beacon (`adde388`, `b492c47`).
- Trips: single idempotent per-list completion event — bought → history, keep/drop for unticked, staple re-add with last quantity/note.
- Quick-add drawer: household-global history pool ranked by recency/frequency; history entry ✕ with 5 s undo snackbar (`7028c17`).
- Add bar: name-only add, new items default quantity 1; quantity stepper on rows (`882425c`, `f9f6363`).
