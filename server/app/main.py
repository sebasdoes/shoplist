"""T013/T019 — FastAPI app: routers under /api/v1, unauthenticated /health, optional SPA serving."""

from __future__ import annotations

import asyncio
import logging
import re
import sqlite3
import threading
import time
from pathlib import Path
from typing import Iterator

from fastapi import APIRouter, Depends, FastAPI, HTTPException, Query, Request
from fastapi.responses import FileResponse, JSONResponse, Response, StreamingResponse
from fastapi.security import HTTPAuthorizationCredentials
from starlette.concurrency import run_in_threadpool

from . import db, sync
from .auth import AuthUser, create_jwks_provider, make_auth_dependency, verify_token
from .config import Settings, get_settings
from .history import HistoryError, history_delete, history_list
from .models import PullRequest, PullResponse, PushRequest, PushResponse
from .sync import SyncError

logger = logging.getLogger("shoplist")

# --- /api/v1/log beacon hardening (unauthenticated client diagnostics) ---
CLIENT_LOG_MAX_CHARS = 500
CLIENT_LOG_RATE_LIMIT_PER_MIN = 30  # fixed-window requests per 60 s, per client IP
CLIENT_LOG_WINDOW_SECONDS = 60.0
CLIENT_LOG_MAX_BODY_BYTES = 4096  # Content-Length above this → 413, before parsing
# C0/C1 control chars (includes \n, \r, NUL, ESC, U+0085 NEL): neutralized before
# logging so a client cannot forge log lines (log-forging).
_CLIENT_LOG_CONTROL_CHARS = re.compile(r"[\x00-\x1f\x7f-\x9f]")


def sanitize_client_log(msg: str) -> str:
    """Neutralize control characters/newlines and clamp the message length."""
    cleaned = _CLIENT_LOG_CONTROL_CHARS.sub(" ", msg)
    return cleaned[:CLIENT_LOG_MAX_CHARS]


# --- SSE concurrency cap (module-level so every app instance shares it) ---
_SSE_MAX_STREAMS = 10
_sse_active = 0
_sse_lock = threading.Lock()

# --- Shared SSE rev-poller (one per app instance, created on first stream) ---
_SSE_POLL_INTERVAL = 0.5  # seconds; matches the former per-stream sleep
_SSE_KEEP_ALIVE_TICKS = 40  # 40 * 0.5 s ≈ 20 s heartbeat through proxies


class _SSEBroadcaster:
    """ONE background task per app polls the global rev every 0.5 s and wakes
    every open SSE stream. Replaces the per-client dedicated connection + poll
    loop: the poller holds the shared connection's lock (app.state.db_lock)
    only for the instant it takes to read one rev, and streams wake from the
    shared tick instead of running their own timers.

    Broadcast mechanics: each stream registers an asyncio.Event created in its
    OWN event loop; every tick the poller wakes each subscriber via
    loop.call_soon_threadsafe(event.set) — thread-safe and loop-agnostic
    (stream generators may run on different loops, e.g. one portal per
    TestClient stream). Per-tick semantics identical to the old per-stream
    loop: streams re-verify their token exp each tick (expiring → close, no
    data) and count idle ticks for the ~20 s keep-alive comment; the tick
    broadcasts regardless of rev.
    """

    def __init__(self, app: FastAPI):
        self._app = app
        self.rev = 0  # latest rev read by the poller (plain attr; GIL-atomic)
        self.streams = 0  # attached streams; poller tears down at 0
        self._subs: list[tuple[asyncio.AbstractEventLoop, asyncio.Event]] = []
        self._subs_lock = threading.Lock()
        self._task: asyncio.Task | None = None

    def _read_rev(self) -> int:
        with self._app.state.db_lock:
            conn = self._app.state.db_conn
            if conn is None:
                conn = self._app.state.db_conn = db.connect(self._app.state.db_path)
            return db.current_rev(conn)

    async def _poll_loop(self) -> None:
        while True:
            await asyncio.sleep(_SSE_POLL_INTERVAL)
            try:
                self.rev = await run_in_threadpool(self._read_rev)
            except Exception as exc:  # noqa: BLE001 — the tick must survive so
                # the exp re-check and keep-alive never starve on a transient
                # read error; rev stays stale until the next tick succeeds.
                logger.warning("sse-rev-poll error=%r", exc)
            with self._subs_lock:
                subscribers = list(self._subs)
            for loop, event in subscribers:
                try:
                    loop.call_soon_threadsafe(event.set)
                except RuntimeError:
                    pass  # subscriber's loop already closed; it detaches itself

    def attach(self) -> tuple[asyncio.AbstractEventLoop, asyncio.Event]:
        loop = asyncio.get_running_loop()
        subscriber = (loop, asyncio.Event())
        with self._subs_lock:
            self._subs.append(subscriber)
        return subscriber

    def detach(self, subscriber: tuple[asyncio.AbstractEventLoop, asyncio.Event]) -> None:
        with self._subs_lock:
            try:
                self._subs.remove(subscriber)
            except ValueError:
                pass

    def ensure_started(self) -> None:
        if self._task is not None and self._task.done():
            self._task = None  # defensive: never restart on a finished task
        if self._task is None:
            self._task = asyncio.create_task(self._poll_loop())

    def shutdown(self) -> None:
        # Clear _task FIRST and tolerate a closed loop: teardown can run while
        # the owning loop is already shutting down (e.g. TestClient teardown),
        # and a raise here would skip the caller's remaining finally cleanup.
        task, self._task = self._task, None
        if task is not None and not task.done():
            try:
                task.cancel()
            except RuntimeError:
                pass


