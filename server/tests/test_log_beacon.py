"""Hardening of the unauthenticated /api/v1/log diagnostic beacon (TDD).

Behavior spec: docs/spec.md §7 (diagnostics & auth); wire: docs/api.md (POST /api/v1/log).

Contract kept: unauthenticated, JSON body in, {"ok": true} out.
Hardening: msg clamped to 500 chars, control chars/newlines neutralized before
logging (log-forging) at DEBUG level so prod INFO silences them; bodies with
Content-Length > 4096 → 413 before parsing; a fixed 60 s window of ≤30 writes
per client IP (stale windows pruned) answers 429 + Retry-After: 60 with no
body; a non-JSON body is rejected 422.
"""

import json
import logging
import time

import pytest

import app.main


@pytest.fixture(autouse=True)
def _clean_limiter_state():
    """The fixed-window limiter state is module-level — reset between tests."""
    app.main._log_windows.clear()
    app.main._last_window_prune[0] = 0.0
    yield
    app.main._log_windows.clear()


def test_client_log_still_ok(client):
    r = client.post("/api/v1/log", json={"msg": "probe"})
    assert r.status_code == 200, r.text
    assert r.json() == {"ok": True}


def test_client_log_sanitizes_newlines_and_control_chars(client, caplog):
    caplog.set_level(logging.DEBUG, logger="shoplist")
    payload = {"msg": "2026-11-21 INFO ok\n[server] FAKE LINE\r\nx\x00y\x1bztail"}
    r = client.post("/api/v1/log", json=payload)
    assert r.status_code == 200, r.text
    messages = [rec.message for rec in caplog.records if "[client-log]" in rec.message]
    assert messages, "beacon record missing"
    line = messages[-1]
    # exactly ONE log record carries the story — no forged extra lines
    assert sum("FAKE LINE" in m for m in messages) == 1
    for ch in ("\n", "\r", "\x00", "\x1b"):
        assert ch not in line


def test_client_log_msg_clamped_to_500(client, caplog):
    caplog.set_level(logging.DEBUG, logger="shoplist")
    # 4000 chars: under the 4096-byte body cap, still far over the 500-char clamp
    r = client.post("/api/v1/log", json={"msg": "A" * 4000})
    assert r.status_code == 200, r.text
    messages = [rec.message for rec in caplog.records if "[client-log]" in rec.message]
    line = messages[-1]
    assert len(line) == len("[client-log] ") + 500


def test_client_log_debug_level_silenced_at_info(client, caplog):
    """Prod runs INFO: the beacon line must not be emitted then."""
    caplog.set_level(logging.INFO, logger="shoplist")
    r = client.post("/api/v1/log", json={"msg": "quiet"})
    assert r.status_code == 200, r.text
    assert not [rec for rec in caplog.records if "[client-log]" in rec.message]


def test_client_log_rate_limited_after_30(client):
    """Fixed window: 30 requests pass per 60 s window per IP; the 31st gets a
    bare 429 + Retry-After: 60 and the beacon stays silent."""
    for i in range(30):
        r = client.post("/api/v1/log", json={"msg": f"m{i}"})
        assert r.status_code == 200, (i, r.status_code)
    r = client.post("/api/v1/log", json={"msg": "overflow"})
    assert r.status_code == 429
    assert r.content == b""  # silently
    assert r.headers["Retry-After"] == "60"


def test_client_log_window_resets(client):
    """A fresh window lets writes through again (fixed-window semantics)."""
    for _ in range(30):
        assert client.post("/api/v1/log", json={"msg": "x"}).status_code == 200
    assert client.post("/api/v1/log", json={"msg": "x"}).status_code == 429
    # age every window out (time is monotonic — shift the recorded starts)
    for entry in app.main._log_windows.values():
        entry[0] -= app.main.CLIENT_LOG_WINDOW_SECONDS + 1
    assert client.post("/api/v1/log", json={"msg": "fresh"}).status_code == 200


def test_client_log_prunes_stale_windows(client):
    """Stale windows are pruned on write, at most once per window length."""
    now = time.monotonic()
    app.main._last_window_prune[0] = 0.0  # force the once-per-window sweep
    stale = ["stale-1", "stale-2", "stale-3"]
    for ip in stale:
        app.main._log_windows[ip] = [now - app.main.CLIENT_LOG_WINDOW_SECONDS - 1, 30]
    fresh = now - app.main.CLIENT_LOG_WINDOW_SECONDS / 2
    app.main._log_windows["fresh"] = [fresh, 1]
    # the write that passes also triggers the (once-per-window) prune sweep
    assert client.post("/api/v1/log", json={"msg": "prune"}).status_code == 200
    remaining = set(app.main._log_windows)
    assert not any(ip in remaining for ip in stale)
    assert "fresh" in remaining  # still-counting windows survive


def test_client_log_rejects_oversize_body_413(client):
    """Content-Length > 4096 → 413 before the body is parsed."""
    r = client.post(
        "/api/v1/log",
        content=b"x",
        headers={"Content-Type": "application/json", "Content-Length": "4097"},
    )
    assert r.status_code == 413, r.text


def test_client_log_rejects_non_json_body(client):
    r = client.post("/api/v1/log", content=b"not json", headers={"Content-Type": "text/plain"})
    assert r.status_code == 422, r.text
    assert set(json.loads(r.text)) == {"detail"}  # error contract shape


def test_client_log_keyed_by_forwarded_for(client, monkeypatch):
    """The first X-Forwarded-For entry keys the limiter, not the direct peer."""
    sent = {"ip": "unknown"}

    def fake_allow(ip):
        sent["ip"] = ip
        return True

    monkeypatch.setattr(app.main, "allow_client_log", fake_allow)
    client.post(
        "/api/v1/log",
        json={"msg": "via caddy"},
        headers={"X-Forwarded-For": "203.0.113.7, 10.0.0.1"},
    )
    assert sent["ip"] == "203.0.113.7"

    r = client.post("/api/v1/log", json={"msg": "no header"})
    assert r.status_code == 200
    assert sent["ip"] == "testclient"  # TestClient's peer host
