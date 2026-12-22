"""A client of the study API shared by the study tests."""

from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.config import get_settings
from app.main import app
from app.models import uuid_str
from app.studies import graph, voice
from app.studies.api import router
from app.studies.bank import knowledge_items, template
from app.studies.models import Participation
from app.studies.rules import matches_key
from tests.conftest import bearer
from tests.helpers_proctoring import run

KSET = knowledge_items(template())


def recordings(bank):
    """A manifest of recordings for every question of the dialogue; the files do not exist."""
    return {
        key: dict(file=f"{name.rsplit('.', 1)[1]}/{key}.ogg", sha256=key[::-1])
        for key, name in voice.required(bank).items()
    }


def stored(session_factory, participation_id):
    async def read():
        async with session_factory() as db:
            return (await db.get(Participation, participation_id)).data

    return run(read())


def code(response_json):
    return response_json["detail"]["code"]


def knowledge_answer(bank, prompt, wrong=()):
    """The item behind a test prompt and the option to send: the key or another option."""
    for item, row in bank["items"].items():
        if item.startswith("K") and prompt in (row["ru"], row["kk"]):
            options = row["choices"]
            if item in wrong:
                return item, next(x for x in options if not matches_key(x, row["key"]))
            return item, row["key"]
    raise AssertionError(prompt)


def build_study(monkeypatch, teacher_tokens, other_teacher_tokens, admin_tokens):
    """A client of the study API and helpers that open a pilot and pass the knowledge test."""
    api = FastAPI()
    api.include_router(router)
    api.dependency_overrides = app.dependency_overrides.copy()
    http = TestClient(api)
    monkeypatch.setattr(get_settings(), "studies_enabled", True)

    def get(user):
        response = http.get("/studies", headers=bearer(user))
        assert response.status_code == 200, response.text
        return response.json()

    def send(user, action, obj=None, status=200, **fields):
        obj = obj or {}
        body = dict(
            target=obj.get("id", ""),
            expected_version=obj.get("version", 0),
            action=action,
            idempotency_key=fields.pop("key", uuid_str()),
            **fields,
        )
        response = http.post("/studies/commands", headers=bearer(user), json=body)
        assert response.status_code == status, (action, response.text)
        return response.json()

    def approve(draft):
        review = send(teacher_tokens, "publish", draft)
        approved = send(admin_tokens, "approve", send(other_teacher_tokens, "approve", review))
        return send(admin_tokens, "freeze", approved)

    def open_pilot(arm="C", bank=None, **settings):
        monkeypatch.setattr("app.studies.api.block", lambda previous, arms: arm)
        bank = bank or template()
        if settings.get("voice_trial"):
            settings.setdefault("voice_lines", recordings(bank))
        draft = send(teacher_tokens, "save", bank=bank, **settings)
        return send(admin_tokens, "open", approve(draft))

    def task(user):
        return get(user)["tasks"][0]

    def answer(user, text, status=200, **fields):
        current = task(user)
        return send(
            user, "answer", current, status, turn_id=current["turn_id"], text=text, **fields
        )

    def pass_test(user, wrong=(), bank=None):
        """Answer the whole knowledge test: the key, or another option for `wrong` items."""
        asked = []
        while (current := task(user))["state"] == "TEST":
            item, text = knowledge_answer(bank or template(), current["prompt"], wrong)
            asked.append(item)
            send(user, "answer", current, turn_id=current["turn_id"], text=text)
        return asked

    def propose(text, label=None, step=None, version=graph.VERSION):
        label = label or graph.classify(text)
        return dict(version=version, label=label, step=step or graph.step("MAIN", label))

    return type(
        "Study",
        (),
        dict(
            http=http,
            get=staticmethod(get),
            send=staticmethod(send),
            approve=staticmethod(approve),
            open_pilot=staticmethod(open_pilot),
            task=staticmethod(task),
            answer=staticmethod(answer),
            pass_test=staticmethod(pass_test),
            propose=staticmethod(propose),
        ),
    )
