# Deployment runbook (pilot: Docker Compose)
See [DEV and PROD on separate hosts](dev-prod.md) for the isolated development setup and release checklist.

The pilot target is Docker Compose (`infra/docker/compose.yml`); production at scale is
Kubernetes (ТЗ §6, §24, §31). This runbook covers the compose stack: components and exposure,
configuration, first run, least privilege, upgrades and air-gapped installation. TLS, backups,
monitoring and scaling have their own documents in this directory.

## Components and network exposure

| Service | Role | Networks | Published |
|---|---|---|---|
| `web` | nginx-unprivileged gateway: TLS (1.2/1.3, HTTP/2, HSTS), SPA, `/api/v1` reverse proxy (REST + WebSocket); **fixed address** `WEB_IPV4_ADDRESS` | `edge` | `443→8443`, `80→8080` (301 to https) |
| `api` | FastAPI/uvicorn, JSON logs, metrics on internal `:9100` | `edge`, `backend` | none |
| `worker` | maintenance loop (`python -m app.observability … app.maintenance`): auto-submit after deadline + grace, offline policy, retention; heartbeat file + metrics `:9100` | `backend` | none |
| `migrate` | one-shot `alembic upgrade head` with the MySQL root account | `backend` | none |
| `minio-init` | one-shot: private bucket, bucket-scoped policy, application account | `backend` | none |
| `bootstrap` | profile `bootstrap`: organization, roles, first administrator | `backend` | none |
| `mysql` | MySQL 8.4, binlog for PITR (ROW format, the 8.4 default), runtime account with DML only | `backend` | none |
| `redis` | Redis 7.4, password, AOF, `noeviction` | `backend` | none |
| `minio` | private object storage, built from source, uid 10001 | `backend` | none |
| `llm` | profile `ai`: local llama.cpp model on CPU (OpenAI-compatible `/v1`, no egress) | `backend` | none |
| `question-ai` | profiles `ai` and `ai-external`: AI question generation jobs (`python -m app.question_generation --loop`); the only holder of `AI_QUESTIONS_API_KEY`; `edge` for outbound HTTPS to an external model (alem.ai) | `backend`, `edge` | none |
| `backup-tools` | profile `tools`: mc, age, gpg, jq, mysqlbinlog 8.4 for `infra/backup/*.sh` | `backend` | none |
| `prometheus`, `alertmanager`, `grafana`, `node-exporter` | profile `monitoring` ([monitoring.md](monitoring.md)) | `monitoring` (+`backend` for Prometheus) | loopback only |

- `backend` is an **internal** network (no outbound traffic); the gateway is not attached to it
  and cannot reach MySQL/Redis/MinIO. The API reaches external systems (LMS/LDAP) through `edge`.
- The API trusts `X-Forwarded-*` only from the gateway address (`FORWARDED_ALLOW_IPS`, default
  `WEB_IPV4_ADDRESS`), and nginx overwrites `X-Forwarded-For` with the client address, so client
  IPs in the audit log and in login rate limits cannot be spoofed (verified: a spoofed
  `X-Forwarded-For: 203.0.113.77` through the gateway and a direct request to `api:8000` from
  another container are both recorded with the real peer address).
- Every container: memory, CPU and PID limits, json-file log rotation (20 MB × 5), UTC;
  application containers additionally `init`, `no-new-privileges`, `cap_drop: ALL`, non-root,
  and `read_only` root filesystems where possible (`web`, `worker`, jobs, `minio`).
- Healthchecks: `api` → `GET /api/v1/health`; `worker` → age of `WORKER_HEARTBEAT_FILE`
  (< `WORKER_HEALTH_MAX_AGE_SECONDS`, 300 s); `web` → `/healthz`; `minio` →
  `/minio/health/live`; jobs have none. `GET /api/v1/ready` checks MySQL, Redis **and MinIO**
  (2 s timeouts, one probe at a time) and answers 503 with the failing dependency.
- `/api/v1/docs` and `/api/v1/openapi.json` exist only when `APP_ENV != production`.

## Prerequisites

