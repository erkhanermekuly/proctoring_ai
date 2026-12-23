"""Банки вопросов: канонические форматы, проверка QUESTION_INVALID, область доступа,
изменение/удаление/дублирование, фильтры, импорт и экспорт."""

import pytest
from fastapi.testclient import TestClient

from tests.conftest import bearer, login
from tests.helpers_exams import QUESTIONS, make_bank, make_exam, make_question


@pytest.mark.parametrize(
    ("question_type", "override", "code"),
    [
        ("SINGLE_CHOICE", {"correct_answer": 3}, "POSITION_OUT_OF_RANGE"),
        ("SINGLE_CHOICE", {"correct_answer": True}, "CORRECT_TYPE"),
        ("SINGLE_CHOICE", {"options": [{"text": "only"}], "correct_answer": 0}, "OPTIONS_REQUIRED"),
        ("SINGLE_CHOICE", {"options": [{"text": "a"}, {"text": "A "}]}, "OPTION_DUPLICATE"),
        ("MULTIPLE_CHOICE", {"correct_answer": [0, 0]}, "POSITION_DUPLICATE"),
        ("MULTIPLE_CHOICE", {"correct_answer": []}, "CORRECT_REQUIRED"),
        ("ORDERING", {"correct_answer": [0, 1]}, "ORDER_INCOMPLETE"),
        ("MATCHING", {"content": {}}, "TARGETS_REQUIRED"),
        ("MATCHING", {"correct_answer": [0, 5]}, "TARGET_OUT_OF_RANGE"),
        ("MATCHING", {"correct_answer": [0]}, "MATCHING_LENGTH"),
        ("MATCHING", {"correct_answer": {"kz": "ast"}}, "CORRECT_TYPE"),
        ("NUMERIC", {"correct_answer": "3.14"}, "CORRECT_TYPE"),
        ("NUMERIC", {"content": {"tolerance": -1}}, "TOLERANCE_INVALID"),
        ("FILL_IN_THE_BLANK", {"correct_answer": []}, "CORRECT_TYPE"),
        ("FILL_IN_THE_BLANK", {"correct_answer": ["ok", " "]}, "CORRECT_TYPE"),
        ("TRUE_FALSE", {"correct_answer": 1}, "CORRECT_TYPE"),
        ("TRUE_FALSE", {"options": [{"text": "Yes"}, {"text": "No"}]}, "OPTIONS_NOT_ALLOWED"),
        ("ESSAY", {"correct_answer": "model answer"}, "CORRECT_NOT_ALLOWED"),
        ("SHORT_TEXT", {"content": {"targets": ["a", "b"]}}, "TARGETS_NOT_ALLOWED"),
        ("NUMERIC", {"correct_answer": None}, "CORRECT_REQUIRED"),
    ],
)
def test_correct_answer_is_validated_per_type(
    client: TestClient,
    teacher_tokens: dict[str, str],
    question_type: str,
    override: dict,
    code: str,
) -> None:
    bank_id = make_bank(client, teacher_tokens)
    body = {"bank_id": bank_id, "question_type": question_type, "points": 1}
    body.update(QUESTIONS[question_type])
    body.update(override)
    response = client.post("/api/v1/questions", headers=bearer(teacher_tokens), json=body)
    assert response.status_code == 422, response.text
    detail = response.json()["detail"]
    assert detail["code"] == "QUESTION_INVALID"
    assert code in {item["code"] for item in detail["errors"]}


def test_every_type_accepts_its_canonical_format(
    client: TestClient, teacher_tokens: dict[str, str]
) -> None:
    bank_id = make_bank(client, teacher_tokens)
    for question_type in QUESTIONS:
        created = make_question(client, teacher_tokens, bank_id, question_type)
        assert created["question_type"] == question_type
        assert created["correct_answer_json"] == QUESTIONS[question_type].get("correct_answer")
        assert created["in_use"] is False and created["attachments"] == []


