# Backup, restore and point-in-time recovery

Targets (ТЗ §26, §28): **RPO ≤ 15 minutes**, **RTO ≤ 2 hours**, MySQL backup + binlog/PITR,
MinIO backup into a separate fault domain, restore procedures that are actually exercised.
Scripts: `infra/backup/` (host side) and the `backup-tools` image (profile `tools`: mc, age, gpg,
jq and `mysqlbinlog` 8.4 from the official Oracle tarball, pinned by SHA-256). The host needs only
docker (compose v2.24+), bash, coreutils, gzip, awk and flock.

## Layout of a backup root

One root per compose project, e.g. `/srv/proctoring-backups/proctoring` (never share a root
between stacks):

| Path | Content |
|---|---|
| `mysql/<stamp>.sql.gz.age` | `mysqldump --single-transaction --routines --triggers --events --source-data=2` of the application schema, gzip, encrypted |
| `binlog/<server_uuid>/binlog.NNNNNN.age` | closed binary logs, encrypted. One directory per MySQL `server_uuid`: a restored or re-created server starts a new directory, so file names of different servers never collide |
| `evidence/blobs/aa/<sha256>.age` | objects of the evidence bucket, **encrypted one by one** (identity photos are biometric data), content-addressed and shared by all stamps (no daily full copies) |
| `evidence/index.tsv` | cache (key, etag, size, mtime → sha256, Content-Type): only new/changed objects are downloaded |
| `stamps/<stamp>/evidence.tsv` | the objects that exist at `<stamp>` (key, sha256, size, Content-Type). Deleted objects are absent: the list has "mirror --remove" semantics |
| `stamps/<stamp>/revoked-references` | ids of the face references revoked by `<stamp>`; no person and no template can be derived from them |
| `stamps/<stamp>/meta` | project, MySQL version, `server_uuid`, dump binlog coordinates, encryption, object count/bytes, exact row counts taken right after the dump |
| `stamps/<stamp>/manifest.sha256` | SHA-256 of the dump, meta, evidence list and the binlogs archived in this run |

`<stamp>` is UTC, `YYYYMMDDTHHMMSSZ`. Evidence blobs are verified by content at restore time
(authenticated encryption, plaintext SHA-256 must equal the blob name).

## Encryption

- **age** (preferred): `BACKUP_AGE_RECIPIENT=age1…` (one or more public keys, space separated).
  The private identity is needed only for restores and must live off the application host (secret
  vault with documented access). Generate a key pair offline:
  `docker run --rm --entrypoint age-keygen proctoring-backup-tools:1.0.0 > backup-identity.txt`.
- **gpg** fallback: `BACKUP_GPG_PASSPHRASE_FILE=/etc/proctoring/backup-passphrase` (mode 0600,
  AES-256 symmetric); the same file is needed for restores.
- Without either the scripts refuse to run (`ALLOW_UNENCRYPTED_BACKUP=1` only for throw-away
  environments).

Credentials never appear on a command line (no `ps`/shell-history exposure): MySQL gets
`MYSQL_PWD` through `docker compose exec -e MYSQL_PWD`, mc gets `MC_HOST_<alias>` through `-e`,
keys/passphrases are read-only file mounts. `bash -x` is switched off by the scripts because it
would print those variables. Values come from the environment or from the stack's `.env`
(`docker compose config --environment`).

## Taking backups

```sh
cd /opt/proctoring
export COMPOSE_ENV_FILE=/opt/proctoring/.env        # COMPOSE_PROJECT_NAME is read from it (or export it)
BACKUP_AGE_RECIPIENT=age1... infra/backup/backup.sh /srv/proctoring-backups/proctoring
```

The project is **required and explicit** (`COMPOSE_PROJECT_NAME` in the environment or the env
file); the scripts never fall back to a default and print the project they act on. A run writes one
stamp atomically (partial files are removed on failure; a per-root `flock` prevents overlaps) and
prints the stamp on stdout.

Scheduling: install `infra/backup/backup.cron.example` as `/etc/cron.d/proctoring-backup` - every
15 minutes (RPO), retention (`BACKUP_RETENTION_DAYS`), daily off-host copy, weekly drill reminder.

