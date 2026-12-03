#!/usr/bin/env bash
# Usage: ./scripts/agent-log.sh [minutes, default 15]
# Shows what the syncs and the matching agent did on the local Docker server, one line each.
cd "$(dirname "$0")/.." || exit 1
docker compose logs --since "${1:-15}m" big-brain 2>&1 | python3 -c '
import sys, json
KEEP = ("Sync batch committed", "Agent matching done", "Agent run failed", "Continuing a failed agent run from its checkpoint", "Matching agent enabled")
SHOW = ("newMatches", "namesLinked", "companiesDescribed", "pairsJudged", "tablesDescribed", "runsResumed", "job", "model")
for line in sys.stdin:
    i = line.find("{")
    if i < 0:
        continue
    try:
        d = json.loads(line[i:])
    except ValueError:
        continue
    if d.get("msg") in KEEP or d.get("level", 0) >= 50:
        when = __import__("datetime").datetime.fromtimestamp(d.get("time", 0) / 1000).strftime("%H:%M:%S")
        print(when, d.get("msg"), {k: d[k] for k in SHOW if k in d}, str(d.get("err", {}).get("message", ""))[:200])
'
