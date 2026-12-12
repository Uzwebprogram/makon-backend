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
# small heap: fits a 512 MB Railway container (the default %-based heap gets OOM-killed)
export JAVA_OPTS_KC_HEAP="${JAVA_OPTS_KC_HEAP:--Xms64m -Xmx256m -XX:ReservedCodeCacheSize=48m -XX:TieredStopAtLevel=1 -Xss512k}"
mkdir -p /opt/keycloak/data/h2
# A realm already in the store is never touched by --import-realm. When the realm file changes in a way
# existing installs must get, bump REALM_REV: the realm is re-imported once (this replaces it, users included).
REALM_REV=2
MARK=/opt/keycloak/data/h2/.realm-rev
if [ -f /opt/keycloak/data/h2/keycloakdb.mv.db ] && [ "$(cat "$MARK" 2>/dev/null)" != "$REALM_REV" ]; then
  echo "re-importing realm makon-staff (rev $REALM_REV)"
  /opt/keycloak/bin/kc.sh import --optimized --dir /opt/keycloak/data/import --override true
fi
echo "$REALM_REV" > "$MARK"

# Settings that a realm file import can't give the master realm (where the bootstrap admin kcadmin lives): by default
# it has no brute force protection, so its password could be guessed at /realms/master without limit. Applied on
# every start once Keycloak answers; never blocks the start. KC_HARDEN=off skips it.
harden() {
  local kc=/opt/keycloak/bin/kcadm.sh cfg=/tmp/kcadm.config i
  for i in $(seq 1 60); do
    sleep 5
    if "$kc" config credentials --config "$cfg" --server "http://127.0.0.1:${KC_HTTP_PORT}" --realm master \
        --user "$KC_BOOTSTRAP_ADMIN_USERNAME" --password "$KC_BOOTSTRAP_ADMIN_PASSWORD" >/dev/null 2>&1; then
      "$kc" update realms/master --config "$cfg" -s bruteForceProtected=true -s failureFactor=5 -s permanentLockout=false \
        -s waitIncrementSeconds=60 -s maxFailureWaitSeconds=900 -s maxDeltaTimeSeconds=43200 -s minimumQuickLoginWaitSeconds=60 \
        -s quickLoginCheckMilliSeconds=1000 -s eventsEnabled=true -s adminEventsEnabled=true \
        && "$kc" update realms/makon-staff --config "$cfg" -s bruteForceProtected=true -s failureFactor=5 -s permanentLockout=false \
        && echo "keycloak hardening applied (master + makon-staff brute force protection)" || echo "keycloak hardening failed"
      remember_device "$kc" "$cfg"
      admin_urls "$kc" "$cfg"
      rm -f "$cfg"; return
    fi
  done
  echo "keycloak hardening skipped: bootstrap admin login failed (password changed?)"
}
# "Remember device" in the admin panel signs in with scope offline_access: a Keycloak offline session that survives
# browser restarts and idle time, for STAFF_REMEMBER_DAYS (default 30) at most. An existing realm doesn't get these
# from the realm file (a re-import would wipe users), so they are applied here on every start.
remember_device() {
  # plain bash only: the Keycloak image has no awk
  local kc=$1 cfg=$2 secs=$(( ${STAFF_REMEMBER_DAYS:-30} * 86400 )) cid='' sid='' id name
  while IFS=, read -r id name; do [ -z "$cid" ] && cid=$id; done \
    < <("$kc" get clients -r makon-staff --config "$cfg" -q clientId=makon-admin --fields id --format csv --noquotes 2>/dev/null)
  while IFS=, read -r id name; do [ "$name" = offline_access ] && sid=$id; done \
    < <("$kc" get client-scopes -r makon-staff --config "$cfg" --fields id,name --format csv --noquotes 2>/dev/null)
  if [ -n "$cid" ] && [ -n "$sid" ] \
    && "$kc" update realms/makon-staff --config "$cfg" -s offlineSessionIdleTimeout="$secs" \
         -s offlineSessionMaxLifespanEnabled=true -s offlineSessionMaxLifespan="$secs" \
    && "$kc" update "clients/$cid/optional-client-scopes/$sid" -r makon-staff --config "$cfg" \
    && for r in ADMIN MODERATOR ANALYST MARKETER SUPPORT FINANCE; do
         # every staff role carries offline_access (the first admin was imported without the realm's default roles)
         "$kc" add-roles -r makon-staff --config "$cfg" --rname "$r" --rolename offline_access || ! break
       done; then
    echo "remember device: offline sessions for ${STAFF_REMEMBER_DAYS:-30} days"
  else
    echo "remember device setup failed (client makon-admin or scope offline_access not found)"
  fi
}
# Addresses of the admin panel, comma-separated (e.g. https://admin.kalito.uz/*,https://makon-arm.vercel.app/*). The realm
# file uses ADMIN_REDIRECT_URI on the first import only, so a new domain is applied here on every start. Unset = untouched.
admin_urls() {
  local kc=$1 cfg=$2 cid='' id name list='' u urls
  [ -n "${ADMIN_REDIRECT_URIS:-}" ] || return 0
  while IFS=, read -r id name; do [ -z "$cid" ] && cid=$id; done \
    < <("$kc" get clients -r makon-staff --config "$cfg" -q clientId=makon-admin --fields id --format csv --noquotes 2>/dev/null)
  IFS=, read -ra urls <<< "$ADMIN_REDIRECT_URIS"
  for u in "${urls[@]}"; do u=${u// /}; [ -n "$u" ] && list+="${list:+,}\"$u\""; done
  if [ -n "$cid" ] && "$kc" update "clients/$cid" -r makon-staff --config "$cfg" -s "redirectUris=[$list]" -s 'webOrigins=["+"]' \
       -s "attributes.\"post.logout.redirect.uris\"=${ADMIN_REDIRECT_URIS//,/##}"; then
    echo "admin panel addresses: $ADMIN_REDIRECT_URIS"
  else
    echo "admin panel addresses not applied (client makon-admin not found?)"
  fi
}
[ "${KC_HARDEN:-on}" = off ] || harden &

exec /opt/keycloak/bin/kc.sh start --optimized --import-realm