Retention (`BACKUP_RETENTION_DAYS=N`) works over the **whole root**: stamps older than N days are
removed (the newest stamp is always kept), then binlogs that no kept stamp needs (files before the
oldest kept dump position of its server; directories of retired servers), then evidence blobs no
kept stamp references. The backup retention adds to the application retention
(`EVIDENCE_RETENTION_DAYS`, `IDENTITY_CHECK_RETENTION_DAYS`): a deleted identity photo disappears
from the backups after at most N days. Keep N within what the privacy policy allows.

Monitoring: with `BACKUP_METRICS_DIR` (node-exporter textfile directory of the `monitoring`
profile) each run writes `proctoring_backup_last_success_timestamp_seconds{project}`, duration,
dump size, object count and root size; a failed run writes
`proctoring_backup_last_failure_timestamp_seconds`. Alert `ProctoringBackupTooOld` fires when the
last success is older than 30 minutes.

Off-host copies (ТЗ §26 "separate fault domain"): everything in the root is already encrypted, so
`rclone sync --checksum` / `rsync` to another site or object storage is safe. The age identity is
never copied with the data.

MinIO server-side encryption (SSE-S3, `MINIO_KMS_SECRET_KEY`) and the backups are independent:
`mc` reads objects decrypted by MinIO, the scripts encrypt them again with the backup key, and a
restore uploads them into a bucket with default encryption, so objects are re-encrypted with
whatever KMS key the target MinIO has. Keep the KMS key in the vault anyway - without it the live
MinIO volume (and any volume snapshot) cannot be read. Verified: a backup of SSE-S3 objects lists
the plaintext SHA-256 of each object.

## Restore (total loss or logical corruption)

```sh
cd /opt/proctoring
alias dc='docker compose --env-file .env -p proctoring -f infra/docker/compose.yml'
dc stop api worker web                                   # never restore under running exams
dc up -d --wait mysql redis minio                        # after `down -v`: empty volumes
CONFIRM_RESTORE=proctoring BACKUP_AGE_IDENTITY_FILE=/secure/backup-identity.txt \
  infra/backup/restore.sh /srv/proctoring-backups/proctoring 20260929T101500Z
dc up -d --wait                                          # minio-init (app account), migrate, api, worker, web
curl -fsS https://exam.university.kz/api/v1/ready
```

`restore.sh` is destructive and gated:

- `CONFIRM_RESTORE` must repeat the compose project name (a restore can never hit another stack);
- the stamp's manifest is verified (`sha256sum --strict`) and every evidence blob of the stamp must
  exist - before anything is touched;
- it refuses while `api`/`worker` run (`ALLOW_RESTORE_WITH_ACTIVE_API=1` overrides - not
  recommended) and needs `mysql` (and `minio`) running.

Then it drops/recreates the database and loads the dump with `sql_log_bin=0` (the restore does not
pollute the new binlog), restores **exactly the objects listed for the stamp** (decrypted into
tmpfs, SHA-256 checked, uploaded with the original `Content-Type`), removes bucket objects that did
not exist at the stamp (`--keep-extra-objects` disables that) and finally runs
`evidence-reconcile.sh` (bucket vs database). Options: `--evidence-stamp S` (restore objects of
another stamp, e.g. the newest one before a PITR target), `--skip-evidence`, `--evidence-only`
(objects only, database untouched - used for MinIO KMS key rotation, deployment.md),
`--force-evidence`.

<a id="revoked-faces"></a>**Revoked face references stay revoked.** A dump taken before an administrator
reset a face (or a student withdrew consent) still holds the encrypted template. `restore.sh` and
`pitr.sh` read the lists of **all** stamps in the root and of the current database, if it still
answers, revoke those references again, wipe the templates and remove their photos. Not covered: a
reset after the last backup when the database is lost (RPO window; repeat those resets by hand from
the request log of the staff) and stamps written before this version (the script warns). Templates
stay in the encrypted dumps until `BACKUP_RETENTION_DAYS` removes them.

After a restore: sessions that were `IN_PROGRESS` are marked `TEMP_OFFLINE` by the worker's first
cycle and finalized after deadline + grace - inform the affected students and proctors. Redis is
not backed up (rate-limit counters, WebSocket fan-out, access-token denylist): if access tokens
issued after the backup must stop working, rotate `JWT_SECRET` (everyone signs in again).

## Point-in-time recovery

