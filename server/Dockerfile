# T014 — single self-contained image: uv builder (python deps) + node builder (PWA bundle),
# non-root runtime, SQLite in /data volume, frontend served by FastAPI.
FROM ghcr.io/astral-sh/uv:python3.12-bookworm-slim@sha256:e5b65587bce7de595f299855d7385fe7fca39b8a74baa261ba1b7147afa78e58 AS py-builder

ENV UV_COMPILE_BYTECODE=1 \
    UV_LINK_MODE=copy

WORKDIR /app
COPY server/pyproject.toml server/uv.lock ./
RUN uv sync --frozen --no-install-project --no-dev

FROM node:22-alpine@sha256:4e5e4d771c83a7427bf92fa7706b43a3bb0e0374ff2583319a4af2e46e05e694 AS web-builder
WORKDIR /web
COPY frontend/package.json frontend/package-lock.json ./
RUN npm ci
ARG VITE_BUILD_SHA
ENV VITE_BUILD_SHA=$VITE_BUILD_SHA
COPY frontend/ ./
RUN npm run build

FROM python:3.12-slim-bookworm@sha256:44cf1793efa7c7a476bb0f2cff81443f4a072c90c1cb127e2924933daa3e8c64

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
