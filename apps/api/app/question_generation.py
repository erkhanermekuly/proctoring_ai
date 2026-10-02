"""ИИ-генерация вопросов банка по теме: задания ``question_generation_jobs``.

Преподаватель задаёт тему и число вопросов (POST /question-banks/{id}/generation), отдельный
процесс ``python -m app.question_generation --loop`` (сервис ``question-ai`` в compose) берёт
задание и пачками запрашивает у языковой модели вопросы с одним правильным ответом из четырёх.
Модель — OpenAI-совместимый ``/chat/completions`` внутри организации (llama.cpp, Ollama, vLLM:
``AI_QUESTIONS_BASE_URL``); в модель уходит только тема, данных студентов там нет.

Каждый вопрос проверяется (4 разных варианта, один правильный, без повторов в банке), варианты
перемешиваются (маленькие модели почти всегда ставят верный ответ первым), вопрос сохраняется
в банк сразу — преподаватель видит прогресс и может править вопросы, не дожидаясь конца.
Новые вопросы банка автоматически попадают в экзамены этого предмета (app.exam_bank_sync).
"""

import argparse
import asyncio
import json
import logging
import random
import re
from dataclasses import dataclass
from datetime import timedelta
from typing import Any

import httpx
from sqlalchemy import select, update
from sqlalchemy.ext.asyncio import AsyncSession

from app.config import Settings, get_settings
from app.db import engine, get_session_factory
from app.exam_bank_sync import sync_bank_exams
from app.models import (
    AnswerOption,
    Question,
    QuestionGenerationJob,
    QuestionGenerationStatus,
    QuestionType,
)
from app.timeutils import utc_now

logger = logging.getLogger(__name__)

OPTION_COUNT = 4
AI_TAG = "ai"
LANGUAGES = ("ru", "kk", "en")
# Подряд неудачных пачек (сбой модели или ни одного годного вопроса) до остановки задания.
MAX_FAILED_BATCHES = 3
# Сколько уже имеющихся вопросов банка перечислить модели, чтобы она их не повторяла.
AVOID_IN_PROMPT = 25

PROMPTS: dict[str, dict[str, str]] = {
    "ru": {
        "system": (
            "Ты опытный преподаватель университета и составляешь тестовые вопросы для экзамена. "
            "Пиши грамотно на русском языке. Отвечай только JSON без пояснений."
        ),
        "user": (
            "Тема: «{topic}».\n"
            "Составь {count} разных вопросов по этой теме с одним правильным ответом. "
            "У каждого вопроса ровно 4 варианта ответа, правильный только один, неправильные "
            "варианты правдоподобные. Вопросы проверяют понимание, а не только определения.\n"
            "{avoid}"
            'Верни JSON: {{"questions": [{{"prompt": "текст вопроса", '
            '"options": ["вариант 1", "вариант 2", "вариант 3", "вариант 4"], "correct": 0}}]}}, '
            "где correct — номер правильного варианта от 0 до 3."
        ),
        "avoid": "Не повторяй уже имеющиеся вопросы:\n{items}\n",
    },
    "kk": {
        "system": (
            "Сен университеттің тәжірибелі оқытушысысың және емтиханға тест "
            "сұрақтарын құрастырасың. Қазақ тілінде сауатты жаз. Тек JSON түрінде жауап бер."
        ),
        "user": (
            "Тақырып: «{topic}».\n"
            "Осы тақырып бойынша бір дұрыс жауабы бар {count} түрлі сұрақ құрастыр. "
            "Әр сұрақта дәл 4 жауап нұсқасы болсын, тек біреуі дұрыс, қате нұсқалар сенімді "
            "көрінсін.\n"
            "{avoid}"
            'JSON қайтар: {{"questions": [{{"prompt": "сұрақ мәтіні", '
            '"options": ["1-нұсқа", "2-нұсқа", "3-нұсқа", "4-нұсқа"], "correct": 0}}]}}, '
            "мұнда correct — дұрыс нұсқаның нөмірі (0-ден 3-ке дейін)."
        ),
        "avoid": "Бұрыннан бар сұрақтарды қайталама:\n{items}\n",
    },
    "en": {
        "system": (
            "You are an experienced university lecturer writing exam test questions. "
            "Write correct English. Reply with JSON only."
        ),
        "user": (
            "Topic: “{topic}”.\n"
            "Write {count} different single-answer questions on this topic. Each question has "
            "exactly 4 answer options, only one of them correct; wrong options are plausible. "
            "Questions test understanding, not just definitions.\n"
            "{avoid}"
            'Return JSON: {{"questions": [{{"prompt": "question text", '
            '"options": ["option 1", "option 2", "option 3", "option 4"], "correct": 0}}]}}, '
            "where correct is the index of the right option from 0 to 3."
        ),
        "avoid": "Do not repeat the existing questions:\n{items}\n",
    },
}


