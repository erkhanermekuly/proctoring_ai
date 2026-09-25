"""Курсы (ТЗ §8): для создания достаточно названия — код генерируется из него и остаётся уникальным."""

from __future__ import annotations

import uuid

from app.services.courses import code_from_title


def test_code_from_title_transliterates() -> None:
    assert code_from_title("Базы данных") == "BAZY-DANNYH"
    assert code_from_title("Архитектура ИС") == "ARHITEKTURA-IS"
    assert code_from_title("Machine Learning 2") == "MACHINE-LEARNING-2"
    # казахские буквы и пунктуация
    assert code_from_title("Қазақ тілі") == "QAZAQ-TILI"
    assert code_from_title("Физика: механика") == "FIZIKA-MEHANIKA"
    # из названия нечего взять — код всё равно валиден
    assert code_from_title("!!!") == "COURSE"
    assert len(code_from_title("слово " * 40)) <= 64


async def test_create_course_requires_only_title(client, teacher_headers) -> None:
    title = f"Базы данных {uuid.uuid4().hex[:6]}"
    r = await client.post("/api/v1/courses", json={"title": title}, headers=teacher_headers)
    assert r.status_code == 201, r.text
    body = r.json()
    assert body["title"] == title
    assert body["code"].startswith("BAZY-DANNYH")
    assert body["is_archived"] is False


async def test_generated_code_is_unique(client, teacher_headers) -> None:
    title = f"Дискретная математика {uuid.uuid4().hex[:6]}"
    first = (await client.post("/api/v1/courses", json={"title": title}, headers=teacher_headers)).json()
    r = await client.post("/api/v1/courses", json={"title": title}, headers=teacher_headers)
    assert r.status_code == 201, r.text
    second = r.json()
    assert second["code"] != first["code"]
    assert second["code"] == f"{first['code']}-2"


async def test_explicit_code_still_honoured_and_conflicts(client, teacher_headers) -> None:
    code = f"CS-{uuid.uuid4().hex[:6].upper()}"
    r = await client.post("/api/v1/courses", json={"code": code, "title": "Алгоритмы"}, headers=teacher_headers)
    assert r.status_code == 201, r.text
    assert r.json()["code"] == code

    dup = await client.post("/api/v1/courses", json={"code": code, "title": "Другой курс"}, headers=teacher_headers)
    assert dup.status_code == 409, dup.text


async def test_patch_to_taken_code_returns_conflict(client, teacher_headers) -> None:
    """Смена кода на занятый — 409, а не 500 от ограничения БД."""
    taken = f"OCC-{uuid.uuid4().hex[:6].upper()}"
    await client.post("/api/v1/courses", json={"code": taken, "title": "Занятый код"}, headers=teacher_headers)
    other = (await client.post("/api/v1/courses", json={"title": f"Прочий курс {uuid.uuid4().hex[:6]}"}, headers=teacher_headers)).json()

    r = await client.patch(f"/api/v1/courses/{other['id']}", json={"code": taken}, headers=teacher_headers)
    assert r.status_code == 409, r.text

    # собственный код менять на тот же самый можно
    same = await client.patch(f"/api/v1/courses/{other['id']}", json={"code": other["code"]}, headers=teacher_headers)
    assert same.status_code == 200, same.text


async def test_student_cannot_create_course(client, student_headers) -> None:
    r = await client.post("/api/v1/courses", json={"title": "Свой курс"}, headers=student_headers)
    assert r.status_code == 403, r.text