def test_banks_are_scoped_to_their_author_and_oversight(
    client: TestClient,
    teacher_tokens: dict[str, str],
    other_teacher_tokens: dict[str, str],
    admin_tokens: dict[str, str],
) -> None:
    bank_id = make_bank(client, teacher_tokens, "Private bank")
    question = make_question(client, teacher_tokens, bank_id, "SINGLE_CHOICE")
    foreign = bearer(other_teacher_tokens)
    assert client.get("/api/v1/question-banks", headers=foreign).json() == []
    for method, path in [
        ("GET", f"/api/v1/question-banks/{bank_id}"),
        ("GET", f"/api/v1/question-banks/{bank_id}/questions"),
        ("GET", f"/api/v1/question-banks/{bank_id}/export"),
        ("GET", f"/api/v1/questions/{question['id']}"),
        ("POST", f"/api/v1/questions/{question['id']}/duplicate"),
        ("DELETE", f"/api/v1/questions/{question['id']}"),
    ]:
        response = client.request(method, path, headers=foreign)
        assert response.status_code == 404, (method, path, response.text)
    renamed = client.patch(
        f"/api/v1/question-banks/{bank_id}", headers=foreign, json={"name": "Stolen"}
    )
    assert renamed.status_code == 404
    listed = client.get("/api/v1/question-banks", headers=bearer(admin_tokens)).json()
    assert [item["id"] for item in listed] == [bank_id]
    assert listed[0]["question_count"] == 1
    oversight = client.get(f"/api/v1/questions/{question['id']}", headers=bearer(admin_tokens))
    assert oversight.status_code == 200
    assert oversight.json()["correct_answer_json"] == 1
    # Чужие вопросы нельзя взять и в свой экзамен.
    own_exam = client.post(
        "/api/v1/exams",
        headers=foreign,
        json={
            "title": "Foreign exam",
            "starts_at": "2030-01-01T09:00:00Z",
            "ends_at": "2030-01-01T12:00:00Z",
            "duration_minutes": 60,
            "question_ids": [question["id"]],
        },
    )
    assert own_exam.status_code == 422
    assert own_exam.json()["detail"]["code"] == "QUESTIONS_UNAVAILABLE"


def test_bank_names_are_unique_and_renamable(
    client: TestClient, teacher_tokens: dict[str, str]
) -> None:
    first = make_bank(client, teacher_tokens, "Algebra")
    make_bank(client, teacher_tokens, "Geometry")
    duplicate = client.post(
        "/api/v1/question-banks", headers=bearer(teacher_tokens), json={"name": "Algebra"}
    )
    assert duplicate.status_code == 409
    assert duplicate.json()["detail"]["code"] == "QUESTION_BANK_EXISTS"
    clash = client.patch(
        f"/api/v1/question-banks/{first}",
        headers=bearer(teacher_tokens),
        json={"name": "Geometry"},
    )
    assert clash.status_code == 409
    renamed = client.patch(
        f"/api/v1/question-banks/{first}",
        headers=bearer(teacher_tokens),
        json={"name": "Algebra I", "description": "Linear equations"},
    )
    assert renamed.status_code == 200, renamed.text
    assert renamed.json()["name"] == "Algebra I"
    assert renamed.json()["description"] == "Linear equations"


def test_update_delete_restore_and_duplicate(
    client: TestClient, teacher_tokens: dict[str, str], student_tokens: dict[str, str]
) -> None:
    headers = bearer(teacher_tokens)
    bank_id = make_bank(client, teacher_tokens)
    question = make_question(client, teacher_tokens, bank_id, "SINGLE_CHOICE")
    updated = client.put(
        f"/api/v1/questions/{question['id']}",
        headers=headers,
        json={
            "question_type": "MULTIPLE_CHOICE",
            "prompt": "Pick vowels",
            "options": [{"text": "a"}, {"text": "b"}, {"text": "e"}],
            "correct_answer": [0, 2],
            "points": 3,
            "tags": [" vowels ", "Vowels", "letters"],
            "difficulty": " easy ",
        },
    )
    assert updated.status_code == 200, updated.text
    body = updated.json()
    assert [option["text"] for option in body["options"]] == ["a", "b", "e"]
    assert body["tags_json"] == ["vowels", "letters"]
    assert body["difficulty"] == "easy"
    assert body["points"] == 3

    exam = make_exam(client, teacher_tokens, [question["id"]])
    locked = client.put(
        f"/api/v1/questions/{question['id']}",
        headers=headers,
        json={"question_type": "TRUE_FALSE", "prompt": "x", "correct_answer": True},
    )
    assert locked.status_code == 409
    assert locked.json()["detail"]["code"] == "QUESTION_IN_USE"
    assert client.get(f"/api/v1/questions/{question['id']}", headers=headers).json()["in_use"]

    copy = client.post(f"/api/v1/questions/{question['id']}/duplicate", headers=headers)
    assert copy.status_code == 201, copy.text
    assert copy.json()["id"] != question["id"]
    assert copy.json()["in_use"] is False
    assert copy.json()["correct_answer_json"] == [0, 2]

    deleted = client.delete(f"/api/v1/questions/{question['id']}", headers=headers)
    assert deleted.status_code == 204
    active = client.get(f"/api/v1/question-banks/{bank_id}/questions", headers=headers).json()
    assert [item["id"] for item in active] == [copy.json()["id"]]
    everything = client.get(
        f"/api/v1/question-banks/{bank_id}/questions?include_inactive=true", headers=headers
    ).json()
    assert {item["id"] for item in everything} == {question["id"], copy.json()["id"]}
    # Удалённый вопрос остаётся в опубликованном экзамене.
    staff_view = client.get(f"/api/v1/exams/{exam['id']}", headers=headers).json()
    assert [item["id"] for item in staff_view["questions"]] == [question["id"]]
    restored = client.post(f"/api/v1/questions/{question['id']}/restore", headers=headers)
    assert restored.status_code == 200 and restored.json()["is_active"] is True