class GenerationError(Exception):
    """Модель недоступна или ответила не по формату (пачка не засчитывается)."""


@dataclass(frozen=True)
class GeneratedQuestion:
    prompt: str
    options: list[str]
    correct: int


def is_enabled(settings: Settings | None = None) -> bool:
    return bool((settings or get_settings()).ai_questions_base_url)


def normalize_text(value: str) -> str:
    return re.sub(r"\s+", " ", value).strip().casefold()


def build_messages(topic: str, language: str, count: int, avoid: list[str]) -> list[dict]:
    texts = PROMPTS.get(language, PROMPTS["ru"])
    avoid_block = ""
    if avoid:
        items = "\n".join(f"- {item[:200]}" for item in avoid[-AVOID_IN_PROMPT:])
        avoid_block = texts["avoid"].format(items=items)
    return [
        {"role": "system", "content": texts["system"]},
        {
            "role": "user",
            "content": texts["user"].format(topic=topic, count=count, avoid=avoid_block),
        },
    ]


def _json_payload(content: str) -> Any:
    """JSON из ответа модели; допускает обёртку ```json … ``` и текст вокруг объекта."""
    text = content.strip()
    fenced = re.search(r"```(?:json)?\s*(.*?)```", text, re.DOTALL)
    if fenced:
        text = fenced.group(1).strip()
    try:
        return json.loads(text)
    except json.JSONDecodeError:
        start, end = text.find("{"), text.rfind("}")
        if start == -1 or end <= start:
            raise GenerationError("model reply is not JSON") from None
        try:
            return json.loads(text[start : end + 1])
        except json.JSONDecodeError as exc:
            raise GenerationError("model reply is not JSON") from exc


def parse_questions(content: str) -> list[GeneratedQuestion]:
    """Годные вопросы из ответа модели (негодные молча отбрасываются)."""
    payload = _json_payload(content)
    items = payload.get("questions") if isinstance(payload, dict) else payload
    if not isinstance(items, list):
        raise GenerationError("model reply has no questions list")
    result: list[GeneratedQuestion] = []
    for item in items:
        question = _parse_item(item)
        if question is not None:
            result.append(question)
    return result


def _parse_item(item: Any) -> GeneratedQuestion | None:
    if not isinstance(item, dict):
        return None
    prompt = item.get("prompt") or item.get("question")
    options = item.get("options")
    correct = item.get("correct", item.get("answer"))
    if not isinstance(prompt, str) or not isinstance(options, list):
        return None
    prompt = re.sub(r"\s+", " ", prompt).strip()
    if not 5 <= len(prompt) <= 2000:
        return None
    texts = [re.sub(r"\s+", " ", str(option)).strip() for option in options]
    if len(texts) != OPTION_COUNT or any(not text or len(text) > 500 for text in texts):
        return None
    if len({normalize_text(text) for text in texts}) != OPTION_COUNT:
        return None
    if isinstance(correct, str) and correct.strip().isdigit():
        correct = int(correct.strip())
    if isinstance(correct, bool) or not isinstance(correct, int):
        return None
    if not 0 <= correct < OPTION_COUNT:
        return None
    return GeneratedQuestion(prompt=prompt, options=texts, correct=correct)


