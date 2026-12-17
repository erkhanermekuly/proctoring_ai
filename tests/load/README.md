# Load tests (k6)

`k6-proctoring.js` simulates students taking a proctored exam through the public gateway,
following `docs/api/contracts.md`, plus a readiness probe scenario. It is the load test required
by the specification (REST p95 <= 500 ms, autosave p95 <= 800 ms at the target load) and a
smoke test for the compose stack.

## Scenarios

| Scenario    | Executor        | What it does |
|-------------|-----------------|--------------|
| `exam`      | `ramping-vus` (ramp-up -> hold `DURATION` -> ramp-down) | per VU: `POST /auth/login` (refresh cookie kept in the k6 cookie jar, proactive refresh via `POST /auth/refresh` with `X-Requested-With`), `GET /me/assignments`, resume `active_session` or `POST /sessions` for the first assignment with `can_start`, `POST .../consent` (the session stays `CREATED`), `POST .../system-check` (→ `IDENTITY_CHECK`/`READY`), `PUT .../identity-check` (tiny JPEG + `X-Content-Sha256`) when the exam requires it, `POST .../start`, `GET /sessions/{id}` (questions) and `GET .../sync-state`; then a loop with heartbeat + sensor snapshot every 10 s, `PATCH .../answers` every `AUTOSAVE_SECONDS` (contract answer formats per question type, `IMAGE_FILE` skipped, versioned, idempotency keys, `ANSWER_VERSION_CONFLICT` handled), `POST .../events` every 20 s with monotonically increasing `sequence_number` and 4-decimal confidence/quality (`EVENT_SEQUENCE_CONFLICT` realigns), `sync-state` every 60 s; finally `POST .../submit` (unless `SUBMIT=0`). |
| `readiness` | `constant-vus`  | `GET /ready` and `GET /health` with a 1-3 s pause. |

Thresholds: `http_req_failed < 1 %`, `http_req_duration{kind:rest} p(95) < 500 ms`,
`http_req_duration{kind:autosave} p(95) < 800 ms`, `readiness_latency p(95) < 500 ms`,
`application_failures < 1 %`, `checks rate > 99 %` and - whenever the exam scenario runs -
`sessions_started count > 0` and `http_reqs{kind:autosave} count > 0`, so a run in which no
session starts is red, not falsely green. Expected 409/429 responses are not counted as HTTP failures;
they are reported through the custom counters `answer_version_conflicts`,
`event_sequence_conflicts`, `login_rate_limited`, `sessions_started`, `sessions_submitted`.

## Environment variables

| Variable | Default | Meaning |
|----------|---------|---------|
| `BASE_URL` | `https://127.0.0.1/api/v1` | API prefix through the web gateway (trust a local CA with `SSL_CERT_FILE=/path/ca.crt`) |
| `PROFILE` | `pilot` | `pilot` 500, `medium` 1000, `medium_high` 5000, `large` 10000 VUs |
| `VUS` | profile value | override the VU count (e.g. `1` for a smoke run) |
| `DURATION` | `2m` | hold phase of the exam scenario / duration of the readiness scenario |
| `RAMP_UP`, `RAMP_DOWN` | `1m`, `30s` | ramp stages of the exam scenario |
| `SCENARIO` | `all` when credentials are set, else `readiness` | `all`, `exam` or `readiness` |
| `STUDENT_ORG` | `university` | `organization_slug` for login |
| `STUDENT_EMAIL` | - | e-mail pattern; `{vu}` is replaced by the VU number (`load-{vu}@example.edu`) |
| `STUDENT_PASSWORD` | - | password shared by the seeded load accounts |
| `STUDENT_COUNT` | VUs + READINESS_VUS | wraps VU numbers onto this many accounts (k6 numbers VUs across both scenarios, so the default gives every VU its own account) |
| `STUDENT_OFFSET` | `0` | first account index minus one: disjoint account ranges for several generators |
| `EXAM_SECONDS` | hold duration | how long each VU stays in the exam loop before submitting |
| `AUTOSAVE_SECONDS` | `15` | autosave period per VU |
| `SUBMIT` | `1` | `0` leaves sessions open (the worker finalizes them after deadline + grace) |
| `READINESS_VUS` | VUs / 100 (min 1) | VUs of the readiness scenario |

Because the script defines `scenarios`, use `-e VUS=... -e DURATION=...` instead of the k6
`--vus/--duration` shortcuts.

## Prerequisites for a real load run

1. A **test** stack on production-like infrastructure (never production). Deploy it with
   `infra/docker/compose.yml` (+ `compose.ha.yml` for 3 API replicas) or the Kubernetes setup.
