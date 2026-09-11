"""Вопросы прямо в экзамене: собственный банк экзамена и секция «Вопросы» создаются автоматически (ТЗ §8, §11)."""

from __future__ import annotations

import pytest

API = "/api/v1"


@pytest.mark.asyncio
async def test_exam_questions_without_banks(client, teacher_headers, student_headers):
    r = await client.post(f"{API}/exams", json={"title": "Веб программирование", "duration_minutes": 60, "require_identity": False}, headers=teacher_headers)
    assert r.status_code == 201, r.text
    exam_id = r.json()["id"]

    # 1. вопрос «одним нажатием»: банк и секция создаются сами
    r = await client.post(f"{API}/exams/{exam_id}/questions", json={"question_type": "single_choice", "text": "Переменные деген?", "default_points": 2, "options": [{"text": "Контейнер для значения", "is_correct": True}, {"text": "Функция"}]}, headers=teacher_headers)
    assert r.status_code == 201, r.text
    exam = r.json()
    assert len(exam["sections"]) == 1
    section = exam["sections"][0]
    assert section["title"] == "Вопросы" and section["bank_id"]
    assert [q["text"] for q in section["questions"]] == ["Переменные деген?"]
    assert exam["question_count"] == 1 and exam["max_score"] == 2
    assert section["questions"][0]["default_points"] == 2
    q1 = section["questions"][0]["question_id"]

    # 2. второй вопрос другого типа — в ту же секцию и тот же банк
    r = await client.post(f"{API}/exams/{exam_id}/questions", json={"question_type": "true_false", "text": "HTML — язык разметки", "options": [{"text": "Верно", "is_correct": True}, {"text": "Неверно"}]}, headers=teacher_headers)
    assert r.status_code == 201, r.text
    exam = r.json()
    assert len(exam["sections"]) == 1 and len(exam["sections"][0]["questions"]) == 2 and exam["max_score"] == 3

    # банк экзамена виден в «Банке вопросов» и помечен exam_id
    banks = (await client.get(f"{API}/questions/banks", headers=teacher_headers)).json()
    own = next(b for b in banks if b["id"] == section["bank_id"])
    assert own["exam_id"] == exam_id and own["question_count"] == 2 and "Веб программирование" in own["title"]

    # невалидный вопрос (нет правильного варианта) — 422, экзамен не меняется
    r = await client.post(f"{API}/exams/{exam_id}/questions", json={"question_type": "single_choice", "text": "bad", "options": [{"text": "A"}, {"text": "B"}]}, headers=teacher_headers)
    assert r.status_code == 422

    # правка вопроса существующим API вопросов отражается в экзамене
    assert (await client.patch(f"{API}/questions/{q1}", json={"text": "Айнымалы деген не?"}, headers=teacher_headers)).status_code == 200
    exam = (await client.get(f"{API}/exams/{exam_id}", headers=teacher_headers)).json()
    assert exam["sections"][0]["questions"][0]["text"] == "Айнымалы деген не?"

    # студенту и чужому — нельзя
    assert (await client.post(f"{API}/exams/{exam_id}/questions", json={"question_type": "true_false", "text": "x", "options": [{"text": "Да", "is_correct": True}, {"text": "Нет"}]}, headers=student_headers)).status_code == 403

    # удалить вопрос из экзамена: остальные перенумеровываются, вопрос собственного банка деактивируется
    r = await client.delete(f"{API}/exams/{exam_id}/sections/{section['id']}/questions/{q1}", headers=teacher_headers)
    assert r.status_code == 200, r.text
    exam = r.json()
    assert [q["text"] for q in exam["sections"][0]["questions"]] == ["HTML — язык разметки"]
    assert exam["sections"][0]["questions"][0]["order_index"] == 0 and exam["max_score"] == 1
    assert (await client.get(f"{API}/questions/{q1}", headers=teacher_headers)).json()["is_active"] is False

    # экзамен с такими вопросами публикуется как обычно
    r = await client.post(f"{API}/exams/{exam_id}/publish", headers=teacher_headers)
    assert r.status_code == 200 and r.json()["status"] == "PUBLISHED"


@pytest.mark.asyncio
async def test_exam_question_into_bank_section(client, teacher_headers):
    """Секция, взятая из общего банка: «Добавить вопрос» в неё пополняет этот банк."""
    bank = (await client.post(f"{API}/questions/banks", json={"title": "Общий банк"}, headers=teacher_headers)).json()
    exam_id = (await client.post(f"{API}/exams", json={"title": "Секции", "duration_minutes": 30}, headers=teacher_headers)).json()["id"]
    exam = (await client.post(f"{API}/exams/{exam_id}/sections", json={"title": "Тема 1", "bank_id": bank["id"]}, headers=teacher_headers)).json()
    sec_id = exam["sections"][0]["id"]
    r = await client.post(f"{API}/exams/{exam_id}/questions", json={"section_id": sec_id, "question_type": "short_text", "text": "Формат времени", "config": {"accepted_answers": ["UTC"]}}, headers=teacher_headers)
    assert r.status_code == 201, r.text
    exam = r.json()
    assert len(exam["sections"]) == 1 and exam["sections"][0]["questions"][0]["text"] == "Формат времени"
    banks = {b["id"]: b for b in (await client.get(f"{API}/questions/banks", headers=teacher_headers)).json()}
    assert banks[bank["id"]]["question_count"] == 1
    # вопрос из общего банка при удалении из экзамена остаётся активным
    q = exam["sections"][0]["questions"][0]["question_id"]
    await client.delete(f"{API}/exams/{exam_id}/sections/{sec_id}/questions/{q}", headers=teacher_headers)
    assert (await client.get(f"{API}/questions/{q}", headers=teacher_headers)).json()["is_active"] is True
    assert (await client.post(f"{API}/exams/{exam_id}/questions", json={"section_id": "nope", "question_type": "true_false", "text": "x", "options": [{"text": "Да", "is_correct": True}, {"text": "Нет"}]}, headers=teacher_headers)).status_code == 404
