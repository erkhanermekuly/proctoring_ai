#!/usr/bin/env bash
# Local certificate authority + server certificate for the web gateway (pilot / LAN install).
#
# Browsers expose camera, microphone, screen capture and crypto.subtle only in a secure context,
# so students on the LAN must open the platform over https. Without a certificate from the
# university CA or Let's Encrypt (docs/operations/tls.md), use this script:
#
#   infra/tls/make-dev-cert.sh --dns exam.university.local --ip 10.0.1.26
#
# It writes into infra/tls/certs/ (override with --out):
#   ca.crt  / ca.key   local CA (created once and reused; keep ca.key offline/secret);
#   tls.crt / tls.key  server certificate (ECDSA P-256, 397 days) for the listed names and IPs,
#                      mounted by compose into the web container as /etc/nginx/tls/.
# Install ONLY ca.crt on the lab machines (instructions are printed at the end).
#
# The CA is name-constrained to the given DNS names/IPs by default: even if ca.key leaked, it
# could not be used to impersonate other sites on machines that trust it. Adding a new name
# later requires a new CA (--new-ca) and reinstalling ca.crt.
#
# Options:
#   --dns NAME        DNS name (repeatable); "localhost" is always included
#   --ip ADDRESS      IPv4 address (repeatable); 127.0.0.1 is always included
#                     (default when no --ip is given: 10.0.1.26)
#   --out DIR         output directory (default: infra/tls/certs)
#   --days N          server certificate validity (default 397, the browser maximum)
#   --new-ca          replace an existing CA (all clients must import the new ca.crt)
#   --no-name-constraints  issue an unconstrained CA (not recommended)
set -euo pipefail
umask 077

out=infra/tls/certs
days=397
ca_days=3650
new_ca=0
constraints=1
dns_names=(localhost)
ips=(127.0.0.1)
extra_ips=0

while [ "$#" -gt 0 ]; do
  case "$1" in
    --dns) dns_names+=("${2:?--dns needs a value}"); shift 2 ;;
    --ip) ips+=("${2:?--ip needs a value}"); extra_ips=1; shift 2 ;;
    --out) out=${2:?--out needs a value}; shift 2 ;;
    --days) days=${2:?--days needs a value}; shift 2 ;;
    --new-ca) new_ca=1; shift ;;
    --no-name-constraints) constraints=0; shift ;;
    -h|--help) sed -n '2,32p' "$0"; exit 0 ;;
    *) echo "Unknown option: $1 (see --help)" >&2; exit 2 ;;
  esac
done
[ "$extra_ips" = 1 ] || ips+=(10.0.1.26)
[[ $days =~ ^[0-9]+$ ]] && [ "$days" -le 397 ] || { echo "--days must be an integer <= 397" >&2; exit 2; }
command -v openssl >/dev/null || { echo "openssl is required" >&2; exit 1; }

for name in "${dns_names[@]}"; do
  [[ $name =~ ^[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?)*$ ]] \
    || { echo "Invalid DNS name: $name" >&2; exit 2; }
done
for ip in "${ips[@]}"; do
  [[ $ip =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]] || { echo "Invalid IPv4 address: $ip" >&2; exit 2; }
done

mkdir -p "$out"
chmod 0755 "$out"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

san=""
permitted=""
declare -A seen=()
for name in "${dns_names[@]}"; do
  [ -z "${seen[dns:$name]:-}" ] || continue
  seen[dns:$name]=1
  san+="${san:+,}DNS:$name"
  permitted+="${permitted:+,}permitted;DNS:$name"
done
for ip in "${ips[@]}"; do
  [ -z "${seen[ip:$ip]:-}" ] || continue
  seen[ip:$ip]=1
  san+="${san:+,}IP:$ip"
  permitted+="${permitted:+,}permitted;IP:$ip/255.255.255.255"
done

# --- CA ----------------------------------------------------------------------------------------
if [ "$new_ca" = 1 ] || [ ! -s "$out/ca.key" ] || [ ! -s "$out/ca.crt" ]; then
  cat > "$work/ca.cnf" <<EOF
