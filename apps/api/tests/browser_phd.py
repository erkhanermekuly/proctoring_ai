"""Opt-in Chromium integration. Run explicitly against an isolated pytest DB.

Pass PHD_DIST (built VITE_DEV_INSTANCE), PHD_MODULES (Playwright node_modules)
and PHD_BROWSER (a matching local image). No host networking, no real accounts.
"""

import json
import os
import subprocess
from pathlib import Path

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import select

from app.config import get_settings
from app.main import app
from app.models import Role, User
from app.studies.api import router
from app.studies.models import Participation
from tests.conftest import bearer, login


@pytest.mark.skipif(
    not all(os.environ.get(name) for name in ("PHD_DIST", "PHD_MODULES", "PHD_BROWSER")),
    reason="Opt-in Chromium run: set PHD_DIST, PHD_MODULES and PHD_BROWSER",
)
async def test_browser(
    client,
    session_factory,
    monkeypatch,
    teacher_tokens,
    other_teacher_tokens,
    admin_tokens,
    student_tokens,
):
    api = FastAPI()
    api.include_router(router)
    api.dependency_overrides = app.dependency_overrides.copy()
    monkeypatch.setattr(get_settings(), "studies_enabled", True)
    monkeypatch.setattr(
        "app.studies.api.block", lambda prev, arms: "C" if arms == "ABC" else "GENERAL"
    )
    async with session_factory() as db:
        role = await db.scalar(
            select(Role).where(Role.organization_id == "org-a", Role.code == "EXAM_COMMITTEE")
        )
        expert = await db.get(User, "committee-a")
        db.add(
            User(
                organization_id="org-a",
                email="peer@example.edu",
                full_name="Fixture",
                roles=[role],
                password_hash=expert.password_hash,
            )
        )
        await db.commit()
    actors = dict(
        author=teacher_tokens,
        peer=other_teacher_tokens,
        admin=admin_tokens,
        student=student_tokens,
        operator=login(client, "proctor-a@example.edu"),
        judge1=login(client, "committee-a@example.edu"),
        judge2=login(client, "peer@example.edu"),
    )
    script = Path(__file__).resolve().parents[3] / "tests/e2e/scripts/sql-flow.cjs"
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
        "-w",
        "/work",
        "--entrypoint",
        "node",
        os.environ["PHD_BROWSER"],
        "run.cjs",
    ]
    # Browser transport over stdin/stdout. Tokens never cross this boundary.
    with (
        TestClient(api) as http,
        subprocess.Popen(  # noqa: S603 - fixed Docker command, explicit local test image
            cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True, bufsize=1
        ) as child,
    ):
        for line in child.stdout:
            msg = json.loads(line)
            assert msg["path"] in (
                "/studies",
                "/studies/storage",
                "/studies/original",
                "/studies/commands",
                "/studies/agents/source",
                "/studies/agents/draft",
            )
            resp = http.request(
                msg["method"], msg["path"], headers=bearer(actors[msg["actor"]]), json=msg["body"]
            )
            print(
                json.dumps(dict(status=resp.status_code, json=resp.json())),
                file=child.stdin,
                flush=True,
            )
        assert child.wait(timeout=30) == 0
    async with session_factory() as db:
        row = (await db.scalars(select(Participation))).one()
        # Ten knowledge items, each counted once despite the repeated command, then the dialogue.
        items = [entry["item"] for entry in row.data["answers"]]
        assert items[:10] == [f"K{n:02d}" for n in range(1, 11)]
        assert len(items) == 14
        assert (row.data["correct"], row.data["valid"]) == (10, 10)
        assert row.data["prediction"]["K"] == 100
        assert row.data["prediction"]["missing"] == "TECHNICAL_T"
        assert len(row.data["works"][0]["ratings"]) == 2
