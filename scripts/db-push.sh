#!/usr/bin/env bash
# Copies the local Relate store (and matches.sqlite) from ./data back INTO the Docker
# volume, replacing what the container has.
#
#   ./scripts/db-push.sh [-y]
#
# Stop the local dev server first. The container is stopped, the volume's current
# contents are saved to ./data/backups/volume-<timestamp>.tar.gz, the store is
# replaced, ownership is fixed for the container's `node` user, and the container is
# started again if it was running. A missing local matches.sqlite leaves the
# container's one in place. -y skips the confirmation prompt.
set -euo pipefail
cd "$(dirname "$0")/.."

CONTAINER=big-brain
VOLUME="${BB_VOLUME:-big-brain_relate-data}"
IMAGE="${BB_IMAGE:-big-brain:local}"
LOCAL=data

yes=0
case "${1:-}" in
  -y|--yes) yes=1 ;;
  "") ;;
  *) sed -n '2,12p' "$0" | sed 's/^# \{0,1\}//'; exit 1 ;;
esac

[[ -f "$LOCAL/relate/manifest.json" ]] || { echo "No local Relate store at ./$LOCAL/relate (run db-pull.sh first)." >&2; exit 1; }
docker volume inspect "$VOLUME" >/dev/null 2>&1 || { echo "Docker volume $VOLUME not found." >&2; exit 1; }

if pids="$(lsof -t +D "$LOCAL/relate" 2>/dev/null)" && [[ -n "$pids" ]]; then
  echo "The local store $LOCAL/relate is in use (pid $pids). Stop the dev server first." >&2
  exit 1
fi

if [[ "$yes" == 0 ]]; then
  read -r -p "Replace the Relate store in $VOLUME with ./$LOCAL/relate? [y/N] " answer
  [[ "$answer" =~ ^[Yy]$ ]] || { echo "Aborted."; exit 1; }
fi

was_running="$(docker inspect -f '{{.State.Running}}' "$CONTAINER" 2>/dev/null || echo false)"
if [[ "$was_running" == true ]]; then
  trap 'echo "Starting $CONTAINER again..."; docker compose start "$CONTAINER" >/dev/null' EXIT
  echo "Stopping $CONTAINER..."
  docker compose stop "$CONTAINER" >/dev/null
fi

ts="$(date +%Y%m%d-%H%M%S)"
mkdir -p "$LOCAL/backups"
echo "Backing up the volume to ./$LOCAL/backups/volume-$ts.tar.gz, then copying ./$LOCAL -> $VOLUME ..."
docker run --rm --user 0 --entrypoint sh \
  -e TS="$ts" \
  -v "$VOLUME:/data" -v "$PWD/$LOCAL:/local" \
  "$IMAGE" -c '
    set -e
    tar czf "/local/backups/volume-$TS.tar.gz" -C /data .
    rm -rf /data/relate
    cp -R /local/relate /data/relate
    if [ -e /local/matches.sqlite ]; then
      rm -f /data/matches.sqlite /data/matches.sqlite-wal /data/matches.sqlite-shm
      for f in /local/matches.sqlite*; do [ -e "$f" ] && cp "$f" /data/; done
    fi
    chown -R node:node /data
  '

echo "Done. Restore the old volume with: docker run --rm --user 0 -v $VOLUME:/data -v \"\$PWD/$LOCAL:/local\" --entrypoint sh $IMAGE -c 'rm -rf /data/* /data/.[!.]* ; tar xzf /local/backups/volume-$ts.tar.gz -C /data'"
