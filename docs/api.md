# Shoplist — Consolidated Wire Contract (v6)

**Canonical**: this file is the single wire contract; feature specs in `specs/archive/` are historical.
**Base**: `https://shoplist.example.com/api/v1` · **Schema**: FLAT v6
**Last updated**: 2026-12-05

## Conventions

- All timestamps are server-stamped on receipt (LWW source of truth).
- Bodies are JSON. Errors are `{"detail": "<string>"}` with status 400/401/404/409/422/429.
- Auth: `Authorization: Bearer <JWT>` on every endpoint EXCEPT the three unauthenticated surfaces: `GET /health`, `GET /api/v1/config`, `POST /api/v1/log`. The SSE endpoint authenticates via `?token=` (EventSource cannot set headers).
- Wire fields `merged_into` (push echo, dedupe survivor), `full_snapshot` (pull response) and `include_history` (pull request) are REMOVED as of schema v5 — they no longer appear in any request or response.

## Schema versioning

FLAT v6. Fresh installs build v6 directly; v5 databases upgrade in place (items gain the `ticked` / `ticked_at` columns; data preserved). A server starting against a DB older than v5 refuses to run with a "schema v6 required — restore from backup" error.

## Endpoints

### POST /sync/push

Applies a batch of mutations in order, inside one transaction. **Per-mutation isolation**: a poison mutation does NOT fail the batch — it is reported in `rejected[]` and the rest commits.

Request:

```json
{
  "mutations": [
    {"op": "upsert_item",    "item":    {"id": "uuid", "list_id": "uuid", "name": "koffie",
                                          "quantity": "2x", "note": "the small ones",
                                          "staple": true, "tombstone": false,
                                          "ticked": true, "ticked_at": "2026-12-05T09:15:00+00:00"}},
    {"op": "trip",           "trip":    {"id": "uuid", "list_id": "uuid",
                                          "decisions": [{"item_id": "uuid", "outcome": "bought"}
                                                      | {"outcome": "kept"} | {"outcome": "not_bought"}]}},
    {"op": "create_list",    "list":    {"id": "uuid", "name": "Winkelpad A"}},
    {"op": "delete_list",    "list_id": "uuid"},
    {"op": "reorder_lists",  "order":   ["uuid", "uuid"]},
    {"op": "reorder_items",  "list_id": "uuid", "order": ["uuid", "uuid"]}
  ]
}
```

Response:

```json
{
  "applied": {
    "items": [ {"id": "uuid", "rev": 142, "updated_at": "..."} ],
    "lists": [ {"id": "uuid", "name": "Winkelpad A", "rev": 90, "tombstone": false, "sort_order": 3} ]
  },
  "trip":    {"id": "uuid", "duplicate": false, "readded": [{"id": "...", "name": "koffie"}]},
  "rejected": [ {"index": 2, "op": "upsert_item", "detail": "list is deleted: ..."} ]
}
```

Push semantics:

- `rejected[]` entries are inert: the batch still commits. The client drops the entry at `index`, beacons it, and moves on. Internal errors never leak exception text — `detail: "internal error — see server logs"`.
- **AT MOST ONE trip mutation per push**: the server rejects extra `trip` ops via `rejected[]` with `detail: "only one trip per push"`. Trip application is atomic; duplicate trip id → `"duplicate": true`, no effects.
- No dedupe machinery: every `upsert_item` echoes exactly ONE applied row; same-named items are independent rows; tombstones win; per-field LWW.
- **Synced ticking (v6)**: `upsert_item` may carry `ticked` (boolean) and `ticked_at` (ISO timestamp, null when unticked) in its field-set. They ride the same per-field LWW as every other field (whichever push the server accepts last wins) and the pair is written together. `Pull` items always return both. Trip transitions to completed/dropped (bought / not_bought) CLEAR the pair server-side (`ticked` 0, `ticked_at` null) — the trip remains the archiving event; a tick alone never archives anything.
- Items must reference a live list; trip decisions resolve within the trip's `list_id` only. Violations land in `rejected[]` (not a whole-batch 400).
- `delete_list`: tombstones the list + cascades item tombstones, each item with its own rev. Last live list → rejected with detail "cannot delete the last list". Already-deleted list → no-op success.
- `reorder_lists {order: [ids]}` / `reorder_items {list_id, order: [ids]}`: flat wire shape, full desired sequence. `reorder_lists`: every id must be a known live list (unknown/tombstoned → rejected). `reorder_items`: every id must be an ACTIVE, live item of THAT list; the client is the final authority and normally sends the complete active set (partial sequences are accepted — indices are assigned only to the listed ids; empty/duplicate order → 422 → rejected). Each assigned row bumps rev so SSE/pull propagate the order.

### POST /sync/pull

Request: `{"watermark": <int>}` — a fresh device sends `0`.

