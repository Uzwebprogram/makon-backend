#!/bin/bash
# One PostgreSQL, one database per service (local and small deployments).
# <service>_owner runs migrations (DDL); <service>_app has DML only. Keycloak gets its own database.
set -euo pipefail
for svc in accounts listings radar operations; do
  up=$(echo "$svc" | tr '[:lower:]' '[:upper:]')
  owner_var="${up}_OWNER_PASSWORD"; app_var="${up}_APP_PASSWORD"
  psql -v ON_ERROR_STOP=1 --username "${POSTGRES_USER:-postgres}" ${PGHOST:+-h "$PGHOST"} ${PGPORT:+-p "$PGPORT"} \
    -v owner_pw="${!owner_var}" -v app_pw="${!app_var}" -v svc="$svc" <<'SQL'
SELECT format('CREATE ROLE %I LOGIN PASSWORD %L', :'svc' || '_owner', :'owner_pw') \gexec
SELECT format('CREATE ROLE %I LOGIN PASSWORD %L', :'svc' || '_app', :'app_pw') \gexec
SELECT format('CREATE DATABASE %I OWNER %I', :'svc', :'svc' || '_owner') \gexec
SELECT format('REVOKE ALL ON DATABASE %I FROM PUBLIC', :'svc') \gexec
SELECT format('GRANT CONNECT ON DATABASE %I TO %I', :'svc', :'svc' || '_app') \gexec
SQL
done
psql -v ON_ERROR_STOP=1 --username "${POSTGRES_USER:-postgres}" ${PGHOST:+-h "$PGHOST"} ${PGPORT:+-p "$PGPORT"} -v kc_pw="$KEYCLOAK_DB_PASSWORD" <<'SQL'
SELECT format('CREATE ROLE keycloak LOGIN PASSWORD %L', :'kc_pw') \gexec
CREATE DATABASE keycloak OWNER keycloak;
SQL
