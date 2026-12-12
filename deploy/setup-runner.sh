#!/usr/bin/env bash
# Forgejo Actions runner on the VPS itself, host mode (jobs run as user deploy, which can use docker), label "vps",
# one job at a time (deploys never overlap). Run as root:
#   RUNNER_VERSION=<x.y.z> bash setup-runner.sh      (current release: https://code.forgejo.org/forgejo/runner/releases)
# The registration token comes from Forgejo itself (no copy/paste): forgejo-cli actions generate-runner-token.
set -euo pipefail
: "${RUNNER_VERSION:?set RUNNER_VERSION to the current forgejo-runner release}"
cd "$(dirname "$0")"
BIN=/usr/local/bin/forgejo-runner
ARCH=$(dpkg --print-architecture)   # arm64 on netcup ARM
curl -fsSL -o "$BIN" "https://code.forgejo.org/forgejo/runner/releases/download/v${RUNNER_VERSION}/forgejo-runner-${RUNNER_VERSION}-linux-${ARCH}"
chmod 755 "$BIN"; "$BIN" --version

H=/home/deploy/runner; install -d -o deploy -g deploy "$H"
install -d -o deploy -g deploy /srv/makon/www /srv/makon/www-dev /opt/makon/dev
chown -R deploy:deploy /srv/makon/www /srv/makon/www-dev
if [ ! -f "$H/.runner" ]; then
  TOKEN=$(docker compose --profile git exec -T -u git forgejo forgejo forgejo-cli actions generate-runner-token | tail -1)
  sudo -u deploy bash -c "cd $H && $BIN generate-config > config.yml && \
    sed -i 's/^  capacity: .*/  capacity: 1/; s/^  timeout: .*/  timeout: 1h/' config.yml && \
    $BIN register --no-interactive --instance https://git.kalito.uz --token '$TOKEN' --name vps --labels vps:host -c config.yml"
fi
cat > /etc/systemd/system/forgejo-runner.service <<UNIT
[Unit]
Description=Forgejo Actions runner (host mode, label vps)
After=docker.service network-online.target
Wants=network-online.target
[Service]
User=deploy
WorkingDirectory=$H
ExecStart=$BIN daemon -c $H/config.yml
Restart=always
RestartSec=10
[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload && systemctl enable --now forgejo-runner && systemctl --no-pager status forgejo-runner | head -5
