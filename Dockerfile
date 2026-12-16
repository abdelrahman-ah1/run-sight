# The whole app in one image for a public server: the built frontend, the backend, and the tools a run needs (g++, gdb,
# gcov, objdump) plus bubblewrap, which sandboxes every run. See backend/README.md, "Deploying", and deploy/ for a whole
# server (blue/green updates behind Caddy and a Cloudflare Tunnel).
#
#   docker build -t code-visualizer .
#   docker run -p 8000:8000 --security-opt seccomp=deploy/seccomp.json --security-opt apparmor=unconfined \
#              --security-opt systempaths=unconfined --security-opt no-new-privileges --cap-drop ALL \
#              --memory 4g --pids-limit 512 --read-only --tmpfs /tmp:size=2g,exec code-visualizer
#
# deploy/seccomp.json is Docker's default system call list plus what bubblewrap needs to make each run's namespaces and
# mount a fresh /proc inside the container (Docker's default profiles and masked /proc paths block that); each run is
# then shut in its own sandbox, and the server refuses to start if the sandbox does not work.

FROM node:22-bookworm-slim AS frontend
WORKDIR /app/frontend
COPY frontend/package.json frontend/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY frontend/ ./
COPY fixtures/ /app/fixtures/
RUN npx vite build

# Ubuntu 24.04: the same g++ 13, gdb and Python 3.12 the tests run on in CI. gdb embeds the system Python, so the
# workers use the system Python too (a separately installed Python confuses gdb's own; see .github/workflows/ci.yml).
FROM ubuntu:24.04
# tini runs as process 1 and reaps orphans: when a run is stopped (time limit, Cancel), bubblewrap's inner process dies
# after its parent, and process 1 inherits it. uvicorn as process 1 never reaped them, and after about 500 stopped
# runs the container's process limit was used up by zombies.
RUN apt-get update \
 && apt-get install -y --no-install-recommends g++ gdb binutils bubblewrap python3 python3-venv tini \
 && rm -rf /var/lib/apt/lists/*
RUN (userdel -r ubuntu 2>/dev/null || true) && useradd --create-home --uid 10001 codeviz
WORKDIR /app
COPY backend/requirements.txt backend/requirements-server.txt backend/
RUN python3 -m venv /venv && /venv/bin/pip install --no-cache-dir -r backend/requirements.txt -r backend/requirements-server.txt
ENV PATH=/venv/bin:$PATH
COPY *.py ./
COPY backend/ backend/
COPY fixtures/ fixtures/
COPY frontend/programs/ frontend/programs/
COPY --from=frontend /app/frontend/dist frontend/dist
# The backend reads the app version from this file at import (backend/app.py), so the runtime image needs it too.
COPY frontend/package.json frontend/package.json
# The build cache and its precompiled headers live on a named volume (deploy/compose.yaml) so a restart keeps them.
# Share links live on another named volume. Docker fills a new empty volume from this folder, ownership included;
# without it the volumes belong to root and the app, which runs as codeviz, cannot write there.
RUN mkdir -p /tmp/codeviz-builds-10001 /var/lib/codeviz/shares \
 && chown codeviz:codeviz /tmp/codeviz-builds-10001 /var/lib/codeviz/shares
USER codeviz
ENV CODEVIZ_PUBLIC=1 CODEVIZ_SANDBOX=on PYTHONDONTWRITEBYTECODE=1
EXPOSE 8000
HEALTHCHECK --interval=10s --timeout=5s --start-period=30s --retries=3 \
  CMD ["python3", "-c", "import urllib.request as u; u.urlopen('http://127.0.0.1:8000/api/health', timeout=4)"]
ENTRYPOINT ["/usr/bin/tini", "--"]
# --proxy-headers: behind a load balancer the visitor's address (used for the per-visitor limits) comes from
# X-Forwarded-For; set FORWARDED_ALLOW_IPS to the proxy's address. Behind Cloudflare, CODEVIZ_CLIENT_IP_HEADER is simpler
# (backend/README.md). No access log: it would keep every visitor's address; the backend logs one line per run instead.
# The graceful shutdown lets runs in progress finish: a C++ run takes at most 10 s, and its compile up to the 40 s
# budget of cpp_trace.PRECOMPILED_COMPILE_TIMEOUT, plus the queue. Compose's stop_grace_period (deploy/compose.yaml)
# is set just past this one, so a deploy cannot kill a run that is inside a slow compile.
CMD ["sh", "-c", "exec uvicorn backend.app:app --host 0.0.0.0 --port 8000 --proxy-headers --forwarded-allow-ips \"${FORWARDED_ALLOW_IPS:-127.0.0.1}\" --no-access-log --no-server-header --timeout-graceful-shutdown 50"]
