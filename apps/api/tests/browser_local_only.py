"""Opt-in Chromium run of a LOCAL_ONLY attempt (plan T01 and T02).

Pass PHD_DIST (the built web bundle), PHD_MODULES (Playwright node_modules) and PHD_BROWSER
(a matching local image); PHD_REPORT names a file for the summary. The browser has no network:
tests/e2e/scripts/local-session.cjs serves the bundle from the disk and hands every API request
to this test, which sends it to the real application. The camera of the browser shows a phone,
the microphone plays a tone, the detectors are the models of the bundle.

What is checked: the requests of the browser, WebSocket frames, the use of WebRTC and of the
recorder, what the browser stores after the end, and what the server stored. The gateway and
the network of a stand are not part of this run (docs/operations/local-only-network.md).
"""

import base64
import json
import os
import subprocess
from collections import Counter
from pathlib import Path

import pytest
from sqlalchemy import select

from app.event_catalog import LOCAL_MODEL_VERSIONS
from app.models import ExamSession, ProctoringEvent
from tests.conftest import bearer
from tests.helpers import assign, create_published_exam
from tests.helpers_local import NOTHING, UUID, media_in, stored_media, violations
from tests.helpers_proctoring import run
from tests.test_device_enrollment import confirm

ROOT = Path(__file__).resolve().parents[3]
NEEDED = ("PHD_DIST", "PHD_MODULES", "PHD_BROWSER")
# Interfaces that could carry media out of the page: none of them is used in LOCAL_ONLY.
OUTBOUND = (
    "RTCPeerConnection",
    "webkitRTCPeerConnection",
    "MediaRecorder",
    "WebTransport",
    "EventSource",
    "sendBeacon",
    "getDisplayMedia",
)
# The sealed template record of the device: metadata, the nonce and the ciphertext.
TEMPLATE = ("owner", "enrollmentId", "modelVersion", "createdAt", "expiresAt", "iv", "sealed")
STEPS = [
    "sign-in",
    "device-registration",
    "rules",
    "consent",
    "system-check",
    "face-check",
    "start",
    "answer",
    "browser-closed",
    "sign-in-again",
    "phone-in-view",
    "network-loss",
    "restored-tab",
    "submit",
    "after-the-exam",
    "sign-out",
]
# What the browser may send during the attempt: JSON only.
ALLOWED = {
    ("GET", "/api/v1/auth/me"),
    ("POST", "/api/v1/auth/refresh"),
    ("POST", "/api/v1/auth/logout"),
    ("GET", "/api/v1/account/mfa"),
    ("GET", "/api/v1/account/device-enrollments"),
    ("POST", "/api/v1/account/device-enrollments"),
    ("GET", "/api/v1/me/assignments"),
    ("GET", "/api/v1/me/results"),
    ("POST", "/api/v1/sessions"),
    ("GET", "/api/v1/sessions/{id}"),
    ("POST", "/api/v1/sessions/{id}/consent"),
    ("POST", "/api/v1/sessions/{id}/system-check"),
    ("POST", "/api/v1/sessions/{id}/identity-local/challenge"),
    ("POST", "/api/v1/sessions/{id}/identity-local"),
    ("POST", "/api/v1/sessions/{id}/start"),
    ("PATCH", "/api/v1/sessions/{id}/answers"),
    ("GET", "/api/v1/sessions/{id}/sync-state"),
    ("POST", "/api/v1/sessions/{id}/heartbeat"),
    ("POST", "/api/v1/sessions/{id}/events"),
    ("POST", "/api/v1/sessions/{id}/submit"),
    ("GET", "/api/v1/me/sessions/{id}/messages"),
    ("GET", "/api/v1/me/sessions/{id}/identity-status"),
    ("GET", "/api/v1/processing-policy"),
    ("GET", "/api/v1/health"),
    ("GET", "/api/v1/ready"),
}


