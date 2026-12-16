#!/usr/bin/env bash
# Deploys a new version of Code Visualizer with no downtime. The server runs two copies of the app, blue and green
# (deploy/compose.yaml). One serves visitors while this script starts the new version on the other and checks it:
# the visitor's view, the sandbox tests inside the image, and a Python and a C++ run (deploy/smoke.py). Only then does
# traffic move to it, and the old copy stops. The old copy's image stays, so --rollback brings it back in a minute.
#
#   sudo deploy/update.sh              build the code checked out here and switch to it
#   sudo deploy/update.sh --pull       git pull (fast-forward only), then the same
#   sudo deploy/update.sh --fresh      rebuild from scratch with the newest Ubuntu packages (once a month)
#   sudo deploy/update.sh --image IMG  deploy an image built elsewhere (pulled when it is not here)
#   sudo deploy/update.sh --settings   start the live version again with the settings now in /etc/codeviz
#   sudo deploy/update.sh --rollback   switch back to the copy that served before
#   sudo deploy/update.sh --status     which copy serves, and what each copy has
set -euo pipefail

DEPLOY=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
REPO=$(dirname "$DEPLOY")
STATE=/var/lib/codeviz/state          # active: the copy that serves; blue.image, green.image: what each served last
LIVE=/var/lib/codeviz/caddy           # active.caddy: Caddy's pointer to the serving copy
declare -A PORT=([blue]=8001 [green]=8002)

say() { printf '%s  %s\n' "$(date +%H:%M:%S)" "$*"; }
die() { printf 'update.sh: %s\n' "$*" >&2; exit 1; }
other() { if [ "$1" = blue ]; then echo green; else echo blue; fi; }
image_of() { cat "$STATE/$1.image" 2>/dev/null || true; }

# docker compose with each copy's image: the one being deployed, else the one it served last.
declare -A IMAGES
compose() {
  BLUE_IMAGE=${IMAGES[blue]:-code-visualizer:latest} GREEN_IMAGE=${IMAGES[green]:-code-visualizer:latest} \
    docker compose -f "$DEPLOY/compose.yaml" "$@"
}

# git as the checkout's owner: git refuses to work in a folder another user owns.
as_owner() {
  local owner; owner=$(stat -c %U "$REPO")
  if [ "$owner" = root ]; then "$@"; else sudo -u "$owner" -H "$@"; fi
}

usage() { sed -n '2,13p' "$0" | sed 's/^# \{0,1\}//'; exit "${1:-0}"; }

MODE=build PULL=0 FRESH=0 IMAGE=""
while [ $# -gt 0 ]; do
  case "$1" in
    --pull) PULL=1 ;;
    --fresh) FRESH=1 ;;
    --image) [ $# -ge 2 ] || die "--image needs an image name."; MODE=image IMAGE=$2; shift ;;
    --settings) MODE=settings ;;
    --rollback) MODE=rollback ;;
    --status) MODE=status ;;
    -h|--help) usage ;;
    *) printf 'update.sh: unknown option %s\n\n' "$1" >&2; usage 2 ;;
  esac
  shift
done

[ "$(id -u)" = 0 ] || die "Run it with sudo: sudo $0"
[ -f /etc/codeviz/app.env ] || die "No /etc/codeviz/app.env yet. Run sudo deploy/setup.sh first (deploy/README.md)."
command -v python3 >/dev/null || die "python3 is needed for the checks (sudo apt-get install python3)."
mkdir -p "$STATE"
IMAGES[blue]=$(image_of blue)
IMAGES[green]=$(image_of green)
ACTIVE=$(cat "$STATE/active" 2>/dev/null || true)          # blue, green, or nothing before the first deploy
METRICS_TOKEN=$(sed -n 's/^CODEVIZ_METRICS_TOKEN=//p' /etc/codeviz/app.env | tail -n 1)

status() {
  local color state
  echo "Serving visitors: ${ACTIVE:-nothing yet (sudo deploy/update.sh)}"
  for color in blue green; do
    state=$(docker inspect -f '{{.State.Status}}{{if and .State.Health (eq .State.Status "running")}}, {{.State.Health.Status}}{{end}}' \
      "codeviz-$color-1" 2>/dev/null || echo "no container")
    printf '  %-5s  %-44s %s\n' "$color" "${IMAGES[$color]:-(never deployed)}" "$state"
  done
  echo "Paused: $(head -n 1 /var/lib/codeviz/control/pause 2>/dev/null || echo nothing)"
  if [ -n "$ACTIVE" ]; then
    python3 "$DEPLOY/smoke.py" http://127.0.0.1:8080 --quick | sed 's/^/  /'
  fi
}
if [ "$MODE" = status ]; then status; exit 0; fi

exec 9>"$STATE/update.lock"
flock -n 9 || die "Another update is running."

IDLE=$(other "${ACTIVE:-green}")                             # the first deploy goes to blue