def shuffled(question: GeneratedQuestion, rng: random.Random) -> GeneratedQuestion:
    order = list(range(OPTION_COUNT))
    rng.shuffle(order)
    return GeneratedQuestion(
        prompt=question.prompt,
        options=[question.options[index] for index in order],
        correct=order.index(question.correct),
    )


async def request_batch(
    client: httpx.AsyncClient,
    settings: Settings,
    topic: str,
    language: str,
    count: int,
    avoid: list[str],
) -> list[GeneratedQuestion]:
    headers = {"Content-Type": "application/json"}
    if settings.ai_questions_api_key:
        headers["Authorization"] = f"Bearer {settings.ai_questions_api_key}"
    body = {
        "model": settings.ai_questions_model,
        "messages": build_messages(topic, language, count, avoid),
        "temperature": 0.7,
        "max_tokens": 400 * count + 200,
        "response_format": {"type": "json_object"},
    }
    url = f"{(settings.ai_questions_base_url or '').rstrip('/')}/chat/completions"
    try:
        response = await client.post(url, json=body, headers=headers)
    except httpx.HTTPError as exc:
        raise GenerationError(f"model is unavailable: {type(exc).__name__}") from exc
    if response.status_code != 200:
        raise GenerationError(f"model replied with HTTP {response.status_code}")
    try:
        content = response.json()["choices"][0]["message"]["content"]
    except (ValueError, KeyError, IndexError, TypeError) as exc:
        raise GenerationError("unexpected model reply") from exc
    if not isinstance(content, str):
        raise GenerationError("unexpected model reply")
    return parse_questions(content)


async def bank_prompts(db: AsyncSession, bank_id: str) -> list[str]:
    return list(
        await db.scalars(
            select(Question.prompt)
            .where(Question.bank_id == bank_id, Question.is_active.is_(True))
            .order_by(Question.created_at)
        )
    )


async def save_questions(
    db: AsyncSession, job: QuestionGenerationJob, questions: list[GeneratedQuestion]
) -> int:
    for question in questions:
        db.add(
            Question(
                organization_id=job.organization_id,
                bank_id=job.bank_id,
                question_type=QuestionType.SINGLE_CHOICE,
                prompt=question.prompt,
                correct_answer_json=question.correct,
                points=1,
                tags_json=[AI_TAG],
                created_by=job.created_by,
                options=[
                    AnswerOption(text=text, position=position)
                    for position, text in enumerate(question.options)
                ],
            )
        )
    await db.flush()
    await sync_bank_exams(db, job.bank_id)
    return len(questions)


async def claim_next_job(db: AsyncSession) -> str | None:
    """Атомарно забирает самое старое ожидающее задание (несколько процессов не возьмут одно)."""
    candidates = list(
        await db.scalars(
            select(QuestionGenerationJob.id)
            .where(QuestionGenerationJob.status == QuestionGenerationStatus.PENDING)
            .order_by(QuestionGenerationJob.created_at)
            .limit(5)
        )
    )
    for job_id in candidates:
        result = await db.execute(
            update(QuestionGenerationJob)
            .where(
                QuestionGenerationJob.id == job_id,
                QuestionGenerationJob.status == QuestionGenerationStatus.PENDING,
            )
            .values(status=QuestionGenerationStatus.RUNNING, updated_at=utc_now())
        )
        await db.commit()
        if result.rowcount == 1:
            return job_id
    return None


async def requeue_stale_jobs(db: AsyncSession, settings: Settings) -> int:
    """Задания, брошенные упавшим процессом (давно без прогресса), снова ставятся в очередь."""
    cutoff = utc_now() - timedelta(seconds=settings.ai_questions_timeout_seconds * 2)
    result = await db.execute(
        update(QuestionGenerationJob)
        .where(
            QuestionGenerationJob.status == QuestionGenerationStatus.RUNNING,
            QuestionGenerationJob.updated_at < cutoff,
        )
        .values(status=QuestionGenerationStatus.PENDING, updated_at=utc_now())
    )
    await db.commit()
    return int(result.rowcount or 0)


