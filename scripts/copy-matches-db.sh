#!/usr/bin/env bash
# Copies the matches database out of the running container, as one consistent file.
# Usage: ./scripts/copy-matches-db.sh [output file, default /tmp/bb-matches.sqlite]
set -euo pipefail
out="${1:-/tmp/bb-matches.sqlite}"
docker compose exec -T big-brain node --no-warnings - <<'JS'
const fs = require('node:fs');
const { DatabaseSync } = require('node:sqlite');
fs.rmSync('/tmp/matches-copy.sqlite', { force: true });
new DatabaseSync('/data/matches.sqlite').exec("VACUUM INTO '/tmp/matches-copy.sqlite'");
JS
rm -f "$out"
docker compose cp big-brain:/tmp/matches-copy.sqlite "$out" >/dev/null
echo "Copied to $out"
