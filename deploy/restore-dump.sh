#!/bin/bash
# Load a pg_dumpall file (from Railway or a backup) into a NEW, empty /srv/makon/data before the first start.
# Usage: copy Railway's /data/secrets.env (and uploads/) to /srv/makon/data first, then: bash restore-dump.sh dump.sql[.gz]
set -euo pipefail
cd "$(dirname "$0")"
DUMP=$(realpath "$1")
[ -s /srv/makon/data/secrets.env ] || { echo "copy secrets.env from Railway /data first"; exit 1; }
[ ! -e /srv/makon/data/pg/PG_VERSION ] || { echo "/srv/makon/data/pg already exists: refusing to overwrite"; exit 1; }
docker compose build backend
docker compose run --rm --no-deps -v "$DUMP:/restore/dump" --entrypoint bash backend -c '
  set -e; PGDATA=/data/pg; SOCK=/var/run/postgresql
  mkdir -p $PGDATA $SOCK && chown postgres:postgres $PGDATA $SOCK && chmod 700 $PGDATA
  runuser -u postgres -- initdb -D $PGDATA --auth-local=trust --auth-host=scram-sha-256 -E UTF8 >/dev/null
  runuser -u postgres -- pg_ctl -D $PGDATA -o "-c listen_addresses= -k $SOCK" -w -l /tmp/pg.log start
  if gzip -t /restore/dump 2>/dev/null; then gunzip -c /restore/dump; else cat /restore/dump; fi \
    | runuser -u postgres -- psql -q -h $SOCK -d postgres 2>&1 | grep -v "role \"postgres\" already exists" || true
  runuser -u postgres -- psql -h $SOCK -d postgres -Atc "select datname from pg_database order by 1"
  runuser -u postgres -- pg_ctl -D $PGDATA -m fast stop'
echo "restored; now: docker compose up -d"
