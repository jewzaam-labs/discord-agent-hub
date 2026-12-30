# Hub image: runs `node src/main.ts` (Node type stripping, no build step).
# Built by .github/workflows/image.yml (context = repo root); the cluster pulls it by digest.
# Needed at run time: config.json and secrets.env (still Discord today) in /config/discord-agent-hub, a TLS cert and key,
# a state volume at /state. See docs/operations.md, "Container image".

# node 26 bookworm-slim, index digest checked 2026-12-29 (a Containerfile FROM line takes no trailing comment); matches .nvmrc and engines
FROM docker.io/library/node:26-bookworm-slim@sha256:91800df00693b328158b9ed5ed77eb28d63afdba500fed37789eed57dc17e214

LABEL org.opencontainers.image.source="https://github.com/jewzaam-labs/discord-agent-hub"

# git: the review checkouts shell out to it. No gh, claude or whisper yet: the PR feed and voice transcripts stay off.
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates git \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json package-lock.json ./
# The hub runs from .ts, so only runtime dependencies are needed.
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force
COPY src/ src/
COPY scripts/ scripts/

# The hub derives its config and state folders from these (src/config.ts: configDir, stateDirDefault) when run as non-root `node` (uid 1000).
ENV XDG_CONFIG_HOME=/config XDG_STATE_HOME=/state
RUN mkdir -p /config /state && chown node:node /config /state
VOLUME /state
USER node

# board.port default; the board is HTTPS only, so board.host must be 0.0.0.0 in config.json inside the container.
EXPOSE 8443
# /healthz is liveness (200 while the process serves). The cert is usually a private CA, so skip verification on loopback.
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s CMD ["node", "-e", "require('https').get({host:'127.0.0.1',port:8443,path:'/healthz',rejectUnauthorized:false},r=>process.exit(r.statusCode===200?0:1)).on('error',()=>process.exit(1))"]

CMD ["node", "src/main.ts"]
