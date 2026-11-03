# Kilo runtime built from the prebuilt linux binary (vendor/ is filled by ../scripts/vendor-kilo.sh).
# Uses only debian:bookworm-slim so no Node image is required.
FROM debian:bookworm-slim

COPY vendor/kilo/ /opt/kilo/
COPY vendor/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
COPY kilo.jsonc /root/.config/kilo/kilo.jsonc
COPY plugin/kilo2api-bridge.js /root/.config/kilo/plugin/kilo2api-bridge.js

ENV PATH=/opt/kilo:$PATH \
    SSL_CERT_FILE=/etc/ssl/certs/ca-certificates.crt

RUN mkdir -p /workspace
WORKDIR /workspace

EXPOSE 4096
CMD ["kilo", "serve", "--hostname", "0.0.0.0", "--port", "4096"]
