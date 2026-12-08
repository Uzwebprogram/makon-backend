#!/bin/bash
# Defaults for Railway; every value can be overridden by a service variable.
set -euo pipefail
: "${RAILWAY_PUBLIC_DOMAIN:?generate a public domain for this service first (Settings > Networking)}"
export KC_HOSTNAME="${KC_HOSTNAME:-https://${RAILWAY_PUBLIC_DOMAIN}}"
export KC_HTTP_ENABLED=true
export KC_HTTP_PORT="${PORT:-8080}"
export KC_PROXY_HEADERS="${KC_PROXY_HEADERS:-xforwarded}"
export KC_BOOTSTRAP_ADMIN_USERNAME="${KC_BOOTSTRAP_ADMIN_USERNAME:-kcadmin}"
: "${KC_BOOTSTRAP_ADMIN_PASSWORD:?set KC_BOOTSTRAP_ADMIN_PASSWORD}"
# placeholders of realms/makon-staff-realm.json (used on the first import only)
export ADMIN_REDIRECT_URI="${ADMIN_REDIRECT_URI:-https://makon-arm.vercel.app/*}"
: "${KEYCLOAK_ADMIN_CLIENT_SECRET:?set KEYCLOAK_ADMIN_CLIENT_SECRET}"
: "${ADMIN_EMAIL:?set ADMIN_EMAIL}"
: "${ADMIN_INITIAL_PASSWORD:?set ADMIN_INITIAL_PASSWORD}"
export JAVA_OPTS_KC_HEAP="${JAVA_OPTS_KC_HEAP:--XX:MaxRAMPercentage=70 -XX:InitialRAMPercentage=30}"
mkdir -p /opt/keycloak/data/h2
exec /opt/keycloak/bin/kc.sh start --optimized --import-realm
