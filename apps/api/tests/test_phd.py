from copy import deepcopy

import pytest

from app.studies.bank import coverage, digest, template


def test_m01_snapshot():
    d = template()
    frozen = deepcopy(d)
    d["source"] = ""
    assert "source" in coverage(d)["missing_slots"]
    assert frozen["source"] and digest(d) != digest(frozen)


def test_m02_coverage():
    d = template()
    assert not coverage(d)["missing_slots"]
    d["items"]["T01"]["kk"] = ""
    d["items"]["P01"]["ru"] = d["items"]["E01"]["ru"]
    c = coverage(d)
    assert "T01.kk" in c["missing_slots"]
    assert c["duplicate_items"] == ["E01/P01.ru"]


def test_m03_routes():
    from app.studies.rules import route

    for arm, expected in [("A", None), ("B", "A01"), ("C", "A02")]:
        assert route(arm, "E01-C", "MULTIPLICITY_ERROR") == expected
    assert route("C", "E01", "PARTIAL") == "E01-C"
    assert route("C", "E01-C", "PARTIAL") == "A01"
    assert route("C", "A02", "UNCERTAIN") == "T01"


def test_m05_blocks():
    from app.studies.rules import block

    arms = []
    for _ in range(12):
        arms.append(block(arms, "ABC"))
    assert all(arms.count(k) == 4 for k in "ABC")


def test_m06_boundary():
    from app.studies.rules import predict

    assert predict("C", 7, 10, [2, 2, 1], 70)["decision"] is True
    assert predict("B", 7, 10, [2, 1, 1], 70)["decision"] is False
    assert predict("B", 8, 10, [2, 2, None], 70)["missing"] == "TECHNICAL_T"
    assert predict("A", 7, 10, None, 70)["D"] is None
    assert predict("A", 0, 0, None, 70)["decision"] is None


def test_m07_blind():
    from app.studies.rules import clean_sql

    assert (
        clean_sql("-- Student Name, group A\nSELECT b.id FROM books b /* Name */")
        == "SELECT b.id FROM books b"
    )
    assert clean_sql("SELECT b.id FROM books b Ivanov") is None
    assert clean_sql("SELECT 123456789") is None


def test_m08_arbitration():
    from app.studies.rules import judge

    assert judge([True, False]) is None
    assert judge([True, False, False]) is False
    assert judge([True, True]) is True


def test_m09_followup():
    from datetime import timedelta
    from types import SimpleNamespace

    from app.studies.followup import advance
    from app.timeutils import utc_now

    now = utc_now()
    row = SimpleNamespace(data={"due": now.isoformat()}, state="FEEDBACK", version=1)
    assert advance(row, now)
    assert not advance(row, now)
    assert row.version == 2 and row.data["reminder"]
    assert advance(row, now + timedelta(days=8))
    assert row.state == "MISSING" and "score" not in row.data


def test_m10_delta():
    from app.studies.analysis import report

    rows = [
        dict(
            code=str(i),
            arm="B" if i < 40 else "C",
            prediction=True,
            outcome=i % 40 >= (12 if i < 40 else 8) if i < 80 else None,
        )
        for i in range(82)
    ]
    result = report(rows)
    assert result["delta_pp"] == -10 and result["C"]["missing"] == 2
    assert report([])["delta_pp"] is None
    with pytest.raises(ValueError):
        report(rows + rows[:1])


