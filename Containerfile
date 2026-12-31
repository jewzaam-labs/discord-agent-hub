# Hub image: runs `node src/main.ts` (Node type stripping, no build step).
# Built by .github/workflows/image.yml (context = repo root); the cluster pulls it by digest.
# Needed at run time: config.json in /config/discord-agent-hub, a TLS cert and key (the k3s pod makes a self-signed pair with openssl in an init container),
# a state volume at /state (also holds the whisper model cache, HF_HOME). See docs/operations.md, "Container image".

# node 26 bookworm-slim, index digest checked 2026-12-29 (a Containerfile FROM line takes no trailing comment); matches .nvmrc and engines
FROM docker.io/library/node:26-bookworm-slim@sha256:91800df00693b328158b9ed5ed77eb28d63afdba500fed37789eed57dc17e214

LABEL org.opencontainers.image.source="https://github.com/jewzaam-labs/discord-agent-hub"

# git: the review checkouts shell out to it (and pip installs local-transcribe from git). openssl: the k3s init container makes the board certificate. ffmpeg + python3: voice transcripts.
# No gh or claude yet: the PR feed stays off.
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates git openssl ffmpeg python3 python3-venv     && rm -rf /var/lib/apt/lists/*

# local-transcribe (the owner's transcriber; faster-whisper on CPU, no torch, no GPU) pinned to a release tag, in a venv on PATH.
# scripts/transcribe.sh calls it. Debian's python is externally managed, hence the venv.
ARG LOCAL_TRANSCRIBE_REF=v0.6.6
RUN python3 -m venv /opt/venv     && /opt/venv/bin/pip install --no-cache-dir "git+https://github.com/jewzaam-labs/local-transcribe.git@${LOCAL_TRANSCRIBE_REF}"
ENV PATH=/opt/venv/bin:$PATH

WORKDIR /app
COPY package.json package-lock.json ./
# The hub runs from .ts, so only runtime dependencies are needed.
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force
COPY src/ src/
COPY scripts/ scripts/

# The hub derives its config and state folders from these (src/config.ts: configDir, stateDirDefault) when run as non-root `node` (uid 1000).
ENV XDG_CONFIG_HOME=/config XDG_STATE_HOME=/state HF_HOME=/state/huggingface
RUN mkdir -p /config /state && chown node:node /config /state
VOLUME /state
USER node

# board.port default; the board is HTTPS only, so board.host must be 0.0.0.0 in config.json inside the container.
EXPOSE 8443
# /healthz is liveness (200 while the process serves). The cert is usually a private CA, so skip verification on loopback.
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s CMD ["node", "-e", "require('https').get({host:'127.0.0.1',port:8443,path:'/healthz',rejectUnauthorized:false},r=>process.exit(r.statusCode===200?0:1)).on('error',()=>process.exit(1))"]

CMD ["node", "src/main.ts"]
