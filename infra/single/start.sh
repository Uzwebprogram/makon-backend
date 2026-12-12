#!/bin/bash
# Entry point of the all-in-one image. Everything listens on localhost except the gateway ($PORT).
set -euo pipefail
DATA=${DATA_DIR:-/data}
mkdir -p "$DATA"
SECRETS="$DATA/secrets.env"

# ---- secrets: taken from the environment, otherwise generated once and kept in $DATA ----
if [ ! -f "$SECRETS" ]; then
  rand() { openssl rand -hex "${1:-24}"; }
  tmp=$(mktemp -d)
  openssl genpkey -algorithm ed25519 -out "$tmp/k" 2>/dev/null
  openssl pkey -in "$tmp/k" -pubout -out "$tmp/p" 2>/dev/null
  {
    for s in ACCOUNTS LISTINGS RADAR OPERATIONS; do echo "${s}_OWNER_PASSWORD=$(rand)"; echo "${s}_APP_PASSWORD=$(rand)"; done
    echo "GEN_INTERNAL_TOKEN=$(rand 32)"
    echo "GEN_CLIENT_TOKEN_PRIVATE_KEY=$(base64 -w0 < "$tmp/k")"
    echo "GEN_CLIENT_TOKEN_PUBLIC_KEY=$(base64 -w0 < "$tmp/p")"
    echo "GEN_TELEGRAM_WEBHOOK_SECRET=$(rand 16)"
  } > "$SECRETS"
  rm -rf "$tmp"
  chmod 600 "$SECRETS"
fi
set -a; . "$SECRETS"; set +a
export INTERNAL_TOKEN=${INTERNAL_TOKEN:-$GEN_INTERNAL_TOKEN}
export CLIENT_TOKEN_PRIVATE_KEY=${CLIENT_TOKEN_PRIVATE_KEY:-$GEN_CLIENT_TOKEN_PRIVATE_KEY}
export CLIENT_TOKEN_PUBLIC_KEY=${CLIENT_TOKEN_PUBLIC_KEY:-$GEN_CLIENT_TOKEN_PUBLIC_KEY}
export TELEGRAM_WEBHOOK_SECRET=${TELEGRAM_WEBHOOK_SECRET:-$GEN_TELEGRAM_WEBHOOK_SECRET}

# ---- PostgreSQL (local socket only) ----
PGDATA="$DATA/pg"; SOCK=/var/run/postgresql
mkdir -p "$SOCK" && chown postgres:postgres "$SOCK"
if [ ! -s "$PGDATA/PG_VERSION" ]; then
  mkdir -p "$PGDATA" && chown postgres:postgres "$PGDATA" && chmod 700 "$PGDATA"
  runuser -u postgres -- initdb -D "$PGDATA" --auth-local=trust --auth-host=scram-sha-256 -E UTF8 >/dev/null
  FRESH=1
fi
chown -R postgres:postgres "$PGDATA"
touch "$DATA/postgres.log" && chown postgres:postgres "$DATA/postgres.log"
runuser -u postgres -- pg_ctl -D "$PGDATA" -o "-c listen_addresses=127.0.0.1 -k $SOCK" -w -l "$DATA/postgres.log" start >/dev/null
if [ "${FRESH:-0}" = 1 ]; then
  for svc in accounts listings radar operations; do
    up=${svc^^}; o="${up}_OWNER_PASSWORD"; a="${up}_APP_PASSWORD"
    runuser -u postgres -- psql -qv ON_ERROR_STOP=1 -h "$SOCK" -v svc="$svc" -v opw="${!o}" -v apw="${!a}" <<'SQL'
SELECT format('CREATE ROLE %I LOGIN PASSWORD %L', :'svc' || '_owner', :'opw') \gexec
SELECT format('CREATE ROLE %I LOGIN PASSWORD %L', :'svc' || '_app', :'apw') \gexec
SELECT format('CREATE DATABASE %I OWNER %I', :'svc', :'svc' || '_owner') \gexec
SELECT format('REVOKE ALL ON DATABASE %I FROM PUBLIC', :'svc') \gexec
SELECT format('GRANT CONNECT ON DATABASE %I TO %I', :'svc', :'svc' || '_app') \gexec
SQL
  done
fi