@pytest.mark.parametrize("forced", [None, "A", "B", "C"])
async def test_sql_pilot_flow(
    forced,
    client,
    session_factory,
    monkeypatch,
    teacher_tokens,
    student_tokens,
    other_teacher_tokens,
    admin_tokens,
):
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    from sqlalchemy import select

    from app.config import get_settings
    from app.main import app
    from app.models import Role, User, uuid_str
    from app.studies.api import router
    from app.studies.design import consent_template
    from tests.conftest import bearer, login
    from tests.helpers import assign, create_published_exam, start_session
    from tests.helpers_exams import save
    from tests.helpers_study import knowledge_answer

    api = FastAPI()
    api.include_router(router)
    api.dependency_overrides = app.dependency_overrides.copy()
    http = TestClient(api)
    monkeypatch.setattr(get_settings(), "studies_enabled", True)
    async with session_factory() as db:
        role = await db.scalar(
            select(Role).where(Role.code == "EXAM_COMMITTEE", Role.organization_id == "org-a")
        )
        u = await db.get(User, "committee-a")
        db.add(
            User(
                organization_id="org-b",
                email="another-admin@example.edu",
                full_name="Other campus",
                password_hash=u.password_hash,
                roles=[Role(organization_id="org-b", code="ADMINISTRATOR", name="Admin")],
            )
        )
        for i in range(2):
            db.add(
                User(
                    organization_id="org-a",
                    email=f"review{i}@example.edu",
                    full_name="Synthetic",
                    roles=[role],
                    password_hash=u.password_hash,
                )
            )
        await db.commit()
    experts = [
        login(client, email)
        for email in ["committee-a@example.edu", "review0@example.edu", "review1@example.edu"]
    ]
    teacher, admin, student = teacher_tokens, admin_tokens, student_tokens
    foreign = login(client, "student@example.edu", "university-b")

    def get(user):
        response = http.get("/studies", headers=bearer(user))
        assert response.status_code == 200, response.text
        return response.json()

    def send(user, action, obj=None, status=200, **kw):
        obj = obj or {}
        body = dict(
            target=obj.get("id", ""),
            expected_version=obj.get("version", 0),
            action=action,
            idempotency_key=kw.pop("key", uuid_str()),
            **kw,
        )
        res = http.post("/studies/commands", headers=bearer(user), json=body)
        assert res.status_code == status, (action, res.text)
        return res.json()

    bank = template()
    send(teacher, "save", bank={**bank, "source": ""}, status=422)
    incomplete = deepcopy(bank)
    incomplete["items"]["T01"]["kk"] = ""
    send(teacher, "save", bank=incomplete, status=422)
    send(teacher, "save", bank=bank, mode="MAIN", status=409)
    rev = send(teacher, "save", bank=bank)
    send(teacher, "save", rev, bank=bank, mode="MAIN", status=409)
    review = send(teacher, "publish", rev)
    send(teacher, "publish", rev, status=409)
    send(admin, "freeze", review, status=409)
    send(teacher, "approve", review, status=403)
    if forced == "A":
        one = send(other_teacher_tokens, "approve", review)
        returned = send(admin, "reject", one)
        assert get(teacher)["protocols"][0]["reviews"] == 0
        review = send(teacher, "publish", returned)
    approved = send(other_teacher_tokens, "approve", review)
    approved = send(admin, "approve", approved)
    frozen = send(admin, "freeze", approved)
    send(teacher, "save", frozen, bank=bank, status=403)
    send(admin, "open", frozen, threshold=71, status=422)
    send(admin, "open", frozen, mode="MAIN", status=422)
    active = send(admin, "open", frozen)
    assert active["state"] == "PILOT"
    assert get(foreign)["protocols"] == []
    send(foreign, "join", active, consent=True, status=404)
    send(student, "join", active, arm="A", consent=True, status=422)
    from tests.conftest import IS_MYSQL

    if forced:
        monkeypatch.setattr(
            "app.studies.api.block",
            lambda previous, arms: (
                forced if arms == "ABC" else ("TARGET" if forced == "C" else "GENERAL")
            ),
        )
    if IS_MYSQL and not forced:
        import asyncio

        from httpx import ASGITransport, AsyncClient

        async with AsyncClient(transport=ASGITransport(app=api), base_url="http://test") as ac:

            async def join():
                r = await ac.post(
                    "/studies/commands",
                    headers=bearer(student),
                    json=dict(
                        action="join",
                        target=active["id"],
                        expected_version=active["version"],
                        consent=True,
                        idempotency_key=uuid_str(),
                    ),
                )
                assert r.status_code == 200
                return r.json()["id"]

            assert len(set(await asyncio.gather(join(), join()))) == 1
    another = login(client, "student-a2@example.edu")
    links = {}
    if forced == "C":
        from app.models import ExamSession, SessionRisk
        from app.risk_engine import calculate_risk
        from tests.test_risk_engine import event

        exam = create_published_exam(client, teacher)
        for n, (actor, user_id) in enumerate([(student, "student-a"), (another, "student-a2")]):
            assignment = assign(client, teacher, exam["exam_id"], user_id)
            sid = start_session(client, actor, assignment)["session_id"]
            links[user_id] = sid
            risk = calculate_risk([event("MULTIPLE_FACES")] if n else [])
            async with session_factory() as db:
                session = await db.get(ExamSession, sid)
                session.status = "COMPLETED"
                await db.merge(
                    SessionRisk(
                        session_id=sid,
                        organization_id="org-a",
                        score=risk.score,
                        academic_raw=risk.academic_raw,
                        rule_version=risk.version,
                        factors_json=risk.factors,
                        technical_json=[],
                    )
                )
                await db.commit()
        send(another, "join", active, consent=True, session_id=links["student-a2"])
    part = send(student, "join", active, consent=True, session_id=links.get("student-a"))
    assert send(student, "join", active, consent=True)["id"] == part["id"]
    notice = {
        "idempotency_key": uuid_str(),
        "expected_version": part["version"],
        "target": part["id"],
    }
    first = http.post("/studies/storage", json=notice, headers=bearer(student))
    assert first.status_code == 200
    assert (
        http.post("/studies/storage", json=notice, headers=bearer(student)).json() == first.json()
    )
    assert get(student)["tasks"][0]["version"] == part["version"]
    assert http.post("/studies/storage", json=notice, headers=bearer(foreign)).status_code == 404
    for reason in ["CAMERA_DENIED", "CAMERA_UNAVAILABLE"]:
        details = {**notice, "reason": reason, "idempotency_key": uuid_str()}
        assert (
            http.post("/studies/storage", json=details, headers=bearer(student)).status_code == 200
        )
    assert get(student)["tasks"][0]["version"] == part["version"]
    assert {x["reason"] for x in get(admin)["diagnostics"]} == {
        "STORAGE_UNAVAILABLE",
        "CAMERA_DENIED",
        "CAMERA_UNAVAILABLE",
    }
    assert "diagnostics" not in get(teacher)
    operator = login(client, "proctor-a@example.edu")
    assert get(operator)["diagnostics"] == get(admin)["diagnostics"]
    assert not get(operator)["tasks"] and not get(operator)["protocols"]
    send(operator, "export", active, status=403)
    old = deepcopy(bank)
    bank["items"]["E01"]["ru"] = "Почему LEFT JOIN оставляет студента без работ в другой таблице?"
    bank["rubric"]["E"]["ru"] = "Edited revision"
    # The main sample needs approved materials, an entry exam and a size fixed in advance.
    bank["lecture_version"] = "lecture-2027-1"
    for item in bank["items"].values():
        item["version"] = "bank-2027-1"
    entry = create_published_exam(client, teacher, with_essay=False)
    design = dict(
        consent_text=dict(consent_template(), version="consent-2027-1"),
        baseline=dict(exam_id=entry["exam_id"], cutoff=60),
        sample=dict(error_b=0.3, effect_pp=15.0),
    )
    next_rev = send(teacher, "save", bank=bank, mode="MAIN", threshold=71, **design)
    assert get(teacher)["protocols"][1]["bank"]["rubric"]["E"]["ru"] != "Edited revision"
    send(student, "start", part, status=409)
    for text in ["LEFT OUTER JOIN", "потому что LEFT", "всегда одна строка", "3", "SELECT"]:
        v = get(student)["tasks"][0]
        assert "arm" not in v and "key" not in v and "prediction" not in v
        if v["state"] == "PREDICTED":
            break
        if text == "3" and forced in ("B", "C"):
            assert v["prompt"] == bank["items"]["A02" if forced == "C" else "A01"]["ru"]
        if forced == "C":
            other = get(another)["tasks"][0]
            assert v["prompt"] == other["prompt"]
            send(another, "answer", other, turn_id=other["turn_id"], text=text)
        key = uuid_str()
        args = dict(text=text, turn_id=v["turn_id"], key=key)
        r = send(student, "answer", v, **args)
        assert send(student, "answer", v, **args) == r
        send(student, "answer", v, status=409, **{**args, "text": "changed"})
        if v["state"] == "TEST":
            # The rest of the approved knowledge set, answered with the keys.
            for user in [student, another] if forced == "C" else [student]:
                while (current := get(user)["tasks"][0])["state"] == "TEST":
                    assert "choices" in current and "key" not in current
                    _, key = knowledge_answer(old, current["prompt"])
                    send(user, "answer", current, turn_id=current["turn_id"], text=key)
    v = get(student)["tasks"][0]
    if v["state"] == "SCORE":
        assert get(teacher)["shadow"] == []
        review_task = next(x for x in get(teacher)["tasks"] if x["id"] == v["id"])
        assert (
            review_task["rubric"] == old["rubric"]
            and review_task["answers"][0]["prompt"] == old["items"]["E01"]["ru"]
        )
        if forced == "C":
            other = get(another)["tasks"][0]
            send(teacher, "score", other, scores=[2, 2, None], fragments=["LEFT", "3", ""])
            async with session_factory() as db:
                assert (await db.get(SessionRisk, links["student-a"])).score == 0
                assert (await db.get(SessionRisk, links["student-a2"])).score > 0
        send(teacher, "score", v, scores=[2, 2, None], fragments=["LEFT", "3", ""])
        comparison = next(r for r in get(teacher)["shadow"] if r["target"] == v["id"])
        assert comparison["criteria"][0]["teacher"] == 2
        assert comparison["path"] and "shadow" not in get(student)
        assert "shadow" not in get(admin) and not get(other_teacher_tokens)["shadow"]
        v = get(student)["tasks"][0]
    if forced in ("B", "C"):
        send(teacher, "correction", v, scores=[2, 2, 2], fragments=["LEFT", "3", "SELECT"])
        v = get(student)["tasks"][0]
    assert v["state"] == "PREDICTED"
    send(student, "start", v)
    v = get(student)["tasks"][0]
    send(student, "submit", v, turn_id=v["turn_id"], text="SELECT Ivanov", status=422)
    send(
        student,
        "submit",
        v,
        turn_id=v["turn_id"],
        text="-- Ivanov group A\nSELECT b.id FROM books b",
    )
    assert "lesson" not in get(student)["tasks"][0]
    send(admin, "release", get(student)["tasks"][0], status=409)
    original_ref = get(admin)["originals"][0]
    assert set(original_ref) == {"target", "work", "revision"}
    query = {**original_ref, "reason": "VERIFY_REDACTION"}
    query.pop("revision")
    for actor in [teacher, foreign, student, operator, *experts]:
        assert http.post("/studies/original", json=query, headers=bearer(actor)).status_code == 403
        assert "originals" not in get(actor)
    assert (
        http.post(
            "/studies/original", json={**query, "target": uuid_str()}, headers=bearer(admin)
        ).status_code
        == 404
    )
    other_admin = login(client, "another-admin@example.edu", "university-b")
    assert not get(other_admin)["originals"] and not get(other_admin)["diagnostics"]
    assert (
        http.post("/studies/original", json=query, headers=bearer(other_admin)).status_code == 404
    )
    original = http.post("/studies/original", json=query, headers=bearer(admin))
    assert "Ivanov" in original.json()["text"] and "no-store" in original.headers["cache-control"]
    from app.models import AuditLog

    async with session_factory() as db:
        audit = (
            await db.scalars(select(AuditLog).where(AuditLog.action == "study.original"))
        ).one()
        assert audit.actor_id == "admin-a" and "Ivanov" not in str(audit.new_values)
    for actor in experts:
        view = get(actor)
        assert view["notifications"] == {"pending": len(view["tasks"])}
        assert not view["protocols"] and part["id"] not in str(view)
        assert "Ivanov" not in str(view) and "group A" not in str(view)
        assert set(view) == {"notifications", "role", "server_time", "tasks", "protocols"}
        send(actor, "export", active, status=403)
    pairs = [(e, t) for e in experts for t in get(e)["tasks"]]
    assert len(pairs) == 2
    from app.studies.models import Participation

    async with session_factory() as db:
        stored = await db.get(Participation, part["id"])
        assert len({t["turn_id"] for t in stored.data["answers"]}) == len(stored.data["answers"])
        assert stored.data["prediction"]["K"] == 100
        assert set(stored.data["works"][0]["experts"]).isdisjoint(
            {"teacher-a", "admin-a", "student-a", stored.data.get("scorer")}
        )
    for i, (e, t) in enumerate(pairs):
        assert (
            set(t) == {"id", "version", "solution", "prompt", "state"}
            and "Ivanov" not in t["solution"]
        )
        send(teacher, "rate", t, scores=[1] * 3, text="no", status=403)
        send(e, "rate", t, attachment="private-name.jpg", status=422)
        send(e, "rate", t, scores=[i * 2] * 3, text="SQL rubric")
        assert get(e)["tasks"] == []
    third = [(e, t) for e in experts for t in get(e)["tasks"]]
    assert len(third) == 1
    e, t = third[0]
    send(e, "rate", t, scores=[2] * 3, text="reason")
    send(admin, "release", get(admin)["tasks"][0])
    assert "lesson" in get(student)["tasks"][0]
    send(admin, "export", active, status=403)
    if forced:
        from datetime import timedelta

        from app.studies.followup import scheduled
        from app.timeutils import utc_now

        view = get(student)["tasks"][0]
        assert ("example" in view) == (forced == "C")
        send(student, "read", view)
        future = utc_now() + timedelta(days=30, seconds=1)
        monkeypatch.setattr("app.studies.followup.utc_now", lambda: future)
        monkeypatch.setattr("app.studies.api.utc_now", lambda: future)
        async with session_factory() as session:
            assert await scheduled(session) == (2 if forced == "C" else 1)
            assert await scheduled(session) == 0
        send(student, "start", get(student)["tasks"][0])
        v = get(student)["tasks"][0]
        assert v["state"] == "REPEAT"
        send(student, "submit", v, turn_id=v["turn_id"], text="SELECT r.id FROM routes r")
        pairs = [(e, t) for e in experts for t in get(e)["tasks"]]
        assert len(pairs) == 2
        for e, t in pairs:
            send(e, "rate", t, scores=[2, 2, 1], text="ok")
        assert not any(get(e)["tasks"] for e in experts)
        assert get(student)["tasks"][0]["state"] == "DONE"
    else:
        send(student, "withdraw", get(student)["tasks"][0])
    closed = send(admin, "close", active)
    result = send(admin, "export", closed)["dataset"]
    assert result == send(admin, "export", closed)["dataset"]
    for e in experts:
        send(e, "export", closed, status=403)
    for value in [
        "student-a",
        part["id"],
        "group A",
        "example.edu",
        "LEFT OUTER",
        "Ivanov",
        *links.values(),
    ]:
        assert value not in str(result)
    from app.studies import api as module

    original_people = module.people

    async def duplicate(db, pr):
        rows = await original_people(db, pr)
        return [*rows, rows[0]]

    with monkeypatch.context() as patch:
        patch.setattr(module, "people", duplicate)
        assert send(admin, "export", closed, status=409)["detail"] == "DUPLICATE"
    for row in result["rows"]:
        # What a person did before leaving the study is not used.
        assert row["K"] == (None if row["status"] == "WITHDRAWN" else 100)
    if forced == "C":
        absent = next(row for row in result["rows"] if row["status"] == "MISSING")
        assert (
            absent["missing"] == "TECHNICAL_T"
            and absent["practice_missing"] == "PRACTICE_NOT_STARTED"
        )
        assert absent["practical"] is None
    peer = send(teacher, "publish", next_rev)
    peer = send(other_teacher_tokens, "approve", peer)
    peer = send(admin, "approve", peer)
    main = send(admin, "open", send(admin, "freeze", peer))
    assert main["state"] == "MAIN"
    assert get(admin)["protocols"][0]["threshold"] == 71
    assert get(admin)["protocols"][1]["threshold"] == 70
    assert not get(student)["protocols"]
    send(student, "join", main, consent=True, status=403)
    if forced != "C":
        assert get(another)["protocols"][0]["mode"] == "MAIN"
        send(another, "join", main, consent=True, status=409)
        assignment = assign(client, teacher, entry["exam_id"], "student-a2")
        sid = start_session(client, another, assignment)["session_id"]
        save(client, another, sid, entry["question_id"], entry["correct_option_id"], "entry-exam")
        done = client.post(f"/api/v1/sessions/{sid}/submit", headers=bearer(another))
        assert done.status_code == 200, done.text
        send(another, "join", main, consent=True)
    assert "Ivanov" not in str(result)
    if forced in ("B", "C"):
        assert result["rows"][0]["prediction"] is None
        assert any(row["repeat"] == 5 for row in result["rows"])


