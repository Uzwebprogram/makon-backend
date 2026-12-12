#!/bin/bash
# Nightly backup: database dump + backend secrets/uploads + Keycloak store.
# Keeps 7 local copies in /srv/makon/backups; with RESTIC_* set in deploy/.env also pushes them to Cloudflare R2.
# cron (as root): 0 22 * * * /opt/makon/makon-backend/deploy/backup.sh >> /var/log/makon-backup.log 2>&1   (22:00 UTC = 03:00 Tashkent)
set -euo pipefail
cd "$(dirname "$0")"
STAMP=$(date -u +%Y%m%d-%H%M)
OUT=/srv/makon/backups/$STAMP
mkdir -p "$OUT"
docker compose exec -T backend runuser -u postgres -- pg_dumpall -h /var/run/postgresql | gzip > "$OUT/pg_dumpall.sql.gz"
tar -C /srv/makon/data -czf "$OUT/data-files.tgz" secrets.env uploads .seeded .demo-purged 2>/dev/null || tar -C /srv/makon/data -czf "$OUT/data-files.tgz" secrets.env
tar -C /srv/makon -czf "$OUT/keycloak.tgz" keycloak
[ -d /srv/makon/forgejo ] && tar -C /srv/makon -czf "$OUT/forgejo.tgz" forgejo
cp .env "$OUT/env" && chmod 600 "$OUT"/*
ls -1dt /srv/makon/backups/*/ | tail -n +8 | xargs -r rm -rf
if grep -q '^RESTIC_REPOSITORY=' .env; then
  set -a; . ./.env; set +a
  restic snapshots >/dev/null 2>&1 || restic init
  restic backup --tag makon "$OUT"
  restic forget --tag makon --keep-daily 7 --keep-weekly 4 --keep-monthly 6 --prune
fi
echo "backup ok: $OUT"
