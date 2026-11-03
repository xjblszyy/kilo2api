#!/usr/bin/env bash
# Run the control API on the host with settings from .env.
set -euo pipefail
cd "$(dirname "$0")/.."
exec node --env-file=.env control/server.mjs
