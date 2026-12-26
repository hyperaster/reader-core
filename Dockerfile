# Stage 1: Build React + TypeScript + Tailwind SPA
FROM --platform=$BUILDPLATFORM node:22-alpine AS web-builder
WORKDIR /src/frontend
COPY frontend/package.json frontend/package-lock.json* ./
RUN if [ -f package-lock.json ]; then npm ci --no-audit --no-fund; else npm install --no-audit --no-fund; fi
COPY frontend/ ./
RUN node scripts/prepare-fonts.mjs && npm run build

# Stage 2: Runtime Python backend + static SPA + archive/ebook engines
FROM python:3.12-slim
ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    TZ=Asia/Shanghai \
    PORT=11050 \
    DATA_DIR=/data \
    LIBRARY_DIR=/LIBRARY

WORKDIR /app

RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates \
      tzdata \
      curl \
      libarchive-tools \
    && (apt-get install -y --no-install-recommends 7zip || apt-get install -y --no-install-recommends p7zip-full) \
    && rm -rf /var/lib/apt/lists/*

COPY requirements.txt /app/requirements.txt
RUN pip install --no-cache-dir -r /app/requirements.txt

COPY app/ /app/app/
COPY --from=web-builder /src/web/ /app/web/

RUN mkdir -p /data /LIBRARY

EXPOSE 11050

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD curl -fsS http://127.0.0.1:${PORT}/api/health >/dev/null || exit 1

CMD ["python", "-m", "app.main"]