def test_expired_steps_are_not_zero():
    from types import SimpleNamespace

    from app.studies.followup import advance
    from app.timeutils import utc_now

    now = utc_now()
    for stage in ["DIALOGUE", "TEST", "PRACTICE"]:
        row = SimpleNamespace(version=1, state=stage, data={"deadline": now.isoformat()})
        assert advance(row, now)
        if stage == "PRACTICE":
            assert row.state == "MISSING"
        else:
            assert row.state == "PREDICTED"
            assert row.data["prediction"]["decision"] is None


def test_production_gate(monkeypatch):
    from fastapi import HTTPException

    from app.config import get_settings
    from app.studies.api import role

    monkeypatch.setattr(get_settings(), "studies_enabled", True)
    monkeypatch.setattr(get_settings(), "app_env", "production")
    with pytest.raises(HTTPException) as err:
        role(None)
    assert err.value.status_code == 404


@pytest.mark.parametrize(
    "items",
    [
        ("всегда одна строка", "учитываем только совпадения"),
        ("әрқашан бір жол", "тек сәйкестіктер"),
    ],
)
def test_m03_two_mistakes(items):
    from app.studies.rules import label, route

    results = list(map(label, items))
    assert len(set(results)) == 2
    assert [route("B", "E01", r) for r in results] == ["A01", "A01"]
    assert [route("C", "E01", r) for r in results] == ["A02", "A01"]