- Linux host, Docker Engine 24+ with Compose v2.24+ (`--wait`, `!reset`, `config --environment`).
- Ports 443/80 free (or other values in `WEB_HTTPS_PUBLISH`/`WEB_HTTP_PUBLISH`).
- A TLS certificate for the name/IP students use ([tls.md](tls.md)): university CA, Let's Encrypt,
  or `infra/tls/make-dev-cert.sh` for a pilot.
- Internet access for the first build (Docker Hub for pinned base images, GitHub + proxy.golang.org
  for the MinIO/mc sources, deb.debian.org/cdn.mysql.com for the backup tools), or a release
  bundle for air-gapped hosts (below). `minio/minio` and `minio/mc` are **no longer published** by
  upstream (images and binaries): the stack builds them from pinned source tags
  (`infra/docker/minio/Dockerfile`: tag + commit SHA verified, Go modules verified by `go.sum`).
- A unique compose project name per stack on the host (`COMPOSE_PROJECT_NAME` in `.env` and/or
  `-p`): volumes and networks are named after it. Check `docker compose ls` and
  `docker network ls` before the first start; the default subnets are `172.28.0.0/24`,
  `172.28.1.0/24`, `172.28.2.0/24` (`PROCTORING_*SUBNET`) and must not overlap existing networks.

## Configuration (`.env`)

```sh
infra/scripts/generate-env.sh .env      # copies .env.example, generates every secret (mode 0600)
```

`.env.example` documents every variable of the stack and every field of `app.config.Settings`
with **production defaults** (`APP_ENV=production`, `COOKIE_SECURE=true`, `WEB_TLS=on`). Review at
least `COMPOSE_PROJECT_NAME`, `BOOTSTRAP_*`, `WEB_*` ports/TLS, `TRUSTED_PROXY_CIDRS`,
`LOGIN_IP_RATE_LIMIT_PER_MINUTE` (a computer lab behind NAT is one IP) and the retention days.
Compose refuses to render while a required secret is empty. Always pass the file explicitly
(`--env-file .env`): the compose project directory is `infra/docker`, a repository-root `.env`
is not read implicitly.

Manual generation: `openssl rand -hex 32` (passwords, `JWT_SECRET`, `SHUFFLE_KEY`,
`MINIO_*`), `openssl rand -base64 32 | tr '+/' '-_'` (`INTEGRATION_ENCRYPTION_KEY`, Fernet).

## First run

```sh
cd /opt/proctoring
alias dc='docker compose --env-file .env -p proctoring -f infra/docker/compose.yml'   # -p = COMPOSE_PROJECT_NAME
infra/scripts/generate-env.sh .env && vi .env
infra/tls/make-dev-cert.sh --dns exam.university.kz --ip 192.0.2.26   # or install real certificates
sudo chown 101:101 infra/tls/certs/tls.key && sudo chmod 0400 infra/tls/certs/tls.key
dc up -d --build --wait            # build (first time ~10 min: MinIO from source), mysql/redis/minio,
                                   # minio-init + migrate (one-shot), then api, worker, web
read -rs BOOTSTRAP_ADMIN_PASSWORD && export BOOTSTRAP_ADMIN_PASSWORD   # never on the command line
dc --profile bootstrap run --rm bootstrap && unset BOOTSTRAP_ADMIN_PASSWORD
curl -fsS https://exam.university.kz/api/v1/ready
```

First sign-in: open `https://<host>/`, enter the **organization** `BOOTSTRAP_ORGANIZATION_SLUG`
(default `university`), `BOOTSTRAP_ADMIN_EMAIL` and the password typed above. The bootstrap
administrator must change the password immediately (`PASSWORD_CHANGE_REQUIRED`) and then enrol
TOTP MFA (`MFA_ENROLLMENT_REQUIRED` for `ADMINISTRATOR`/`EXAM_COMMITTEE`): scan the QR code with an
authenticator app, confirm a code and store the recovery codes offline. Only then the
administration pages open.

Bootstrap is idempotent: re-running it without `BOOTSTRAP_ADMIN_PASSWORD` (after upgrades) only
adds new permissions to the system roles; the password is required only when the administrator
does not exist yet.

## Least privilege

