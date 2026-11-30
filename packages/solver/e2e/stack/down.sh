#!/usr/bin/env bash
# Stops the host executor and removes the intent-regtest stack (containers and volumes).
# Never touches other compose projects. `--executor-only` stops just the executor.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
REGTEST_REPO="${REGTEST_REPO:-/Users/louis/Code/arkade-regtest}"
ENV_FILE="${ENV_FILE:-$HERE/stack.env}"
RUN_DIR="${RUN_DIR:-$HERE/.run}"

if [[ -f "$RUN_DIR/executor.pid" ]]; then
  pid="$(cat "$RUN_DIR/executor.pid")"
  # only our binary: a stale pid may name another process by now
  if ps -p "$pid" -o comm= 2>/dev/null | grep -q executord; then
    kill "$pid"
    while kill -0 "$pid" 2>/dev/null; do sleep 0.2; done
  fi
  rm -f "$RUN_DIR/executor.pid"
fi
[[ "${1:-}" == --executor-only ]] && exit 0

# REGTEST_PROJECT=intent-regtest in $ENV_FILE scopes `clean` to our project.
grep -q '^REGTEST_PROJECT=intent-regtest$' "$ENV_FILE"
(cd "$REGTEST_REPO" && node regtest.mjs clean --env "$ENV_FILE")
