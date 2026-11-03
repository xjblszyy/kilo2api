# Control API image. The code is bind-mounted at the SAME absolute path as on the
# host (see docker-compose.yml): the control API asks the host Docker daemon to
# bind-mount control-data/runtimes/<id> into account containers, and the daemon
# resolves those paths on the host.
FROM node:24-bookworm-slim

# Docker CLI matching a modern daemon (old distro packages speak a too-old API),
# plus curl for the read-only Kilo status queries.
COPY --from=docker:29-cli /usr/local/bin/docker /usr/local/bin/docker
RUN apt-get update \
 && apt-get install -y --no-install-recommends curl ca-certificates \
 && rm -rf /var/lib/apt/lists/*

ENTRYPOINT ["sh", "-c", "test -d node_modules/proxy-chain || npm ci --omit=dev --no-audit --no-fund; exec node --env-file=.env control/server.mjs"]