| Credential | Who gets it |
|---|---|
| MySQL root (`MYSQL_ROOT_PASSWORD`, `MIGRATION_DATABASE_URL`) | `mysql`, `migrate`, backup scripts |
| MySQL runtime account `MYSQL_USER` (`SELECT, INSERT, UPDATE, DELETE` on the application schema only) | `api`, `worker`, `bootstrap` |
| MinIO root (`MINIO_ROOT_USER/PASSWORD`) | `minio`, `minio-init`, backup scripts |
| MinIO application account `MINIO_ACCESS_KEY/SECRET_KEY` (policy `proctoring-app`: object CRUD + listing of `MINIO_EVIDENCE_BUCKET` only; no bucket creation, no admin API) | `api`, `worker` |
| MinIO KMS key `MINIO_KMS_SECRET_KEY` (server-side encryption) | `minio` only |

The runtime MySQL account is created by `infra/docker/mysql/initdb.d/10-proctoring-grants.sh`
on the first start of an empty data directory (the stack does not pass `MYSQL_USER` to the MySQL
image, which would grant `ALL PRIVILEGES`). The application therefore cannot run DDL or drop the
audit-immutability triggers. `minio-init` (idempotent) creates the bucket (private), the policy and
the account; re-run it after rotating `MINIO_SECRET_KEY`: `dc up minio-init && dc restart api worker`.

## Server-side encryption of objects (SSE-S3)

ТЗ §21 requires server-side encryption of evidence. MinIO runs with its built-in single-key KMS
(`MINIO_KMS_SECRET_KEY=<name>:<base64 of 32 random bytes>`, generated by `generate-env.sh`, or
`echo "proctoring-sse:$(openssl rand -base64 32)"`), and `minio-init` sets the bucket's default
encryption to SSE-S3 (`MINIO_BUCKET_SSE=on`): every new object - evidence clips, identity photos,
attachments, answer files - is stored encrypted (AES-256, per-object keys sealed by the KMS key).
Reads through the API are transparent. Verified on the test stack: `mc stat` of an object uploaded
by the API reports `Encryption: SSE-S3` (`X-Amz-Server-Side-Encryption: AES256`), the stored
part on the volume is ciphertext (the WebM magic `1a 45 df a3` of the plaintext is gone), and
`/api/v1/media/<token>` still returns the original bytes (SHA-256 equal, `Range` → 206).

**Key custody.** Store `MINIO_KMS_SECRET_KEY` in the secrets vault the moment it is generated,
separately from the backups. Losing it makes every object on the MinIO volume unreadable (volume
snapshots are useless without it). Backups written by `infra/backup/backup.sh` contain the objects
decrypted by MinIO and re-encrypted with the backup age/gpg key, so they can be restored into a
MinIO with any KMS key.

**Rotation** (the built-in KMS has one key and no online re-keying; outside exam windows):

```sh
dc stop api worker web
stamp=$(infra/backup/backup.sh /srv/proctoring-backups/proctoring)      # fresh stamp: every object
dc rm -sf minio
docker run --rm -v proctoring_minio-data:/from -v proctoring_minio-data-old:/to alpine:3.20 cp -a /from/. /to/
docker volume rm proctoring_minio-data                                   # keep ..._minio-data-old until verified
vi .env                                                                   # new MINIO_KMS_SECRET_KEY (old one stays in the vault)
dc up -d --wait minio && dc up minio-init
CONFIRM_RESTORE=proctoring BACKUP_AGE_IDENTITY_FILE=/secure/backup-identity.txt \
  infra/backup/restore.sh /srv/proctoring-backups/proctoring "$stamp" --evidence-only
dc up -d --wait
```

`--evidence-only` restores exactly the objects of the stamp (checksums verified, Content-Type
preserved, re-encrypted with the new key) and leaves the database untouched. For rotation without
downtime use MinIO KES with an external KMS (e.g. HashiCorp Vault) - recommended for the production
(Kubernetes) target.

**Objects written before SSE was enabled** stay readable and unencrypted until retention deletes
them. To encrypt them immediately (in place, content and Content-Type unchanged):

```sh
export MC_HOST_root="http://<MINIO_ROOT_USER>:<MINIO_ROOT_PASSWORD>@minio:9000"   # from .env, typed into the shell only
dc --profile tools run --rm -T -e MC_HOST_root backup-tools bash -c \
  'mc ls --recursive --json root/proctoring-evidence | jq -r "select(.type==\"file\") | .key" |
   while read -r k; do mc cp --quiet --enc-s3 root/proctoring-evidence "root/proctoring-evidence/$k" "root/proctoring-evidence/$k"; done'
unset MC_HOST_root
```