export PGHOST=127.0.0.1 PGPORT=5432
export ACCOUNTS_URL=http://127.0.0.1:3100 LISTINGS_URL=http://127.0.0.1:3200 RADAR_URL=http://127.0.0.1:3300
export OPERATIONS_URL=http://127.0.0.1:3400 TELEGRAM_BOT_URL=http://127.0.0.1:3500
# кабинет риелтора/агентства (makon-cabinet): bot buttons, agency invitations, CORS
export CABINET_URL=${CABINET_URL:-https://makon-cabinet.vercel.app}

# ---- migrations (demo data only when SEED_DEMO=true, for local trials) ----
for svc in accounts listings radar operations; do
  up=${svc^^}; o="${up}_OWNER_PASSWORD"
  PGDATABASE=$svc PGUSER=${svc}_owner PGPASSWORD=${!o} APP_ROLE=${svc}_app node $svc/src/migrate.ts
done
if [ -f "$DATA/.seeded" ] && [ ! -f "$DATA/.demo-purged" ] && [ "${SEED_DEMO:-false}" != true ]; then
  # installs started before real collection: drop the demo catalogue once
  PGDATABASE=listings PGUSER=listings_owner PGPASSWORD=$LISTINGS_OWNER_PASSWORD node listings/src/purge-demo.ts
  PGDATABASE=operations PGUSER=operations_owner PGPASSWORD=$OPERATIONS_OWNER_PASSWORD node operations/src/purge-demo.ts
  touch "$DATA/.demo-purged"
fi
if [ "${SEED_DEMO:-false}" = true ] && [ ! -f "$DATA/.seeded" ]; then
  PGDATABASE=listings PGUSER=listings_owner PGPASSWORD=$LISTINGS_OWNER_PASSWORD node listings/src/seed.ts
  PGDATABASE=operations PGUSER=operations_owner PGPASSWORD=$OPERATIONS_OWNER_PASSWORD node operations/src/seed.ts
  touch "$DATA/.seeded"
fi

# ---- services ----
PUBLIC=${RAILWAY_PUBLIC_DOMAIN:+https://$RAILWAY_PUBLIC_DOMAIN}
run() { local name=$1; shift; env "$@" node "$name/src/server.ts" & }
run accounts PORT=3100 PGDATABASE=accounts PGUSER=accounts_app PGPASSWORD=$ACCOUNTS_APP_PASSWORD \
  NODE_ENV=${ACCOUNTS_NODE_ENV:-production} TELEGRAM_DEV_LOGIN=${TELEGRAM_DEV_LOGIN:-off}
run listings PORT=3200 PGDATABASE=listings PGUSER=listings_app PGPASSWORD=$LISTINGS_APP_PASSWORD
run radar PORT=3300 PGDATABASE=radar PGUSER=radar_app PGPASSWORD=$RADAR_APP_PASSWORD
run operations PORT=3400 PGDATABASE=operations PGUSER=operations_app PGPASSWORD=$OPERATIONS_APP_PASSWORD
run telegram-bot PORT=3500 GATEWAY_URL=http://127.0.0.1:${PORT:-8080} PIPELINE_URL=http://127.0.0.1:3600 MINI_APP_URL=${MINI_APP_URL:-https://makon-mini-app.vercel.app} \
  TELEGRAM_WEBHOOK_URL=${TELEGRAM_WEBHOOK_URL:-${PUBLIC:+$PUBLIC/v1/telegram/webhook}}
# pipeline (rule-based extraction, Claude for posts the rules cannot read when ANTHROPIC_API_KEY is set) and the Telegram channel collector (public t.me/s pages)
(cd /app/py && exec env PORT=3600 python3 -m pipeline.server) &
# COLLECTOR=off / PARSERS=off: a second copy (dev) must not scrape the same sources again
[ "${COLLECTOR:-on}" = off ] || (cd /app/py && exec python3 -m pipeline.collector) &
# site parsers (OLX.uz, joymee.uz): schedule and run log live in Operations, see the admin page "Парсеры"
[ "${PARSERS:-on}" = off ] || (cd /app/py && exec python3 -m pipeline.parsers.runner) &
sleep 2
run gateway PORT=${PORT:-8080} IMG_CACHE_DIR=${IMG_CACHE_DIR:-$DATA/imgcache} IMG_UPLOAD_DIR=${IMG_UPLOAD_DIR:-$DATA/uploads} PIPELINE_URL=http://127.0.0.1:3600 KEYCLOAK_URL=${KEYCLOAK_URL:-http://127.0.0.1:9} TRUST_PROXY_HOPS=${TRUST_PROXY_HOPS:-1} \
  CORS_ORIGINS="${CORS_ORIGINS:-https://makon-mini-app.vercel.app,https://makon-arm.vercel.app},${CABINET_URL}"

# If any process stops, stop the container so the host restarts it.
trap 'kill $(jobs -p) 2>/dev/null; runuser -u postgres -- pg_ctl -D "$PGDATA" -m fast stop >/dev/null; exit 0' TERM INT
wait -n
echo "a service exited; stopping" >&2
kill $(jobs -p) 2>/dev/null || true
runuser -u postgres -- pg_ctl -D "$PGDATA" -m fast stop >/dev/null || true
exit 1