2. One student account per VU (`load-1@example.edu` ... `load-N@example.edu`, N = VUS +
   READINESS_VUS, same password), assigned to a published exam that is open for the run.
   `tests/load/seed.py` creates them inside the API container of a **test** stack (application
   models, DML-only account; each call creates a new 3-hour exam with 5 attempts):
   ```sh
   export LOAD_STUDENT_PASSWORD=$(openssl rand -hex 16)
   docker compose -p <test-project> --env-file <env> -f infra/docker/compose.yml \
     exec -T -e LOAD_STUDENT_PASSWORD api python - load 505 < tests/load/seed.py
   ```
3. Rate limits: `LOGIN_RATE_LIMIT_PER_MINUTE` (per account, all attempts, 10) and
   `LOGIN_IP_RATE_LIMIT_PER_MINUTE` (per client IP, failed attempts only, 120) - both configurable
   through `.env`; the other limits are keyed by user or session. A single generator with valid
   credentials is not throttled by its IP; when one host cannot produce the load, run several
   generators (different source IPs) with disjoint account ranges (`STUDENT_OFFSET`). The script
   honours `Retry-After` on 429, but a throttled ramp-up distorts the results.
4. Clocks of the generator and the API within a few seconds (event `started_at` is validated
   against server time; the script applies the server time offset it observes).
5. Observability on the target: MySQL connections/saturation, Redis latency, 5xx rate, worker lag.

## Running

Smoke against a local stack (readiness only, no credentials needed; dev CA from
`infra/tls/make-dev-cert.sh`):

```sh
docker compose --env-file .env -f infra/docker/compose.yml up -d --build --wait
SSL_CERT_FILE=infra/tls/certs/ca.crt k6 run -e VUS=1 -e DURATION=10s tests/load/k6-proctoring.js
```

Exam smoke used for the stack verification (20 VUs, TLS gateway, k6 in Docker):

```sh
docker run --rm -e SSL_CERT_FILE=/scripts/ca.crt -v "$PWD/tests/load:/scripts:ro" -v "$PWD/infra/tls/certs/ca.crt:/scripts/ca.crt:ro" \
  grafana/k6@sha256:e66db15b860113878fa74670e31f5e274830b7b6e42c8bff28b2f2d86a257603 run \
  -e VUS=20 -e DURATION=60s -e RAMP_UP=10s -e RAMP_DOWN=10s -e EXAM_SECONDS=45 \
  -e "STUDENT_EMAIL=load-{vu}@example.edu" -e STUDENT_PASSWORD="$LOAD_STUDENT_PASSWORD" \
  -e BASE_URL=https://exam-test.example.edu/api/v1 /scripts/k6-proctoring.js
```
Result on the test host (2026-09-29): all thresholds green - 40 sessions started/submitted, 120
autosaves, 0 % failures, REST p95 21 ms, autosave p95 22 ms (see docs/operations/scaling.md).

Single-student functional smoke of the exam flow:

```sh
k6 run -e VUS=1 -e DURATION=1m -e RAMP_UP=5s -e RAMP_DOWN=5s -e EXAM_SECONDS=45 \
  -e STUDENT_ORG=university -e STUDENT_EMAIL=student@example.edu -e STUDENT_PASSWORD='...' \
  tests/load/k6-proctoring.js
```

Load profiles (acceptance requires all thresholds green on the `large` profile):

```sh
k6 run -e PROFILE=pilot       -e DURATION=5m  -e STUDENT_EMAIL='load-{vu}@example.edu' -e STUDENT_PASSWORD="$P" -e BASE_URL=https://exam-test.example.edu/api/v1 tests/load/k6-proctoring.js
k6 run -e PROFILE=medium      -e DURATION=10m ... tests/load/k6-proctoring.js
k6 run -e PROFILE=medium_high -e DURATION=10m ... tests/load/k6-proctoring.js
k6 run -e PROFILE=large       -e DURATION=10m ... tests/load/k6-proctoring.js
```

Export results with `--out json=results.json` or `--summary-export=summary.json` and keep them
with the run record (profile, commit, stack sizing, thresholds outcome).

Syntax validation without k6: `npx --yes esbuild tests/load/k6-proctoring.js --bundle
--platform=neutral --external:k6* --outfile=/dev/null`. CI runs `k6 inspect` on every push and,
on `workflow_dispatch`, a 5-VU exam smoke against the full TLS compose stack.

## Not covered

- WebSocket `/ws/sessions/{id}` traffic and proctor dashboards (k6 supports WS; add a proctor
  scenario when the review UI stabilises).
- Evidence uploads (`POST/PUT .../evidence`) - they depend on MinIO throughput more than on the API.
- The identity-check upload uses a tiny synthetic JPEG; it exercises the endpoint and storage
  path, not image quality checks.
