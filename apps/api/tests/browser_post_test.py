"""Opt-in isolated Chromium test with real local inference and speech. See docs/api/contracts.md."""

import asyncio
import base64
import json
import os
import shutil
import subprocess
from pathlib import Path

import httpx
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import select

from app import post_test
from app.config import get_settings
from app.main import app
from app.models import ExamSession, PostTestRound, Question
from tests.conftest import bearer
from tests.helpers import assign, create_published_exam, start_session


@pytest.mark.skipif(
    not all(
        os.environ.get(k)
        for k in ("PHD_VOICE", "PHD_LLM", "PHD_BROWSER", "PHD_MODULES", "PHD_DIST")
    ),
    reason="Opt-in Docker, speech and local inference integration. See docs/api/contracts.md",
)
async def test_browser_post_test(
    client, student_tokens, teacher_tokens, session_factory, monkeypatch, tmp_path
):
    api = FastAPI()
    api.include_router(post_test.router)
    api.dependency_overrides = app.dependency_overrides.copy()
    monkeypatch.setattr(get_settings(), "post_test_enabled", True)
    exam = create_published_exam(
        client, teacher_tokens, with_essay=False, results_visibility="HIDDEN"
    )
    assignment = assign(client, teacher_tokens, exam["exam_id"], "student-a")
    sid = start_session(client, student_tokens, assignment)["session_id"]
    auth = bearer(student_tokens)
    async with session_factory() as db:
        q = await db.get(Question, exam["question_id"])
        q.prompt = "Какой JOIN сохраняет все строки левой таблицы?"
        await db.commit()
    assignments = client.get("/api/v1/me/assignments", headers=auth).json()
    assert assignments[0]["active_session"]["id"] == sid
    assert client.post(f"/api/v1/sessions/{sid}/submit", headers=auth).status_code == 200
    results = client.get("/api/v1/me/results", headers=auth).json()
    assert results[0]["status"] == "COMPLETED"
    assert results[0]["score_earned"] is None
    # Transports only: the browser cannot reach the network, all data stays synthetic.
    launch = asyncio.create_subprocess_exec
    transport = httpx.AsyncClient
    image = os.environ["PHD_VOICE"]
    model = os.environ["PHD_LLM"]
    assert not image.startswith("-") and not model.startswith("-")

    docker = shutil.which("docker")
    assert docker

    def inference(req):
        assert str(req.url) == "http://llm:8080/v1/chat/completions"
        assert "JOIN" in req.content.decode() and sid not in req.content.decode()
        output = subprocess.run(  # noqa: S603 - fixed local inference command
            [
                docker,
                "exec",
                "-i",
                model,
                "curl",
                "-fsS",
                "-H",
                "Content-Type: application/json",
                "--data-binary",
                "@-",
                "http://127.0.0.1:8080/v1/chat/completions",
            ],
            input=req.content,
            capture_output=True,
            timeout=102,
            check=True,
        )
        return httpx.Response(200, content=output.stdout)

    with monkeypatch.context() as patch:
        patch.setattr(
            httpx, "AsyncClient", lambda **kw: transport(transport=httpx.MockTransport(inference))
        )
        for delay in (0, 3.1, 6.1):
            if delay:
                await asyncio.sleep(delay)
            assert await post_test.process_one()
            async with session_factory() as db:
                batch = await db.scalar(
                    select(PostTestRound).where(PostTestRound.session_id == sid)
                )
                if batch and batch.state == "READY":
                    break
        assert batch.state == "READY"

    async def voice(*args, **kw):
        assert args[1:] in (("-m", "app.neural_voice"), ("-m", "app.transcribe", "ru"))
        args = ("python", *args[1:])
        return await launch("docker", "run", "--rm", "--network", "none", "-i", image, *args, **kw)

    mic = tmp_path / "mic.wav"
    proc = await voice(
        "python",
        "-m",
        "app.neural_voice",
        stdin=asyncio.subprocess.PIPE,
        stdout=asyncio.subprocess.PIPE,
    )
    sample, _ = await proc.communicate("В левой таблице остаются все строки.".encode())
    assert sample.startswith(b"RIFF")
    mic.write_bytes(sample)
    script = Path(__file__).resolve().parents[3] / "tests/e2e/scripts/post-test.cjs"
    assert not os.environ["PHD_BROWSER"].startswith("-")
    cmd = [
        "docker",
        "run",
        "--rm",
        "-i",
        "--network",
        "none",
        "--cpus=2",
        "--memory=1400m",
        "-v",
        os.environ["PHD_DIST"] + ":/dist:ro",
        "-v",
        os.environ["PHD_MODULES"] + ":/work/node_modules:ro",
        "-v",
        str(script) + ":/work/run.cjs:ro",
        "-v",
        str(mic) + ":/work/mic.wav:ro",
        "-w",
        "/work",
        "--entrypoint",
        "node",
        os.environ["PHD_BROWSER"],
        "run.cjs",
    ]
    with (
        TestClient(api) as http,
        subprocess.Popen(  # noqa: S603 - local browser test with the network disabled
            cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True, bufsize=1
        ) as child,
    ):
        monkeypatch.setattr(asyncio, "create_subprocess_exec", voice)
        for line in child.stdout:
            msg = json.loads(line)
            if msg["path"] == "/me/assignments":
                out = {"status": 200, "json": assignments}
            elif msg["path"] == f"/sessions/{sid}":
                finished = client.get("/api/v1" + msg["path"], headers=auth)
                assert finished.status_code == 200
                out = {"status": 200, "json": finished.json()}
            elif msg["path"] == "/me/results":
                out = {"status": 200, "json": results}
            else:
                assert msg["path"].startswith(f"/sessions/{sid}/post-test")
                if "/transcribe/" in msg["path"]:
                    response = http.post(
                        msg["path"],
                        headers={**auth, "Content-Type": "application/octet-stream"},
                        content=base64.b64decode(msg["pcm"]),
                    )
                    assert response.status_code == 200, response.text
                    assert len(response.json()["text"]) > 3
                else:
                    response = http.request(
                        msg["method"], msg["path"], headers=auth, json=msg["body"]
                    )
                assert response.status_code == 200
                if response.headers.get("content-type") == "audio/wav":
                    assert response.content.startswith(b"RIFF") and len(response.content) > 20000
                    out = {"status": 200, "wav": base64.b64encode(response.content).decode()}
                else:
                    out = {"status": 200, "json": response.json()}
            print(json.dumps(out), file=child.stdin, flush=True)
        assert child.wait(timeout=20) == 0
    async with session_factory() as db:
        assert (await db.get(ExamSession, sid)).status == "COMPLETED"
    assert client.get("/api/v1/me/results", headers=auth).json() == results