async def finish(db: AsyncSession, job: QuestionGenerationJob, error: str | None) -> None:
    job.status = QuestionGenerationStatus.FAILED if error else QuestionGenerationStatus.DONE
    job.error = error
    job.finished_at = utc_now()
    job.updated_at = utc_now()
    await db.commit()


async def run_job(
    job_id: str,
    settings: Settings | None = None,
    client: httpx.AsyncClient | None = None,
    rng: random.Random | None = None,
) -> None:
    settings = settings or get_settings()
    # Только порядок вариантов; криптостойкость не нужна, но SystemRandom не требует сида.
    rng = rng or random.SystemRandom()
    owns_client = client is None
    client = client or httpx.AsyncClient(timeout=settings.ai_questions_timeout_seconds)
    try:
        async with get_session_factory()() as db:
            job = await db.get(QuestionGenerationJob, job_id)
            if job is None:
                return
            if not is_enabled(settings):
                await finish(db, job, "AI generation is not configured")
                return
            known = await bank_prompts(db, job.bank_id)
            seen = {normalize_text(prompt) for prompt in known}
            failures = 0
            while job.created_count < job.requested:
                count = min(settings.ai_questions_batch_size, job.requested - job.created_count)
                try:
                    batch = await request_batch(
                        client, settings, job.topic, job.language, count, known
                    )
                except GenerationError as exc:
                    failures += 1
                    logger.warning("generation job %s: %s", job_id, exc)
                    if failures >= MAX_FAILED_BATCHES:
                        await finish(db, job, str(exc))
                        return
                    continue
                fresh: list[GeneratedQuestion] = []
                for question in batch:
                    key = normalize_text(question.prompt)
                    if key in seen:
                        continue
                    seen.add(key)
                    fresh.append(shuffled(question, rng))
                fresh = fresh[: job.requested - job.created_count]
                if not fresh:
                    failures += 1
                    if failures >= MAX_FAILED_BATCHES:
                        await finish(db, job, "the model produced no usable questions")
                        return
                    continue
                failures = 0
                job.created_count += await save_questions(db, job, fresh)
                job.updated_at = utc_now()
                known.extend(question.prompt for question in fresh)
                await db.commit()
            await finish(db, job, None)
    finally:
        if owns_client:
            await client.aclose()


async def run_pending(settings: Settings | None = None) -> int:
    """Выполняет все ожидающие задания по очереди; возвращает их число."""
    settings = settings or get_settings()
    async with get_session_factory()() as db:
        await requeue_stale_jobs(db, settings)
    done = 0
    while True:
        async with get_session_factory()() as db:
            job_id = await claim_next_job(db)
        if job_id is None:
            return done
        try:
            await run_job(job_id, settings)
        except Exception:  # noqa: BLE001 - процесс должен пережить сбой одного задания
            logger.exception("generation job %s crashed", job_id)
            async with get_session_factory()() as db:
                job = await db.get(QuestionGenerationJob, job_id)
                if job is not None and job.status == QuestionGenerationStatus.RUNNING:
                    await finish(db, job, "internal error")
        done += 1


async def main(argv: list[str] | None = None) -> None:
    parser = argparse.ArgumentParser(description="AI question generation worker")
    parser.add_argument("--loop", action="store_true", help="run forever")
    parser.add_argument("--interval", type=int, default=5, help="seconds between polls")
    args = parser.parse_args(argv)
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    try:
        while True:
            try:
                await run_pending()
            except Exception:  # noqa: BLE001 - временный сбой БД не должен ронять процесс
                logger.exception("generation poll failed")
            if not args.loop:
                break
            await asyncio.sleep(max(1, args.interval))
    finally:
        await engine.dispose()


if __name__ == "__main__":
    asyncio.run(main())
