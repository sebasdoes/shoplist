"""Synced ticking (schema v6) — tick upserts ride the per-field LWW whitelist,
pull returns tick state, trips clear it (the trip remains the archiving event)."""

import sqlite3
import uuid

from app import db as db_mod

DEFAULT_LIST = "00000000-0000-4000-8000-000000000001"


def push(client, headers, mutations):
    return client.post("/api/v1/sync/push", json={"mutations": mutations}, headers=headers)


def pull_all(client, headers):
    resp = client.post("/api/v1/sync/pull", json={"watermark": 0}, headers=headers)
    assert resp.status_code == 200, resp.text
    return resp.json()


def item_mut(**overrides):
    fields = {
        "id": str(uuid.uuid4()),
        "name": "koffie",
        "tombstone": False,
        "list_id": DEFAULT_LIST,
    }
    fields.update(overrides)
    return {"op": "upsert_item", "item": fields}


def find(items, item_id):
    return next(r for r in items if r["id"] == item_id)


def test_tick_upsert_applied_and_echoed_in_pull(client, auth):
    headers = auth()
    item_id = str(uuid.uuid4())
    ticked_at = "2026-12-05T09:00:00+00:00"
    r = push(
        client,
        headers,
        [item_mut(id=item_id, ticked=True, ticked_at=ticked_at)],
    )
    assert r.status_code == 200, r.text
    assert r.json()["applied"]["items"][0]["id"] == item_id

    body = pull_all(client, headers)
    row = find(body["items"], item_id)
    assert row["ticked"] is True
    assert row["ticked_at"] == ticked_at


def test_tick_then_uncheck_round_trip(client, auth):
    """An uncheck is the same LWW field write with ticked=false / ticked_at=null."""
    headers = auth()
    item_id = str(uuid.uuid4())
    push(client, headers, [item_mut(id=item_id, name="thee")])
    push(
        client,
        headers,
        [
            item_mut(
                id=item_id, list_id=DEFAULT_LIST, ticked=True, ticked_at="2026-12-05T09:00:00+00:00"
            )
        ],
    )
    push(
        client,
        headers,
        [item_mut(id=item_id, list_id=DEFAULT_LIST, ticked=False, ticked_at=None)],
    )
    row = find(pull_all(client, headers)["items"], item_id)
    assert row["ticked"] is False
    assert row["ticked_at"] is None


def test_lww_older_ticked_at_loses_to_newer_uncheck(client, auth):
    """Receipt-order LWW: the push accepted LATER wins the tick fields — a
    later uncheck beats an earlier tick carrying an older ticked_at, and a
    later tick beats an earlier uncheck."""
    headers = auth()
    item_id = str(uuid.uuid4())
    push(client, headers, [item_mut(id=item_id, name="pasta")])
    push(
        client,
        headers,
        [
            item_mut(
                id=item_id, list_id=DEFAULT_LIST, ticked=True, ticked_at="2026-12-04T10:00:00+00:00"
            )
        ],
    )
    push(
        client,
        headers,
        [item_mut(id=item_id, list_id=DEFAULT_LIST, ticked=False, ticked_at=None)],
    )
    row = find(pull_all(client, headers)["items"], item_id)
    assert row["ticked"] is False  # the newer uncheck wins
    assert row["ticked_at"] is None

    # reverse: the later tick wins over the earlier uncheck
    item_b = str(uuid.uuid4())
    push(client, headers, [item_mut(id=item_b, name="thee")])
    push(
        client,
        headers,
        [item_mut(id=item_b, list_id=DEFAULT_LIST, ticked=False)],
    )
    push(
        client,
        headers,
        [
            item_mut(
                id=item_b, list_id=DEFAULT_LIST, ticked=True, ticked_at="2026-12-05T09:30:00+00:00"
            )
        ],
    )
    row_b = find(pull_all(client, headers)["items"], item_b)
    assert row_b["ticked"] is True
    assert row_b["ticked_at"] == "2026-12-05T09:30:00+00:00"


def test_trip_bought_clears_ticked(client, auth):
    """The trip remains the archiving event: bought/dropped transitions CLEAR
    the synced tick state server-side (nothing stays ticked across a trip)."""
    headers = auth()
    a, b = str(uuid.uuid4()), str(uuid.uuid4())
    r = push(
        client,
        headers,
        [
            item_mut(id=a, name="koffie", ticked=True, ticked_at="2026-12-05T09:00:00+00:00"),
            item_mut(id=b, name="spruitjes", ticked=True, ticked_at="2026-12-05T09:01:00+00:00"),
        ],
    )
    assert r.status_code == 200, r.text

    trip_id = str(uuid.uuid4())
    r = push(
        client,
        headers,
        [
            {
                "op": "trip",
                "trip": {
                    "id": trip_id,
                    "list_id": DEFAULT_LIST,
                    "decisions": [
                        {"item_id": a, "outcome": "bought"},
                        {"item_id": b, "outcome": "not_bought"},
                    ],
                },
            }
        ],
    )
    assert r.status_code == 200, r.text
    assert r.json()["trip"]["duplicate"] is False

    rows = {x["id"]: x for x in pull_all(client, headers)["items"]}
    assert rows[a]["status"] == "completed"
    assert rows[a]["ticked"] is False
    assert rows[a]["ticked_at"] is None
    assert rows[b]["status"] == "dropped"
    assert rows[b]["ticked"] is False
    assert rows[b]["ticked_at"] is None


