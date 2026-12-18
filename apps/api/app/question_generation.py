"""ИИ-генерация вопросов банка по теме: задания ``question_generation_jobs``.

Преподаватель задаёт тему и число вопросов (POST /question-banks/{id}/generation), отдельный
процесс ``python -m app.question_generation --loop`` (сервис ``question-ai`` в compose) берёт
задание и пачками запрашивает у языковой модели вопросы с одним правильным ответом из четырёх.
Модель — OpenAI-совместимый ``/chat/completions`` (``AI_QUESTIONS_BASE_URL``): внешний сервис
alem.ai (qwen3-8, ключ ``AI_QUESTIONS_API_KEY``) или локальный llama.cpp/Ollama/vLLM. В модель
уходят тема, язык и до ``AVOID_IN_PROMPT`` формулировок уже имеющихся вопросов банка (чтобы она их
не повторяла; ``AI_QUESTIONS_SEND_BANK_QUESTIONS=false`` — только вопросы, составленные ею в этом
задании); данных студентов там нет.

Модели с «размышлением» (Qwen3, DeepSeek-R1) отдают рассуждение отдельно (``reasoning_content``)
или блоком ``<think>…</think>`` в ответе: блок вырезается, а ответ, в котором весь ``max_tokens``
ушёл на рассуждение, сообщается понятной ошибкой (``AI_QUESTIONS_EXTRA_BODY`` отключает
размышление, ``AI_QUESTIONS_REASONING_TOKENS`` добавляет на него бюджет). Временные сбои сервиса
(сеть, 429, 5xx) повторяются с паузой (``Retry-After``), отказ в доступе (401/403) и ошибка запроса
(4xx) завершают задание сразу. Проверка подключения: ``python -m app.question_generation --check``.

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
import sys
import time
from collections.abc import Awaitable, Callable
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
# Подряд неудачных пачек (сбой модели или ни одного годного вопроса) до остановки задания;
# после каждой неудачи пачка уменьшается вдвое (меньше токенов — меньше зацикливаний у
# маленьких моделей), после удачной — возвращается к настроенному размеру.
MAX_FAILED_BATCHES = 3
# Недоступность сервиса (сеть, 429, 5xx) — временная: больше попыток, между ними пауза
# RETRY_BASE_SECONDS·2ⁿ (или Retry-After сервиса), не дольше RETRY_MAX_SECONDS.
MAX_UNAVAILABLE_ATTEMPTS = 5
RETRY_BASE_SECONDS = 5.0
RETRY_MAX_SECONDS = 60.0
# Поля тела запроса, которые AI_QUESTIONS_EXTRA_BODY не может заменить.
RESERVED_BODY_FIELDS = frozenset({"model", "messages"})
# Сколько символов ответа сервиса с ошибкой попадает в журнал (не в job.error).
LOGGED_REPLY_CHARS = 300
# Сколько уже имеющихся вопросов банка перечислить модели, чтобы она их не повторяла.
AVOID_IN_PROMPT = 25
# Бюджет ответа: вопрос с четырьмя вариантами — 100–200 токенов, запас на разметку JSON.
TOKENS_PER_QUESTION = 300
ANSWER_LETTERS = "ABCD"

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
        "avoid": "Уже использованные задания (исключить):\n{items}\n"
        "Выбери другие подтемы и новые примеры. Не копируй задания из списка. "
        "Пиши сразу условие без нумерации и служебных подписей.\n",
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
    """Модель недоступна или ответила не по формату (пачка не засчитывается).

    ``code`` — стабильный код причины для интерфейса; в ``job.error`` он записывается как
    «КОД: подробности»: MODEL_UNAVAILABLE, MODEL_AUTH, MODEL_FORMAT, NO_USABLE_QUESTIONS,
    NOT_CONFIGURED, INTERNAL. ``retryable=False`` — повтор не поможет (ключ, настройка), задание
    завершается сразу; ``retry_after`` — пауза, которую попросил сервис (секунды).
    """

    def __init__(
        self, code: str, detail: str, *, retryable: bool = True, retry_after: float | None = None
    ) -> None:
        super().__init__(f"{code}: {detail}")
        self.code = code
        self.detail = detail
        self.retryable = retryable
        self.retry_after = retry_after


@dataclass(frozen=True)
class GeneratedQuestion:
    prompt: str
    options: list[str]
    correct: int


def is_enabled(settings: Settings | None = None) -> bool:
    return bool((settings or get_settings()).ai_questions_base_url)


def normalize_text(value: str) -> str:
    return re.sub(r"\s+", " ", value).strip().casefold()


def clean_prompt(value: str) -> str:
    """Discard model-generated labels, preserving mathematical signs and numbers."""
    return re.sub(
        r"^(?:(?:текст вопроса|вопрос|question(?: text)?|сұрақ(?: мәтіні)?)"
        r"(?:\s*№?\s*\d+)?\s*:\s*)+",
        "",
        re.sub(r"\s+", " ", value).strip(),
        flags=re.IGNORECASE,
    )


def prompt_key(value: str) -> str:
    return normalize_text(clean_prompt(value)).rstrip(" .?")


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


THINK_BLOCK = re.compile(r"<think>.*?</think>", re.DOTALL | re.IGNORECASE)


def strip_reasoning(content: str) -> str:
    """Ответ без рассуждения ``<think>…</think>`` (сервер без разбора рассуждений отдаёт его в
    ``content``); незакрытый блок — ответ оборвался посреди рассуждения, ответа в нём нет."""
    text = THINK_BLOCK.sub("", content)
    # Незакрытый блок — только в начале ответа: «<think>» внутри текста вопроса (например, о
    # разметке HTML) остаётся как есть.
    return "" if text.lstrip().lower().startswith("<think>") else text


def _unfenced(content: str) -> str:
    """Текст ответа без рассуждения и обёртки ```json … ```."""
    text = strip_reasoning(content).strip()
    fenced = re.search(r"```(?:json)?\s*(.*?)```", text, re.DOTALL)
    return fenced.group(1).strip() if fenced else text


def _json_payload(content: str) -> Any:
    """JSON из ответа модели; допускает обёртку ```json … ``` и текст вокруг объекта."""
    text = _unfenced(content)
    try:
        return json.loads(text)
    except json.JSONDecodeError:
        start, end = text.find("{"), text.rfind("}")
        if start == -1 or end <= start:
            raise GenerationError("MODEL_FORMAT", "model reply is not JSON") from None
        try:
            return json.loads(text[start : end + 1])
        except json.JSONDecodeError as exc:
            raise GenerationError("MODEL_FORMAT", "model reply is not JSON") from exc


def _salvage_items(content: str) -> list[Any]:
    """Объекты из обрезанного ответа: маленькая модель зацикливается и упирается в
    ``max_tokens``, JSON обрывается посередине вопроса. Берутся все полностью закрытые
    объекты массива вопросов, незакрытый хвост отбрасывается."""
    text = _unfenced(content)
    opened = text.find("[")
    if opened == -1:
        return []
    decoder = json.JSONDecoder()
    items: list[Any] = []
    position = opened + 1
    while True:
        brace = text.find("{", position)
        if brace == -1:
            return items
        try:
            item, end = decoder.raw_decode(text, brace)
        except json.JSONDecodeError:
            return items
        items.append(item)
        position = end


def parse_questions(content: str) -> list[GeneratedQuestion]:
    """Годные вопросы из ответа модели (негодные молча отбрасываются); из обрезанного ответа
    спасаются целые вопросы."""
    try:
        payload = _json_payload(content)
    except GenerationError:
        salvaged = [item for item in map(_parse_item, _salvage_items(content)) if item]
        if not salvaged:
            raise
        logger.info("model reply was cut off; salvaged %d questions", len(salvaged))
        return salvaged
    items = payload.get("questions") if isinstance(payload, dict) else payload
    if not isinstance(items, list):
        raise GenerationError("MODEL_FORMAT", "model reply has no questions list")
    result: list[GeneratedQuestion] = []
    for item in items:
        question = _parse_item(item)
        if question is not None:
            result.append(question)
    return result


def _correct_index(value: Any, options: list[str]) -> int | None:
    """Номер правильного варианта: число, цифра строкой, буква A–D или текст варианта."""
    if isinstance(value, bool):
        return None
    if isinstance(value, float) and value.is_integer():
        value = int(value)
    if isinstance(value, int):
        return value if 0 <= value < OPTION_COUNT else None
    if not isinstance(value, str):
        return None
    text = value.strip()
    if text.isdigit():
        return _correct_index(int(text), options)
    if len(text) == 1 and text.upper() in ANSWER_LETTERS:
        return ANSWER_LETTERS.index(text.upper())
    wanted = normalize_text(text)
    matches = [index for index, option in enumerate(options) if normalize_text(option) == wanted]
    return matches[0] if len(matches) == 1 else None


def _parse_item(item: Any) -> GeneratedQuestion | None:
    if not isinstance(item, dict):
        return None
    prompt = item.get("prompt") or item.get("question")
    options = item.get("options")
    if not isinstance(prompt, str) or not isinstance(options, list):
        return None
    prompt = clean_prompt(prompt)
    if not 5 <= len(prompt) <= 2000:
        return None
    texts = [re.sub(r"\s+", " ", str(option)).strip() for option in options]
    if len(texts) != OPTION_COUNT or any(not text or len(text) > 500 for text in texts):
        return None
    if len({normalize_text(text) for text in texts}) != OPTION_COUNT:
        return None
    correct = _correct_index(item.get("correct", item.get("answer")), texts)
    if correct is None:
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


def extra_body(settings: Settings) -> dict[str, Any]:
    """Поля из AI_QUESTIONS_EXTRA_BODY (JSON-объект); ``model`` и ``messages`` не заменяются."""
    raw = settings.ai_questions_extra_body.strip()
    if not raw:
        return {}
    try:
        parsed = json.loads(raw)
    except ValueError:
        parsed = None
    if not isinstance(parsed, dict):
        raise GenerationError(
            "NOT_CONFIGURED", "AI_QUESTIONS_EXTRA_BODY must be a JSON object", retryable=False
        )
    return {key: value for key, value in parsed.items() if key not in RESERVED_BODY_FIELDS}


def build_body(settings: Settings, topic: str, language: str, count: int, avoid: list[str]) -> dict:
    body: dict[str, Any] = {
        "model": settings.ai_questions_model,
        "messages": build_messages(topic, language, count, avoid),
        "temperature": 0.7,
        "max_tokens": TOKENS_PER_QUESTION * count + 200 + settings.ai_questions_reasoning_tokens,
        "response_format": {"type": "json_object"},
    }
    body.update(extra_body(settings))
    return body


def _redacted(text: str, settings: Settings) -> str:
    """Текст для журнала без ключа API (сервис может повторить запрос в сообщении об ошибке)."""
    key = settings.ai_questions_api_key
    return text.replace(key, "***") if key else text


def _retry_after(response: httpx.Response) -> float | None:
    """Пауза из заголовка Retry-After (только число секунд; дата HTTP не поддерживается)."""
    value = response.headers.get("retry-after", "").strip()
    try:
        seconds = float(value)
    except ValueError:
        return None
    return seconds if seconds >= 0 else None


def _http_failure(response: httpx.Response, settings: Settings) -> GenerationError:
    status_code = response.status_code
    logger.warning(
        "model replied with HTTP %s: %s",
        status_code,
        _redacted(response.text[:LOGGED_REPLY_CHARS], settings),
    )
    if status_code in (401, 403):
        return GenerationError(
            "MODEL_AUTH",
            f"the model service rejected the API key (HTTP {status_code})",
            retryable=False,
        )
    if status_code == 429 or status_code >= 500:
        return GenerationError(
            "MODEL_UNAVAILABLE",
            f"model replied with HTTP {status_code}",
            retry_after=_retry_after(response),
        )
    # Прочие 4xx: неверная модель, адрес или поле запроса — повтор того же запроса не поможет.
    return GenerationError(
        "MODEL_UNAVAILABLE", f"model replied with HTTP {status_code}", retryable=False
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
    body = build_body(settings, topic, language, count, avoid)
    url = f"{(settings.ai_questions_base_url or '').rstrip('/')}/chat/completions"
    try:
        response = await client.post(url, json=body, headers=headers)
    except httpx.HTTPError as exc:
        raise GenerationError(
            "MODEL_UNAVAILABLE", f"model is unavailable: {type(exc).__name__}"
        ) from exc
    if response.status_code != 200:
        raise _http_failure(response, settings)
    try:
        choice = response.json()["choices"][0]
        message = choice["message"]
        content = message.get("content")
    except (ValueError, KeyError, IndexError, TypeError, AttributeError) as exc:
        raise GenerationError("MODEL_FORMAT", "unexpected model reply") from exc
    if content is not None and not isinstance(content, str):
        raise GenerationError("MODEL_FORMAT", "unexpected model reply")
    if not strip_reasoning(content or "").strip():
        reasoning = message.get("reasoning_content") or message.get("reasoning") or ""
        if choice.get("finish_reason") == "length" and (reasoning or content):
            raise GenerationError(
                "MODEL_FORMAT",
                "the model spent the whole token budget on reasoning; disable thinking "
                "(AI_QUESTIONS_EXTRA_BODY) or raise AI_QUESTIONS_REASONING_TOKENS",
            )
        raise GenerationError("MODEL_FORMAT", "model reply is empty")
    return parse_questions(content or "")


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
    rows = [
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
        for question in questions
    ]
    db.add_all(rows)
    await db.flush()
    # Новый список, а не append: иначе SQLAlchemy не заметит изменения JSON-колонки.
    job.question_ids_json = [*(job.question_ids_json or []), *(row.id for row in rows)]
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


def retry_delay(attempt: int, retry_after: float | None) -> float:
    """Пауза перед повтором после ``attempt``-й подряд недоступности сервиса."""
    if retry_after is not None:
        return min(RETRY_MAX_SECONDS, retry_after)
    return min(RETRY_MAX_SECONDS, RETRY_BASE_SECONDS * 2 ** (attempt - 1))


async def run_job(
    job_id: str,
    settings: Settings | None = None,
    client: httpx.AsyncClient | None = None,
    rng: random.Random | None = None,
    sleep: Callable[[float], Awaitable[None]] = asyncio.sleep,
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
                await finish(db, job, "NOT_CONFIGURED: AI generation is not configured")
                return
            existing = await bank_prompts(db, job.bank_id)
            seen = {prompt_key(prompt) for prompt in existing}
            # Что перечислить модели «не повторяй»: банк — только если это разрешено настройкой.
            known = list(existing) if settings.ai_questions_send_bank_questions else []
            failures = 0
            batch_size = settings.ai_questions_batch_size
            while job.created_count < job.requested:
                count = min(batch_size, job.requested - job.created_count)
                try:
                    batch = await request_batch(
                        client, settings, job.topic, job.language, count, known
                    )
                except GenerationError as exc:
                    logger.warning("generation job %s: %s", job_id, exc)
                    failures += 1
                    unavailable = exc.code == "MODEL_UNAVAILABLE"
                    limit = MAX_UNAVAILABLE_ATTEMPTS if unavailable else MAX_FAILED_BATCHES
                    if not exc.retryable or failures >= limit:
                        await finish(db, job, str(exc))
                        return
                    batch_size = max(1, batch_size // 2)
                    if unavailable:
                        # Прогресс задания — чтобы requeue_stale_jobs не счёл его брошенным.
                        job.updated_at = utc_now()
                        await db.commit()
                        await sleep(retry_delay(failures, exc.retry_after))
                    continue
                fresh: list[GeneratedQuestion] = []
                for question in batch:
                    key = prompt_key(question.prompt)
                    if key in seen:
                        continue
                    seen.add(key)
                    fresh.append(shuffled(question, rng))
                fresh = fresh[: job.requested - job.created_count]
                if not fresh:
                    failures += 1
                    batch_size = max(1, batch_size // 2)
                    logger.warning("generation job %s: batch had no usable questions", job_id)
                    if failures >= MAX_FAILED_BATCHES:
                        await finish(
                            db, job, "NO_USABLE_QUESTIONS: the model produced no usable questions"
                        )
                        return
                    continue
                failures = 0
                batch_size = settings.ai_questions_batch_size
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
                    await finish(db, job, "INTERNAL: internal error")
        done += 1


CHECK_TOPIC = {"ru": "Основы информатики", "kk": "Информатика негіздері", "en": "Computer basics"}


async def check_model(
    settings: Settings | None = None,
    language: str = "ru",
    client: httpx.AsyncClient | None = None,
) -> int:
    """Пробный запрос одного вопроса (без БД): 0 — модель ответила годным вопросом."""
    settings = settings or get_settings()
    if not is_enabled(settings):
        print("AI generation is off: AI_QUESTIONS_BASE_URL is empty")
        return 1
    print(
        f"model {settings.ai_questions_model} at {settings.ai_questions_base_url} "
        f"(API key {'set' if settings.ai_questions_api_key else 'not set'})"
    )
    owns_client = client is None
    client = client or httpx.AsyncClient(timeout=settings.ai_questions_timeout_seconds)
    started = time.monotonic()
    try:
        questions = await request_batch(
            client, settings, CHECK_TOPIC.get(language, CHECK_TOPIC["ru"]), language, 1, []
        )
    except GenerationError as exc:
        print(f"FAILED after {time.monotonic() - started:.1f} s: {exc}")
        return 1
    finally:
        if owns_client:
            await client.aclose()
    if not questions:
        print(f"FAILED after {time.monotonic() - started:.1f} s: no usable question in the reply")
        return 1
    question = questions[0]
    print(f"OK in {time.monotonic() - started:.1f} s: {question.prompt}")
    for index, option in enumerate(question.options):
        print(f"  {'*' if index == question.correct else '-'} {option}")
    return 0


async def main(argv: list[str] | None = None) -> None:
    parser = argparse.ArgumentParser(description="AI question generation worker")
    parser.add_argument("--loop", action="store_true", help="run forever")
    parser.add_argument("--interval", type=int, default=5, help="seconds between polls")
    parser.add_argument(
        "--check", action="store_true", help="ask the model for one question and exit"
    )
    parser.add_argument("--language", default="ru", choices=sorted(PROMPTS), help="for --check")
    args = parser.parse_args(argv)
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    if args.check:
        code = await check_model(language=args.language)
        await engine.dispose()
        sys.exit(code)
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
