"""Helpers of the LOCAL_ONLY acceptance tests (T01–T03): a synthetic attempt and a media check.

``violations`` reads a captured request the way a network capture is read on the stand: the
content type, the size, the first bytes and every value of a JSON body.
"""

import base64
import json
import re
from types import SimpleNamespace

from sqlalchemy import func, select

from app.config import get_settings
from app.event_catalog import LOCAL_MODEL_VERSIONS
from app.models import EvidenceArtifact, FaceReference, IdentityCheck, MediaFile
from tests.conftest import bearer, login
from tests.helpers import assign, create_published_exam
from tests.helpers_accounts import MfaClock
from tests.helpers_accounts import enroll_mfa as enable_mfa
from tests.helpers_proctoring import run
from tests.test_device_enrollment import Device, confirm, enroll
from tests.test_processing_policy import choose_profile, enroll_mfa

API = "/api/v1"
MEDIA_TYPES = ("image/", "audio/", "video/", "multipart/", "application/octet-stream")
MAGIC = (b"\xff\xd8\xff", b"\x89PNG", b"\x1a\x45\xdf\xa3", b"RIFF", b"OggS", b"GIF8", b"ID3")
MEDIA_KEYS = frozenset(
    "image frame photo snapshot audio video clip recording embedding descriptor template"
    " landmarks sdp candidate pcm samples waveform transcript".split()
)
BASE64 = re.compile(r"[A-Za-z0-9+/_-]{200,}={0,2}")
UUID = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")
BODY_LIMIT = 64 * 1024


def media_in(value, path="body"):
    """Places of a JSON value that look like media or biometric features."""
    found = []
    if isinstance(value, dict):
        for key, item in value.items():
            if str(key).lower() in MEDIA_KEYS:
                found.append(f"{path}.{key}: media field")
            found.extend(media_in(item, f"{path}.{key}"))
    elif isinstance(value, list):
        numeric = [x for x in value if isinstance(x, int | float) and not isinstance(x, bool)]
        if len(numeric) >= 32 and len(numeric) == len(value):
            found.append(f"{path}: numeric array of {len(value)} (samples or a template)")
        for index, item in enumerate(value):
            found.extend(media_in(item, f"{path}[{index}]"))
    elif isinstance(value, str):
        if value.startswith(("data:", "blob:")):
            found.append(f"{path}: embedded data")
        elif BASE64.fullmatch(value):
            padded = value.replace("-", "+").replace("_", "/") + "=" * (-len(value) % 4)
            try:
                decoded = base64.b64decode(padded)
            except ValueError:
                decoded = b""
            if decoded.startswith(MAGIC):
                found.append(f"{path}: encoded media")
    return found


def violations(requests):
    """Why a captured request carries, or may carry, student media."""
    found = []
    for method, path, content_type, body in requests:
        where = f"{method} {path}"
        if content_type.lower().startswith(MEDIA_TYPES):
            found.append(f"{where}: {content_type}")
        if len(body) > BODY_LIMIT:
            found.append(f"{where}: body of {len(body)} bytes")
        if body.startswith(MAGIC):
            found.append(f"{where}: binary media")
        if not body:
            continue
        try:
            found.extend(f"{where}: {x}" for x in media_in(json.loads(body)))
        except ValueError:
            found.append(f"{where}: body is not JSON")
    return found


class Capture:
    """Every request the test clients send, as a capture on the server side of the network."""

    def __init__(self, *clients):
        self.requests = []
        self.old_client = []
        self._target = self.requests
        for client in clients:
            client.event_hooks["request"].append(self._record)

    def _record(self, request):
        self._target.append(
            (
                request.method,
                UUID.sub("{id}", request.url.path),
                request.headers.get("content-type", ""),
                request.read(),
            )
        )

    def as_old_client(self, action):
        """Requests of an outdated client are kept apart: they must be refused, not absent."""
        self._target = self.old_client
        try:
            return action()
        finally:
            self._target = self.requests

    def routes(self):
        return sorted({(method, path) for method, path, _, _ in self.requests})


