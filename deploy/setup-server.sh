#!/bin/bash
# One-time hardening + Docker for a fresh Ubuntu 24.04 VPS. Run as root: bash setup-server.sh <deploy-user>
# Expects that root already logs in with an SSH key (put it in the netcup SCP image install).
set -euo pipefail
USER_NAME=${1:-deploy}
export DEBIAN_FRONTEND=noninteractive

apt-get update -q && apt-get upgrade -yq
apt-get install -yq ca-certificates curl git ufw fail2ban unattended-upgrades restic jq

# deploy user with the same SSH keys as root, sudo without password
id "$USER_NAME" >/dev/null 2>&1 || adduser --disabled-password --gecos "" "$USER_NAME"
usermod -aG sudo "$USER_NAME"
echo "$USER_NAME ALL=(ALL) NOPASSWD:ALL" > /etc/sudoers.d/90-$USER_NAME && chmod 440 /etc/sudoers.d/90-$USER_NAME
install -d -m 700 -o "$USER_NAME" -g "$USER_NAME" /home/$USER_NAME/.ssh
install -m 600 -o "$USER_NAME" -g "$USER_NAME" /root/.ssh/authorized_keys /home/$USER_NAME/.ssh/authorized_keys

# SSH: keys only, no root login
cat > /etc/ssh/sshd_config.d/10-makon.conf <<CONF
PermitRootLogin no
PasswordAuthentication no
KbdInteractiveAuthentication no
CONF
systemctl reload ssh

# firewall: only SSH and HTTP(S)
ufw default deny incoming && ufw default allow outgoing
ufw allow 22/tcp && ufw allow 80/tcp && ufw allow 443/tcp
ufw --force enable
systemctl enable --now fail2ban
dpkg-reconfigure -f noninteractive unattended-upgrades

# 4 GB swap so a memory spike does not kill Postgres
if ! swapon --show | grep -q /swapfile; then
  fallocate -l 4G /swapfile && chmod 600 /swapfile && mkswap /swapfile && swapon /swapfile
  echo '/swapfile none swap sw 0 0' >> /etc/fstab
  sysctl -w vm.swappiness=10 && echo 'vm.swappiness=10' > /etc/sysctl.d/90-swap.conf
fi

# Docker Engine + compose plugin (official repo, arm64 and amd64)
if ! command -v docker >/dev/null; then
  install -m 0755 -d /etc/apt/keyrings
  curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
  echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu $(. /etc/os-release && echo "$VERSION_CODENAME") stable" > /etc/apt/sources.list.d/docker.list
  apt-get update -q && apt-get install -yq docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
fi
usermod -aG docker "$USER_NAME"

install -d -o "$USER_NAME" -g "$USER_NAME" /opt/makon /srv/makon /srv/makon/www /srv/makon/backups
install -d /srv/makon/data /srv/makon/keycloak
echo "done: log in as $USER_NAME from now on (root login is off)"