## Upgrades

1. Take a backup and note the stamp: `infra/backup/backup.sh /srv/proctoring-backups/<project>`.
2. Get the new release (git checkout of a tag, or unpack a bundle) and set the new `APP_VERSION`.
3. Prefer a window without running exams (compose recreates containers; clients retry autosave
   and events, WebSocket reconnects).
4. `dc up -d --build --wait`: `migrate` runs first; `api`/`worker` start only after it succeeds.
   Migrations stay backward compatible with the previous API version.
5. Re-run bootstrap to grant new permissions to the system roles:
   `dc --profile bootstrap run --rm bootstrap` (no password needed).
6. Verify `/api/v1/ready`, a login and one exam; keep the previous images for a rollback.

**Rollback.** `APP_VERSION=<previous> dc up -d` is enough only if the release added no migration.
Otherwise the previous `migrate` stops with `Can't locate revision identified by '<revision>'` and
the API does not start. In that case use one of these:

- **Keep the new schema** (fastest, no data is lost; step 4 explains why it works). Set the previous
  `APP_VERSION`, then start the application without `migrate`; add `question-ai` if it runs:
  `dc up -d --no-build --no-deps --wait api worker web`. Until the next upgrade use `--no-deps`
  every time: a plain `dc up -d` runs the previous `migrate` again and fails.
- **Return the schema too.** Take a backup: a downgrade drops the new tables and columns with their
  data. While `.env` still names the new `APP_VERSION`, stop the application with
  `dc stop api worker` (and `question-ai` if it runs) and downgrade to the last migration of the
  previous release, the newest file in its `apps/api/migrations/versions`:
  `dc run --rm --no-deps -T migrate alembic downgrade <revision>`. Then set the previous
  `APP_VERSION` and run `dc up -d --no-build --wait`.
- **Restore the backup** if the data itself is damaged ([backup-restore.md](backup-restore.md)).

**Upgrading from a release before migration 0012 (exam staff scope).** Teachers and proctors now
see only exams they own or are assigned to (`exam_staff`); 0012 creates the table empty. After
the upgrade assign the staff of running/upcoming exams: *Exam management → Staff* in the UI or
`POST /api/v1/exams/{exam_id}/staff {"user_ids": [...], "role": "PROCTOR"|"TEACHER"}`.
Administrators and the exam committee keep access to every exam (`exams.oversee`).

**One-time steps when upgrading a stack created before this infrastructure revision**
(single `default` network, root MinIO account in the API, `ALL PRIVILEGES` runtime DB account,
official MinIO image running as root):

1. `dc down` (no `-v`!): the network layout changed and the old `default` network uses the same
   address range.
2. `.env`: move the old `MINIO_ACCESS_KEY`/`MINIO_SECRET_KEY` values to `MINIO_ROOT_USER` /
   `MINIO_ROOT_PASSWORD`; set a new `MINIO_ACCESS_KEY` (e.g. `proctoring-api`) and a new
   `MINIO_SECRET_KEY`; generate `MINIO_KMS_SECRET_KEY` (and put it into the vault); delete
   `MINIO_PUBLIC_ENDPOINT`/`MINIO_PUBLIC_SECURE` (downloads go through `/api/v1/media/<token>`);
   add the TLS/`WEB_*` settings, `APP_ENV=production`, `COOKIE_SECURE=true`; compare with
   `.env.example` for new variables.
3. The MinIO data volume was written by root; the new image runs as uid 10001:
   ```sh
   dc build minio
   # image = MINIO_IMAGE from .env (default proctoring-minio:RELEASE.2025-10-15T17-29-55Z)
   docker run --rm --user 0 --entrypoint chown -v <project>_minio-data:/data \
     proctoring-minio:RELEASE.2025-10-15T17-29-55Z -R 10001:10001 /data
   ```
4. Start MySQL and reduce the runtime account to DML (idempotent script, password via stdin):
   ```sh
   dc up -d --wait mysql
   dc exec -T mysql /docker-entrypoint-initdb.d/10-proctoring-grants.sh
   ```
