#!/usr/bin/env bash
# Copies the Relate store (and matches.sqlite) OUT of the Docker volume into ./data,
# where `pnpm dev` finds it (RELATE_DB_PATH=./data/relate).
#
#   ./scripts/db-pull.sh [--keep-stopped]
#
# The container is stopped first (graceful: it checkpoints Relate) so the copy is
# consistent, and started again afterwards unless --keep-stopped is given.
# An existing ./data/relate is moved to ./data/backups/local-<timestamp>/, never deleted.
set -euo pipefail
cd "$(dirname "$0")/.."

CONTAINER=big-brain
VOLUME="${BB_VOLUME:-big-brain_relate-data}"
IMAGE="${BB_IMAGE:-big-brain:local}"
LOCAL=data

keep_stopped=0
case "${1:-}" in
  --keep-stopped) keep_stopped=1 ;;
  "") ;;
  *) sed -n '2,10p' "$0" | sed 's/^# \{0,1\}//'; exit 1 ;;
esac

docker volume inspect "$VOLUME" >/dev/null 2>&1 || { echo "Docker volume $VOLUME not found." >&2; exit 1; }

if [[ -d "$LOCAL/relate" ]] && pids="$(lsof -t +D "$LOCAL/relate" 2>/dev/null)" && [[ -n "$pids" ]]; then
  echo "The local store $LOCAL/relate is in use (pid $pids). Stop the dev server first." >&2
  exit 1
fi

was_running="$(docker inspect -f '{{.State.Running}}' "$CONTAINER" 2>/dev/null || echo false)"
if [[ "$was_running" == true ]]; then
  if [[ "$keep_stopped" == 0 ]]; then
    trap 'echo "Starting $CONTAINER again..."; docker compose start "$CONTAINER" >/dev/null' EXIT
  fi
  echo "Stopping $CONTAINER (checkpoints Relate)..."
  docker compose stop "$CONTAINER" >/dev/null
fi

mkdir -p "$LOCAL"
ts="$(date +%Y%m%d-%H%M%S)"
if [[ -e "$LOCAL/relate" ]] || compgen -G "$LOCAL/matches.sqlite*" >/dev/null; then
  backup="$LOCAL/backups/local-$ts"
  mkdir -p "$backup"
  [[ -e "$LOCAL/relate" ]] && mv "$LOCAL/relate" "$backup/"
  compgen -G "$LOCAL/matches.sqlite*" >/dev/null && mv "$LOCAL"/matches.sqlite* "$backup/"
  echo "Previous local copy moved to $backup"
fi

echo "Copying $VOLUME -> ./$LOCAL ..."
docker run --rm --user 0 --entrypoint sh \
  -e HOST_UID="$(id -u)" -e HOST_GID="$(id -g)" \
  -v "$VOLUME:/data:ro" -v "$PWD/$LOCAL:/local" \
  "$IMAGE" -c '
    set -e
    [ -f /data/relate/manifest.json ] || { echo "No Relate store in the volume." >&2; exit 1; }
    cp -a /data/relate /local/relate
    for f in /data/matches.sqlite*; do [ -e "$f" ] && cp -a "$f" /local/; done
    chown -R "$HOST_UID:$HOST_GID" /local/relate /local/matches.sqlite* 2>/dev/null || true
  '

echo "Done: ./$LOCAL/relate$( [[ -e "$LOCAL/matches.sqlite" ]] && echo " and ./$LOCAL/matches.sqlite")"
[[ "$was_running" == true && "$keep_stopped" == 1 ]] && echo "$CONTAINER is left stopped (--keep-stopped)."
exit 0
