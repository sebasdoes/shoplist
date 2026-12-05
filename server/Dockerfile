# T014 — single self-contained image: uv builder (python deps) + node builder (PWA bundle),
# non-root runtime, SQLite in /data volume, frontend served by FastAPI.
FROM ghcr.io/astral-sh/uv:python3.12-bookworm-slim@sha256:a2e8b64aed3382a20c03fc6f1e03fe95fb312425e071ad27d7936a0f02c3e497 AS py-builder

ENV UV_COMPILE_BYTECODE=1 \
    UV_LINK_MODE=copy

WORKDIR /app
COPY server/pyproject.toml server/uv.lock ./
RUN uv sync --frozen --no-install-project --no-dev

FROM node:22-alpine@sha256:6a0bf90f61533d4e81c50cde9fef48e29ee57f96ad8c8fe55b1d2dbeb234cb5f AS web-builder
WORKDIR /web
COPY frontend/package.json frontend/package-lock.json ./
RUN npm ci
ARG VITE_BUILD_SHA
ENV VITE_BUILD_SHA=$VITE_BUILD_SHA
COPY frontend/ ./
RUN npm run build

FROM python:3.12-slim-bookworm@sha256:1475c4f5b6bcb7d35e57661d6f5d7429ec4041275633c15f2b49350ac898276d

# Non-root runtime user
RUN useradd --uid 1000 --create-home --shell /usr/sbin/nologin shoplist

WORKDIR /app
COPY --from=py-builder /app/.venv /app/.venv
COPY server/app ./app
COPY --from=web-builder /web/dist /srv/static

ENV PATH="/app/.venv/bin:$PATH" \
    VIRTUAL_ENV=/app/.venv \
    SHOPLIST_DB=/data/shoplist.db \
    SERVE_FRONTEND_DIR=/srv/static

# /data is pre-created and OWNED BY UID 1000 so a fresh named volume (or a
# bind mount with the host dir chowned 1000:1000) is writable without a
# manual host-side chown first.
RUN mkdir -p /data && chown 1000:1000 /data

VOLUME ["/data"]
USER shoplist
EXPOSE 8000

# quick liveness: hit the unauthenticated health endpoint
HEALTHCHECK --interval=30s --timeout=3s --start-period=15s --retries=3 \
  CMD ["python", "-c", "import sys, urllib.request; sys.exit(0 if urllib.request.urlopen('http://127.0.0.1:8000/health', timeout=2).getcode() == 200 else 1)"]

CMD ["uvicorn", "app.main:create_app", "--factory", "--host", "0.0.0.0", "--port", "8000"]
