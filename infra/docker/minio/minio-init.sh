#!/bin/sh
# One-shot MinIO initialisation (compose service `minio-init`, image ${MC_IMAGE}).
#
# Idempotent; safe to re-run after changing MINIO_SECRET_KEY (rotates the app secret):
#   1. waits until MinIO answers;
#   2. creates the private evidence bucket (no anonymous access);
#   3. creates/updates the bucket-scoped policy `proctoring-app` (object CRUD + listing of this
#      bucket only, no admin API, no other buckets);
#   4. creates/updates the application account MINIO_ACCESS_KEY/MINIO_SECRET_KEY and attaches
#      the policy - the API and worker never receive the MinIO root credentials;
#   5. optionally enables default server-side encryption (SSE-S3) when MINIO_KMS_SECRET_KEY is
#      configured on the server (MINIO_BUCKET_SSE=on).
#
# Secrets are read from the environment only: root credentials travel in MC_HOST_root, the app
# secret is written to mc on stdin (shell builtin printf), so nothing appears in argv / `ps`.
set -eu

fail() { echo "minio-init: $*" >&2; exit 1; }

: "${MINIO_ROOT_USER:?MINIO_ROOT_USER is required}"
: "${MINIO_ROOT_PASSWORD:?MINIO_ROOT_PASSWORD is required}"
: "${MINIO_APP_ACCESS_KEY:?MINIO_APP_ACCESS_KEY is required}"
: "${MINIO_APP_SECRET_KEY:?MINIO_APP_SECRET_KEY is required}"
bucket=${MINIO_EVIDENCE_BUCKET:-proctoring-evidence}
endpoint=${MINIO_ENDPOINT:-minio:9000}
policy=${MINIO_APP_POLICY:-proctoring-app}
scheme=http
[ "${MINIO_SECURE:-false}" = "true" ] && scheme=https

url_safe() {
  case "$1" in
    *[!A-Za-z0-9._~-]*|'') return 1 ;;
    *) return 0 ;;
  esac
}
url_safe "$MINIO_ROOT_USER" && url_safe "$MINIO_ROOT_PASSWORD" \
  || fail "MINIO_ROOT_USER/MINIO_ROOT_PASSWORD must be URL-safe ([A-Za-z0-9._~-]); generate them with 'openssl rand -hex'"
url_safe "$MINIO_APP_ACCESS_KEY" || fail "MINIO_ACCESS_KEY must match [A-Za-z0-9._~-]+"
[ "${#MINIO_APP_SECRET_KEY}" -ge 8 ] || fail "MINIO_SECRET_KEY must have at least 8 characters"
[ "$MINIO_APP_ACCESS_KEY" != "$MINIO_ROOT_USER" ] \
  || fail "MINIO_ACCESS_KEY must differ from MINIO_ROOT_USER (the API must not use the root account)"
echo "$bucket" | grep -Eq '^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$' || fail "unexpected bucket name: $bucket"
echo "$policy" | grep -Eq '^[A-Za-z0-9_.-]+$' || fail "unexpected policy name: $policy"

MC_HOST_root="$scheme://$MINIO_ROOT_USER:$MINIO_ROOT_PASSWORD@$endpoint"
export MC_HOST_root
unset MINIO_ROOT_PASSWORD

attempt=0
until mc ready root >/dev/null 2>&1; do
  attempt=$((attempt + 1))
  [ "$attempt" -lt 60 ] || fail "MinIO at $endpoint is not ready after 60 attempts"
  sleep 2
done

mc mb --ignore-existing "root/$bucket" >/dev/null
mc anonymous set none "root/$bucket" >/dev/null

umask 077
policy_file=$(mktemp)
trap 'rm -f "$policy_file"' EXIT
cat > "$policy_file" <<EOF
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": ["s3:GetBucketLocation", "s3:ListBucket", "s3:ListBucketMultipartUploads"],
      "Resource": ["arn:aws:s3:::$bucket"]
    },
    {
      "Effect": "Allow",
      "Action": ["s3:GetObject", "s3:PutObject", "s3:DeleteObject",
                 "s3:AbortMultipartUpload", "s3:ListMultipartUploadParts"],
      "Resource": ["arn:aws:s3:::$bucket/*"]
    }
  ]
}
EOF
mc admin policy create root "$policy" "$policy_file" >/dev/null

# `mc admin user add ALIAS` reads the access key and the secret key from stdin (two lines).
printf '%s\n%s\n' "$MINIO_APP_ACCESS_KEY" "$MINIO_APP_SECRET_KEY" | mc admin user add root >/dev/null
unset MINIO_APP_SECRET_KEY

# `policyName` lists the attached policies (comma separated); match the exact name only.
policy_attached() {
  mc admin user info root "$MINIO_APP_ACCESS_KEY" --json \
    | grep -Eq "\"policyName\":\"([^\"]*,)?${policy}(,[^\"]*)?\""
}
if ! policy_attached; then
  mc admin policy attach root "$policy" --user "$MINIO_APP_ACCESS_KEY" >/dev/null
fi
policy_attached || fail "policy $policy is not attached to the application account"

if [ "${MINIO_BUCKET_SSE:-off}" = "on" ]; then
  mc encrypt set sse-s3 "root/$bucket" >/dev/null
  sse="sse-s3"
else
  sse=off
fi

echo "minio-init: bucket=$bucket (private) policy=$policy account=$MINIO_APP_ACCESS_KEY sse=$sse"
