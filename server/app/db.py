"""T002 — SQLite (WAL) helpers, flat schema v6 + version gate, global rev sequence.

SCHEMA Version gate (operator-approved ticks round):
- v6 adds synced ticking: items gain `ticked` (INTEGER, default 0) and
  `ticked_at` (TEXT) — a per-field LWW-synced pair like every other field.
- user_version 0 → build fresh v6; user_version 6 → no-op; user_version 5 →
  two ALTER TABLE statements (+ user_version stamp); anything older
  (1–4) → SchemaTooOldError, surfaced by the app as a 500. There is no
  upgrade path below v5: restore from backup.
"""

from __future__ import annotations

import sqlite3
import time
import uuid
from datetime import datetime, timezone
from pathlib import Path

SCHEMA_VERSION = 6

DEFAULT_LIST_ID = "00000000-0000-4000-8000-000000000001"
DEFAULT_LIST_NAME = "Boodschappen"


class SchemaTooOldError(RuntimeError):
    """Database predates this image's schema (user_version 1–4): no upgrade
    path ships; restore from backup."""


_SCHEMA = """
CREATE TABLE IF NOT EXISTS items (
    id TEXT PRIMARY KEY,
    list_id TEXT NOT NULL,
    name TEXT NOT NULL,
    name_key TEXT NOT NULL,
    quantity TEXT,
    note TEXT,
    status TEXT NOT NULL CHECK (status IN ('active', 'completed', 'dropped')),
    staple INTEGER NOT NULL DEFAULT 0,
    created_by TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    rev INTEGER NOT NULL,
    tombstone INTEGER NOT NULL DEFAULT 0,
    sort_order INTEGER NOT NULL DEFAULT 0,
    ticked INTEGER NOT NULL DEFAULT 0,
    ticked_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_items_rev ON items(rev);

CREATE TABLE IF NOT EXISTS lists (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    created_by TEXT,
    created_at TEXT NOT NULL,
    tombstone INTEGER NOT NULL DEFAULT 0,
    rev INTEGER NOT NULL,
    sort_order INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS history (
    id TEXT PRIMARY KEY,
    list_id TEXT,
    item_id TEXT,
    name TEXT NOT NULL,
    quantity TEXT,
    note TEXT,
    outcome TEXT NOT NULL CHECK (outcome IN ('bought', 'not_bought')),
    staple_snapshot INTEGER NOT NULL DEFAULT 0,
    actor TEXT NOT NULL,
    occurred_at TEXT NOT NULL,
    rev INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_history_occurred_at ON history(occurred_at DESC);
CREATE INDEX IF NOT EXISTS idx_history_rev ON history(rev);

CREATE TABLE IF NOT EXISTS trips (
    id TEXT PRIMARY KEY,
    list_id TEXT NOT NULL,
    completed_by TEXT NOT NULL,
    completed_at TEXT NOT NULL,
    rev INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS users (
    subject TEXT PRIMARY KEY,
    display_name TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sync_meta (
    key TEXT PRIMARY KEY,
    value INTEGER NOT NULL
);
INSERT OR IGNORE INTO sync_meta(key, value) VALUES ('rev', 0);
"""


def stamp() -> str:
    """Server-stamped ISO-8601 UTC timestamp (client clocks are not trusted)."""
    return datetime.now(timezone.utc).isoformat()


def new_id() -> str:
    return str(uuid.uuid4())


def connect(path: str) -> sqlite3.Connection:
    parent = Path(path).parent
    if str(parent):
        parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(path, isolation_level=None, check_same_thread=False)
    conn.row_factory = sqlite3.Row
    # busy_timeout FIRST: the other pragmas (notably journal_mode=WAL) need
    # locks, and without a timeout two concurrent cold-start connections race
    # into an unretried 'database is locked'.
    conn.execute("PRAGMA busy_timeout=5000")
    for _ in range(5):
        try:
            conn.execute("PRAGMA journal_mode=WAL")
            conn.execute("PRAGMA synchronous=NORMAL")
            conn.execute("PRAGMA foreign_keys=ON")
            break
        except sqlite3.OperationalError:
            time.sleep(0.05)
    migrate(conn)
    return conn