def drive(client, tokens, out, scenario, staff_code=None, script="local-session.cjs"):
    """Runs the scenario as the user of ``tokens``; returns the browser's own record and what
    reached the API."""
    pictures = ROOT / "tests/e2e/fixtures-data"
    image = os.environ["PHD_BROWSER"]
    assert not image.startswith("-")
    mounts = {
        os.environ["PHD_DIST"]: "/dist:ro",
        os.environ["PHD_MODULES"]: "/work/node_modules:ro",
        str(ROOT / "tests/e2e/scripts" / script): "/work/run.cjs:ro",
        str(pictures / "face.jpg"): "/work/face.jpg:ro",
        str(pictures / "phone1.jpg"): "/work/phone.jpg:ro",
        str(out): "/out",
    }
    cmd = ["docker", "run", "--rm", "-i", "--network", "none", "--cpus=2", "--memory=3g"]
    cmd += ["--user", f"{os.getuid()}:{os.getgid()}", "-e", "HOME=/tmp"]
    cmd += ["-e", "EXAM_TITLE=Mathematics Exam", "-e", f"SCENARIO={scenario}"]
    for source, target in mounts.items():
        cmd += ["-v", f"{source}:{target}"]
    cmd += ["-w", "/work", "--entrypoint", "node", image, "run.cjs"]

    received = []  # what reached the API, as the gateway of a stand would see it
    result = {}
    with subprocess.Popen(  # noqa: S603 - fixed Docker command, explicit local test image
        cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True, bufsize=1
    ) as child:
        for line in child.stdout:
            message = json.loads(line)
            reply = {}
            if message["op"] == "capture":
                result = message
            elif message["op"] == "confirm":
                # The staff member in the room: sees the code and the student's ID.
                reply = dict(status=staff_code(message["code"]))
            else:
                body = base64.b64decode(message["body"])
                received.append(
                    (
                        message["method"],
                        UUID.sub("{id}", message["path"].split("?")[0]),
                        message["headers"].get("content-type", ""),
                        body,
                    )
                )
                # The token is added here: it never enters the browser.
                response = client.request(
                    message["method"],
                    message["path"],
                    headers={**message["headers"], **bearer(tokens)},
                    content=body or None,
                )
                reply = dict(
                    status=response.status_code,
                    headers={
                        "content-type": response.headers.get("content-type", "application/json")
                    },
                    body=base64.b64encode(response.content).decode(),
                )
            print(json.dumps(reply), file=child.stdin, flush=True)
        code = child.wait(timeout=60)
    capture = result.get("capture") or {}
    # Synthetic data only: the whole capture is kept next to the screenshot of a failure.
    (out / "capture.json").write_text(json.dumps(capture, ensure_ascii=False, indent=1))
    assert code == 0 and not result.get("failed"), (result.get("failed"), capture.get("steps"))
    return capture, received


