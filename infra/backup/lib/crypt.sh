#!/usr/bin/env bash
# Runs INSIDE the backup-tools container. Stream encryption/decryption stdin -> stdout.
#   crypt.sh encrypt          mode from $ENCRYPTION (age recipients: $BACKUP_AGE_RECIPIENT,
#                             gpg passphrase: /run/secrets/backup-passphrase)
#   crypt.sh decrypt MODE     MODE age (identity /run/secrets/backup-identity) | gpg | none
# Sourcing the file only defines the functions (used by evidence-*.sh).
set -euo pipefail

encrypt_stream() {
  case "${ENCRYPTION:?ENCRYPTION is not set}" in
    age)
      local -a recipients=() args=()
      read -r -a recipients <<<"${BACKUP_AGE_RECIPIENT:?BACKUP_AGE_RECIPIENT is not set}"
      local recipient
      for recipient in "${recipients[@]}"; do args+=(-r "$recipient"); done
      age "${args[@]}"
      ;;
    gpg)
      gpg --batch --quiet --yes --no-tty --symmetric --cipher-algo AES256 --pinentry-mode loopback \
        --passphrase-file /run/secrets/backup-passphrase --output -
      ;;
    none) cat ;;
    *) echo "unknown ENCRYPTION=$ENCRYPTION" >&2; return 1 ;;
  esac
}

decrypt_stream() {
  case "$1" in
    age) age -d -i /run/secrets/backup-identity ;;
    gpg)
      gpg --batch --quiet --no-tty --decrypt --pinentry-mode loopback \
        --passphrase-file /run/secrets/backup-passphrase
      ;;
    none) cat ;;
    *) echo "unknown encryption mode: $1" >&2; return 1 ;;
  esac
}

if [ "${BASH_SOURCE[0]}" = "$0" ]; then
  case "${1:-}" in
    encrypt) encrypt_stream ;;
    decrypt) decrypt_stream "${2:?decrypt needs a mode}" ;;
    *) echo "usage: crypt.sh encrypt | decrypt age|gpg|none" >&2; exit 2 ;;
  esac
fi
