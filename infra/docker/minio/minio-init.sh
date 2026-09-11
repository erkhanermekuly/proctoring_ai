#!/bin/sh
# Инициализация MinIO (ТЗ §21): приватные buckets, versioning, lifecycle-retention.
set -eu
MC="mc"
$MC alias set local http://minio:9000 "$MINIO_ACCESS_KEY" "$MINIO_SECRET_KEY" >/dev/null

for b in "$BUCKET_EVIDENCE" "$BUCKET_EXPORTS" "$BUCKET_TEMP" "$BUCKET_AVATARS"; do
  $MC mb --ignore-existing "local/$b"
  $MC anonymous set none "local/$b"
done

# Versioning: защита evidence/exports от случайного удаления (Object Lock — опционально, см. README)
$MC version enable "local/$BUCKET_EVIDENCE"
$MC version enable "local/$BUCKET_EXPORTS"

# Lifecycle: temp — 1 день, exports — 30 дней; evidence — по retention policy сервиса (worker.tasks.retention)
$MC ilm rule add "local/$BUCKET_TEMP" --expire-days 1 2>/dev/null || $MC ilm rule ls "local/$BUCKET_TEMP" >/dev/null
$MC ilm rule add "local/$BUCKET_EXPORTS" --expire-days 30 --noncurrent-expire-days 7 2>/dev/null || $MC ilm rule ls "local/$BUCKET_EXPORTS" >/dev/null
$MC ilm rule add "local/$BUCKET_EVIDENCE" --noncurrent-expire-days 30 2>/dev/null || true

# Сервисный пользователь API с ограниченной политикой (root-ключи только для init/backup)
cat > /tmp/api-policy.json <<POLICY
{
  "Version": "2012-10-17",
  "Statement": [
    {"Effect": "Allow", "Action": ["s3:ListBucket", "s3:GetBucketLocation"],
     "Resource": ["arn:aws:s3:::$BUCKET_EVIDENCE", "arn:aws:s3:::$BUCKET_EXPORTS", "arn:aws:s3:::$BUCKET_TEMP", "arn:aws:s3:::$BUCKET_AVATARS"]},
    {"Effect": "Allow", "Action": ["s3:GetObject", "s3:PutObject", "s3:DeleteObject", "s3:AbortMultipartUpload", "s3:ListMultipartUploadParts"],
     "Resource": ["arn:aws:s3:::$BUCKET_EVIDENCE/*", "arn:aws:s3:::$BUCKET_EXPORTS/*", "arn:aws:s3:::$BUCKET_TEMP/*", "arn:aws:s3:::$BUCKET_AVATARS/*"]}
  ]
}
POLICY
$MC admin policy create local proctoring-api /tmp/api-policy.json >/dev/null 2>&1 || true
echo "[minio-init] buckets ready: $BUCKET_EVIDENCE $BUCKET_EXPORTS $BUCKET_TEMP $BUCKET_AVATARS"