```json
// response
{
  "watermark": 142,
  "lists":   [ {"id": "...", "name": "Boodschappen", "tombstone": false, "rev": 90, "sort_order": 0} ],
  "items":   [ {"id": "...", "list_id": "...", "name": "...", "quantity": "...", "note": "...",
                "status": "active", "staple": true, "tombstone": false,
                "created_by": "...", "rev": 141, "sort_order": 3,
                "ticked": true, "ticked_at": "2026-12-05T09:15:00+00:00"} ],
  "history": [ {"id": "...", "name": "...", "quantity": "...", "note": "...",
                "outcome": "bought", "actor": "...", "occurred_at": "...", "rev": 142} ]
}
```

Semantics:

- Returns rows with `rev > watermark`, ordered by rev; the watermark-0 snapshot includes ALL lists (tombstoned ones too, so devices can retire their vanished selection) plus the full history snapshot.
- History: always included in the response (the global suggestion pool; ≤1000 entries in the pull response; `GET /history` retrieves everything). The request has no `include_history` flag (removed).

### GET /history

Full history list — same payload shape as `history` above.

### DELETE /history/{id} → 204

Hard delete, no tombstone (constitution: history kept forever, any entry one-tap deletable). Unknown id → 404.

### GET /api/v1/events — SSE (auth via ?token=)

```
GET /api/v1/events?token=<JWT>          (EventSource cannot set headers)
→ text/event-stream

data: connected          (handshake)
data: changed            (fired whenever any rev advances — means "pull now"; carries NO data)
: keep-alive             (comment, every ~20 s so proxies don't idle out)
```

- Same JWT validation as the bearer path; `/sync/pull` still enforces auth itself, so no data flows through the stream.
- The stream CLOSES when the token expires.
- HTTPS + short-lived tokens mitigate the query-param token exposure.

### POST /api/v1/log — diagnostics beacon (UNAUTHENTICATED)

```json
// request   {"msg": "<client-side diagnostic>"}
// response  {"ok": true}
```

The only authenticated-free surface besides `/health` and `/config` (approved exception — see constitution appendix). Stores nothing; prints one line to the server log. Hardening:

- Fixed-window rate limit: 30 req/min per client IP (X-Forwarded-For aware) → 429 (empty body, with `Retry-After`).
- 4 KB body cap (non-JSON → 422).
- `msg` clamped to 500 chars; control chars/newlines neutralized before printing (log-forging defense).

### GET /health

`{"ok": true}` — unauthenticated, for Caddy/monitoring.

### GET /api/v1/config

`{"issuer": "...", "audience": "..."}` — unauthenticated so the PWA can learn the deploy's OIDC issuer/audience at runtime (real SSO URLs are never baked into the public repo/image).

## Client sync loop

1. Load IndexedDB snapshot → render instantly, network-independent.
2. If outbox non-empty and token valid → `POST /sync/push` → adopt `applied`, drop `rejected[]` entries at their indices.
3. `POST /sync/pull` with stored watermark → upsert pulled rows/lists → persist new watermark.
4. Re-run ONLY on: `online` event, window focus, visibility resumption, a 5 s visible poll while the SSE stream is DOWN, SSE `changed` events (§`/api/v1/events`), and the background-sync message. No routine polling while SSE is up; nothing while hidden.
5. 401 anywhere → silent PKCE re-auth → replay. Failure → outbox retained, quiet sync chip (offline/error only).

## Auth

Pocket ID OIDC public client + PKCE — no client secret exists. The server validates JWTs against Pocket ID's JWKS with: cache TTL, refresh-on-unknown-kid (handles IdP key rotation), and a 60 s negative cache for failed lookups.

## Version history of this contract

- **v6 (2026-12-05)** — synced ticking: `upsert_item` gains the `ticked` / `ticked_at` field pair; `/sync/pull` items gain them too (per-field LWW; trips clear the pair on completed/dropped). Server schema: flat v6 with the v5 → in-place upgrade (two added `items` columns); older DBs still refused ("schema v6 required — restore from backup").
- **v5 (2026-12-05)** — schema collapsed to FLAT v5 (no migration chain, older DBs refused with restore-from-backup); wire cleanup: `merged_into`, `full_snapshot`, `include_history` removed; `rejected[]` per-mutation isolation final; beacon rate-limit/cap/sanitization + `Retry-After`; SSE `?token=` documented with keep-alive + expiry close.
- **v1.3.0 (2026-11-21)** — auto-dedupe removed, duplicates allowed, per-mutation `rejected[]` introduced (replacing whole-batch 400).
- **v1.2/v1.3-schema (2026-11-21)** — `reorder_lists`, `sort_order`, feature-003/004 ops, flat wire shapes.
- **v1.1 (2026-11-21)** — lists: `create_list`, `delete_list`, per-list trips/staples, `list_id` on items/trips/history.
- **v1.0 (2026-11-21)** — push/pull, `upsert_item`, `trip`, history, SSE, quick-add.
