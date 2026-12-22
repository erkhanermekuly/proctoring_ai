"""Opt-in Chromium run of a HYBRID_IDENTITY attempt (plan HYB-04, criterion H04).

Same variables and harness as browser_local_only.py. The server compares the probe with the real
face models (YuNet and SFace) and an approved reference made from the same test picture.
PAD is a stub that always answers LIVE: there is no approved PAD model yet (HYB-07), so this run
says nothing about presentation attacks.

What is checked: the camera and the network stay quiet until the student asks for the check; one
picture leaves the browser, before admission and to the approved route only; after admission no
media, WebRTC or recorder is used; the same face causes no event; a closed browser loses the
template, which gives a technical event and neither a new template nor a server check; answers and
events survive a network loss without duplicates; nothing is left in the browser or the storage.
"""

import json
import os
from collections import Counter
from pathlib import Path

import pytest
from sqlalchemy import func, select

from app.event_catalog import MODEL_VERSIONS_BY_POLICY
from app.face_engine import get_face_engine, seal_embedding
from app.face_pad import LIVE, PadResult, get_pad_engine
from app.main import app
from app.models import (
    ExamSession,
    FaceReference,
    HybridIdentityAttempt,
    LocalIdentityConfirmation,
    ProctoringEvent,
    StudentAnswer,
)
from app.studies.observations import timeline
from tests.browser_local_only import ALLOWED, NEEDED, OUTBOUND, ROOT, STEPS, drive
from tests.conftest import bearer
from tests.helpers import assign, create_published_exam
from tests.helpers_local import NOTHING, UUID, media_in, stored_media, violations
from tests.helpers_proctoring import run
from tests.test_hybrid_admission import age
from tests.test_hybrid_policy import media_off  # noqa: F401 - fixture
from tests.test_processing_policy import choose_profile, enroll_mfa

BASE = "/api/v1/sessions/{id}/identity-hybrid"
VERIFY = ("POST", f"{BASE}/verify")
HYBRID_STEPS = [
    step
    for name in STEPS
    if name != "device-registration"
    for step in (
        ("server-check",)
        if name == "face-check"
        else ("same-face", name)
        if name == "browser-closed"
        else (name,)
    )
]
HYBRID_ALLOWED = {
    item for item in ALLOWED if "identity-local" not in item[1] and "enrollments" not in item[1]
} | {VERIFY, ("POST", f"{BASE}/challenge")}


class AlwaysLive:
    version = "stub-always-live"

    def assess(self, image: bytes) -> PadResult:
        return PadResult(LIVE)


