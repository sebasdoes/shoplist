# Shoplist

Shared grocery lists for two people — multiple named lists per household are supported since constitution v1.1.0 (hamburger-menu list switching; reordering in v1.2.0) — that actually work offline.

User A + User B's replacement for shopping-list apps that were deprecated, over-complicated, or abandoned. A self-hosted PWA: fully usable with zero connectivity, quietly syncing through a tiny self-hosted server the moment a phone regains signal.

- **Stack**: FastAPI + SQLite (server, `server/`) · Svelte 5 + Vite PWA (client, `frontend/`) · served from ONE container
- **Offline-first**: every mutation persists to IndexedDB before touching the network; the outbox replays on reconnect — nothing typed in airplane mode is ever lost
- **Drag to reorder**: long-press (420 ms) any item — or list in the drawer — to lift it ghost-style and drop it anywhere; siblings slide aside, edges auto-scroll, and the new order syncs to the household
- **Quick-add type-to-search**: typing in the add bar suggests past purchases ranked by decayed frequency, pre-filled with the remembered quantity and note
- **Conflicts**: per-field last-write-wins on server-received timestamps; tombstones win; identical names are allowed to coexist on the same list (auto-dedupe removed in constitution v1.3.0). No merge screens, no CRDT
- **Trip done**: one idempotent server event — bought items go to history, unticked items get a one-tap keep/drop, staple items re-add themselves with their last quantity/note
- **Auth**: Pocket ID only (OIDC public client, PKCE) — this app stores no passwords and manages no users
- **Deployment**: single image at `ghcr.io/sebasdoes/shoplist-server`, SQLite volume, behind Caddy at `https://shoplist.example.com`

## Repo layout

```text
server/       FastAPI sync server + pytest suite
frontend/     Svelte PWA + vitest suite
deploy/       compose service + Caddy snippet + OIDC client notes (applied by User A)
docs/         LIVING DOCS: spec.md (behavior spec + acceptance scenarios), api.md (wire contract), CHANGELOG.md
specs/        archived spec-kit feature docs (superseded, kept for history) → specs/archive/
```

## Development

See `specs/archive/001-mvp-synced-grocery-list/quickstart.md` for the full guide (archived, still valid), in brief:

```bash
cd server && uv sync && uv run pytest -q
uv run uvicorn app.main:app --reload --port 8000   # API on :8000

cd frontend && npm install && npm run dev           # PWA on :5173
npx vitest run && npm run build
```

OIDC dev values: issuer `https://sso.example.com`, client id in `deploy/OIDC-CLIENT.txt` (public PKCE client; the localhost callback is already registered).

## Governance

The contract lives in `docs/` — `docs/spec.md` is the behavior spec (requirement + acceptance scenarios), `docs/api.md` the wire format, and `.specify/memory/constitution.md` the rules. Features remaining permanently rejected by Constitution III: aisles/category grouping, recipe integration, sharing outside the household, reminders, notifications. Multiple named lists are NOT rejected anymore — they shipped in v1.1.0 (list switching, per-list trips/staples/keep-drop, global quick-add pool), v1.2.0 added list reordering, and the current round added in-list drag reordering. Change the spec before changing the code.
