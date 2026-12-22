"""HYB-07: a rush of students waits for the models instead of being sent to the staff, and the PAD
candidate stays outside the admission until a signed T04 report."""

import asyncio
import os
from pathlib import Path
from threading import BoundedSemaphore

import pytest

import app.hybrid_identity_api as hybrid
from app.face_engine import default_model_dir
from app.face_pad import ATTACK, LIVE, UNCERTAIN, get_pad_engine
from app.face_pad_minifasnet import MiniFasNetPad, PadModelError, patch_box
from tests.helpers_proctoring import run
from tests.test_hybrid_identity import (  # noqa: F401 - fixtures
    add_reference,
    challenge,
    frame,
    media_off,
    pad,
    pending,
    verify,
)

ROOT = Path(__file__).resolve().parents[3]


def rush(students, *, places=4, work=0.02):
    """How many of the students who came at the same moment were let in."""

    async def scenario():
        queue, slots, let_in = hybrid.ProbeQueue(), BoundedSemaphore(places), []

        async def one():
            if await queue.enter(slots):
                await asyncio.sleep(work)
                slots.release()
                let_in.append(1)

        await asyncio.gather(*(one() for _ in range(students)))
        assert queue.waiting == 0
        return len(let_in)

    return run(scenario())


def test_a_whole_group_that_starts_together_is_checked():
    assert rush(40) == 40


def test_the_queue_is_bounded_in_length_and_time(monkeypatch):
    monkeypatch.setattr(hybrid, "MAX_WAITING_PROBES", 6)
    assert rush(40) == 10  # four at once and six in the queue
    monkeypatch.setattr(hybrid, "SLOT_WAIT_SECONDS", 0.15)
    assert rush(5, places=1, work=0.6) == 1


def test_a_busy_server_hands_over_to_the_staff_only_after_the_wait(
    client,
    student_tokens,
    pending,  # noqa: F811
    pad,  # noqa: F811
    face_engine,
    session_factory,
    monkeypatch,
):
    add_reference(session_factory)
    slots = BoundedSemaphore(1)
    slots.acquire()
    monkeypatch.setattr(hybrid, "probe_slots", lambda: slots)
    monkeypatch.setattr(hybrid, "SLOT_WAIT_SECONDS", 0.1)
    token = challenge(client, student_tokens, pending).json()["challenge"]
    busy = verify(client, student_tokens, pending, token, frame()).json()
    assert busy["outcome"] == "UNAVAILABLE" and pad.calls == 0
    slots.release()
    token = challenge(client, student_tokens, pending).json()["challenge"]
    assert verify(client, student_tokens, pending, token, frame()).json()["outcome"] == "VERIFIED"
    assert slots.acquire(blocking=False), "the place was not given back"


def test_the_candidate_is_not_connected_to_the_admission():
    assert get_pad_engine() is None


def test_the_candidate_needs_its_exact_files_and_explicit_thresholds(tmp_path):
    options = dict(live_threshold=0.9, attack_threshold=0.5)
    with pytest.raises(PadModelError):
        MiniFasNetPad(tmp_path, default_model_dir(), **options)
    (tmp_path / "MiniFASNetV2.onnx").write_bytes(b"altered")
    with pytest.raises(PadModelError, match="MiniFASNetV2"):
        MiniFasNetPad(tmp_path, default_model_dir(), **options)
    with pytest.raises(TypeError):
        MiniFasNetPad(tmp_path, default_model_dir())
    with pytest.raises(ValueError):
        MiniFasNetPad(tmp_path, default_model_dir(), live_threshold=0.4, attack_threshold=0.5)


def test_the_patch_keeps_its_size_at_the_edge_of_the_frame():
    # In the middle: the face 100x100 with margins 2.7.
    assert patch_box(1000, 1000, (450, 450, 100, 100), 2.7) == (365, 365, 635, 635)
    for box in ((0, 0, 100, 100), (900, 900, 100, 100), (450, 0, 100, 100)):
        left, top, right, bottom = patch_box(1000, 1000, box, 2.7)
        assert 0 <= left and 0 <= top and right <= 999 and bottom <= 999
        assert abs(right - left - 270) <= 1 and abs(bottom - top - 270) <= 1, box
    # A face as large as the frame: the margins shrink.
    assert patch_box(640, 480, (100, 0, 400, 470), 4.0)[1::2] == (0, 479)


@pytest.mark.skipif(not os.environ.get("PAD_MODELS"), reason="PAD_MODELS: docs/ai/t04-protocol.md")
def test_the_candidate_runs_on_a_real_picture():
    """The code path only: one picture proves nothing about accuracy."""
    candidate = MiniFasNetPad(
        Path(os.environ["PAD_MODELS"]),
        default_model_dir(),
        live_threshold=0.9,
        attack_threshold=0.5,
    )
    picture = (ROOT / "tests/e2e/fixtures-data/face.jpg").read_bytes()
    score = candidate.live_score(picture)
    assert score is not None and 0 <= score <= 1
    assert candidate.live_score(b"not a picture") is None
    assert [candidate.decide(value) for value in (0.95, 0.7, 0.2, None)] == [
        LIVE,
        UNCERTAIN,
        ATTACK,
        UNCERTAIN,
    ]
