#!/bin/sh
# Disposable Samba AD. Only synthetic identities. Nothing is published on the host.
set -eu
umask 077
export LC_ALL=C.UTF-8
conf=/run/lab/etc/smb.conf
mkdir -p /run/lab
samba-tool domain provision --realm=AD.DEV.EXAMPLE.EDU --domain=DEVLAB \
  --server-role=dc --dns-backend=SAMBA_INTERNAL --host-name=dc \
  --host-ip="$(hostname -i | cut -d' ' -f1)" --targetdir=/run/lab \
  --option='posix:eadb=/run/lab/eadb.tdb' \
  --adminpass="Adm!$(openssl rand -hex 28)" >/run/provision.log 2>&1 || {
  echo 'Could not provision the synthetic AD. Inspect /run/provision.log locally.'
  sleep 60
  exit 1
}
sed -i '/^\[global\]/a\    server services = ldap\n    tls enabled = yes\n    tls certfile = /certs/dc.crt\n    tls keyfile = /run/dc.key\n    tls cafile = /certs/dc.crt' "$conf"
for ou in Students Teachers; do samba-tool ou create "OU=$ou" -s "$conf"; done
samba-tool user create reader "$LAB_READER" -s "$conf"
while read -r login name family ou; do
  samba-tool user create "$login" "$LAB_LOGIN" --userou="OU=$ou" --given-name="$name" \
    --surname="$family" --mail-address="$login@ad.dev.example.edu" -s "$conf"
done <<'PEOPLE'
student01 Алия Тестова Students
student02 Ерлан Тестов Students
student03 Айдана Үлгі Students
student04 Арман Үлгі Students
teacher01 Дана Примерова Teachers
PEOPLE
install -m 0600 /certs/dc.key /run/dc.key
unset LAB_READER LAB_LOGIN
exec samba --foreground --no-process-group --debug-stdout -s "$conf"