[req]
distinguished_name = dn
prompt = no
x509_extensions = v3_ca
[dn]
O = Proctoring platform (local)
CN = Proctoring local CA $(date -u +%Y-%m-%d)
[v3_ca]
basicConstraints = critical, CA:TRUE, pathlen:0
keyUsage = critical, keyCertSign, cRLSign
subjectKeyIdentifier = hash
EOF
  if [ "$constraints" = 1 ]; then
    echo "nameConstraints = critical, $permitted" >> "$work/ca.cnf"
  fi
  openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:P-384 -out "$work/ca.key" 2>/dev/null
  openssl req -new -x509 -sha384 -days "$ca_days" -key "$work/ca.key" -config "$work/ca.cnf" \
    -out "$work/ca.crt"
  install -m 0600 "$work/ca.key" "$out/ca.key"
  install -m 0644 "$work/ca.crt" "$out/ca.crt"
  echo "Created a new local CA: $out/ca.crt (valid $ca_days days)"
else
  echo "Reusing the existing local CA: $out/ca.crt"
fi

# --- server certificate ----------------------------------------------------------------------
cat > "$work/server.cnf" <<EOF
[req]
distinguished_name = dn
prompt = no
[dn]
O = Proctoring platform
CN = ${dns_names[${#dns_names[@]}-1]}
[v3_server]
basicConstraints = critical, CA:FALSE
keyUsage = critical, digitalSignature
extendedKeyUsage = serverAuth
subjectAltName = $san
subjectKeyIdentifier = hash
authorityKeyIdentifier = keyid, issuer
EOF
openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:P-256 -out "$work/tls.key" 2>/dev/null
openssl req -new -key "$work/tls.key" -config "$work/server.cnf" -out "$work/tls.csr"
openssl x509 -req -sha256 -days "$days" -in "$work/tls.csr" -CA "$out/ca.crt" -CAkey "$out/ca.key" \
  -CAcreateserial -CAserial "$work/ca.srl" -extfile "$work/server.cnf" -extensions v3_server \
  -out "$work/tls.crt" 2>/dev/null
openssl verify -CAfile "$out/ca.crt" "$work/tls.crt" >/dev/null

install -m 0644 "$work/tls.crt" "$out/tls.crt"
# nginx in the web container runs as uid/gid 101 and must read the key.
install -m 0640 "$work/tls.key" "$out/tls.key"
key_hint=""
if [ "$(id -u)" = 0 ]; then
  chown 101:101 "$out/tls.key"
elif ! chgrp 101 "$out/tls.key" 2>/dev/null; then
  key_hint="sudo chown 101:101 $out/tls.key && sudo chmod 0400 $out/tls.key"
fi

fingerprint=$(openssl x509 -in "$out/ca.crt" -noout -fingerprint -sha256 | cut -d= -f2)
cat <<EOF

Server certificate: $out/tls.crt (SAN: $san, valid $days days)
CA certificate:     $out/ca.crt  (SHA-256 fingerprint: $fingerprint)
$( [ -n "$key_hint" ] && printf 'Make the key readable by nginx (uid 101) before starting the stack:\n  %s\n' "$key_hint" )
Restart or reload the gateway:  docker compose ... restart web   (or: exec web nginx -s reload)

Install ca.crt (never ca.key) as a trusted root on every lab/student machine, then verify the
fingerprint above:
  Windows (admin):  certutil -addstore -f ROOT ca.crt      (domain: GPO "Trusted Root Certification Authorities")
  Ubuntu/Debian:    sudo cp ca.crt /usr/local/share/ca-certificates/proctoring-ca.crt && sudo update-ca-certificates
                    Chrome/Chromium on Linux also: certutil -d sql:\$HOME/.pki/nssdb -A -t "C,," -n proctoring-ca -i ca.crt
  macOS:            sudo security add-trusted-cert -d -r trustRoot -k /Library/Keychains/System.keychain ca.crt
  Firefox:          about:preferences#privacy -> Certificates -> Import (or policy ImportEnterpriseRoots=true)
EOF