@pytest.mark.skipif(
    not all(os.environ.get(name) for name in NEEDED),
    reason="Opt-in Docker and Chromium run. See docs/operations/local-only-network.md",
)
def test_browser_local_only(
    client,
    local_pilot,
    storage,
    teacher_tokens,
    student_tokens,
    proctor_tokens,
    session_factory,
    tmp_path,
):
    exam = create_published_exam(
        client, teacher_tokens, with_essay=False, requires_identity_check=True
    )
    assign(client, teacher_tokens, exam["exam_id"], "student-a")
    out = Path(os.environ.get("PHD_OUT") or tmp_path / "out")
    out.mkdir(parents=True, exist_ok=True)
    capture, received = drive(
        client,
        student_tokens,
        out,
        "local",
        staff_code=lambda code: confirm(client, proctor_tokens, code).status_code,
    )
    assert capture["steps"] == STEPS

    # 1. HTTP. The browser's own record and what reached the API tell the same story.
    sent = [
        (
            item["method"],
            UUID.sub("{id}", item["path"]),
            item.get("content_type", ""),
            base64.b64decode(item.get("body", "")),
        )
        for item in capture["http"]
    ]
    assert violations(sent) == []
    assert violations(received) == []
    assert [
        item for item in capture["http"] if item.get("outcome") in ("foreign", "static-write")
    ] == []
    routes = {(method, path) for method, path, _, _ in sent}
    assert routes <= ALLOWED, sorted(routes - ALLOWED)
    assert {(method, path) for method, path, _, _ in received} <= routes
    # The network was lost and came back: nothing was sent in another form afterwards.
    assert any(item.get("outcome") == "offline" for item in capture["http"])

    # 2. WebSocket: the session channel only, text frames without media.
    frames = [frame for frame in capture["ws"] if frame["event"] == "sent"]
    assert {UUID.sub("{id}", frame["path"]) for frame in capture["ws"]} <= {
        "/api/v1/ws/sessions/{id}"
    }
    assert frames and not any(frame["binary"] for frame in frames)
    for frame in frames:
        assert media_in(json.loads(frame["text"])) == [], frame["text"][:80]

    # 3. The camera and the microphone were on, and no interface carried them out of the page.
    used = Counter(item["kind"] for item in capture["page"])
    assert used["getUserMedia"] >= 1
    assert {name: used[name] for name in OUTBOUND if used[name]} == {}

    # 4. Browser storage after the end and after the sign-out: no samples and no queue. The
    # one protected record is the template of the device: sealed with a key that cannot be
    # exported, bound to the enrollment and limited in time (plan P0-04).
    for moment in ("finished", "signed_out"):
        kept = capture["storage"][moment]
        stores = {f"{row['database']}/{row['store']}": row for row in kept["databases"]}
        template = stores.pop("proctoring-identity/templates")
        assert template["rows"] == 1 and template["vectors"] == 0, (moment, template)
        assert template["fields"] == sorted(TEMPLATE), (moment, template)
        keys = stores.pop("proctoring-identity/keys")
        assert keys["binary"] == 0 and keys["vectors"] == 0 and keys["keys"] >= 2, (moment, keys)
        for name, row in stores.items():
            assert row["binary"] == 0 and row["vectors"] == 0 and row["keys"] == 0, (moment, name)
            assert row["rows"] == 0, (moment, name, row)
        for entry in kept["local"] + kept["session"]:
            assert entry["size"] < 4096, (moment, entry)
        assert kept["caches"] == [], moment

    # 5. The server: no media object or row, a journal of closed events, a completed attempt.
    assert stored_media(session_factory, storage) == NOTHING
    assert storage.removed == []

    async def stored():
        async with session_factory() as db:
            session = (await db.scalars(select(ExamSession))).one()
            events = await db.scalars(
                select(ProctoringEvent).order_by(ProctoringEvent.sequence_number)
            )
            return session, [(row.event_type, sorted(row.payload_json)) for row in events]

    session, journal = run(stored())
    assert (session.processing_profile, session.status) == ("LOCAL_ONLY", "COMPLETED")
    closed = sorted(
        ("client_id", "duration_ms", "event_type", "model_version", "offset_ms", "policy_version")
        + ("seq",)
    )
    assert journal and all(fields == closed for _, fields in journal), journal
    assert {kind for kind, _ in journal} <= set(LOCAL_MODEL_VERSIONS)

    summary = dict(
        steps=capture["steps"],
        requests=len(sent),
        static_files=capture["statics"],
        routes=sorted(f"{method} {path}" for method, path in routes),
        largest_body=max(len(body) for _, _, _, body in sent),
        websocket_frames=len(frames),
        camera_and_microphone_requests=used["getUserMedia"],
        outbound_media_interfaces=0,
        events=dict(Counter(kind for kind, _ in journal)),
        storage={
            moment: dict(
                local=[entry["key"] for entry in capture["storage"][moment]["local"]],
                databases=[
                    f"{row['database']}/{row['store']}: {row['rows']}"
                    for row in capture["storage"][moment]["databases"]
                ],
            )
            for moment in ("finished", "signed_out")
        },
        server=NOTHING,
    )
    print(json.dumps(summary, ensure_ascii=False, indent=2))
    if os.environ.get("PHD_REPORT"):
        Path(os.environ["PHD_REPORT"]).write_text(json.dumps(summary, ensure_ascii=False, indent=2))
