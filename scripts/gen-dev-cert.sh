#!/usr/bin/env bash
# Самоподписанный сертификат для стенда разработки (ТЗ §22 — только для dev).
#
# Нужен, чтобы проверка оборудования перед экзаменом работала: getUserMedia
# (камера/микрофон/экран) браузер отдаёт только в secure context.
#
# Использование:  scripts/gen-dev-cert.sh [дополнительный-хост-или-IP ...]
# По умолчанию в сертификат попадают localhost, 127.0.0.1, ::1 и IPv4 машины.
set -euo pipefail

cert_dir="$(cd "$(dirname "$0")/.." && pwd)/infra/docker/nginx/certs"
mkdir -p "$cert_dir"
crt="$cert_dir/dev-fullchain.pem"
key="$cert_dir/dev-privkey.pem"

if [[ -s "$crt" && -s "$key" && "${FORCE:-0}" != "1" ]]; then
  echo "Сертификат уже есть: $crt (перевыпустить: FORCE=1 $0)"
  openssl x509 -in "$crt" -noout -subject -enddate -ext subjectAltName
  exit 0
fi

dns=("localhost")
ips=("127.0.0.1" "::1")
while read -r ip; do [[ -n "$ip" ]] && ips+=("$ip"); done < <(hostname -I 2>/dev/null | tr ' ' '\n' | grep -E '^[0-9]+\.' || true)
for extra in "$@"; do
  if [[ "$extra" =~ ^[0-9.]+$ || "$extra" == *:* ]]; then ips+=("$extra"); else dns+=("$extra"); fi
done

san=""
for d in "${dns[@]}"; do san+="DNS:$d,"; done
for i in "${ips[@]}"; do san+="IP:$i,"; done
san="${san%,}"

echo "Выпускаю сертификат на 825 дней для: $san"
openssl req -x509 -newkey rsa:2048 -sha256 -days 825 -nodes \
  -keyout "$key" -out "$crt" \
  -subj "/C=KZ/O=Proctoring (development)/CN=proctoring-dev" \
  -addext "subjectAltName=$san" \
  -addext "keyUsage=digitalSignature,keyEncipherment" \
  -addext "extendedKeyUsage=serverAuth" 2>/dev/null

chmod 600 "$key"
chmod 644 "$crt"
echo "Готово: $crt"