def test_kept_item_keeps_its_tick(client, auth):
    """kept decisions are no-ops: the row stays active and stays ticked."""
    headers = auth()
    a = str(uuid.uuid4())
    push(
        client,
        headers,
        [item_mut(id=a, name="thee", ticked=True, ticked_at="2026-12-05T09:02:00+00:00")],
    )
    trip_id = str(uuid.uuid4())
    r = push(
        client,
        headers,
        [
            {
                "op": "trip",
                "trip": {
                    "id": trip_id,
                    "list_id": DEFAULT_LIST,
                    "decisions": [{"item_id": a, "outcome": "kept"}],
                },
            }
        ],
    )
    assert r.status_code == 200, r.text
    row = find(pull_all(client, headers)["items"], a)
    assert row["status"] == "active"
    assert row["ticked"] is True
    assert row["ticked_at"] == "2026-12-05T09:02:00+00:00"


# --- v5 → v6 migration (data preserved) ---


def test_v5_to_v6_migration_preserves_data(tmp_path):
    """A v5 DB upgrades in place: both tick columns appear, every existing row
    (and rev counter) survives, user_version stamps 6."""
    path = str(tmp_path / "v5.db")
    old = sqlite3.connect(path)
    old.execute("PRAGMA user_version = 5")
    # minimal v5 items shape (the columns the migration statement cares about)
    old.execute("CREATE TABLE items (id TEXT PRIMARY KEY)")
    old.execute("ALTER TABLE items ADD COLUMN list_id TEXT")
    old.execute("ALTER TABLE items ADD COLUMN name TEXT")
    old.execute("ALTER TABLE items ADD COLUMN name_key TEXT")
    old.execute("ALTER TABLE items ADD COLUMN quantity TEXT")
    old.execute("ALTER TABLE items ADD COLUMN note TEXT")
    old.execute("ALTER TABLE items ADD COLUMN status TEXT DEFAULT 'active'")
    old.execute("ALTER TABLE items ADD COLUMN staple INTEGER DEFAULT 0")
    old.execute("ALTER TABLE items ADD COLUMN created_by TEXT")
    old.execute("ALTER TABLE items ADD COLUMN created_at TEXT")
    old.execute("ALTER TABLE items ADD COLUMN updated_at TEXT")
    old.execute("ALTER TABLE items ADD COLUMN rev INTEGER")
    old.execute("ALTER TABLE items ADD COLUMN tombstone INTEGER DEFAULT 0")
    old.execute("ALTER TABLE items ADD COLUMN sort_order INTEGER DEFAULT 0")
    old.execute(
        "INSERT INTO items (id, list_id, name, name_key, rev, tombstone) "
        "VALUES ('it-1', 'list-1', 'koffie', 'koffie', 7, 0)"
    )
    old.commit()
    old.close()

    conn = db_mod.connect(path)
    try:
        assert conn.execute("PRAGMA user_version").fetchone()[0] == db_mod.SCHEMA_VERSION
        item_cols = {r[1]: r for r in conn.execute("PRAGMA table_info(items)")}
        assert "ticked" in item_cols
        assert item_cols["ticked"][2] == "INTEGER"
        assert "ticked_at" in item_cols
        assert item_cols["ticked_at"][2] == "TEXT"
        # data preserved
        row = conn.execute("SELECT id, name, rev FROM items WHERE id = 'it-1'").fetchone()
        assert row["name"] == "koffie"
        assert row["rev"] == 7
        # migrated rows start unticked (columns default to 0/NULL)
        assert row is not None
        ticked = conn.execute("SELECT ticked, ticked_at FROM items WHERE id = 'it-1'").fetchone()
        assert ticked["ticked"] == 0 and ticked["ticked_at"] is None
    finally:
        conn.close()


def test_refusal_wording_names_v6(tmp_path):
    """Pre-v5 DBs still fail closed, refusing with restore-from-backup wording
    that names the required schema version (v6)."""
    old = str(tmp_path / "v4.db")
    conn = sqlite3.connect(old)
    conn.execute("CREATE TABLE items (id TEXT PRIMARY KEY)")
    conn.execute("PRAGMA user_version = 4")
    conn.commit()
    conn.close()

    try:
        db_mod.connect(old)
    except RuntimeError as exc:
        assert "schema v6 required" in str(exc)
        assert "restore from backup" in str(exc)
    else:
        raise AssertionError("expected a refuse-to-run error for a v4 database")
