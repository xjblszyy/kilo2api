#!/usr/bin/env bash
# Create .env from .env.example with fresh random secrets. Never overwrites an existing .env.
set -euo pipefail
cd "$(dirname "$0")/.."
[ -f .env ] && { echo ".env already exists; leaving it untouched"; exit 0; }
command -v openssl >/dev/null || { echo "openssl is required" >&2; exit 1; }
rand() { openssl rand -hex "$1"; }

# Containers reach the control API via host.docker.internal. On Docker Desktop (macOS)
# that works with a loopback listener; on Linux it maps to the docker0 gateway, so the
# control API must listen there instead of 127.0.0.1.
HOST_ADDR=127.0.0.1
if [ "$(uname -s)" = "Linux" ]; then
  HOST_ADDR="$(docker network inspect bridge --format '{{(index .IPAM.Config 0).Gateway}}' 2>/dev/null || true)"
  HOST_ADDR="${HOST_ADDR:-172.17.0.1}"
fi

sed \
  -e "s|^KILO_SERVER_PASSWORD=.*|KILO_SERVER_PASSWORD=$(rand 32)|" \
  -e "s|^KILO2API_INTERNAL_TOKEN=.*|KILO2API_INTERNAL_TOKEN=$(rand 32)|" \
  -e "s|^KILO2API_API_KEY=.*|KILO2API_API_KEY=sk-$(rand 24)|" \
  -e "s|^KILO2API_ADMIN_KEY=.*|KILO2API_ADMIN_KEY=$(rand 32)|" \
  -e "s|^KILO2API_COMPACTION_KEY=.*|KILO2API_COMPACTION_KEY=$(rand 32)|" \
  -e "s|^HOST=.*|HOST=${HOST_ADDR}|" \
  .env.example > .env
chmod 600 .env
echo "created .env (HOST=${HOST_ADDR}); review KILO2API_DEFAULT_MODEL and RUNTIME_HTTPS_PROXY"
