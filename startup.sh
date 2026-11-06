#!/bin/sh
set -eu
ROOT=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
cd "$ROOT"
if curl -sf -o /dev/null --max-time 2 http://127.0.0.1:8080/; then
  exit 0
fi
mkdir -p "$ROOT/artifacts"
nohup npm run dev >>"$ROOT/artifacts/dev-server.log" 2>&1 </dev/null &