@pytest.mark.skipif(
    not all(os.environ.get(name) for name in NEEDED),
    reason="Opt-in Docker and Chromium run. See docs/operations/local-only-network.md",
)
@pytest.mark.parametrize("scenario", ["hybrid", "hybrid-staff", "hybrid-expired"])
def test_browser_hybrid(
    scenario,
    client,
    admin_tokens,
    proctor_tokens,
    teacher_tokens,
    student_tokens,
    media_off,  # noqa: F811
    storage,
    session_factory,
    tmp_path,
):
    engine = get_face_engine()
    assert engine is not None, "the face models of the server are needed for this run"
    app.dependency_overrides[get_face_engine] = lambda: engine
    by_server, expired = scenario != "hybrid-staff", scenario == "hybrid-expired"
    checks_expected = by_server + expired
    if by_server:
        app.dependency_overrides[get_pad_engine] = AlwaysLive
    picture = (ROOT / "tests/e2e/fixtures-data/face.jpg").read_bytes()
    embedding = engine.analyze(picture).embedding
    assert embedding is not None

    async def add_reference():
        async with session_factory() as db:
            db.add(
                FaceReference(
                    organization_id="org-a",
                    user_id="student-a",
                    status="ACTIVE",
                    object_key=None,
                    media_type="image/jpeg",
                    sha256="0" * 64,
                    size_bytes=1,
                    embedding_encrypted=seal_embedding(embedding),
                    model_version=engine.model_version,
                    consent_version="1",
                    source="IN_PERSON",
                )
            )
            await db.commit()

    run(add_reference())
    assert choose_profile(client, admin_tokens, "HYBRID_IDENTITY").status_code == 200
    enroll_mfa(session_factory)
    # The exam does not ask for an identity check: the profile does.
    exam = create_published_exam(
        client, teacher_tokens, with_essay=False, requires_identity_check=False
    )
    assign(client, teacher_tokens, exam["exam_id"], "student-a")

    def staff_confirms(code):
        if code == "expire":
            # HYB-11: the student left the admission unused for hours.
            return age(session_factory, None, hours=5)

        async def attempt():
            async with session_factory() as db:
                return await db.scalar(select(ExamSession.id))

        return client.post(
            f"/api/v1/sessions/{run(attempt())}/identity-hybrid/in-person",
            headers=bearer(proctor_tokens),
            json={"document_checked": True},
        ).status_code

    out = Path(os.environ.get("PHD_OUT") or tmp_path / "out") / scenario
    out.mkdir(parents=True, exist_ok=True)
    capture, received = drive(client, student_tokens, out, scenario, staff_confirms)
    assert capture["steps"] == HYBRID_STEPS

    # 1. Opening the step turns on no camera and asks the server for nothing; the camera of the
    # preview alone sends nothing either.
    assert capture["before_check"] == {"cameras": 0, "identity": 0}
    assert capture["before_send"] == {"probes": 0, "cameras": 0}

    # 2. One picture, to the approved route, before the start; everything else is small JSON.
    # When a staff member confirms the identity no picture leaves the browser at all.
    probes = [item for item in received if (item[0], item[1]) == VERIFY]
    assert len(probes) == checks_expected
    for probe in probes:
        assert probe[2] == "image/jpeg" and probe[3].startswith(b"\xff\xd8\xff")
    assert violations([item for item in received if item not in probes]) == []
    order = [(method, path) for method, path, _, _ in received]
    if by_server:
        assert order.index(VERIFY) < order.index(("POST", "/api/v1/sessions/{id}/start"))
    routes = {(item["method"], UUID.sub("{id}", item["path"])) for item in capture["http"]}
    assert routes <= HYBRID_ALLOWED, sorted(routes - HYBRID_ALLOWED)
    assert not [x for x in capture["http"] if x.get("outcome") in ("foreign", "static-write")]
    assert any(item.get("outcome") == "offline" for item in capture["http"])
    frames = [frame for frame in capture["ws"] if frame["event"] == "sent"]
    assert frames and not any(frame["binary"] for frame in frames)
    assert all(media_in(json.loads(frame["text"])) == [] for frame in frames)
    used = Counter(item["kind"] for item in capture["page"])
    assert used["getUserMedia"] >= 1
    assert {name: used[name] for name in OUTBOUND if used[name]} == {}

    # The same face was really compared on the device, and one template was built in the attempt.
    compared = Counter(
        item["detail"]["decision"] for item in capture["page"] if item["kind"] == "compared"
    )
    assert compared["MATCH"] >= 3 and compared["MISMATCH"] == 0
    built = [item["detail"] for item in capture["page"] if item["kind"] == "template"]
    assert built == [{"ok": True}] * (2 if expired else 1)

    # 3. The browser keeps no template, sample or queue: the template lived in memory only.
    for moment in ("finished", "signed_out"):
        kept = capture["storage"][moment]
        for row in kept["databases"]:
            assert (row["rows"], row["binary"], row["vectors"]) == (0, 0, 0), (moment, row)
        assert kept["caches"] == [], moment

    # 4. The server: one admission, a journal of closed events, no media but the reference.
    assert stored_media(session_factory, storage) == {**NOTHING, "FaceReference": 1}

    async def stored():
        async with session_factory() as db:
            session = (await db.scalars(select(ExamSession))).one()
            events = (
                await db.scalars(select(ProctoringEvent).order_by(ProctoringEvent.sequence_number))
            ).all()
            methods = (await db.scalars(select(LocalIdentityConfirmation.method))).all()
            checks = (await db.scalars(select(HybridIdentityAttempt.outcome))).all()
            answers = await db.scalar(select(func.count()).select_from(StudentAnswer))
            return session, events, methods, checks, answers

    session, events, methods, checks, answers = run(stored())
    assert (session.processing_profile, session.status) == ("HYBRID_IDENTITY", "COMPLETED")
    assert sorted(methods) == ["ADMISSION_EXPIRED"] * expired + [
        "SERVER_1TO1" if by_server else "IN_PERSON"
    ]
    assert [outcome for outcome in checks if outcome] == ["VERIFIED"] * checks_expected
    assert answers == 1
    kinds = Counter(event.event_type for event in events)
    assert set(kinds) <= set(MODEL_VERSIONS_BY_POLICY["hybrid-1"])
    assert "IDENTITY_MISMATCH" not in kinds
    # The closed browser and the restored tab: one technical event each, never a violation.
    assert kinds["IDENTITY_UNAVAILABLE"] == 2
    # The proctor's report of this real journal: no false gap, one honest question (HYB-05).

    async def proctor_view():
        async with session_factory() as db:
            return await timeline(db, "org-a", session.id, None)

    view = run(proctor_view())
    assert view["identity"] == ("SERVER_VERIFIED" if by_server else "IN_PERSON_VERIFIED")
    assert view["missing"] == [] == view["sequence_gaps"]
    assert view["questions"] == ["RECHECK_DOCUMENT"]
    sequences = [event.sequence_number for event in events]
    assert len(sequences) == len(set(sequences))
    summary = dict(
        steps=capture["steps"],
        requests=len(received),
        scenario=scenario,
        probe_bytes=[len(probe[3]) for probe in probes],
        compared=dict(compared),
        events=dict(kinds),
        before_check=capture["before_check"],
        camera_and_microphone_requests=used["getUserMedia"],
    )
    print(json.dumps(summary, ensure_ascii=False, indent=2))
    if os.environ.get("PHD_REPORT"):
        Path(os.environ["PHD_REPORT"]).write_text(json.dumps(summary, ensure_ascii=False, indent=2))
