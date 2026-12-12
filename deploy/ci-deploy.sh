#!/usr/bin/env bash
# Called by the Forgejo Actions runner on the VPS (label "vps", runs as user deploy) for makon-backend:
#   ci-deploy.sh <branch> <sha>     main -> production (/opt/makon/makon-backend), dev -> test copy (/opt/makon/dev/makon-backend)
# FORGEJO_TOKEN: the job's token (read access to the repo). The checkouts keep their untracked deploy/.env / dev.env.
set -euo pipefail
BRANCH=$1 SHA=$2
REPO_URL=${REPO_URL:-https://git.kalito.uz/kalito/makon-backend.git}
case "$BRANCH" in
  main) DIR=/opt/makon/makon-backend; DC=(docker compose); SERVICES=(backend keycloak caddy); HEALTH=https://api.kalito.uz/healthz ;;
  dev)  DIR=/opt/makon/dev/makon-backend; DC=(docker compose -f compose.dev.yaml); SERVICES=(backend-dev); HEALTH=https://dev-api.kalito.uz/healthz ;;
  *) echo "no deploy for branch $BRANCH"; exit 0 ;;
esac
auth=(-c "http.extraHeader=Authorization: token ${FORGEJO_TOKEN:?}")
[ -d "$DIR/.git" ] || git "${auth[@]}" clone -q "$REPO_URL" "$DIR"
git -C "$DIR" "${auth[@]}" fetch -q "$REPO_URL" "$BRANCH"
git -C "$DIR" checkout -q --detach "$SHA"
echo "== $BRANCH @ $(git -C "$DIR" log -1 --format='%h %s')"

if [ "$BRANCH" = main ]; then bash "$DIR/deploy/backup.sh" >/dev/null && echo "backup taken"; fi
cd "$DIR/deploy"
"${DC[@]}" up -d --build --remove-orphans "${SERVICES[@]}"
if [ "$BRANCH" = main ]; then "${DC[@]}" exec -T caddy caddy reload --config /etc/caddy/Caddyfile >/dev/null 2>&1 || true; fi
docker image prune -f >/dev/null

for i in $(seq 1 60); do
  if curl -fsS -m 5 "$HEALTH" >/dev/null 2>&1; then echo "healthy: $HEALTH"; exit 0; fi
  sleep 5
done
echo "NOT healthy after 5 min: $HEALTH"; "${DC[@]}" logs --tail 80 "${SERVICES[0]}"; exit 1