def test_join_spelling():
    from app.studies.rules import matches_key

    for answer in ["left JOIN", " LEFT  OUTER\nJOIN ", "Left Join;"]:
        assert matches_key(answer, "LEFT JOIN")
    for bad in ["LEFTJOIN", "LEFT", "RIGHT JOIN", "LEFT OUTER LEFT JOIN", "LEFT JOIN foo"]:
        assert not matches_key(bad, "LEFT JOIN")
    assert not matches_key("LEFT JOIN", "INNER JOIN")


def test_m07_multiline():
    from app.studies.rules import clean_sql

    assert (
        clean_sql("/* Иванов, ИС 251 */ SELECT\n b.id\t FROM books b -- XX\r\n")
        == "SELECT b.id FROM books b"
    )
    assert clean_sql("SELECT b.id -- /*\n FROM books b /* name */") == "SELECT b.id FROM books b"
    assert clean_sql("SELECT b.id FROM books b /* XX") is None
    assert clean_sql("SELECT b.id FROM books b;SELECT 1") is None


def test_m10_all_absences():
    from datetime import timedelta
    from types import SimpleNamespace

    from app.studies.api import dataset
    from app.studies.followup import advance
    from app.timeutils import utc_now

    now = utc_now()
    p = SimpleNamespace(fingerprint="f", manifest={})
    row = SimpleNamespace(
        id="x",
        version=1,
        session_id=None,
        state="PREDICTED",
        data=dict(
            language="ru",
            level="L1",
            arm="C",
            works=[],
            locked=now.isoformat(),
            prediction={"missing": "TECHNICAL_T", "K": 100, "decision": None},
        ),
    )
    assert not advance(row, now + timedelta(days=6))
    assert advance(row, now + timedelta(days=7))
    assert not advance(row, now + timedelta(days=90))
    assert row.state == "MISSING"
    out = dataset(p, [row])["rows"][0]
    assert out["K"] == 100 and out["missing"] == "TECHNICAL_T" and out["practical"] is None
    assert out["practice_missing"] == "PRACTICE_NOT_STARTED"
    row.data["absence"] = "WINDOW_CLOSED"
    out = dataset(p, [row])["rows"][0]
    assert out["missing"] == "TECHNICAL_T" and out["followup_missing"] == "WINDOW_CLOSED"