5. Continue with `dc up -d --build --wait` and the bootstrap re-run above; then encrypt the objects
   written before SSE (command in "Server-side encryption" above).

## AI question generation (alem.ai or a local model)

Teachers generate single-choice questions for a bank from a topic (`question-ai` worker, any
OpenAI-compatible `/chat/completions`). Sent to the model: topic, language and up to 25 existing
question texts of the bank unless `AI_QUESTIONS_SEND_BANK_QUESTIONS=false` (no student data). Set in
`.env`:

```sh
# External service alem.ai (Kazakhstan), model qwen3-8; no local model container
COMPOSE_PROFILES=ai-external
AI_QUESTIONS_BASE_URL=https://llm.alem.ai/v1
AI_QUESTIONS_MODEL=qwen3-8
AI_QUESTIONS_API_KEY=<personal key from alem.ai>   # secret: .env only (chmod 600)
AI_QUESTIONS_REASONING_TOKENS=4096        # Qwen3 thinks first: budget so the answer is not cut off
AI_QUESTIONS_TIMEOUT_SECONDS=180
AI_QUESTIONS_SEND_BANK_QUESTIONS=false     # bank questions stay on the server (exam confidentiality)
```

then `dc up -d --wait` (recreates `api` and `question-ai`) and check the connection:
`dc exec question-ai python -m app.question_generation --check` (prints one generated question;
exit code 1 and `MODEL_AUTH` for a rejected key). Qwen3 "thinks" before answering: with the reasoning
budget 5 questions take ~12–20 s and the answer keys were correct in 10/10 measured questions; without
the budget reasoning uses up `max_tokens` and batches are cut off. Faster but less accurate (11/15
correct keys, ~6 s): `AI_QUESTIONS_REASONING_TOKENS=0` and
`AI_QUESTIONS_EXTRA_BODY='{"chat_template_kwargs": {"enable_thinking": false}}'`. The host must allow
outbound HTTPS (443) from the `edge` network to `llm.alem.ai`.

Switching from the local model: after `dc up -d --wait` with `COMPOSE_PROFILES=ai-external`, remove
the no longer used container: `dc --profile ai stop llm && dc --profile ai rm -f llm` (frees
3 CPU / 3 GB). The local model (`COMPOSE_PROFILES=ai`, `AI_QUESTIONS_BASE_URL=http://llm:8080/v1`,
`infra/scripts/fetch-llm-model.sh`) remains available for hosts without Internet access.

Failures are shown to the teacher by code: `MODEL_UNAVAILABLE` (network, 429, 5xx — retried up to
5 times with a growing pause or `Retry-After`), `MODEL_AUTH` (401/403 — stops at once, check the key),
`MODEL_FORMAT`, `NO_USABLE_QUESTIONS`, `NOT_CONFIGURED` (empty URL or invalid
`AI_QUESTIONS_EXTRA_BODY`). Provider error bodies go to the `question-ai` log with the key masked.

## University Active Directory sign-in

Students and teachers sign in with their own university login and AD password (`ivanov`,
`KAZTBU\ivanov` or `ivanov@university.example.org`); local accounts (administrators, proctors, accounts created
by e-mail) keep working. The api binds with a read-only service account, finds the person, then
checks the password by binding as that person (`app/ad_auth.py`). LDAPS only (636), the certificate
and the controller name are always verified. On the first sign-in an account is created with the
role taken from the container of the AD record (`AD_STUDENT_DN` → student, `AD_TEACHER_DN` → teacher;
records elsewhere are refused with `AD_ACCOUNT_NOT_ALLOWED` unless an administrator created the
account). An existing account with the same e-mail is linked: its temporary password stops working,
and from then on only an administrator (not the teacher who created it) can issue it a password.
Teachers can also find students in `AD_STUDENT_DN` (ANR search by login, surname or name; at most 20
results, 30 searches a minute per teacher) and add them to their groups before the first sign-in
(`/admin/groups/{id}/directory-students`); those accounts are created with the STUDENT role, no local
password and the same "linked to the directory" rule. The search is off when `AD_STUDENT_DN` is empty.

