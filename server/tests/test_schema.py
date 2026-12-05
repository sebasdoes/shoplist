"""SCHEMA COLLAPSE — flat v5 migration gate (operator-approved, replaces the
v1→v5 incremental chain and its migration tests)."""

import sqlite3

from app import db


def test_fresh_install_builds_v5(tmp_path):
    """Fresh DB: v5 tables (current shapes), indexes, the seeded default list
    and user_version = 5."""
    conn = db.connect(str(tmp_path / "fresh.db"))
    try:
        assert conn.execute("PRAGMA user_version").fetchone()[0] == db.SCHEMA_VERSION

        tables = {r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        assert {"items", "lists", "history", "trips", "users", "sync_meta"} <= tables

        # v5 item shape: list_id + sort_order; NO name-dedupe unique index.
        # v6 adds the synced tick pair.
        item_cols = {r[1] for r in conn.execute("PRAGMA table_info(items)")}
        assert {"list_id", "sort_order", "name_key", "ticked", "ticked_at"} <= item_cols
        list_cols = {r[1] for r in conn.execute("PRAGMA table_info(lists)")}
        assert "sort_order" in list_cols
        trip_cols = {r[1] for r in conn.execute("PRAGMA table_info(trips)")}
        assert "list_id" in trip_cols
        indexes = {
            r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type='index'")
        }
        assert "idx_items_active_list_name_key" not in indexes

        # seed: exactly the one default list with the fixed uuid.
        rows = conn.execute("SELECT id, name FROM lists").fetchall()
        assert [(r["id"], r["name"]) for r in rows] == [
            (db.DEFAULT_LIST_ID, db.DEFAULT_LIST_NAME)
        ]
        assert conn.execute("SELECT value FROM sync_meta WHERE key='rev'").fetchone()[0] == 1

        # no schema_migrations bookkeeping table anymore
        assert "schema_migrations" not in tables
    finally:
        conn.close()


def test_v3_database_raises_runtime_error(tmp_path):
    """A pre-collapse DB (user_version 3) fails closed: RuntimeError, no upgrade."""
    old = str(tmp_path / "old.db")
    conn = sqlite3.connect(old)
    conn.execute("CREATE TABLE items (id TEXT PRIMARY KEY)")
    conn.execute("PRAGMA user_version = 3")
    conn.commit()
    conn.close()

    try:
        db.connect(old)
    except RuntimeError as exc:
        assert "schema v6 required" in str(exc)
        assert "restore from backup" in str(exc)
    else:
        raise AssertionError("expected RuntimeError for a v%d database" % 3)


def test_schema_too_old_surfaces_as_500(tmp_path, monkeypatch):
    """The app translates the gate error into a 500 carrying the same message."""
    from fastapi.testclient import TestClient

    from app.main import create_app

    monkeypatch.setenv("SHOPLIST_DB", str(tmp_path / "fresh.db"))
    old = str(tmp_path / "old.db")
    conn = sqlite3.connect(old)
    conn.execute("PRAGMA user_version = 2")
    conn.commit()
    conn.close()

    client = TestClient(create_app(db_path=old), raise_server_exceptions=False)
    r = client.post("/api/v1/sync/pull", json={"watermark": 0})
    assert r.status_code == 500
    assert "schema v6 required" in r.json()["detail"]
    assert "restore from backup" in r.json()["detail"]


def test_migrate_is_idempotent(tmp_path):
    """Reconnecting to the same v5 DB is a no-op (no reseed, no rev bump)."""
    path = str(tmp_path / "idem.db")
    first = db.connect(path)
    revs = first.execute("SELECT value FROM sync_meta WHERE key='rev'").fetchone()[0]
    lists = first.execute("SELECT COUNT(*) FROM lists").fetchone()[0]
    first.close()

    second = db.connect(path)
    try:
        assert second.execute("PRAGMA user_version").fetchone()[0] == db.SCHEMA_VERSION
        assert second.execute("SELECT value FROM sync_meta WHERE key='rev'").fetchone()[0] == revs
        assert second.execute("SELECT COUNT(*) FROM lists").fetchone()[0] == lists
    finally:
        second.close()
