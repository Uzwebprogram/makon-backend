#!/usr/bin/env bash
# Called by the Forgejo Actions runner on the VPS for the frontend repos:
#   ci-frontend.sh <target> <owner/repo> <branch> <sha>     target: app | site | admin | cabinet
# main -> /srv/makon/www/<target> (kalito.uz domains), dev -> /srv/makon/www-dev/<target> (dev-* domains, test bot).
# Builds inside a node container, so the VPS needs only docker, git and rsync.
set -euo pipefail
TARGET=$1 REPO=$2 BRANCH=$3 SHA=$4
case "$BRANCH" in
  main) OUT=/srv/makon/www; API=https://api.kalito.uz; APP=https://app.kalito.uz; CAB=https://cabinet.kalito.uz
        SITE=https://kalito.uz; TG=${TG_APP_LINK:-https://t.me/kalito_uz_bot/app} ;;
  dev)  [ "$TARGET" = site ] && { echo "site is deployed from main only"; exit 0; }
        OUT=/srv/makon/www-dev; API=https://dev-api.kalito.uz; APP=https://dev.kalito.uz; CAB=https://dev-cabinet.kalito.uz
        SITE=https://kalito.uz; TG=${DEV_TG_APP_LINK:-https://t.me/makon_test_project_bot/makon_project} ;;
  *) echo "no deploy for branch $BRANCH"; exit 0 ;;
esac
AUTH=https://auth.kalito.uz
case "$TARGET" in
  app)     CMD="npm run build";      DIST=dist ;;
  site)    CMD="npm run site:build"; DIST=site/dist ;;
  admin)   CMD="npm run build";      DIST=dist ;;
  cabinet) CMD="npm run build";      DIST=dist ;;
  *) echo "unknown target $TARGET"; exit 1 ;;
esac

W=$(mktemp -d); trap 'rm -rf "$W"' EXIT
git -c "http.extraHeader=Authorization: token ${FORGEJO_TOKEN:?}" clone -q "https://git.kalito.uz/$REPO.git" "$W/src"
git -C "$W/src" checkout -q --detach "$SHA"
echo "== $TARGET from $REPO $BRANCH @ $(git -C "$W/src" log -1 --format='%h %s')"

# Vite: variables in the environment win over .env.production
docker run --rm -u "$(id -u):$(id -g)" -v "$W/src:/w" -w /w -e HOME=/tmp -e npm_config_cache=/tmp/.npm \
  -e VITE_API_URL=$API -e VITE_KEYCLOAK_URL=$AUTH -e VITE_KEYCLOAK_REALM=makon-staff -e VITE_KEYCLOAK_CLIENT_ID=makon-admin \
  -e VITE_CABINET_URL=$CAB -e VITE_SITE_URL=$SITE -e VITE_TG_APP_LINK=$TG -e VITE_APP_LINK=$TG -e VITE_MINI_APP_URL=$APP \
  node:24-bookworm-slim sh -c "npm ci --no-audit --no-fund && $CMD"

[ -f "$W/src/$DIST/index.html" ] || { echo "build produced no $DIST/index.html"; exit 1; }
mkdir -p "$OUT/$TARGET"
rsync -a --delete "$W/src/$DIST/" "$OUT/$TARGET/"
echo "deployed $TARGET -> $OUT/$TARGET"
