"""Opt-in network acceptance T01-T03 on a closed TLS stand (plan HYB-06, criterion H06).

    STAND_API_IMAGE=proctoring-stand-api STAND_WEB_IMAGE=proctoring-stand-web STAND_TAG=<sha> \
    PHD_MODULES=.../tests/e2e/node_modules PHD_BROWSER=mcr.microsoft.com/playwright@sha256:... \
    STAND_OUT=<folder of the report> pytest -s apps/api/tests/stand_network.py

Unlike browser_hybrid.py and browser_local_only.py nothing is intercepted here: a real
installation (gateway, TLS, API, worker, MySQL, Redis, MinIO) in an internal Docker network, a
Chromium that signs in like a student, a cut network interface and a restarted API. The traffic is
measured by phase from four sides that must agree: the HAR of the browser, the gateway log, the
packets that leave the browser's interface and what MySQL, MinIO and the volumes keep.

How to run it and what it does not prove: docs/operations/network-acceptance.md.
"""

import asyncio
import base64
import hashlib
import json
import os
import re
from collections import Counter
from datetime import UTC, datetime
from pathlib import Path

import pytest
from websockets.asyncio.client import connect
from websockets.exceptions import ConnectionClosed

from app.event_catalog import MODEL_VERSIONS_BY_POLICY
from app.middleware import MEDIA_ROUTES, QUIET_ROUTES
from tests.browser_hybrid import HYBRID_ALLOWED, HYBRID_STEPS
from tests.browser_local_only import ALLOWED, OUTBOUND, STEPS
from tests.conftest import bearer
from tests.helpers import assign, create_published_exam
from tests.helpers_exams import save
from tests.helpers_local import UUID, media_in, violations
from tests.stand.deployment import (
    API,
    HOST,
    ORIGIN,
    PARTICIPANT_IP,
    ROOT,
    WEB_IP,
    Stand,
    dump,
    script,
)
from tests.stand.deployment import run as command
from tests.stand.participant import attend, latest_session
from tests.test_hybrid_policy import SYSTEM_CHECK
from tests.test_processing_policy import choose_profile

NEEDED = ("STAND_API_IMAGE", "STAND_WEB_IMAGE", "STAND_TAG", "PHD_MODULES", "PHD_BROWSER")
pytestmark = pytest.mark.skipif(
    not all(os.environ.get(name) for name in NEEDED),
    reason="Opt-in Docker stand. See docs/operations/network-acceptance.md",
)
NO_MEDIA = dict(evidence_artifacts=0, identity_checks=0, media_files=0, objects=0)
PICTURE = ROOT / "tests/e2e/fixtures-data/face.jpg"
VERIFY = "/identity-hybrid/verify"
# An ordinary request of the page; a second of video at the lowest quality is larger.
SMALL_BODY = 4 * 1024
SIGN_IN = {
    ("POST", "/api/v1/auth/login"),
    ("POST", "/api/v1/auth/mfa/verify"),
}


def out_folder(tmp_path: Path, name: str) -> Path:
    folder = Path(os.environ.get("STAND_OUT") or tmp_path / "out") / name
    folder.mkdir(parents=True, exist_ok=True)
    return folder


@pytest.fixture
def stand_factory(tmp_path):
    running = []

    def start(profile, **options):
        stand = Stand(tmp_path, profile, **options)
        running.append(stand)
        stand.up()
        return stand

    yield start
    for stand in running:
        try:
            stand.keep_logs()
            for service, text in stand.logs.items():
                (tmp_path / f"{service}.log").write_text(text)
        finally:
            stand.down()


def refusal(response) -> str:
    try:
        return response.json()["detail"]["code"]
    except (ValueError, KeyError, TypeError):
        return response.text[:80]


