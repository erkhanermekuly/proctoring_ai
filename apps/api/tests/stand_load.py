"""Opt-in load, failure and recovery run on the closed TLS stand (plan HYB-12, criterion H12).

    STAND_API_IMAGE=... STAND_WEB_IMAGE=... STAND_TAG=<sha> K6_IMAGE=grafana/k6:latest \
    LOAD_VUS=100 STAND_OUT=<folder> pytest -s apps/api/tests/stand_load.py

The stand is the one of stand_network.py: a real installation in internal Docker networks, removed
afterwards. HYBRID_IDENTITY with real face models and a PAD stub. What the numbers mean and what
they do not: docs/operations/load-and-recovery.md. A stand on a shared server says nothing about
10,000 students; the result is never extrapolated.
"""
# ruff: noqa: S608 - fixed queries of a test stand, no outside input

import base64
import json
import os
import re
import secrets
import subprocess
import threading
import time
import uuid
from datetime import UTC, datetime
from pathlib import Path

import pytest

from app.mfa import new_secret
from tests.conftest import bearer
from tests.stand.deployment import API, NETWORK, ORIGIN, PROJECT, ROOT, Stand, dump
from tests.stand.deployment import run as command

NEEDED = ("STAND_API_IMAGE", "STAND_WEB_IMAGE", "STAND_TAG", "K6_IMAGE")
pytestmark = pytest.mark.skipif(
    not all(os.environ.get(name) for name in NEEDED),
    reason="Opt-in Docker stand. See docs/operations/load-and-recovery.md",
)
PICTURE = ROOT / "tests/e2e/fixtures-data/face.jpg"
VUS = int(os.environ.get("LOAD_VUS", "100"))
# Processor limits of the stand: the server is shared with other installations.
CPUS = {"API_CPUS": "2", "MYSQL_CPUS": "1", "REDIS_CPUS": "0.5", "MINIO_CPUS": "0.5"}
CPUS |= {"WORKER_CPUS": "0.5", "WEB_CPUS": "0.5"}
# The defaults of a real installation (.env.example), not the smaller ones of the network stand.
MEMORY = {"API_MEMORY_LIMIT": "768M", "WEB_MEMORY_LIMIT": "128M"}


