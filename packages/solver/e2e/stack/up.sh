#!/usr/bin/env bash
# Brings up the solver's e2e stack from scratch: arkade-regtest (project intent-regtest, prefix ir-)
# on the ArkLabsHQ arkd whose signer emulates, plus the executor built from the working tree of
# $EXECUTOR_REPO, run on the host. Registers the VHTLC artifact and templates and prints their ids.
#
#   ./up.sh                 # start (or reuse) the stack, build and (re)start the executor
#   FRESH=1 ./up.sh         # wipe the intent-regtest stack first (never touches other projects)
#
# Reads only the arkade-regtest and executor checkouts; writes the binary, log, pid and ids to
# $RUN_DIR.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
REGTEST_REPO="${REGTEST_REPO:-/Users/louis/Code/arkade-regtest}"
EXECUTOR_REPO="${EXECUTOR_REPO:-/Users/louis/Code/executor}"
ENV_FILE="${ENV_FILE:-$HERE/stack.env}"
RUN_DIR="${RUN_DIR:-$HERE/.run}"
PG_PORT=39372
EXECUTOR_PORT="${EXECUTOR_PORT:-7380}"
EXECUTOR_ADMIN_PORT="${EXECUTOR_ADMIN_PORT:-7381}"
# Fixed regtest-only keys, so the encryption pubkey a client seals to survives a restart.
COSIGNER_KEY="${COSIGNER_KEY:-0000000000000000000000000000000000000000000000000000000000000001}"
ENCRYPTION_KEY="${ENCRYPTION_KEY:-52630dbae959b43a069280e1ece67fc4fe31e10b448f7a6a7c67186ddf6a1922}"
ADMIN="http://localhost:$EXECUTOR_ADMIN_PORT"

mkdir -p "$RUN_DIR"
regtest() { (cd "$REGTEST_REPO" && node regtest.mjs "$@" --env "$ENV_FILE"); }

"$HERE/down.sh" --executor-only
if [[ "${FRESH:-0}" == 1 ]]; then regtest clean; fi
# No emulator and no v0.0.6 executor: arkd's signer emulates, and the host executor replaces it.
if ! curl -fsS localhost:7070/v1/info >/dev/null 2>&1; then
  regtest start --profile ark --profile lightning
fi

echo "building executord from $EXECUTOR_REPO ($(git -C "$EXECUTOR_REPO" rev-parse --short HEAD), dirty tree as is)"
(cd "$EXECUTOR_REPO" && GOPROXY=off go build \
  -ldflags "-X main.Version=$(git rev-parse --short HEAD)-dirty" -o "$RUN_DIR/executord" ./cmd/executord)

docker exec ir-postgres psql -U postgres -tAc "SELECT 1 FROM pg_database WHERE datname='executor'" | grep -q 1 \
  || docker exec ir-postgres createdb -U postgres executor

EXECUTOR_DATABASE_URL="postgres://postgres@localhost:$PG_PORT/executor?sslmode=disable" \
EXECUTOR_ARK_URL=localhost:7070 \
EXECUTOR_ELECTRUM_URL=tcp://localhost:51001 \
EXECUTOR_PORT="$EXECUTOR_PORT" \
EXECUTOR_ADMIN_PORT="$EXECUTOR_ADMIN_PORT" \
EXECUTOR_COSIGNER_KEY="$COSIGNER_KEY" \
EXECUTOR_ENCRYPTION_KEY="$ENCRYPTION_KEY" \
EXECUTOR_MIN_DELEGATION_EXPIRY=0 \
EXECUTOR_RETRY_DELAY=5s \
EXECUTOR_PUBLIC_RATE_LIMIT=0 \
EXECUTOR_LOG_LEVEL=5 \
  nohup "$RUN_DIR/executord" >>"$RUN_DIR/executor.log" 2>&1 &
echo $! >"$RUN_DIR/executor.pid"

for _ in $(seq 60); do
  curl -fsS "localhost:$EXECUTOR_PORT/v1/info" >/dev/null 2>&1 && break
  sleep 1
done
curl -fsS "localhost:$EXECUTOR_PORT/v1/info" | jq -c . || { tail -30 "$RUN_DIR/executor.log"; exit 1; }

# Registering is idempotent: the same document returns the same id.
register() { # path kind -> id
  jq -n --rawfile d "$1" '{document: $d}' \
    | curl -fsS -X POST -H 'content-type: application/json' --data @- "$ADMIN/v1/$2" | jq -r ".$2.id"
}
HTLC="$EXECUTOR_REPO/templates/htlc"
{
  echo "artifact_vhtlc=$(register "$HTLC/artifacts/vhtlc.json" artifact)"
  for t in claim refund claim_onchain refund_onchain claim_batch refund_batch; do
    echo "template_$t=$(register "$HTLC/$t.json" template)"
  done
} | tee "$RUN_DIR/ids.env"

cat <<EOF
executor  public http://localhost:$EXECUTOR_PORT  admin $ADMIN  log $RUN_DIR/executor.log
arkd      http://localhost:7070 (admin :7071, password secret)   esplora http://localhost:3000/api
ids       $RUN_DIR/ids.env
EOF