class OldClient:
    """Requests of an outdated or altered client with a valid token, straight to the gateway."""

    def __init__(self, stand: Stand) -> None:
        self.stand = stand
        self.tried: list[dict] = []
        self.spare: dict[str, str] = {}
        self.jpeg = PICTURE.read_bytes()

    def send(self, phase, who, tokens, method, path, content_type="image/jpeg", **headers):
        response = self.stand.http.request(
            method,
            API + path,
            headers={**(bearer(tokens) if tokens else {}), "Content-Type": content_type, **headers},
            content=self.jpeg,
        )
        self.tried.append(
            dict(
                phase=phase,
                who=who,
                route=f"{method} {UUID.sub('{id}', path)}",
                status=response.status_code,
                code=refusal(response),
                bytes=len(self.jpeg),
            )
        )
        return response

    def media(self, phase, who, tokens, sid):
        """Every media route of the API with a real photo."""
        fill = {"session_id": sid, "number": "1"}
        for method, template in MEDIA_ROUTES:
            path = re.sub(r"{(\w+)}", lambda name: fill.get(name[1], "any"), template)
            self.send(phase, who, tokens, method, path)

    def take_challenge(self, student, sid):
        """A challenge issued in time and kept for later, as an altered client would."""
        reply = self.stand.http.post(
            f"{API}/sessions/{sid}/identity-hybrid/challenge", headers=bearer(student.tokens)
        )
        self.spare[sid] = reply.json().get("challenge", "none")
        return reply

    def late_probe(self, phase, who, tokens, sid):
        challenge = self.spare.get(sid, "none")
        self.send(
            phase,
            who,
            tokens,
            "POST",
            f"/sessions/{sid}{VERIFY}",
            **{"X-Identity-Challenge": challenge},
        )

    def socket(self, phase, tokens, sid):
        """Media and WebRTC signalling through the WebSocket: the server never answers or keeps
        them, whatever comes back is its own ping or status."""
        # The asyncio client on purpose: the threaded one reads and writes TLS at the same time and
        # hung in 29 of 300 connections, while a plain socket never did.
        answers = asyncio.run(self._socket(tokens["access_token"], sid))
        kinds = sorted({item.get("type") for item in answers})
        self.tried.append(dict(phase=phase, who="student", route="WebSocket", answers=kinds))
        assert not [kind for kind in kinds if kind in ("answer", "candidate", "offer")], kinds

    async def _socket(self, token, sid):
        answers = []
        url = f"wss://{WEB_IP}:8443{API}/ws/sessions/{sid}"
        options = dict(ssl=self.stand.tls, origin=ORIGIN, open_timeout=20, close_timeout=2)
        async with connect(url, **options) as ws:
            await ws.send(json.dumps({"type": "auth", "access_token": token}))
            assert json.loads(await asyncio.wait_for(ws.recv(), 10))["type"] == "auth.ok"
            await ws.send(self.jpeg)
            await ws.send(json.dumps({"type": "offer", "sdp": "v=0", "viewer_id": "old"}))
            try:
                async with asyncio.timeout(6):
                    while True:
                        answers.append(json.loads(await ws.recv()))
            except (TimeoutError, ConnectionClosed):
                pass
        # Nothing in another form either: a binary first frame is not an authorisation.
        async with connect(url, **options) as ws:
            await ws.send(self.jpeg)
            with pytest.raises(ConnectionClosed):
                async with asyncio.timeout(20):
                    while True:
                        await ws.recv()
        return answers

    def refusals_over_http2(self, phase, tokens, sid, count=40):
        """Large refused uploads over HTTP/2, as browsers send them: each refusal must arrive as
        403. After 502 an old client would take it for a failure and repeat the upload."""
        photo = self.stand.work / "photo.jpg"
        photo.write_bytes(self.jpeg + os.urandom(1_900_000 - len(self.jpeg)))
        config = self.stand.work / "curl.conf"  # the token stays out of the process list
        config.write_text(f'header = "Authorization: Bearer {tokens["access_token"]}"\n')
        config.chmod(0o600)
        statuses = Counter()
        for path in (f"/sessions/{sid}/identity-check", f"/sessions/{sid}/evidence/any/content"):
            for _ in range(count // 2):
                reply = command(
                    *("curl", "-sS", "--http2", "-K", config, "--cacert"),
                    *(self.stand.certs / "ca.crt", "--resolve", f"{HOST}:8443:{WEB_IP}"),
                    *("-X", "PUT", "-H", "Content-Type: image/jpeg", "--data-binary", f"@{photo}"),
                    *("-o", "/dev/null", "-w", "%{http_version} %{http_code}"),
                    f"{ORIGIN}{API}{path}",
                    check=False,
                )
                statuses[reply.stdout or reply.stderr[:80]] += 1
        self.tried.append(dict(phase=phase, who="student", route="HTTP/2", answers=dict(statuses)))
        assert statuses == {"2 403": count // 2 * 2}, statuses

    def accepted(self):
        return [item for item in self.tried if item.get("status", 599) < 400]


def register(stand, sid):
    """The reference of the student, registered in person by the teacher (HYB-03)."""
    return stand.http.put(
        f"{API}/sessions/{sid}/identity-hybrid/reference",
        headers={
            **bearer(stand.teacher.tokens),
            "Content-Type": "image/jpeg",
            "X-Document-Checked": "true",
            "X-Face-Consent": "1.0",
        },
        content=PICTURE.read_bytes(),
    )


def in_person(stand, sid):
    return stand.http.post(
        f"{API}/sessions/{sid}/identity-hybrid/in-person",
        headers=bearer(stand.proctor.tokens),
        json={"document_checked": True},
    )


def exam_for(stand, *students):
    exam = create_published_exam(
        stand.http,
        stand.teacher.tokens,
        with_essay=False,
        requires_identity_check=stand.profile == "LOCAL_ONLY",
    )
    ids = [assign(stand.http, stand.teacher.tokens, exam["exam_id"], x.id) for x in students]
    return exam, ids


def seconds(value: str) -> float:
    return datetime.fromisoformat(value).replace(tzinfo=UTC).timestamp()


def times(stand, sid) -> dict[str, float]:
    """The phases of the attempt by the clock of the server."""
    query = f"""SELECT c.created_at, s.started_at, s.submitted_at FROM exam_sessions s
        JOIN local_identity_confirmations c
            ON c.session_id = s.id AND c.method <> 'DOCUMENT_RECHECK'
        WHERE s.id = '{sid}'"""  # noqa: S608
    ((admitted, started, submitted),) = stand.sql(query)
    return dict(admitted=seconds(admitted), started=seconds(started), submitted=seconds(submitted))


def phase_of(at: float, moments: dict[str, float]) -> str:
    if at < moments["admitted"]:
        return "1 before admission"
    if at < moments["started"]:
        return "2 admitted"
    return "3 exam" if at < moments["submitted"] else "4 after the exam"


def har_time(entry) -> float:
    return datetime.fromisoformat(entry["startedDateTime"].replace("Z", "+00:00")).timestamp()


def body_size(entry) -> int:
    post = entry["request"].get("postData") or {}
    text = post.get("text") or ""
    size = len(base64.b64decode(text)) if post.get("encoding") == "base64" else len(text.encode())
    # The body of a Blob is not in a HAR: its size is in the headers.
    return size or int(headers(entry).get("content-length", 0))


def headers(entry) -> dict[str, str]:
    return {item["name"].lower(): item["value"] for item in entry["request"]["headers"]}


def blobs(run) -> list[tuple[str, bytes]]:
    """Blobs the page handed to fetch, with the same digest as the request announced."""
    announced = {
        value
        for har in run["har"].values()
        for entry in har["log"]["entries"]
        if (value := headers(entry).get("x-content-sha256"))
    }
    found = [item["detail"] for item in run["capture"]["page"] if item["kind"] == "blob"]
    bodies = [(item["url"], base64.b64decode(item["base64"])) for item in found]
    assert {hashlib.sha256(body).hexdigest() for _, body in bodies} == announced
    return bodies


def compare(stand, sid, run):
    """The four records of one attempt side by side, by phase."""
    moments = times(stand, sid)
    entries = [entry for har in run["har"].values() for entry in har["log"]["entries"]]
    api, statics, foreign = [], 0, []
    for entry in entries:
        url = entry["request"]["url"]
        if url.startswith(("data:", "blob:")):
            continue
        if not url.startswith(ORIGIN + "/"):
            foreign.append(url.split("?")[0])
        elif url[len(ORIGIN) :].startswith(("/api/", "/studies")):
            api.append(entry)
        else:
            statics += 1
    phases: dict[str, Counter] = {}
    for entry in api:
        phase = phases.setdefault(phase_of(har_time(entry), moments), Counter())
        phase["har_requests"] += 1
        phase["har_body_bytes"] += body_size(entry)
        if entry["request"]["url"].endswith(VERIFY):
            phase["har_probe_bytes"] += body_size(entry)
    gateway = [r for r in stand.gateway() if r["remote_addr"] == PARTICIPANT_IP]
    begin = run["moments"]["begin"] - 1
    gateway = [r for r in gateway if datetime.fromisoformat(r["ts"]).timestamp() >= begin]
    for record in gateway:
        # The gateway writes whole seconds, at the end of a request; the probe is put by its
        # route, because the admission falls into the same second.
        at = datetime.fromisoformat(record["ts"]).timestamp() + 0.999
        probe = record["path"].endswith(VERIFY)
        phase = "1 before admission" if probe else phase_of(at, moments)
        counted = phases.setdefault(phase, Counter())
        counted["gateway_requests"] += 1
        counted["gateway_request_bytes"] += record["request_bytes"]
    *packets, statistics = run["packets"]
    for row in packets:
        counted = phases.setdefault(phase_of(row["at"], moments), Counter())
        counted["packets"] += row["packets"]
        counted["packet_payload_bytes"] += row["bytes"]
    report = dict(
        moments={key: datetime.fromtimestamp(at, UTC).isoformat() for key, at in moments.items()},
        phases={key: dict(phases[key]) for key in sorted(phases)},
        static_requests=statics,
        foreign=foreign,
        destinations=sorted({(r["proto"], r["to"], r["port"]) for r in packets}),
        packets=statistics,
    )
    dump(run["out"] / "phases.json", report)

    # 1. Every channel: TCP to the gateway and nothing else, with a complete trace.
    assert statistics["dropped"] == 0 and statistics["received"] > 500, statistics
    assert report["destinations"] == [("tcp", WEB_IP, 8443)], report["destinations"]
    assert foreign == []
    # 2. The browser's own record, the HAR and the gateway name the same requests.
    seen = Counter()
    for entry in api:
        if entry["response"].get("status", 0) > 0:
            path = entry["request"]["url"][len(ORIGIN) :].split("?")[0]
            seen[(entry["request"]["method"], UUID.sub("{id}", path))] += 1
    logged = Counter(
        (r["method"], UUID.sub("{id}", r["path"]))
        for r in gateway
        if r["path"].startswith(("/api/", "/studies")) and r["status"] not in (101, 499)
    )
    report["only_in_har"] = {" ".join(k): v for k, v in (seen - logged).items()}
    report["only_in_gateway"] = {" ".join(k): v for k, v in (logged - seen).items()}
    # 3. The same requests in the log of the API, by correlation id.
    known = set(re.findall(r'"correlation_id": ?"([^"]+)"', stand.logs["api"]))
    lost = [
        r["path"]
        for r in gateway
        if r["path"].startswith("/api/")
        and r["status"] not in (101, 499, 502, 504)
        and r["path"] not in QUIET_ROUTES  # successful health checks are not logged by design
        and r["correlation_id"] not in known
    ]
    report["not_in_api_log"] = lost
    dump(run["out"] / "phases.json", report)
    assert report["only_in_har"] == {} == report["only_in_gateway"], report
    assert lost == []
    # 4. After admission the packets carry the requests of the log and no hidden stream. The
    # payload adds TLS records, HTTP/2 frames and the requests of static files.
    late = [key for key in phases if key != "1 before admission"]
    sent = sum(phases[key]["packet_payload_bytes"] for key in late)
    known_bytes = sum(phases[key]["gateway_request_bytes"] for key in late)
    report["after_admission"] = dict(packet_payload_bytes=sent, gateway_request_bytes=known_bytes)
    dump(run["out"] / "phases.json", report)
    assert sent < 2 * known_bytes + 64 * 1024, report["after_admission"]
    return moments, report, api


def check_tools(stand, run, profile, api):
    """The two instruments QA uses on a pilot stand give the same verdict."""
    check = script("check-local-traffic")
    for name, har in run["har"].items():
        findings, _ = check.check_har(har, ORIGIN, profile)
        assert findings == [], (name, findings)
    findings, counted, refused = check.check_gateway(stand.gateway(), profile=profile)
    assert findings == [], findings
    requests = [
        (
            entry["request"]["method"],
            UUID.sub("{id}", entry["request"]["url"][len(ORIGIN) :].split("?")[0]),
            headers(entry).get("content-type", ""),
            base64.b64decode(entry["request"]["postData"]["text"])
            if (entry["request"].get("postData") or {}).get("encoding") == "base64"
            else ((entry["request"].get("postData") or {}).get("text") or "").encode(),
        )
        for entry in api
    ]
    return requests, dict(counted), dict(refused)


def check_page(capture, steps, allowed):
    assert capture["steps"] == steps
    routes = {(item["method"], UUID.sub("{id}", item["path"])) for item in capture["http"]}
    assert routes <= allowed | SIGN_IN, sorted(routes - allowed - SIGN_IN)
    assert not [x for x in capture["http"] if x.get("outcome") in ("foreign", "static-write")]
    assert any(item.get("outcome") == "offline" for item in capture["http"])
    frames = [frame for frame in capture["ws"] if frame["event"] == "sent"]
    assert frames and not any(frame["binary"] for frame in frames)
    assert all(media_in(json.loads(frame["text"])) == [] for frame in frames)
    used = Counter(item["kind"] for item in capture["page"])
    assert used["getUserMedia"] >= 1
    assert {name: used[name] for name in OUTBOUND if used[name]} == {}
    return dict(
        websocket_frames=len(frames),
        largest_frame=max(frame["size"] for frame in frames),
        camera_and_microphone_requests=used["getUserMedia"],
    )


def check_browser_storage(capture, *, template: bool):
    """After the end: no sample and no queue but the one of the old client, which stayed."""
    kept_by_moment = {}
    for moment in ("finished", "signed_out"):
        kept = capture["storage"][moment]
        stores = {f"{row['database']}/{row['store']}": row for row in kept["databases"]}
        kept_by_moment[moment] = {name: row["rows"] for name, row in stores.items()}
        for name, row in stores.items():
            if name.startswith("proctoring-evidence/"):
                continue
            if template and name.startswith("proctoring-identity/"):
                assert row["vectors"] == 0, (moment, row)
                continue
            assert (row["rows"], row["binary"], row["vectors"]) == (0, 0, 0), (moment, row)
        assert kept["caches"] == [], moment
    return kept_by_moment


def journal(stand, sid):
    """Answers and events of the attempt: nothing confirmed is lost, nothing is doubled."""
    answers = stand.sql(
        f"SELECT question_id, version FROM student_answers WHERE session_id = '{sid}'"  # noqa: S608
    )
    events = stand.sql(
        "SELECT sequence_number, event_type FROM proctoring_events "  # noqa: S608
        f"WHERE session_id = '{sid}' ORDER BY sequence_number"
    )
    assert len(answers) == 1
    numbers = [int(number) for number, _ in events]
    assert numbers == list(range(1, len(numbers) + 1)), numbers
    ((status, profile, value),) = stand.sql(
        "SELECT s.status, s.processing_profile, a.value_json FROM exam_sessions s "  # noqa: S608
        f"JOIN student_answers a ON a.session_id = s.id WHERE s.id = '{sid}'"
    )
    return dict(status=status, profile=profile, events=Counter(k for _, k in events), value=value)


def needles(photo: bytes) -> dict[str, bytes]:
    """Pieces of the photo that no other data contains: binary and as base64."""
    middle = len(photo) // 6 * 3
    return {
        "binary": photo[middle : middle + 48],
        "base64": base64.b64encode(photo[middle : middle + 48]),
        "hex": photo[middle : middle + 24].hex().encode(),
    }


def leftovers(stand, photos: dict[str, bytes]) -> dict:
    """Searches the volumes, temporary files, changed files and logs for pieces of the photos."""
    wanted = {
        f"{name} {form}": piece
        for name, photo in photos.items()
        for form, piece in needles(photo).items()
    }
    # A control: the same search must find what the database is known to keep.
    control = stand.admin.email.encode()
    found = stand.places_with({**wanted, "control": control})
    assert any(place.startswith("mysql") for place in found.pop("control")), "the search is blind"
    return dict(
        scanned=stand.scanned, found={name: where for name, where in found.items() if where}
    )


def spooled(stand) -> list[str]:
    """Photos the gateway wrote to a temporary file: nginx reports each of them."""
    return [
        re.sub(r"^.*?(PUT|POST) ", r"\1 ", line)[:160]
        for line in stand.logs["web"].splitlines()
        if "buffered to a temporary file" in line
    ]


def participant(stand, student, scenario, out, old, sid_of):
    """An attempt in the browser with the requests of an old client between its steps."""
    staff = {"teacher": stand.teacher, "proctor": stand.proctor, "administrator": stand.admin}

    def on_step(name, account):
        if name not in CHECKPOINTS:
            return
        sid = sid_of(account)
        phase = CHECKPOINTS[name]
        old.media(phase, "student", account.tokens, sid)
        if name != "system-check" or stand.profile == "LOCAL_ONLY":
            old.late_probe(phase, "student", account.tokens, sid)
        if name in ("start", "submit"):
            old.media(phase, "anonymous", None, sid)
            for who, person in staff.items():
                old.media(phase, who, person.tokens, sid)
                old.late_probe(phase, who, person.tokens, sid)
        if name == "start":
            old.socket(phase, account.tokens, sid)
            old.refusals_over_http2(phase, account.tokens, sid)

    def confirm(code):
        if stand.profile == "HYBRID_IDENTITY":
            return in_person(stand, sid_of(student)).status_code
        reply = stand.http.post(
            f"{API}/admin/users/{student.id}/device-enrollments/confirm",
            headers=bearer(stand.proctor.tokens),
            json={"code": code},
        )
        return reply.status_code

    def reference(sid):
        if scenario == "hybrid":
            done = register(stand, sid)
            assert done.status_code == 200, done.text
            # Issued in time and never used by the page: the old client keeps it for later.
            assert old.take_challenge(student, sid).status_code == 200

    return attend(
        stand, student, scenario, out, on_step=on_step, staff=confirm, reference=reference
    )


CHECKPOINTS = {
    "system-check": "identity check",
    "server-check": "admitted",
    "face-check": "admitted",
    "start": "exam",
    "sign-in-again": "new sign-in",
    "network-loss": "network restored",
    "restored-tab": "tab restored",
    "submit": "after the exam",
}


def finish(stand, sid, run, steps, allowed, *, probes, template):
    """Everything the four records and the storage of the stand say about one attempt."""
    profile = stand.profile
    page = check_page(run["capture"], steps, allowed)
    storage = check_browser_storage(run["capture"], template=template)
    moments, report, api = compare(stand, sid, run)
    requests, counted, refused = check_tools(stand, run, profile, api)
    photos = [item for item in requests if item[1].endswith(VERIFY)]
    assert len(photos) == probes == len(bodies := blobs(run))
    assert all(url.split("?")[0].endswith(VERIFY) for url, _ in bodies)
    assert all(kind == "image/jpeg" for _, _, kind, _ in photos)
    assert violations([item for item in requests if item not in photos]) == []
    later = [entry for entry in api if har_time(entry) >= moments["admitted"]]
    biggest = max(body_size(entry) for entry in later)
    assert biggest <= SMALL_BODY
    assert not [entry for entry in later if entry["request"]["url"].endswith(VERIFY)]
    state = journal(stand, sid)
    assert (state["status"], state["profile"]) == ("COMPLETED", profile)
    assert set(state["events"]) <= set(
        MODEL_VERSIONS_BY_POLICY["hybrid-1" if profile == "HYBRID_IDENTITY" else "local-1"]
    )
    summary = dict(
        page=page,
        browser_storage=storage,
        probe_bytes=[len(body) for _, body in bodies],
        largest_body_after_admission=biggest,
        gateway_counters=counted,
        refused_by_gateway_log=refused,
        journal=state,
        **report,
    )
    dump(run["out"] / "summary.json", summary)
    return summary, [body for _, body in bodies]


def api_attempt(stand, student, assignment):
    """An attempt up to the identity check, over TLS, without a browser."""
    http, who = stand.http, bearer(student.tokens)
    created = http.post(f"{API}/sessions", headers=who, json={"assignment_id": assignment})
    assert created.status_code == 201, created.text
    sid = created.json()["id"]
    accepted = http.post(
        f"{API}/sessions/{sid}/consent",
        headers=who,
        json={"accepted": True, "policy_version": "1.0"},
    )
    assert accepted.status_code == 204, accepted.text
    checked = http.post(f"{API}/sessions/{sid}/system-check", headers=who, json=SYSTEM_CHECK)
    assert checked.json()["status"] == "IDENTITY_CHECK", checked.text
    return sid


def event(seq, kind, policy="hybrid-1"):
    return dict(
        client_id=f"evt-{seq}",
        seq=seq,
        event_type=kind,
        offset_ms=1000 * seq,
        duration_ms=0,
        model_version=MODEL_VERSIONS_BY_POLICY[policy][kind],
        policy_version=policy,
    )


def pause_and_bypasses(stand, old, first, second):
    """T03: changed profile and role, an outdated client, a pause and a restart in the middle."""
    http = stand.http
    exam, (one, two) = exam_for(stand, first, second)
    sid = api_attempt(stand, first, one)
    assert register(stand, sid).status_code == 200
    assert old.take_challenge(first, sid).status_code == 200
    admitted = in_person(stand, sid)
    assert admitted.status_code == 200 and admitted.json()["status"] == "READY"
    old.late_probe("admitted by staff", "student", first.tokens, sid)
    started = http.post(f"{API}/sessions/{sid}/start", headers=bearer(first.tokens))
    assert started.status_code == 200, started.text
    old.late_probe("exam", "student", first.tokens, sid)
    save(http, first.tokens, sid, exam["question_id"], exam["wrong_option_id"], "before-pause")
    sent = http.post(
        f"{API}/sessions/{sid}/events", headers=bearer(first.tokens), json=event(1, "TAB_HIDDEN")
    )
    assert sent.status_code == 200, sent.text
    result = {}

    # The profile: the origin never relaxes, a stricter choice does not touch the attempt.
    relaxed = choose_profile(http, stand.admin.tokens, "SERVER_ASSISTED")
    result["relax the organization"] = [relaxed.status_code, refusal(relaxed)]
    assert result["relax the organization"] == [409, "POLICY_CONFLICT"]
    assert choose_profile(http, stand.admin.tokens, "LOCAL_ONLY").status_code == 200
    old.media("organization changed", "student", first.tokens, sid)
    assert choose_profile(http, stand.admin.tokens, "HYBRID_IDENTITY").status_code == 200
    kept = http.get(f"{API}/sessions/{sid}", headers=bearer(first.tokens)).json()
    assert kept["processing_profile"] == "HYBRID_IDENTITY"
    # The outdated client: another policy and the old event format.
    for name, body in (
        ("event of another policy", event(2, "TAB_HIDDEN", "local-1")),
        ("event with a frame", {**event(2, "TAB_HIDDEN"), "frame": "x"}),
        ("batch of the old client", {"events": [{"sequence_number": 2, "payload": {}}]}),
    ):
        reply = http.post(f"{API}/sessions/{sid}/events", headers=bearer(first.tokens), json=body)
        result[name] = [reply.status_code, refusal(reply)]
        assert reply.status_code in (409, 422), name
    # The role: the student gets every right and signs in again.
    roles = f"{API}/admin/users/{first.id}/roles"
    given = http.put(
        roles,
        headers=bearer(stand.admin.tokens),
        json={"role_codes": ["STUDENT", "PROCTOR", "TEACHER"]},
    )
    assert given.status_code == 200, given.text
    first.sign_in()
    old.media("role changed", "student and staff", first.tokens, sid)
    old.late_probe("role changed", "student and staff", first.tokens, sid)
    back = http.put(roles, headers=bearer(stand.admin.tokens), json={"role_codes": ["STUDENT"]})
    assert back.status_code == 200
    first.sign_in()

    # The pause of the whole origin: the API is restarted in the middle of the attempt.
    before = stand.media()
    stand.restart_api(PILOT_PAUSED="true")
    refused = http.post(
        f"{API}/sessions", headers=bearer(second.tokens), json={"assignment_id": two}
    )
    result["new attempt while paused"] = [refused.status_code, refusal(refused)]
    assert result["new attempt while paused"] == [409, "PILOT_PAUSED"]
    switched = choose_profile(http, stand.admin.tokens, "LOCAL_ONLY")
    result["profile while paused"] = [switched.status_code, refusal(switched)]
    assert switched.status_code == 409
    state = http.get(f"{API}/sessions/{sid}/sync-state", headers=bearer(first.tokens)).json()
    assert state["last_confirmed_event_sequence"] == 1
    old.media("paused", "student", first.tokens, sid)
    old.late_probe("paused", "student", first.tokens, sid)
    save(http, first.tokens, sid, exam["question_id"], exam["correct_option_id"], "while-paused", 1)
    sent = http.post(
        f"{API}/sessions/{sid}/events", headers=bearer(first.tokens), json=event(2, "TAB_HIDDEN")
    )
    assert sent.status_code == 200, sent.text
    done = http.post(f"{API}/sessions/{sid}/submit", headers=bearer(first.tokens))
    assert done.status_code == 200, done.text
    assert stand.media() == before
    result["attempt through the pause"] = journal(stand, sid)
    assert result["attempt through the pause"]["status"] == "COMPLETED"
    stand.restart_api(PILOT_PAUSED="false")
    return result, api_attempt(stand, second, two)


def incompatible(stand) -> dict[str, str]:
    """An API with a conflicting configuration stops instead of opening media."""
    said = {}
    for settings in (
        {"SESSION_RECORDING_ENABLED": "true"},
        {"LIVE_VIEW_ENABLED": "true"},
        {"PROCESSING_PROFILE": "HYBRID"},
    ):
        text = stand.refuses_to_start(**settings)
        name = " ".join("=".join(pair) for pair in settings.items())
        (key,) = settings
        assert key.lower() in text.lower(), (name, text[-500:])
        said[name] = "stopped"
    return said


def largest_probe(stand, old, student, sid):
    """Probes near the limit go through the gateway and leave no file there."""
    assert register(stand, sid).status_code == 200
    noise = b"\xff\xd8\xff\xe0" + os.urandom(300 * 1024)
    face = old.jpeg + os.urandom(2 * 1024 * 1024 - 4096 - len(old.jpeg))
    seen = []
    for photo in (noise, face):
        challenge = old.take_challenge(student, sid).json()["challenge"]
        reply = stand.http.post(
            f"{API}/sessions/{sid}{VERIFY}",
            headers={
                **bearer(student.tokens),
                "Content-Type": "image/jpeg",
                "X-Identity-Challenge": challenge,
            },
            content=photo,
        )
        outcome = reply.json().get("outcome") if reply.status_code == 200 else None
        seen.append(dict(bytes=len(photo), status=reply.status_code, outcome=outcome))
    return seen, {"noise": noise, "largest probe": face}


def closing(stand, old, report, out, photos, *, references):
    """What is left of the photos when everything is over, and that no late one was accepted."""
    report["old client"] = old.tried
    report["stored"] = stand.media()
    report["leftovers"] = leftovers(stand, photos)
    report["gateway temporary files"] = spooled(stand)
    dump(out / "report.json", report)
    assert old.tried and old.accepted() == []
    # A definite refusal of the API each time, not an error of the gateway.
    assert {item["status"] for item in old.tried if "status" in item} <= {401, 403, 404, 409, 422}
    assert report["stored"] == {**NO_MEDIA, "face_references": references}
    kept = stand.sql("SELECT DISTINCT object_key, source FROM face_references")
    assert kept == ([["NULL", "IN_PERSON"]] if references else [])
    assert report["leftovers"]["found"] == {}
    assert report["gateway temporary files"] == []


def opening(stand, tmp_path, name):
    report = dict(profile=stand.profile, versions=stand.versions(), started=datetime.now(UTC))
    return OldClient(stand), report, out_folder(tmp_path, name)


def test_hybrid_identity_on_the_stand(stand_factory, tmp_path):
    """T01 and T02 in the browser, with the server check and with a staff member."""
    stand = stand_factory("HYBRID_IDENTITY", pad_stub=True)
    old, report, out = opening(stand, tmp_path, "hybrid")
    first, second = (stand.user(f"student-{name}", "STUDENT") for name in ("one", "two"))

    def sid_of(account):
        return latest_session(stand, account)

    # The server compares the probe with the reference (PAD is a stub).
    exam_for(stand, first)
    run = participant(stand, first, "hybrid", out / "server", old, sid_of)
    report["server check"], (probe,) = finish(
        stand, sid_of(first), run, HYBRID_STEPS, HYBRID_ALLOWED, probes=1, template=False
    )
    assert probe.startswith(b"\xff\xd8\xff")
    dump(out / "report.json", report)
    # The real configuration of today: no PAD, so no probe at all and a staff member decides.
    stand.restart_api(STAND_APP="app.main:app")
    exam_for(stand, second)
    run = participant(stand, second, "hybrid-staff", out / "staff", old, sid_of)
    report["staff check"], _ = finish(
        stand, sid_of(second), run, HYBRID_STEPS, HYBRID_ALLOWED, probes=0, template=False
    )
    closing(stand, old, report, out, {"probe": probe, "reference": old.jpeg}, references=1)


def test_hybrid_bypasses_and_pause_on_the_stand(stand_factory, tmp_path):
    """T03: an altered client, changed settings and roles, a pause with a restart of the API."""
    # Off by default: without it an organization cannot touch the profile or the pause at all.
    stand = stand_factory("HYBRID_IDENTITY", pad_stub=True, ADMIN_CONTROLS_ENABLED="true")
    old, report, out = opening(stand, tmp_path, "bypasses")
    first, second = (stand.user(f"student-{name}", "STUDENT") for name in ("one", "two"))
    report["bypasses"], waiting = pause_and_bypasses(stand, old, first, second)
    report["incompatible configuration"] = incompatible(stand)
    report["largest probe"], photos = largest_probe(stand, old, second, waiting)
    closing(stand, old, report, out, {"reference": old.jpeg, **photos}, references=2)
    assert [item["outcome"] for item in report["largest probe"]] == ["RETRY", "VERIFIED"]


def test_local_only_on_the_stand(stand_factory, tmp_path):
    """T01 and T02 of LOCAL_ONLY: zero media in every phase, the identity check included."""
    stand = stand_factory("LOCAL_ONLY")
    old, report, out = opening(stand, tmp_path, "local")
    student = stand.user("student-one", "STUDENT")

    def sid_of(account):
        return latest_session(stand, account)

    exam_for(stand, student)
    run = participant(stand, student, "local", out / "device", old, sid_of)
    report["device check"], _ = finish(
        stand, sid_of(student), run, STEPS, ALLOWED, probes=0, template=True
    )
    refused = register(stand, sid_of(student))
    assert (refused.status_code, refusal(refused)) == (403, "MEDIA_DISABLED")
    report["incompatible configuration"] = incompatible(stand)
    closing(stand, old, report, out, {"refused photo": old.jpeg}, references=0)
    assert {item["code"] for item in old.tried if "code" in item} == {"MEDIA_DISABLED"}


@pytest.mark.skipif(
    not os.environ.get("STAND_PREVIOUS_TAG"), reason="STAND_PREVIOUS_TAG: images to roll back to"
)
def test_rollback_on_the_stand(stand_factory, tmp_path):
    """HYB-11: a paused pilot goes back to the previous release in the middle of an attempt.

    The answers, the journal and the ban on media stay; the attempt is finished on the previous
    release and is still whole after the return to the new one."""
    stand = stand_factory("HYBRID_IDENTITY")
    old, report, out = opening(stand, tmp_path, "rollback")
    http, first, second = (
        stand.http,
        *(stand.user(f"student-{x}", "STUDENT") for x in ("one", "two")),
    )
    exam, (one, two) = exam_for(stand, first, second)
    sid = api_attempt(stand, first, one)
    assert in_person(stand, sid).status_code == 200
    who = bearer(first.tokens)
    assert http.post(f"{API}/sessions/{sid}/start", headers=who).status_code == 200
    question = exam["question_id"]
    save(http, first.tokens, sid, question, exam["wrong_option_id"], "before-rollback")
    sent = http.post(f"{API}/sessions/{sid}/events", headers=who, json=event(1, "TAB_HIDDEN"))
    assert sent.status_code == 200, sent.text
    before = stand.media()

    stand.restart_api(PILOT_PAUSED="true")
    report["previous release"] = stand.switch_version(os.environ["STAND_PREVIOUS_TAG"])
    assert report["previous release"] != report["versions"]["api"].split()[0]
    policy = http.get(f"{API}/processing-policy").json()
    assert policy == {"profile": "HYBRID_IDENTITY", "policy_version": "hybrid-1"}
    kept = http.get(f"{API}/sessions/{sid}", headers=bearer(first.tokens)).json()
    assert (kept["status"], kept["processing_profile"]) == ("IN_PROGRESS", "HYBRID_IDENTITY")
    refused = http.post(
        f"{API}/sessions", headers=bearer(second.tokens), json={"assignment_id": two}
    )
    assert (refused.status_code, refusal(refused)) == (409, "PILOT_PAUSED")
    old.media("rolled back", "student", first.tokens, sid)
    old.late_probe("rolled back", "student", first.tokens, sid)
    save(http, first.tokens, sid, question, exam["correct_option_id"], "after-rollback", 1)
    sent = http.post(
        f"{API}/sessions/{sid}/events", headers=bearer(first.tokens), json=event(2, "TAB_HIDDEN")
    )
    assert sent.status_code == 200, sent.text
    done = http.post(f"{API}/sessions/{sid}/submit", headers=bearer(first.tokens))
    assert done.status_code == 200, done.text
    report["finished on the previous release"] = journal(stand, sid)
    assert report["finished on the previous release"]["status"] == "COMPLETED"

    stand.switch_version(os.environ["STAND_TAG"])
    assert journal(stand, sid) == report["finished on the previous release"]
    stand.restart_api(PILOT_PAUSED="false")
    waiting = api_attempt(stand, second, two)
    assert in_person(stand, waiting).status_code == 200
    report["old client"] = old.tried
    report["stored"] = stand.media()
    dump(out / "report.json", report)
    assert old.accepted() == [] and stand.media() == before