class Load:
    def __init__(self, stand: Stand, out: Path) -> None:
        import cv2

        self.stand, self.out = stand, out
        self.password, self.secret = secrets.token_urlsafe(18), new_secret()
        # The size the browser sends: 640 px wide, about 75 KB.
        image = cv2.imread(str(PICTURE))
        size = (640, round(image.shape[0] * 640 / image.shape[1]))
        done, jpeg = cv2.imencode(".jpg", cv2.resize(image, size), [cv2.IMWRITE_JPEG_QUALITY, 92])
        assert done
        self.face = stand.work / "probe.jpg"
        self.face.write_bytes(jpeg.tobytes())
        self.face.chmod(0o644)
        self.stats: list[dict] = []

    def seed(self, count: int) -> str:
        picture = base64.b64encode(self.face.read_bytes()).decode()
        values = dict(
            LOAD_STUDENT_PASSWORD=self.password, LOAD_MFA_SECRET=self.secret, LOAD_FACE_B64=picture
        )
        # Through stdin: neither the secrets nor the picture appear in a process list.
        script = f"import os\nos.environ.update({values!r})\n"
        script += (ROOT / "tests/load/seed.py").read_text()
        reply = self.stand.compose(
            # Its own container: inside the API it would take the memory that is being measured.
            *("run", "--rm", "-T", "--no-deps", "api", "python", "-", "load-hybrid", str(count)),
            input=script,
        )
        return json.loads(reply.stdout.splitlines()[-1])["exam_id"]

    def sample(self, stop: threading.Event) -> None:
        form = "{{.Name}}\t{{.CPUPerc}}\t{{.MemUsage}}"
        while not stop.is_set():
            names = [f"{PROJECT}-{name}-1" for name in ("api", "mysql", "redis", "web", "worker")]
            reply = command("docker", "stats", "--no-stream", "--format", form, *names, check=False)
            for line in reply.stdout.splitlines():
                name, cpu, memory = line.split("\t")
                self.stats.append(
                    dict(
                        at=time.time(),
                        service=name.removeprefix(f"{PROJECT}-").removesuffix("-1"),
                        cpu=float(cpu.rstrip("%")),
                        memory=memory.split("/")[0].strip(),
                    )
                )
            stop.wait(2)

    def peaks(self) -> dict:
        result = {}
        for row in self.stats:
            kept = result.setdefault(row["service"], dict(cpu=0.0, memory=0.0))
            number, unit = re.match(r"([\d.]+)(\w+)", row["memory"]).groups()
            size = float(number) * {"GiB": 1024, "MiB": 1, "KiB": 1 / 1024}.get(unit, 0)
            kept["cpu"] = max(kept["cpu"], row["cpu"])
            kept["memory"] = max(kept["memory"], round(size, 1))
        return result

    def run(self, name: str, vus: int, *, during=None, **settings: str) -> dict:  # noqa: ANN001
        folder = self.out / name
        folder.mkdir(parents=True, exist_ok=True)
        self.stats = []
        values = dict(
            BASE_URL=f"{ORIGIN}{API}",
            SSL_CERT_FILE="/ca.crt",
            VUS=str(vus),
            READINESS_VUS="1",
            STUDENT_COUNT=str(vus + 1),
            STUDENT_EMAIL="load-{vu}@example.edu",
            STUDENT_PASSWORD=self.password,
            MFA_SECRET=self.secret,
            PROBE_IMAGE="/probe.jpg",
            SUBMIT_TOGETHER="1",
            **settings,
        )
        env_file = self.stand.work / "k6.env"
        env_file.write_text("".join(f"{key}={value}\n" for key, value in values.items()))
        env_file.chmod(0o600)
        mounts = {
            ROOT / "tests/load/k6-proctoring.js": "/k6.js:ro",
            self.stand.certs / "ca.crt": "/ca.crt:ro",
            self.face: "/probe.jpg:ro",
            folder: "/out",
        }
        volumes = [item for a, b in mounts.items() for item in ("-v", f"{a}:{b}")]
        user = f"{os.getuid()}:{os.getgid()}"
        stop = threading.Event()
        watcher = threading.Thread(target=self.sample, args=(stop,))
        watcher.start()
        try:
            with subprocess.Popen(  # noqa: S603 - fixed Docker command, local image
                [  # noqa: S607
                    *("docker", "run", "--rm", "--name", f"{PROJECT}-k6", "--network", NETWORK),
                    *("--cpus", "1", "--memory", "700m", "--oom-score-adj", "950", "--user", user),
                    *("--env-file", str(env_file), *map(str, volumes), os.environ["K6_IMAGE"]),
                    *("run", "--quiet", "--summary-export", "/out/summary.json", "/k6.js"),
                ],
                stdout=(folder / "k6.txt").open("w"),
                stderr=subprocess.STDOUT,
            ) as child:
                notes = during() if during else None
                code = child.wait(timeout=1800)
        finally:
            stop.set()
            watcher.join()
        metrics = json.loads((folder / "summary.json").read_text())["metrics"]

        def value(metric: str, key: str = "count"):  # noqa: ANN202
            return metrics.get(metric, {}).get(key, 0)

        def spread(metric: str) -> dict:
            return {key: round(value(metric, key), 1) for key in ("med", "p(95)", "p(99)", "max")}

        failed = sorted(
            f"{metric}: {rule}"
            for metric, body in metrics.items()
            for rule, broken in (body.get("thresholds") or {}).items()
            if broken
        )
        result = dict(
            students=vus,
            k6_exit=code,
            thresholds_failed=failed,
            requests=value("http_reqs"),
            requests_per_second=round(value("http_reqs", "rate"), 1),
            http_failed=value("http_req_failed", "value"),
            sessions=dict(started=value("sessions_started"), submitted=value("sessions_submitted")),
            answers_confirmed=value("answers_confirmed"),
            events_confirmed=value("events_confirmed"),
            identity=dict(verified=value("identity_verified"), **spread("identity_latency")),
            identity_to_staff=value("identity_to_staff", "value"),
            rest_ms=spread("http_req_duration{kind:rest}"),
            autosave_ms=spread("autosave_latency"),
            submit_ms=spread("submit_latency"),
            peaks=self.peaks(),
            notes=notes,
        )
        dump(folder / "result.json", {**result, "stats": self.stats})
        return result

    def stored(self, since: str) -> dict:
        """What the database holds of the attempts created after ``since`` (time of MySQL)."""
        sessions = f"SELECT id FROM exam_sessions WHERE created_at >= '{since}'"
        queries = dict(
            revisions=f"SELECT COUNT(*) FROM answer_revisions WHERE session_id IN ({sessions})",
            # The current answer of every question is its last confirmed revision.
            stale=f"""SELECT COUNT(*) FROM student_answers a WHERE a.session_id IN ({sessions})
                AND a.version <> (SELECT MAX(r.version) FROM answer_revisions r
                WHERE r.session_id = a.session_id AND r.question_id = a.question_id)""",
            events=f"SELECT COUNT(*) FROM proctoring_events WHERE session_id IN ({sessions})",
            gaps=f"""SELECT COUNT(*) FROM (SELECT session_id FROM proctoring_events
                WHERE session_id IN ({sessions}) GROUP BY session_id
                HAVING MAX(sequence_number) <> COUNT(*)) broken""",
            admissions=f"""SELECT COUNT(*) FROM local_identity_confirmations
                WHERE session_id IN ({sessions})""",
        )
        found = {name: int(self.stand.sql(query)[0][0]) for name, query in queries.items()}
        by_status = self.stand.sql(
            f"SELECT status, COUNT(*) FROM exam_sessions WHERE created_at >= '{since}' "
            "GROUP BY status"
        )
        return {**found, "sessions": {status: int(number) for status, number in by_status}}

    def metric(self, name: str) -> list[str]:
        code = (
            "import urllib.request as u; print(u.urlopen('http://127.0.0.1:9100').read().decode())"
        )
        text = self.stand.compose("exec", "-T", "api", "python", "-c", code).stdout
        return [line for line in text.splitlines() if line.startswith(f"proctoring_{name}")]


