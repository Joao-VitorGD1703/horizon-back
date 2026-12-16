#!/usr/bin/env bash
# Testa as migrações num Postgres local descartável (precisa de initdb/pg_ctl/psql).
# Uso: npm run test:db   (ou: bash supabase/tests/run.sh)
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
MIG="$HERE/../migrations"
PGBIN="${PGBIN:-$(ls -d /usr/lib/postgresql/*/bin 2>/dev/null | sort -V | tail -1)}"
[ -x "$PGBIN/initdb" ] || { echo "initdb não encontrado (defina PGBIN)"; exit 1; }
TMP="$(mktemp -d)"
PORT="${PGPORT_TEST:-55439}"
cleanup() { "$PGBIN/pg_ctl" -D "$TMP/data" stop -m immediate >/dev/null 2>&1 || true; rm -rf "$TMP"; }
trap cleanup EXIT
"$PGBIN/initdb" -D "$TMP/data" -U postgres -A trust >/dev/null
"$PGBIN/pg_ctl" -D "$TMP/data" -o "-p $PORT -k $TMP -c listen_addresses=''" -l "$TMP/log" -w start >/dev/null
export PGOPTIONS="-c client_min_messages=warning"
PSQL=(psql -h "$TMP" -p "$PORT" -U postgres -v ON_ERROR_STOP=1 -q -X -t)
"${PSQL[@]}" -f "$HERE/00_stub_supabase.sql"
for f in $(ls "$MIG"/*.sql | sort); do
  case "$f" in *_cron_*) echo "pulando (precisa de pg_cron/pg_net/Vault): $(basename "$f")"; continue;; esac
  echo "migração: $(basename "$f")"; "${PSQL[@]}" -f "$f"
done
fail=0
for t in $(ls "$HERE"/[1-9]*.test.sql | sort); do
  if "${PSQL[@]}" -f "$t" >"$TMP/out" 2>&1; then echo "ok   $(basename "$t")"; else echo "FALHOU $(basename "$t")"; cat "$TMP/out"; fail=1; fi
done
exit $fail
