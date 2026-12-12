#!/usr/bin/env bash
# Builds the four frontends for the kalito.uz addresses and uploads them to the VPS (Caddy serves /srv/makon/www/*).
# Run on a machine with git access to the private repos, Node 22+ with npm, and the SSH key of the server.
#   bash deploy/build-frontends.sh            # all: admin app site cabinet
#   bash deploy/build-frontends.sh admin app  # only some
set -euo pipefail

SSH_TARGET=${SSH_TARGET:-deploy@89.58.25.104}
SSH_KEY=${SSH_KEY:-$HOME/.ssh/makon_vps}
WORK=${WORK:-$HOME/kalito-build}
GH=${GH:-https://github.com/Uzwebprogram}
SITE=${SITE_DOMAIN:-kalito.uz}
API_URL=${API_URL:-https://api.$SITE}
AUTH_URL=${AUTH_URL:-https://auth.$SITE}
TG_APP_LINK=${TG_APP_LINK:-https://t.me/makon_test_project_bot/makon_project}
ARM_BRANCH=${ARM_BRANCH:-main}
APP_BRANCH=${APP_BRANCH:-main}
CABINET_BRANCH=${CABINET_BRANCH:-claude/project-thread-ffsk38}   # default branch of makon-cabinet

ssh_cmd="ssh -i $SSH_KEY -o IdentitiesOnly=yes"
mkdir -p "$WORK"

checkout() { # repo branch -> $WORK/repo at the branch tip (a build-only copy: never edit it)
  local repo=$1 branch=$2 dir=$WORK/$1
  if [ -d "$dir/.git" ]; then
    git -C "$dir" fetch -q origin "$branch" && git -C "$dir" checkout -q --detach FETCH_HEAD
  else
    git clone -q --branch "$branch" "$GH/$repo.git" "$dir"
  fi
  echo "== $repo @ $(git -C "$dir" rev-parse --short HEAD) ($branch)"
}

upload() { # local dist dir -> /srv/makon/www/<name>
  local src=$1 name=$2
  [ -f "$src/index.html" ] || { echo "no $src/index.html: build failed?"; exit 1; }
  rsync -az --delete -e "$ssh_cmd" --rsync-path="sudo rsync" "$src/" "$SSH_TARGET:/srv/makon/www/$name/"
  echo "   uploaded to /srv/makon/www/$name"
}

# Vite: variables already in the environment win over .env.production, so these replace the Railway/Vercel addresses.
build_admin() {
  checkout makon-arm "$ARM_BRANCH"
  (cd "$WORK/makon-arm" && npm ci --no-audit --no-fund && \
    VITE_API_URL=$API_URL VITE_KEYCLOAK_URL=$AUTH_URL VITE_KEYCLOAK_REALM=makon-staff VITE_KEYCLOAK_CLIENT_ID=makon-admin \
    npm run build)
  upload "$WORK/makon-arm/dist" admin
}
app_env() { env VITE_API_URL=$API_URL VITE_CABINET_URL=https://cabinet.$SITE VITE_SITE_URL=https://$SITE VITE_TG_APP_LINK=$TG_APP_LINK "$@"; }
build_app() {
  checkout makon-mini-app "$APP_BRANCH"
  (cd "$WORK/makon-mini-app" && npm ci --no-audit --no-fund && app_env npm run build)
  upload "$WORK/makon-mini-app/dist" app
}
build_site() {
  [ -d "$WORK/makon-mini-app/node_modules" ] || { checkout makon-mini-app "$APP_BRANCH"; (cd "$WORK/makon-mini-app" && npm ci --no-audit --no-fund); }
  (cd "$WORK/makon-mini-app" && app_env npm run site:build)
  upload "$WORK/makon-mini-app/site/dist" site
}
build_cabinet() {
  checkout makon-cabinet "$CABINET_BRANCH"
  (cd "$WORK/makon-cabinet" && npm ci --no-audit --no-fund && \
    VITE_API_URL=$API_URL VITE_MINI_APP_URL=https://app.$SITE VITE_TG_APP_LINK=$TG_APP_LINK npm run build)
  upload "$WORK/makon-cabinet/dist" cabinet
}

targets=("$@"); [ ${#targets[@]} -gt 0 ] || targets=(admin app site cabinet)
for t in "${targets[@]}"; do "build_$t"; done
echo "done: ${targets[*]} -> https://{admin,app,cabinet}.$SITE, https://$SITE"
