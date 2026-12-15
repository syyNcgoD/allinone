FROM ghcr.io/jim60105/bgutil-pot:latest AS pot
FROM denoland/deno:bin AS deno

FROM python:3.12-slim

RUN apt-get update && apt-get install -y --no-install-recommends \
    ffmpeg \
    ca-certificates \
    && rm -rf /var/lib/apt/lists/*

# Static Rust YouTube PO-Token provider (no Chromium, ~15MB RAM) + Deno JS runtime
COPY --from=pot /bgutil-pot /usr/local/bin/bgutil-pot
COPY --from=deno /deno /usr/local/bin/deno

# Latest yt-dlp + bgutil PO-Token provider plugin
RUN pip install --no-cache-dir -U "yt-dlp[default]" bgutil-ytdlp-pot-provider

WORKDIR /app
COPY server.py /app/server.py

ENV PORT=10000
EXPOSE 10000
CMD ["python3", "-u", "/app/server.py"]