def _client_ip(request: Request) -> str:
    """Best-effort client identity for rate limiting: X-Forwarded-For's first
    entry (Caddy sets it) when present, else the direct peer address."""
    forwarded = request.headers.get("x-forwarded-for")
    if forwarded:
        return forwarded.split(",")[0].strip()
    return request.client.host if request.client else "unknown"


# Fixed-window counter per client IP: ip -> [window_start (monotonic), count].
# Replaced the token bucket: simpler, no drift, and stale windows are pruned
# on write at most once per minute.
_log_windows: dict[str, list[float]] = {}
_log_lock = threading.Lock()


def allow_client_log(ip: str) -> bool:
    """Fixed-window rate limit: ≤30 beacon writes per 60 s window per client IP
    → False means 429. Stale windows are pruned on every write — the dict is
    tiny (one entry per active client), and gating the sweep on a
    time.monotonic() delta was wrong: monotonic is boot-based, so the sweep
    never fired on a freshly booted host (seen as a CI-only flake)."""
    now = time.monotonic()
    import logging as _probe_log  # TEMPORARY probe — remove after tick-sync verification
    _probe_log.getLogger("shoplist.probe").info("BEACON ip=%s", ip)
    with _log_lock:
        for stale_ip, (start, _count) in list(_log_windows.items()):
            if now - start >= CLIENT_LOG_WINDOW_SECONDS:
                del _log_windows[stale_ip]
        entry = _log_windows.get(ip)
        if entry is None or now - entry[0] >= CLIENT_LOG_WINDOW_SECONDS:
            entry = [now, 0]
            _log_windows[ip] = entry
        entry[1] += 1
        return entry[1] <= CLIENT_LOG_RATE_LIMIT_PER_MIN


