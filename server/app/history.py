"""T032 — history list + hard delete (FR-011: user-mandated permanence, no tombstone)."""

from __future__ import annotations

import sqlite3

from .models import HistoryOut, _row_to_history

HISTORY_LIMIT = 1000


class HistoryError(Exception):
    """Domain error for history endpoints; translated by main.py into a 404
    ({\"detail\": ...}), matching the sync.py SyncError pattern."""

    def __init__(self, detail: str, status_code: int = 404):
        super().__init__(detail)
        self.detail = detail
        self.status_code = status_code


def history_list(conn: sqlite3.Connection) -> list[HistoryOut]:
    """GET /api/v1/history → full history list (contracts/api.md), same payload as
    pull's `history`: newest first, capped at 1000 rows."""
    rows = conn.execute(
        "SELECT * FROM history ORDER BY occurred_at DESC LIMIT ?", (HISTORY_LIMIT,)
    ).fetchall()
    return [_row_to_history(r) for r in rows]


def history_delete(conn: sqlite3.Connection, history_id: str) -> None:
    """DELETE /api/v1/history/{id} → 204 hard delete; no tombstone
    (Constitution I exception). Raises HistoryError (→ 404) when unknown."""
    cursor = conn.execute("DELETE FROM history WHERE id = ?", (history_id,))
    if cursor.rowcount == 0:
        raise HistoryError("history entry not found")