```sh
# 1. restore the last stamp BEFORE the incident (above, api/worker stay stopped)
# 2. dry run: decode the range, count events, show the last event time (UTC)
infra/backup/pitr.sh /srv/proctoring-backups/proctoring 20260929T101500Z --until '2026-09-29 10:14:00' --dry-run
# 3. apply
CONFIRM_RESTORE=proctoring BACKUP_AGE_IDENTITY_FILE=/secure/backup-identity.txt \
  infra/backup/pitr.sh /srv/proctoring-backups/proctoring 20260929T101500Z --until '2026-09-29 10:14:00'
# 4. objects vs database after the replay (removes e.g. photos deleted by retention in the meantime)
infra/backup/evidence-reconcile.sh --delete-orphans
# 5. start
dc up -d --wait
```

- `--until` is **UTC** (the tools container runs with `TZ=UTC`); `mysqlbinlog --stop-datetime`
  stops before the first event at or after that second.
- The binlogs of the server that produced the stamp (`binlog/<server_uuid>/`, from the dump's
  `SOURCE_LOG_FILE` on) are decrypted into a private working directory inside the backup root
  (mode 0700, deleted on exit), decoded **completely once** (a missing/corrupt file aborts before
  anything is applied), then streamed into MySQL with `sql_log_bin=0` and
  `--database=<application schema>`. No replay file is written.
- When the original server is still alive, run `backup.sh` first so its newest events are
  archived (it flushes and archives closed binlogs).
- Evidence uploaded between the evidence stamp and `--until` is not in any backup (RPO window);
  `evidence-reconcile.sh` lists such "missing" objects.

## Restore drill (record)

Run at least monthly on an isolated stack and after every change to the scripts, the MySQL image or
the compose file: back up → simulate total loss (`down -v`) → restore → PITR → reconcile → start →
compare row counts/`CHECKSUM TABLE` and object SHA-256/Content-Type with a snapshot taken before
the incident. Record date, operator, stamp, durations and findings.

**Drill 2026-09-29, stack `proctoring-f4` (test host, age encryption):** data: 39 tables, drill
users (Cyrillic names), a submitted and an in-progress session, answers, events, one 256 KiB
`video/webm` evidence clip and two `image/jpeg` identity photos in MinIO. After backup A: a new
question bank, retention deletion of one identity photo (row `deleted_at` + object removed), then
the "incident" `UPDATE users SET full_name='CORRUPTED'`, then backup B.

| Step | Duration |
|---|---|
| backup A (dump, 3 binlogs, 3 objects encrypted) | 2.5 s |
| backup B (incremental evidence: 0 downloaded, 2 reused) | 2.5 s |
| `down -v` (total loss) | 2.4 s |
| mysql/redis/minio healthy | 10.9 s |
| `restore.sh` stamp A (verify, MySQL, 3 objects, reconcile) | 3.3 s |
| `pitr.sh --dry-run` (14 events up to 08:50:57 UTC) | 0.9 s |
| `pitr.sh` apply | 1.1 s |
| `evidence-reconcile.sh --delete-orphans` (1 orphan: the photo deleted after A) | 1.2 s |
| `up migrate` + `up -d` + `/ready` 200 | 15.4 s |
| **total operations** | **≈ 38 s** (tiny data set; RTO for real volumes is dominated by dump import and object count) |

Result: the incident was not replayed (0 `CORRUPTED` rows), the post-backup bank and the
retention deletion were replayed, the deleted identity photo was removed again by reconciliation,
both remaining objects identical (SHA-256) with `Content-Type` preserved (`video/webm`,
`image/jpeg`). All 39 tables were identical to the pre-incident snapshot (row counts and
`CHECKSUM TABLE`) except the changes made by the worker's first cycle after the start
(`session.temp_offline` for the in-progress session, as designed). A backup after the restore wrote
its binlogs into a new `binlog/<new server_uuid>/` directory (no collision); a retention run pruned
the old stamps, the retired server's binlog directory, binlogs before the oldest kept position and
the unreferenced blob of the deleted photo.

## Residual risks

- MySQL and MinIO are single-node in the compose pilot; the binlog lives on the MySQL volume until
  the next run archives it (≤ 15 min). Ship the backup root off-host continuously.
- Evidence uploaded after the last run is lost on total loss (RPO = backup interval); MinIO
  replication/versioning to a second site closes this gap (docs/operations/scaling.md).
- Restores stop the application; there is no online restore. Schedule outside exam windows.