```sh
AD_HOST=dc1.university.example.org                          # several controllers: comma separated
AD_CA_CERT_FILE=/etc/proctoring/ad/university-CA.pem  # infra/ad/ is mounted read-only into api
AD_BASE_DN=OU=University,DC=university,DC=example,DC=org
AD_BIND_DN=<service account UPN>
AD_BIND_PASSWORD=<service account password>        # secret: .env only (chmod 600), api only
AD_EMAIL_DOMAIN=university.example.org
AD_STUDENT_DN=OU=Students,OU=University,DC=university,DC=example,DC=org
AD_TEACHER_DN=OU=Staff,OU=University,DC=university,DC=example,DC=org
AD_ORGANIZATION_SLUG=university
```

then `dc up -d --no-deps api`. The `api` container needs TCP 636 to the controllers through the
`edge` network. Errors: wrong login or password — the usual 401; expired AD password
`AD_PASSWORD_EXPIRED`, locked or disabled `AD_ACCOUNT_LOCKED`; controllers unreachable or the
service account rejected — 503 `DIRECTORY_UNAVAILABLE` (the api log says which). Sign-ins through
AD are audited as `auth.login_succeeded` with `method: active_directory`, accounts created as `user.created`
with `source: active_directory`. A failed sign-in is `auth.login_failed` with the reason in `new_values`:
`AD_INVALID_PASSWORD` (the controller rejected the password; `directory_login` is the AD record found,
`ad_code` the controller's sub-code, `52e` = wrong password), `AD_LOGIN_NOT_FOUND`, `AD_LOGIN_AMBIGUOUS`
or a refusal code above. The user always sees the same 401, so the response does not reveal whether a
login exists.

The sign-in page has no "Organisation" field: it signs in to `VITE_ORGANIZATION`, built into the web
image (default `BOOTSTRAP_ORGANIZATION_SLUG`, i.e. `university`; rebuild `web` after a change). Keep it
equal to `AD_ORGANIZATION_SLUG`, or AD users are refused with the usual 401. An empty
`VITE_ORGANIZATION=` brings the field back, for a server with several organisations.

## Air-gapped installation (no registry, no Internet)

On a connected build machine, use a clean checkout of the reviewed commit and a private
environment file with the target image names and version. Choose a new empty output
directory. Both the source archive and the image build contexts come from `git archive HEAD`.
Validate the release origin and checksum manifest over a trusted channel before loading.

```sh
infra/release/make-bundle.sh /tmp/proctoring-bundle .env
# -> proctoring-images-<version>.tar.gz (docker save of every image), images.txt, proctoring-src-<version>.tar.gz, SHA256SUMS
```

Copy the directory to the target host, then:

```sh
infra/release/load-bundle.sh /path/to/proctoring-bundle     # verifies SHA256SUMS, docker load, checks image IDs
docker compose --env-file .env -p proctoring -f infra/docker/compose.yml -f infra/docker/compose.offline.yml up -d --wait
```

`compose.offline.yml` removes every `build:` and sets `pull_policy: never`, so compose never
tries the network. Images are saved by tag and verified by image ID; with Docker's containerd
image store the pinned `name:tag@sha256:…` references resolve after `docker load`; with the classic
store `load-bundle.sh` prints the plain tags to put into the `*_IMAGE` variables.

## Production checklist (compose pilot)

- `.env` mode 0600, secrets generated, `APP_ENV=production`, `COOKIE_SECURE=true`, `WEB_TLS=on`
  with a certificate trusted by every client; only 443/80 open on the host firewall.
- Unique `COMPOSE_PROJECT_NAME`; subnets do not overlap other networks.
- Images immutable: `APP_VERSION` set, third-party images by digest, own images from the
  release bundle or an internal registry; `latest` never used.
- `LOGIN_IP_RATE_LIMIT_PER_MINUTE` sized for the largest lab/NAT; `TRUSTED_PROXY_CIDRS` set
  when a proxy sits in front.
- Backups scheduled with an age recipient, off-host copies, a recorded restore drill
  ([backup-restore.md](backup-restore.md)).
- Monitoring profile running, alert receiver configured ([monitoring.md](monitoring.md)).
- `docker compose ps`: `migrate` and `minio-init` exited 0, every service healthy.