@pytest.fixture
def stand(tmp_path):
    stand = Stand(tmp_path, "HYBRID_IDENTITY", pad_stub=True, **CPUS, **MEMORY)
    try:
        stand.up()
        yield stand
    finally:
        try:
            stand.keep_logs()
            for service, text in stand.logs.items():
                (tmp_path / f"{service}.log").write_text(text)
        finally:
            command("docker", "rm", "-f", f"{PROJECT}-k6", check=False)
            stand.down()


def out_folder(tmp_path: Path) -> Path:
    folder = Path(os.environ.get("STAND_OUT") or tmp_path / "out") / "load"
    folder.mkdir(parents=True, exist_ok=True)
    return folder


def test_load_failures_and_recovery(stand, tmp_path):
    out = out_folder(tmp_path)
    load = Load(stand, out)
    report = dict(versions=stand.versions(), limits=CPUS | MEMORY, started=datetime.now(UTC))

    def now() -> str:
        return stand.sql("SELECT UTC_TIMESTAMP(6)")[0][0]

    # One exam with five attempts per student: every part below is a new attempt.
    load.seed(VUS + 1)

    # 1. A whole group signs in, is checked, works and submits at the same moment.
    since = now()
    report["load"] = load.run("load", VUS, RAMP_UP="2s", DURATION="150s", RAMP_DOWN="20s")
    report["load"]["stored"] = load.stored(since)
    report["load"]["metrics"] = load.metric("identity_check")
    report["load"]["media"] = stand.media()
    dump(out / "report.json", report)

    # 2. Redis and MySQL restart in the middle of an exam.
    since = now()
    report["failures"] = load.run(
        "failures",
        max(10, VUS // 3),
        during=lambda: restarts(stand),
        RAMP_UP="5s",
        DURATION="150s",
        RAMP_DOWN="20s",
    )
    report["failures"]["stored"] = load.stored(since)
    dump(out / "report.json", report)

    # 3. Total loss, restore of an older backup, a point in time, and no revoked face returns.
    report["recovery"] = recovery(stand, tmp_path)
    dump(out / "report.json", report)
    print(json.dumps(report, ensure_ascii=False, indent=1, default=str))

    first, second = report["load"], report["failures"]
    assert first["sessions"] == dict(started=VUS, submitted=VUS)
    assert first["stored"]["sessions"] == {"COMPLETED": VUS}
    assert first["stored"]["admissions"] == VUS == first["identity"]["verified"]
    for part in (first, second):
        # Everything the server confirmed is in the database, once and in order. More rows than
        # confirmations means that an answer was saved and its confirmation was lost on the way.
        assert part["stored"]["revisions"] >= part["answers_confirmed"] > 0
        assert part["stored"]["events"] >= part["events_confirmed"] > 0
        assert part["stored"]["admissions"] == part["sessions"]["started"] > 0
        assert part["stored"]["stale"] == part["stored"]["gaps"] == 0
    assert first["stored"]["revisions"] == first["answers_confirmed"]
    assert first["stored"]["events"] == first["events_confirmed"]
    assert first["media"]["objects"] == 0
    # Nobody lost the attempt in the restarts.
    assert second["stored"]["sessions"] == {"COMPLETED": second["students"]}


def restarts(stand) -> list[dict]:
    notes = []
    for service, pause in (("redis", 45), ("mysql", 30)):
        time.sleep(pause)
        started = time.time()
        command("docker", "restart", "-t", "5", stand.container(service))
        while stand.http.get(f"{API}/ready").status_code != 200:
            assert time.time() - started < 120, service
            time.sleep(0.5)
        notes.append(dict(service=service, seconds_until_ready=round(time.time() - started, 1)))
    return notes


def recovery(stand, tmp_path) -> dict:
    """infra/backup on the stand, exactly as an operator runs it."""
    root = tmp_path / "backups"
    root.mkdir(mode=0o700)
    merged = tmp_path / "merged.yml"  # the scripts take one compose file; holds the stand's secrets
    merged.write_text(stand.compose("--profile", "*", "config").stdout)
    merged.chmod(0o600)
    tools = "proctoring-backup-tools:1.0.0"
    key = command("docker", "run", "--rm", "--entrypoint", "age-keygen", tools)
    identity = tmp_path / "identity.txt"
    identity.write_text(key.stdout)
    identity.chmod(0o600)
    environment = {
        **{name: os.environ[name] for name in ("PATH", "HOME") if name in os.environ},
        "COMPOSE_PROJECT_NAME": PROJECT,
        "COMPOSE_ENV_FILE": str(stand.env_file),
        "COMPOSE_FILE": str(merged),
        "BACKUP_AGE_RECIPIENT": re.search(r"age1\w+", key.stdout + key.stderr)[0],
        "BACKUP_AGE_IDENTITY_FILE": str(identity),
        "CONFIRM_RESTORE": PROJECT,
    }
    took = {}

    def script(name: str, *arguments: str) -> str:
        started = time.time()
        reply = command(
            ROOT / "infra/backup" / f"{name}.sh", *arguments, env=environment, timeout=900
        )
        took[f"{name} {len(took) + 1}"] = round(time.time() - started, 1)
        return reply.stdout.strip()

    def counts() -> dict[str, int]:
        tables = ("users", "exam_sessions", "student_answers", "answer_revisions")
        tables += ("proctoring_events", "local_identity_confirmations")
        return {table: stand.count(table) for table in tables}

    def templates() -> dict[str, int]:
        rows = stand.sql(
            "SELECT status, embedding_encrypted IS NOT NULL, COUNT(*) FROM face_references "
            "GROUP BY 1, 2"
        )
        return {
            f"{status} {'with' if int(kept) else 'without'} template": int(n)
            for status, kept, n in rows
        }

    def reference(number: int) -> tuple[str, str]:
        ((user, row),) = stand.sql(
            "SELECT u.id, f.id FROM users u JOIN face_references f ON f.user_id = u.id "
            f"WHERE u.email = 'load-{number}@example.edu' AND f.status = 'ACTIVE'"
        )
        return user, row

    saved, before = counts(), templates()
    old = script("backup", str(root))
    time.sleep(2)
    # After the backup: one student is reset by the administrator, a second reference appears and
    # is revoked again. Neither may come back.
    user, first = reference(1)
    reset = stand.http.post(
        f"{API}/admin/users/{user}/face-reset", headers=bearer(stand.admin.tokens)
    )
    assert reset.status_code == 200, reset.text
    _, source = reference(2)
    added = str(uuid.uuid4())
    columns = (
        "organization_id, user_id, status, media_type, sha256, size_bytes, embedding_encrypted, "
        "model_version, consent_version, source, created_at"
    )
    stand.sql(
        f"INSERT INTO face_references (id, {columns}) SELECT '{added}', {columns} "
        f"FROM face_references WHERE id = '{source}'"
    )
    time.sleep(2)
    moment = datetime.now(UTC).strftime("%Y-%m-%d %H:%M:%S")
    time.sleep(2)
    stand.sql(
        "UPDATE face_references SET status = 'REVOKED', revoked_at = UTC_TIMESTAMP(6), "
        f"embedding_encrypted = NULL WHERE id = '{added}'"
    )
    script("backup", str(root))

    started = time.time()
    stand.compose("down", "-v", "--timeout", "10")
    stand.compose(
        *("up", "-d", "--no-build", "--pull", "never", "--wait", "--wait-timeout", "180"),
        *("mysql", "redis", "minio"),
    )
    script("restore", str(root), old)
    restored, after = counts(), templates()
    gone = stand.sql(
        f"SELECT status, embedding_encrypted IS NULL FROM face_references WHERE id = '{first}'"
    )
    enrolled = stand.sql(f"SELECT face_enrolled_at IS NULL FROM users WHERE id = '{user}'")
    script("pitr", str(root), old, "--until", moment)
    revived = stand.sql(
        f"SELECT status, embedding_encrypted IS NULL FROM face_references WHERE id = '{added}'"
    )
    stand.compose(*("up", "-d", "--no-build", "--pull", "never", "--wait", "--wait-timeout", "300"))
    while stand.http.get(f"{API}/ready").status_code != 200:
        assert time.time() - started < 600
        time.sleep(1)
    total = round(time.time() - started, 1)
    stand.admin.sign_in()
    reading = stand.http.get(f"{API}/admin/users/{user}", headers=bearer(stand.admin.tokens))
    result = dict(
        seconds=took,
        loss_to_ready=total,
        rows_before=saved,
        rows_restored=restored,
        templates_before=before,
        templates_restored=after,
        reset_reference=gone,
        reference_after_point_in_time=revived,
        face_enrolled=reading.json().get("face_enrolled"),
    )
    assert restored == saved
    assert gone == [["REVOKED", "1"]] == revived
    assert enrolled == [["1"]]
    return result
