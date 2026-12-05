"""T006 — JWT auth: JWKS cache (1 h TTL, refresh on unknown kid) + FastAPI dependency.

Per research.md D7: verify RS256, iss, aud, exp; 401 on any failure.
"""

from __future__ import annotations

import threading
import time
from dataclasses import dataclass
from typing import Callable

import httpx
import jwt
from fastapi import Depends, HTTPException, Request
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer

JWKS_TTL_SECONDS = 3600  # 1 h cache
# Hardening: remembering a failed kid lookup for this window prevents an
# attacker cycling unknown `kid` values from forcing one synchronous upstream
# JWKS fetch per request (DoS amplification). ≥60 s per the hardening spec.
JWKS_NEGATIVE_TTL_SECONDS = 60


@dataclass
class AuthUser:
    subject: str
    name: str | None
    # exp of the verified claims (unix seconds) — SSE consumers re-check it
    # per poll tick and close the stream when it passes.
    exp: int | None = None


class JWKSProvider:
    """Fetches and caches the issuer JWKS; refreshes on TTL expiry or unknown kid.

    Hardening: a kid that is still unknown after a refresh is negatively cached
    for `negative_ttl` seconds — repeated requests with that kid are rejected
    WITHOUT refetching upstream (also covers IdP outages: the failed fetch is
    not amplified into one upstream attempt per request). Concurrency: the
    network fetch runs OUTSIDE the lock so verifiers never serialize on the
    IdP round-trip; results are re-checked and stored under the lock.

    Documented failure choice: a JWKS fetch error (unreachable IdP) yields None
    → 401 'unknown signing key' (never a 500): credentials cannot be validated,
    which is squarely an authentication failure. There is no stale-serve: a
    known kid past its TTL is refreshed like any other key, and a failing
    refresh fails the request.
    """

    def __init__(
        self,
        fetcher: Callable[[], dict],
        ttl: float = JWKS_TTL_SECONDS,
        negative_ttl: float = JWKS_NEGATIVE_TTL_SECONDS,
    ):
        self._fetcher = fetcher
        self._ttl = ttl
        self._negative_ttl = negative_ttl
        self._keys: dict[str, dict] = {}
        self._fetched_at = 0.0
        self._fetched_once = False
        self._negative: dict[str | None, float] = {}  # kid → monotonic ts of the failed lookup
        self._lock = threading.Lock()

    def get_key(self, kid: str | None):
        """Resolve a kid to its signing key; None means unknown (→ 401)."""
        with self._lock:
            now = time.monotonic()
            fresh = self._fetched_once and (now - self._fetched_at) < self._ttl
            if fresh and kid in self._keys:
                return jwt.PyJWK.from_dict(self._keys[kid]).key
            cached_at = self._negative.get(kid)
            if cached_at is not None and (now - cached_at) < self._negative_ttl:
                return None
        # Network fetch OUTSIDE the lock; the re-check below re-enters it.
        try:
            document = self._fetcher()
        except Exception:  # noqa: BLE001 — unreachable IdP → 401, never a 500
            with self._lock:
                self._negative[kid] = time.monotonic()
            return None
        self._ingest(document)
        with self._lock:
            if kid in self._keys:
                self._negative.pop(kid, None)
                return jwt.PyJWK.from_dict(self._keys[kid]).key
            self._negative[kid] = time.monotonic()
            return None

    def _ingest(self, document: dict) -> None:
        with self._lock:
            self._keys = {k.get("kid"): k for k in document.get("keys", []) if k.get("kid")}
            self._fetched_at = time.monotonic()
            self._fetched_once = True


def _default_fetcher(jwks_url: str) -> Callable[[], dict]:
    def fetch() -> dict:
        resp = httpx.get(jwks_url, timeout=10.0)
        resp.raise_for_status()
        return resp.json()

    return fetch


def create_jwks_provider(
    fetcher: Callable[[], dict] | None = None, jwks_url: str | None = None
) -> JWKSProvider:
    """Build a JWKSProvider from an explicit fetcher or a default httpx fetcher."""
    if fetcher is None:
        if jwks_url is None:
            raise ValueError("either fetcher or jwks_url is required")
        fetcher = _default_fetcher(jwks_url)
    return JWKSProvider(fetcher)


_bearer = HTTPBearer(auto_error=False)


def verify_token(
    credentials: HTTPAuthorizationCredentials | None,
    provider: JWKSProvider,
    issuer: str,
    audience: str,
) -> AuthUser:
    """Validate one Bearer credential (RS256, iss, aud, exp) → AuthUser; 401 on
    any failure (research.md D7)."""
    if credentials is None or credentials.scheme.lower() != "bearer":
        raise HTTPException(status_code=401, detail="missing bearer token")
    token = credentials.credentials
    try:
        header = jwt.get_unverified_header(token)
    except jwt.PyJWTError:
        raise HTTPException(status_code=401, detail="invalid token") from None
    if header.get("alg") != "RS256":
        raise HTTPException(status_code=401, detail="invalid algorithm")
    key = provider.get_key(header.get("kid"))
    if key is None:
        raise HTTPException(status_code=401, detail="unknown signing key")
    try:
        payload = jwt.decode(
            token,
            key=key,
            algorithms=["RS256"],
            audience=audience,
            issuer=issuer,
            options={"require": ["exp", "sub"]},
        )
    except jwt.PyJWTError:
        raise HTTPException(status_code=401, detail="invalid token") from None
    return AuthUser(
        subject=payload.get("sub") or "",
        name=payload.get("name") or payload.get("preferred_username"),
        exp=payload.get("exp"),
    )


def make_auth_dependency(provider: JWKSProvider, issuer: str, audience: str):
    """FastAPI Depends factory: resolves the request bearer token via verify_token."""
    def dependency(
        request: Request, credentials: HTTPAuthorizationCredentials | None = Depends(_bearer)
    ) -> AuthUser:
        return verify_token(credentials, provider, issuer, audience)

    return dependency