def test_question_filters_and_pagination(
    client: TestClient, teacher_tokens: dict[str, str]
) -> None:
    headers = bearer(teacher_tokens)
    bank_id = make_bank(client, teacher_tokens)
    make_question(
        client, teacher_tokens, bank_id, "ESSAY", prompt="Вопрос о Казахстане", tags=["История"]
    )
    make_question(client, teacher_tokens, bank_id, "ESSAY", prompt="Another essay", tags=["essay"])
    make_question(client, teacher_tokens, bank_id, "SINGLE_CHOICE", tags=["история"])
    by_text = client.get(f"/api/v1/question-banks/{bank_id}/questions?q=КАЗАХ", headers=headers)
    assert [item["prompt"] for item in by_text.json()] == ["Вопрос о Казахстане"]
    by_tag = client.get(f"/api/v1/question-banks/{bank_id}/questions?tag=ИСТОРИЯ", headers=headers)
    assert len(by_tag.json()) == 2
    by_type = client.get(
        f"/api/v1/question-banks/{bank_id}/questions?type=SINGLE_CHOICE", headers=headers
    )
    assert [item["question_type"] for item in by_type.json()] == ["SINGLE_CHOICE"]
    page = client.get(
        f"/api/v1/question-banks/{bank_id}/questions?limit=2&offset=2", headers=headers
    )
    assert page.headers["x-total-count"] == "3"
    assert len(page.json()) == 1


def test_export_and_import_round_trip(client: TestClient, teacher_tokens: dict[str, str]) -> None:
    headers = bearer(teacher_tokens)
    source = make_bank(client, teacher_tokens, "Source")
    for question_type in QUESTIONS:
        make_question(client, teacher_tokens, source, question_type)
    exported = client.get(f"/api/v1/question-banks/{source}/export", headers=headers)
    assert exported.status_code == 200
    document = exported.json()
    assert document["format"] == "proctoring-questions/v1"
    assert len(document["questions"]) == len(QUESTIONS)
    assert "attachment" in exported.headers["content-disposition"]

    target = make_bank(client, teacher_tokens, "Target")
    document["questions"].append({"question_type": "SINGLE_CHOICE", "prompt": "x", "options": []})
    document["questions"].append({"prompt": 42})
    preview = client.post(
        f"/api/v1/question-banks/{target}/import?dry_run=true", headers=headers, json=document
    )
    assert preview.status_code == 200, preview.text
    assert preview.json()["created"] == len(QUESTIONS) and preview.json()["dry_run"] is True
    assert client.get(f"/api/v1/question-banks/{target}/questions", headers=headers).json() == []
    imported = client.post(
        f"/api/v1/question-banks/{target}/import", headers=headers, json=document
    )
    assert imported.status_code == 200, imported.text
    result = imported.json()
    assert result["created"] == len(QUESTIONS)
    assert [(item["index"], item["code"]) for item in result["errors"]] == [
        (len(QUESTIONS), "QUESTION_INVALID"),
        (len(QUESTIONS) + 1, "ITEM_INVALID"),
    ]
    copies = client.get(f"/api/v1/question-banks/{target}/questions", headers=headers).json()
    assert sorted(item["question_type"] for item in copies) == sorted(QUESTIONS)
    wrong_format = client.post(
        f"/api/v1/question-banks/{target}/import",
        headers=headers,
        json={"format": "moodle-xml", "questions": []},
    )
    assert wrong_format.status_code == 422
    assert wrong_format.json()["detail"]["code"] == "IMPORT_FORMAT_UNSUPPORTED"


def test_committee_cannot_manage_questions(
    client: TestClient, teacher_tokens: dict[str, str]
) -> None:
    committee = login(client, "committee-a@example.edu")
    assert client.get("/api/v1/question-banks", headers=bearer(committee)).status_code == 403


def test_every_teacher_has_a_personal_bank_with_the_same_name(
    client: TestClient,
    teacher_tokens: dict[str, str],
    other_teacher_tokens: dict[str, str],
    admin_tokens: dict[str, str],
) -> None:
    """Вопросы, созданные внутри экзамена, лежат в личном банке с общим для всех названием."""
    name = "Вопросы экзаменов"
    banks = [make_bank(client, tokens, name) for tokens in (teacher_tokens, other_teacher_tokens)]
    assert len(set(banks)) == 2
    for tokens, own in zip((teacher_tokens, other_teacher_tokens), banks, strict=True):
        listed = client.get("/api/v1/question-banks", headers=bearer(tokens)).json()
        assert [bank["id"] for bank in listed if bank["name"] == name] == [own]
        make_question(client, tokens, own, "TRUE_FALSE")
    # У одного автора названия по-прежнему не повторяются.
    again = client.post(
        "/api/v1/question-banks", headers=bearer(teacher_tokens), json={"name": name}
    )
    assert again.status_code == 409
    seen = client.get("/api/v1/question-banks", headers=bearer(admin_tokens)).json()
    assert {bank["id"] for bank in seen if bank["name"] == name} == set(banks)