case "$MODE" in
  build)
    if [ "$PULL" = 1 ]; then
      say "Pulling the latest code..."
      as_owner git -C "$REPO" pull --ff-only
    fi
    rev=$(as_owner git -C "$REPO" rev-parse --short=12 HEAD)
    IMAGE="code-visualizer:$rev"
    if [ -n "$(as_owner git -C "$REPO" status --porcelain --untracked-files=no)" ]; then IMAGE="$IMAGE-modified"; fi
    flags=(--pull --label "org.opencontainers.image.revision=$rev")
    if [ "$FRESH" = 1 ]; then flags+=(--no-cache); fi
    say "Building $IMAGE (a few minutes; the live copy keeps serving)..."
    if ! docker build "${flags[@]}" -t "$IMAGE" "$REPO"; then
      [ "$FRESH" = 0 ] || die "The build failed; nothing changed."
      say "The build failed. Trying once more with the base images already here (Docker Hub may be refusing pulls)..."
      docker build --label "org.opencontainers.image.revision=$rev" -t "$IMAGE" "$REPO" || die "The build failed; nothing changed."
    fi
    ;;
  image)
    docker image inspect "$IMAGE" >/dev/null 2>&1 || docker pull "$IMAGE" || die "Cannot find or pull $IMAGE."
    ;;
  settings)
    [ -n "$ACTIVE" ] || die "Nothing is deployed yet: run sudo deploy/update.sh."
    IMAGE=${IMAGES[$ACTIVE]}
    ;;
  rollback)
    IMAGE=${IMAGES[$IDLE]}
    [ -n "$ACTIVE" ] && [ -n "$IMAGE" ] || die "There is no earlier copy to switch back to."
    docker image inspect "$IMAGE" >/dev/null 2>&1 || die "The earlier copy's image $IMAGE is gone (docker image ls)."
    ;;
esac
IMAGES[$IDLE]=$IMAGE

# Caddy, and the tunnel when it has a token. Both keep running across updates; compose recreates one only when its
# definition in compose.yaml changed.
compose up -d --no-deps caddy
if grep -q '^TUNNEL_TOKEN=..' /etc/codeviz/tunnel.env 2>/dev/null; then
  compose --profile tunnel up -d --no-deps cloudflared
else
  say "No TUNNEL_TOKEN in /etc/codeviz/tunnel.env yet: the site is not reachable from the internet (deploy/README.md)."
fi

say "Starting $IMAGE on the $IDLE copy..."
compose up -d --no-deps --force-recreate "$IDLE"
container=$(compose ps -a -q "$IDLE")
say "Checking the $IDLE copy before any visitor reaches it..."
if ! CODEVIZ_METRICS_TOKEN=$METRICS_TOKEN python3 "$DEPLOY/smoke.py" "http://127.0.0.1:${PORT[$IDLE]}" \
       --container "$container" --wait 180 --https --paused "$(head -n 1 /var/lib/codeviz/control/pause 2>/dev/null || true)"; then
  echo "--- the last lines of its log:"
  compose logs --no-color --tail 40 "$IDLE" || true
  compose stop "$IDLE" >/dev/null 2>&1 || true
  die "The new version failed its checks, so visitors stay on ${ACTIVE:-the page that says the site is starting}."
fi

point_caddy_at() {
  local tmp="$LIVE/.active.caddy.tmp"
  printf '# Written by deploy/update.sh on %s: the %s copy serves visitors.\nreverse_proxy %s:8000\n' \
    "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$1" "$1" > "$tmp"
  chmod 644 "$tmp"
  mv -f "$tmp" "$LIVE/active.caddy"
  local out
  if ! out=$(compose exec -T caddy caddy reload --config /etc/caddy/site/Caddyfile --adapter caddyfile 2>&1); then
    printf '%s\n' "$out" >&2
    return 1
  fi
}

through_caddy() {
  for _ in 1 2 3 4 5; do
    if python3 "$DEPLOY/smoke.py" http://127.0.0.1:8080 --quick >/dev/null 2>&1; then return 0; fi
    sleep 2
  done
  return 1
}

say "Moving visitors to the $IDLE copy..."
point_caddy_at "$IDLE"
if ! through_caddy; then
  if [ -n "$ACTIVE" ]; then point_caddy_at "$ACTIVE" || true; fi
  compose stop "$IDLE" >/dev/null 2>&1 || true
  die "Caddy could not reach the $IDLE copy, so visitors stay on ${ACTIVE:-nothing}."
fi
if [ -n "$ACTIVE" ] && [ "$ACTIVE" != "$IDLE" ]; then
  say "Stopping the $ACTIVE copy (runs in progress finish first)..."
  # The image shuts down gracefully for 50 s (Dockerfile's --timeout-graceful-shutdown, compose.yaml's
  # stop_grace_period), so the stop timeout has to outlast that: at 35 s Docker sent SIGKILL into the middle of the runs
  # this line promises to let finish.
  compose stop -t 55 "$ACTIVE"
  if ! through_caddy; then                                   # the switch did not take: put the old copy back
    compose start "$ACTIVE" && point_caddy_at "$ACTIVE" || true
    die "The site did not answer through the $IDLE copy, so visitors are back on $ACTIVE."
  fi
fi
printf '%s\n' "$IMAGE" > "$STATE/$IDLE.image"
printf '%s\n' "$IDLE" > "$STATE/active"
printf '%s %s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$IDLE" "$IMAGE" >> "$STATE/history"

# Keep the images of both copies (the live one and the one to roll back to); delete older builds made here.
docker image ls code-visualizer --format '{{.Repository}}:{{.Tag}}' | { grep -E ':[0-9a-f]{12}(-modified)?$' || true; } |
  while read -r old; do
    if [ "$old" != "${IMAGES[blue]}" ] && [ "$old" != "${IMAGES[green]}" ]; then docker image rm "$old" >/dev/null 2>&1 || true; fi
  done
docker image prune -f >/dev/null 2>&1 || true
docker builder prune -f --filter until=168h >/dev/null 2>&1 || true

say "Done: $IMAGE serves visitors from the $IDLE copy."
if [ -n "$ACTIVE" ] && [ "$ACTIVE" != "$IDLE" ]; then
  say "The $ACTIVE copy (${IMAGES[$ACTIVE]:-?}) is stopped and kept: sudo deploy/update.sh --rollback switches back."
fi
