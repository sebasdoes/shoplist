# Shoplist Constitution

## Core Principles

### I. No data loss, ever

Groceries typed on a phone in airplane mode are as safe as groceries typed online. Every user mutation is written to durable local storage before touching the network. Deletions are tombstones, not erasures. Conflict resolution never discards a user's edit silently without a documented rule.

### II. Offline is the default path, online is an optimization

The app must be fully usable with zero connectivity: browse, add, check off, delete, complete a trip. Sync is a background best-effort process that retries on reconnect. No feature may require a live connection to function, and the UI never blocks on network calls.

### III. Lists multiply across stores and use cases

**Amended v1.1.0 (2026-11-21), explicit stakeholder decision.** Originally frozen at one list. Still true: no aisles/category grouping, no recipe integration, no sharing beyond the household, no reminders, no notifications. Now in scope: MULTIPLE named lists per household (grocery default plus per-store lists and non-shopping lists like a weekly meal plan), presented through a hamburger menu; each list has its own Trip done, its own staple pool, and its own keep/drop flow; the quick-add suggestion pool stays HOUSEHOLD-GLOBAL and is offered on every list. List management = create + delete only. **Amended again v1.2.0 (2026-11-21, stakeholder request): list REORDERING in the menu is in scope** (per-device visible order synced via the household; no other management surface — still no renaming). Adding anything beyond that requires amending this principle again, in writing.

### IV. Boring conflict resolution; duplicates allowed per list

**Amended v1.3.0 (2026-11-21, stakeholder request): auto-dedupe of identical names is REMOVED.** Two same-named items on the same list are independent rows with independent ids — the name_key no longer carries a uniqueness constraint, and pushes never fold onto a survivor. LWW per field stays; tombstones still win. (v1.0–v1.2 rationale: two users adding 'melk' offline produced duplicates; reality: the dedupe's survivor/merged-into machinery caused more sync bugs than it solved, and the household wants doubles.)

Per-item last-write-wins using server-received timestamps (client clocks are not trusted for ordering). **From v1.3.0: identical names are allowed to coexist on the same list — no dedupe, no merge, no survivor.** Trip-complete is a single server-side event, so two people cannot half-complete the same trip into inconsistent states. No CRDTs, no merge UI, no manual conflict cleanup screens.

### V. Zero user management

Authentication goes through Pocket ID (OIDC, public client, PKCE). This app never stores passwords, never creates accounts, never has roles or permissions. Two users: User A and User B. Access control entirely belongs to Pocket ID; the app only verifies identity tokens.

## Additional Constraints

- **Stack is fixed**: Python FastAPI + SQLite for the sync server; Svelte + Vite for the PWA. No new frameworks without an amendment.
- **Deployment**: container image on GHCR, run on the VPS behind the existing Caddy, applied by User A from a delivered file set + commands (agent does not touch the server directly). Validate with `caddy validate` / compose config before delivery.
- **Repo is public**: secrets are scanned out of the working tree AND git history before any push. Pocket ID client secrets are created by User A out-of-band; a public OIDC client design is preferred so no secret exists at all.
- **History retention**: purchase history kept forever; every history entry has a one-tap delete (X).

## Development Workflow

- TDD where it counts: sync merge logic, dedupe, and trip-complete transitions get explicit tests before implementation (these are the failure-prone parts). UI work is verified by manual device checks (two phones, airplane mode).
- Every spec requires acceptance scenarios per user story, written in Given/When/Then, before planning starts.
- Skills and docs must stay runnable by a cheap model: numbered steps, copy-paste commands, explicit gotchas.

## Governance

This constitution supersedes all other practices in this repo. Amendments require a documented reason, an entry in the version history below, and User A's approval. Complexity beyond a user story's acceptance scenarios must be justified against Principle III.

## Appendix: Approved additions

Additions below were approved by the operator (2026-11/12) without amending a Core Principle in full; each extends behavior beyond the original ratified scope with its justification:

- **SSE fast-sync** (2026-11-21): `GET /api/v1/events?token=` server push so the partner device's open PWA pulls within ~0.5–5 s instead of waiting on the poll. Justification: two-user household needs instant partner sync; no data flows through the stream (`changed` = pull now) and `/sync/pull` still enforces auth.
- **`/api/v1/log` diagnostics beacon** (2026-11-21): UNAUTHENTICATED browser-side error reporting to the server log — an approved AUTH EXCEPTION, the only such surface besides `/health` and `/config`. Justification: a two-user PWA with no analytics must see client-side errors; it stores nothing, prints one sanitized, rate-limited, size-capped line, and is now hardened against log-forging and abuse.
- **Quick-add type-to-search** (2026-11-21): decayed-frequency-ranked history suggestions directly in the add bar with remembered quantity/note. Justification: re-buying from history is the daily hot path; zero new data — it reuses the existing global pool.
- **Per-mutation rejection (`rejected[]`)** (2026-11-21): a poison mutation reports per index instead of failing/rolling back the whole push batch. Justification: whole-batch 400 caused the sync loop to retry forever on one bad entry; isolation keeps the batch committing and the retry loop dead.
- **Item drag-reorder** (2026-12-01): long-press (420 ms) ghost-lift drag to reorder items within a list; requires `items.sort_order` and the flat `reorder_items` op. Justification: shopping queues depend on purchase order; lists already reordered since v1.2.0 — this completes the pattern for items.

**Version**: 1.4.0 | **Ratified**: 2026-11-21 | **Last Amended**: 2026-12-05
