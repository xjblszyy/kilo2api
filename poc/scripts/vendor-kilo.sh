#!/usr/bin/env bash
# Download the prebuilt Kilo linux binary and a CA bundle into runtime/vendor.
set -euo pipefail

VERSION="${KILO_VERSION:-7.8.18}"
ARCH="$(docker info --format '{{.Architecture}}')"
case "$ARCH" in
  aarch64|arm64) PKG="@kilocode/cli-linux-arm64" ;;
  x86_64|amd64) PKG="@kilocode/cli-linux-x64" ;;
  *) echo "unsupported docker arch: $ARCH" >&2; exit 1 ;;
esac

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

(cd "$TMP" && npm pack "$PKG@$VERSION" >/dev/null && tar -xzf ./*.tgz)
rm -rf "$ROOT/runtime/vendor"
mkdir -p "$ROOT/runtime/vendor"
cp -R "$TMP/package/bin" "$ROOT/runtime/vendor/kilo"
cp /etc/ssl/cert.pem "$ROOT/runtime/vendor/ca-certificates.crt"
echo "vendored $PKG@$VERSION"
