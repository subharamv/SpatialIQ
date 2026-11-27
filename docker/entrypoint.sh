#!/bin/sh
# HTTPS is required for WebXR and camera access on phones.
# A self-signed certificate is created on first start; replace /data/certs
# with a real certificate (or put a reverse proxy in front) for production.
set -e
CERT_DIR=/data/certs
mkdir -p "$CERT_DIR"
if [ ! -f "$CERT_DIR/cert.pem" ]; then
  SAN="DNS:localhost,IP:127.0.0.1"
  if [ -n "$CLOVEAR_HOST_IP" ]; then SAN="$SAN,IP:$CLOVEAR_HOST_IP"; fi
  openssl req -x509 -newkey rsa:2048 -nodes -days 825 \
    -keyout "$CERT_DIR/key.pem" -out "$CERT_DIR/cert.pem" \
    -subj "/CN=SpatialIQ" -addext "subjectAltName=$SAN" >/dev/null 2>&1
  echo "Created self-signed certificate for $SAN"
fi
exec uvicorn app.main:app --host 0.0.0.0 --port 8443 \
  --ssl-keyfile "$CERT_DIR/key.pem" --ssl-certfile "$CERT_DIR/cert.pem"