def _run_script(conn: sqlite3.Connection, script: str) -> None:
    """Execute a DDL script statement-by-statement (keeps the open transaction)."""
    for statement in script.strip().split(";"):
        if statement.strip():
            conn.execute(statement)


def _seed_default_list(conn: sqlite3.Connection) -> None:
    """Seed Boodschappen with the fixed uuid; rev comes off the global sequence so
    devices that pulled earlier receive it in their watermark delta."""
    conn.execute(
        "INSERT OR IGNORE INTO lists (id, name, created_by, created_at, tombstone, rev) "
        "VALUES (?, ?, NULL, ?, 0, ?)",
        (DEFAULT_LIST_ID, DEFAULT_LIST_NAME, stamp(), next_rev(conn)),
    )


def migrate(conn: sqlite3.Connection) -> None:
    """Schema version gate, serialized by BEGIN IMMEDIATE.

    Fresh (user_version 0) builds the full v6 schema + seed inside the
    transaction; v6 is a no-op commit; v5 DBs upgrade in place (two added
    item columns for synced ticking); older user_versions raise
    SchemaTooOldError (→ FastAPI 500) — there is no incremental path below
    v5. The lock + in-transaction version read means concurrent cold-start
    connections cannot race the check (the second one blocks, then sees v6).
    """
    conn.execute("BEGIN IMMEDIATE")
    try:
        current = conn.execute("PRAGMA user_version").fetchone()[0]
        if current == SCHEMA_VERSION:
            conn.execute("COMMIT")  # release the lock; nothing to do
            return
        if current == 5:
            # v5 → v6 (operator-approved ticks round): two added columns, data
            # untouched (ALTER TABLE ADD COLUMN keeps every row).
            conn.execute("ALTER TABLE items ADD COLUMN ticked INTEGER NOT NULL DEFAULT 0")
            conn.execute("ALTER TABLE items ADD COLUMN ticked_at TEXT")
            conn.execute(f"PRAGMA user_version = {SCHEMA_VERSION}")
            conn.execute("COMMIT")
            return
        if current != 0:
            raise SchemaTooOldError(
                f"shoplist: DB schema v{current} too old — schema v{SCHEMA_VERSION} "
                "required; restore from backup"
            )
        _run_script(conn, _SCHEMA)
        _seed_default_list(conn)
        conn.execute(f"PRAGMA user_version = {SCHEMA_VERSION}")
    except BaseException:
        conn.execute("ROLLBACK")
        raise
    conn.execute("COMMIT")


def next_rev(conn: sqlite3.Connection) -> int:
    """Bump and return the global monotonic sync revision."""
    conn.execute("UPDATE sync_meta SET value = value + 1 WHERE key = 'rev'")
    return conn.execute("SELECT value FROM sync_meta WHERE key = 'rev'").fetchone()[0]


def current_rev(conn: sqlite3.Connection) -> int:
    row = conn.execute("SELECT value FROM sync_meta WHERE key = 'rev'").fetchone()
    return row[0] if row else 0


def upsert_user(conn: sqlite3.Connection, subject: str, display_name: str | None) -> None:
    """users: set/refreshed when first-seen/seen in a token (data-model users)."""
    if not subject:
        return
    if display_name:
        conn.execute(
            "INSERT INTO users(subject, display_name) VALUES (?, ?) "
            "ON CONFLICT(subject) DO UPDATE SET display_name = excluded.display_name",
            (subject, display_name),
        )
    else:
        conn.execute(
            "INSERT OR IGNORE INTO users(subject, display_name) VALUES (?, ?)", (subject, "")
        )
