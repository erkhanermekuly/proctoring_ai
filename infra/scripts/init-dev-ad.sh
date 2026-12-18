#!/usr/bin/env bash
# Dedicated test domain. No university account or service secret is needed.
set -euo pipefail
umask 077
cd "$(dirname "${BASH_SOURCE[0]}")/../.."
dir=.ops/dev-ad
[[ ! -e $dir ]] || { echo "DEV AD already initialized"; exit 0; }
mkdir -p "$dir/certs"
openssl req -newkey rsa:3072 -nodes -x509 -days 730 -sha256 \
  -subj '/CN=dc.ad.dev.example.edu' -addext 'subjectAltName=DNS:dc.ad.dev.example.edu' \
  -keyout "$dir/certs/dc.key" -out "$dir/certs/dc.crt"
chmod 644 "$dir/certs/dc.crt"
printf 'LAB_READER=R9a!%s\nLAB_LOGIN=U7a!%s\n' "$(openssl rand -hex 24)" "$(openssl rand -hex 16)" >"$dir/lab.env"