def local_organization(client, admin_tokens, student_tokens, monkeypatch, session_factory):
    """A LOCAL_ONLY organization: recording and Live View are off, students have MFA.

    The first student enables MFA as a user does, so a new login can be completed; both
    students sign in before MFA becomes mandatory for them."""
    monkeypatch.setattr(get_settings(), "session_recording_enabled", False)
    monkeypatch.setattr(get_settings(), "live_view_enabled", False)
    clock = MfaClock(monkeypatch)
    secret, _ = enable_mfa(client, student_tokens, clock)
    another = login(client, "student-a2@example.edu")
    assert choose_profile(client, admin_tokens, "LOCAL_ONLY").status_code == 200
    enroll_mfa(session_factory, "student-a2")
    return SimpleNamespace(another=another, clock=clock, secret=secret)


def sign_in_again(client, local):
    """A new login of the student in the middle of the attempt: password, then the code."""
    challenge = login(client, "student-a@example.edu")
    assert challenge["mfa_required"] is True and "access_token" not in challenge
    local.clock.advance()
    verified = client.post(
        f"{API}/auth/mfa/verify",
        json={"mfa_token": challenge["mfa_token"], "code": local.clock.code(local.secret)},
    )
    assert verified.status_code == 200, verified.text
    return verified.json()


def local_event(seq, event_type, **extra):
    return dict(
        client_id=f"evt-{seq}",
        seq=seq,
        event_type=event_type,
        offset_ms=1000 * seq,
        duration_ms=0,
        model_version=LOCAL_MODEL_VERSIONS[event_type],
        policy_version="local-1",
        **extra,
    )


def begin(client, teacher_tokens, student_tokens, proctor_tokens, device=None):
    """Registration of the device, the identity step on the device and the start of the exam."""
    student = bearer(student_tokens)
    device = device or Device()
    code = enroll(client, student_tokens, device).json()["code"]
    enrollment_id = confirm(client, proctor_tokens, code).json()["id"]
    exam = create_published_exam(
        client, teacher_tokens, with_essay=False, requires_identity_check=True
    )
    assignment = assign(client, teacher_tokens, exam["exam_id"], "student-a")
    created = client.post(f"{API}/sessions", headers=student, json={"assignment_id": assignment})
    assert created.status_code == 201, created.text
    sid = created.json()["id"]
    assert created.json()["processing_profile"] == "LOCAL_ONLY"
    consent = client.post(
        f"{API}/sessions/{sid}/consent",
        headers=student,
        json={"accepted": True, "policy_version": "1.0"},
    )
    assert consent.status_code == 204, consent.text
    checked = client.post(
        f"{API}/sessions/{sid}/system-check",
        headers=student,
        json=dict(
            camera=True,
            microphone=True,
            screen_share=False,
            browser_supported=True,
            network_ok=True,
            performance_ok=True,
            details={"source": "synthetic"},
        ),
    )
    assert checked.status_code == 200 and checked.json()["status"] == "IDENTITY_CHECK"
    base = f"{API}/sessions/{sid}/identity-local"
    challenge = client.post(f"{base}/challenge", headers=student).json()["challenge"]
    matched = client.post(
        base,
        headers=student,
        json=dict(
            enrollment_id=enrollment_id, challenge=challenge, signature=device.sign(challenge)
        ),
    )
    assert matched.status_code == 200 and matched.json()["identity_decision"] == "MATCH"
    assert client.post(f"{API}/sessions/{sid}/start", headers=student).status_code == 200
    return exam, sid


def stored_media(session_factory, storage):
    """Objects and rows that could hold student media: all of them must stay empty."""

    async def count():
        async with session_factory() as db:
            return {
                model.__name__: await db.scalar(select(func.count()).select_from(model))
                for model in (EvidenceArtifact, IdentityCheck, FaceReference, MediaFile)
            }

    return dict(objects=len(storage.objects), **run(count()))


NOTHING = dict(objects=0, EvidenceArtifact=0, IdentityCheck=0, FaceReference=0, MediaFile=0)