def create_app(
    oidc_provider=None,
    db_path: str | None = None,
    settings: Settings | None = None,
) -> FastAPI:
    settings = settings or get_settings()
    provider = oidc_provider or create_jwks_provider(jwks_url=settings.jwks_url)
    auth_dep = make_auth_dependency(provider, settings.oidc_issuer, settings.oidc_audience)

    app = FastAPI(title="Shoplist sync server", version="0.1.0")
    app.state.settings = settings
    app.state.db_path = db_path or settings.shoplist_db
    app.state.auth_dep = auth_dep
    # App-lifetime shared SQLite connection (opened lazily on first DB use;
    # migrate() runs exactly once, inside db.connect). Every access — handlers
    # and the SSE rev-poller's tick — goes through db_lock so the raw
    # sqlite3.Connection (check_same_thread=False) is always touched by exactly
    # one thread at a time.
    app.state.db_lock = threading.Lock()
    app.state.db_conn = None  # sqlite3.Connection | None (opened lazily)
    # Shared SSE rev-poller state (_SSEBroadcaster | None): created on the
    # first stream, torn down when the last stream detaches.
    app.state.sse_broadcaster = None

    api = APIRouter(prefix="/api/v1")

    def get_conn() -> Iterator[sqlite3.Connection]:
        """Yield the shared connection while holding db_lock for the whole
        handler (FastAPI runs yield-dependency teardown after the response, so
        the lock covers the handler body exactly — same shape as the docs'
        lock dependency pattern)."""
        with app.state.db_lock:
            if app.state.db_conn is None:
                app.state.db_conn = db.connect(app.state.db_path)
            conn = app.state.db_conn
            if conn.in_transaction:
                # Safety net: never inherit a transaction left open by a
                # handler that died between BEGIN and its ROLLBACK (all
                # current BEGIN/ROLLBACK pairs are exception-safe; this guards
                # future ones).
                conn.execute("ROLLBACK")
            yield conn

    _probe = logging.getLogger("shoplist.probe")  # TEMPORARY — remove after verification
    @api.post("/sync/push", response_model=PushResponse)
    def post_push(
        request: PushRequest,
        conn: sqlite3.Connection = Depends(get_conn),
        user: AuthUser = Depends(auth_dep),
    ) -> PushResponse:
        # TEMPORARY probe: actor + op inventory per push (remove after verification)
        _probe.info("PUSH user=%s ops=%s", user.subject[:8],
                    [getattr(m, 'op', '?') for m in request.mutations or []])
        try:
            return sync.push(conn, request, user)
        except SyncError as exc:
            raise HTTPException(status_code=exc.status_code, detail=exc.detail) from None

    @api.post("/sync/pull", response_model=PullResponse)
    def post_pull(
        request: PullRequest,
        conn: sqlite3.Connection = Depends(get_conn),
        user: AuthUser = Depends(auth_dep),
    ) -> PullResponse:
        response = sync.pull(conn, request)
        _probe.info(
            "PULL user=%s wm=%s -> items=%s lists=%s trip=%s rejected=%s",
            user.subject[:8],
            request.watermark,
            len(response.applied.items) if response.applied else 0,
            len(response.applied.lists) if response.applied else 0,
            "yes" if response.trip else "no",
            len(response.rejected or []),
        )
        return response

    @api.get("/history", response_model=None)
    def get_history(
        conn: sqlite3.Connection = Depends(get_conn),
        user: AuthUser = Depends(auth_dep),
    ):
        return history_list(conn)

    @api.delete("/history/{history_id}", status_code=204)
    def delete_history(
        history_id: str,
        conn: sqlite3.Connection = Depends(get_conn),
        user: AuthUser = Depends(auth_dep),
    ):
        try:
            history_delete(conn, history_id)  # FR-011 hard delete
        except HistoryError as exc:
            raise HTTPException(status_code=exc.status_code, detail=exc.detail) from None

    app.include_router(api)

    from fastapi.exceptions import RequestValidationError

    @app.exception_handler(RequestValidationError)
    async def validation_handler(request, exc: RequestValidationError):
        """Flatten pydantic errors into the {\"detail\": \"...\"} error contract."""
        # contracts/api.md: errors are {"detail": "<string>"}
        parts = []
        for error in exc.errors():
            loc = ".".join(str(piece) for piece in error.get("loc", []) if piece != "body")
            msg = error.get("msg", "invalid value")
            parts.append(f"{loc}: {msg}" if loc else msg)
        return JSONResponse(status_code=422, content={"detail": "; ".join(parts)})

    @app.exception_handler(db.SchemaTooOldError)
    async def schema_too_old_handler(request, exc: db.SchemaTooOldError):
        # Same message the migration gate raises: restore from backup.
        return JSONResponse(status_code=500, content={"detail": str(exc)})

    @app.get("/health")
    def health() -> dict:
        """Unauthenticated liveness probe."""
        return {"ok": True}

    @app.get("/api/v1/config")
    def public_config() -> dict:
        """Unauthenticated on purpose: the PWA must learn the deploy'd OIDC
        issuer/audience at runtime (public repo never bakes real URLs)."""
        return {"issuer": settings.oidc_issuer, "audience": settings.oidc_audience}

    @app.post("/api/v1/log")
    async def client_log(request: Request):
        """Diagnostic beacon: browser-side errors land in the server log (DEBUG
        level — prod INFO silences them). Unauthenticated like /config; stores
        nothing. Hardened: oversize bodies (Content-Length > 4096) are rejected
        413 before parsing; JSON body only (else 422 detail); msg clamped to 500
        chars with control chars/newlines neutralized (log-forging); a fixed
        60 s window of ≤30 writes per client IP answers 429 + Retry-After: 60.
        Response shape unchanged: {\"ok\": true}."""
        ip = _client_ip(request)
        content_length = request.headers.get("content-length")
        if content_length is not None and content_length.isdigit():
            if int(content_length) > CLIENT_LOG_MAX_BODY_BYTES:
                return Response(status_code=413)
        if not allow_client_log(ip):
            return Response(status_code=429, headers={"Retry-After": "60"})
        try:
            body = await request.json()
        except ValueError:
            return JSONResponse(status_code=422, content={"detail": "body must be a JSON object"})
        if not isinstance(body, dict):
            return JSONResponse(status_code=422, content={"detail": "body must be a JSON object"})
        msg = sanitize_client_log(str(body.get("msg") or "empty"))
        logger.debug("[client-log] %s", msg)
        return {"ok": True}

    @app.get("/api/v1/events")
    async def events(request: Request, token: str = Query(...)):
        """Server push (SSE): fires 'changed' whenever any revision advances, so
        the other device's open PWA pulls within ~0.5 s instead of polling.
        EventSource cannot set headers, so the JWT arrives via ?token= (same
        validation as the bearer path, run off the event loop in a threadpool
        because the JWKS fetch is a synchronous network call). Hardened: the
        token exp is re-checked each poll tick and the stream closes when it
        expires; concurrent streams are capped (_SSE_MAX_STREAMS, 503 above).
        No DATA flows here — a changed event only says 'pull now'; /sync/pull
        still enforces auth."""
        global _sse_active
        user = await run_in_threadpool(
            verify_token,
            HTTPAuthorizationCredentials(scheme="Bearer", credentials=token),
            provider,
            settings.oidc_issuer,
            settings.oidc_audience,
        )
        exp = user.exp
        with _sse_lock:
            if _sse_active >= _SSE_MAX_STREAMS:
                raise HTTPException(status_code=503, detail="too many concurrent streams")
            _sse_active += 1

        async def stream():
            global _sse_active
            broadcaster = app.state.sse_broadcaster
            if broadcaster is None:
                broadcaster = _SSEBroadcaster(app)
                app.state.sse_broadcaster = broadcaster
            broadcaster.streams += 1
            subscriber = broadcaster.attach()  # (loop, tick Event) for this stream
            broadcaster.ensure_started()
            try:
                # Rev snapshot at attach, taken under the shared lock (same
                # read, same failure timing, as the old per-stream code's
                # db.current_rev right after opening its connection).
                last = await run_in_threadpool(broadcaster._read_rev)
                yield "data: connected\n\n"
                idle_ticks = 0
                while True:
                    # Wake on the shared poller's tick (every 0.5 s); the tick
                    # broadcasts regardless of rev, so exp re-checks and the
                    # keep-alive counter run at the old per-stream cadence.
                    loop, tick = subscriber
                    await tick.wait()
                    tick.clear()
                    if exp is not None and time.time() >= exp:
                        return  # token expired: close the stream (re-auth → reopen)
                    rev = broadcaster.rev
                    if rev != last:
                        last = rev
                        idle_ticks = 0
                        yield "data: changed\n\n"
                    else:
                        idle_ticks += 1
                        if idle_ticks >= _SSE_KEEP_ALIVE_TICKS:
                            idle_ticks = 0
                            yield ": keep-alive\n\n"
            finally:
                with _sse_lock:
                    _sse_active -= 1
                broadcaster.detach(subscriber)
                broadcaster.streams -= 1
                if broadcaster.streams <= 0:
                    # Last stream gone: stop the poller (and drop the
                    # broadcaster so the next stream starts fresh in its own
                    # loop — also keeps TestClient isolation clean).
                    broadcaster.shutdown()
                    app.state.sse_broadcaster = None

        return StreamingResponse(
            stream(),
            media_type="text/event-stream",
            headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
        )

    serve_dir = settings.serve_frontend_dir
    if serve_dir:
        root = Path(serve_dir)

        @app.get("/{full_path:path}", include_in_schema=False)
        def spa(full_path: str):
            """Serve real files under the bundle root; everything else falls
            back to index.html (client routing)."""
            # SingleFileResponse fallback to index.html; /api routes and /health take precedence
            candidate = (root / full_path).resolve()
            if full_path and candidate.is_file() and root.resolve() in candidate.parents:
                return FileResponse(candidate)
            index = root / "index.html"
            if index.is_file():
                return FileResponse(index)
            raise HTTPException(status_code=404, detail="frontend bundle not found")

    return app


app = create_app()
