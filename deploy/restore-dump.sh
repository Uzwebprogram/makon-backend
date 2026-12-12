#!/bin/bash
# Load a pg_dumpall file (from Railway or a backup) into a NEW, empty /srv/makon/data before the first start.
# Usage: copy Railway's /data/secrets.env (and uploads/) to /srv/makon/data first, then: bash restore-dump.sh dump.sql[.gz]
# Dev copy: DEV=1 bash restore-dump.sh dump.sql.gz  (data dir /srv/makon-dev/data, compose.dev.yaml, its own secrets.env)
set -euo pipefail
cd "$(dirname "$0")"
DUMP=$(realpath "$1")
if [ "${DEV:-0}" = 1 ]; then DATA=/srv/makon-dev/data; DC=(docker compose -f compose.dev.yaml); SVC=backend-dev
else DATA=/srv/makon/data; DC=(docker compose); SVC=backend; fi
[ -s $DATA/secrets.env ] || { echo "put secrets.env into $DATA first"; exit 1; }
[ ! -e $DATA/pg/PG_VERSION ] || { echo "$DATA/pg already exists: refusing to overwrite"; exit 1; }
"${DC[@]}" build $SVC
"${DC[@]}" run --rm --no-deps -v "$DUMP:/restore/dump" --entrypoint bash $SVC -c '
  set -e; PGDATA=/data/pg; SOCK=/var/run/postgresql
  mkdir -p $PGDATA $SOCK && chown postgres:postgres $PGDATA $SOCK && chmod 700 $PGDATA
  runuser -u postgres -- initdb -D $PGDATA --auth-local=trust --auth-host=scram-sha-256 -E UTF8 >/dev/null
  runuser -u postgres -- pg_ctl -D $PGDATA -o "-c listen_addresses= -k $SOCK" -w -l /tmp/pg.log start
  if gzip -t /restore/dump 2>/dev/null; then gunzip -c /restore/dump; else cat /restore/dump; fi \
    | runuser -u postgres -- psql -q -h $SOCK -d postgres 2>&1 | grep -v "role \"postgres\" already exists" || true
  runuser -u postgres -- psql -h $SOCK -d postgres -Atc "select datname from pg_database order by 1"
  runuser -u postgres -- pg_ctl -D $PGDATA -m fast stop'
echo "restored; now: ${DC[*]} up -d"
