"""Run in the DEV API container: python -m app.studies.diagnostics <organization-slug>.

Use built-in exercises and read-only timeline metadata. Never create a participant,
grade or study run. Store only bounded operational summaries, separate from research.
"""

import asyncio
import json
import sys
import time
from typing import get_args

from sqlalchemy import select

from app.config import get_settings
from app.identity_sources import IdentitySource
from app.models import ExamSession, Organization, SessionStatus
from app.processing_policy import local_processing
from app.redis_client import get_redis
from app.studies import agents as ai
from app.studies import analysis, observations, runtime
from app.studies.bank import EXERCISES, source_digest, template
from app.timeutils import utc_now


def key(org):
    return f"studies:checks:{org}:{ai.VERSION}:{runtime.MODEL}:{runtime.PROMPT}:{runtime.SCHEMA}"


async def check(agent, factory, org):
    bank = template()
    if agent in ("A05", "A06", "A11"):
        async with factory() as db:
            sid = await db.scalar(
                select(ExamSession.id)
                .where(
                    ExamSession.organization_id == org,
                    ExamSession.status == SessionStatus.COMPLETED,
                )
                .order_by(ExamSession.submitted_at.desc())
                .limit(1)
            )
            if not sid:
                return "NO_SESSION"
            result = await observations.timeline(db, org, sid, None)
        events = result["events"]
        if agent == "A05":
            ok = result["identity"] in get_args(IdentitySource)
        elif agent == "A06":
            starts = [e["start"] for e in events]
            ok = bool(starts) and starts == sorted(starts)
        else:
            missing = [e["event_id"] for e in events if e["evidence"] == "MISSING"]
            ok = (
                missing == result["missing"]
                and not (missing and local_processing(result["profile"]))
                and bool(missing) == ("CHECK_GAPS" in result["questions"])
                and ai.disputes(["CONFIRMED", "DISMISSED"])["uncertain"]
            )
    elif agent == "A01":
        ok = all(ai.lookup(bank, lang, "LEFT JOIN")["status"] == "FOUND" for lang in ("ru", "kk"))
    elif agent == "A02":
        excerpt = ai.lookup(bank, "ru", "LEFT JOIN")["excerpt"]
        choices = [
            str(i)
            for i in range(len(ai.DOMAINS))
            if all(
                ai.norm(ai.draft(bank, "K01", i)["ru"]) != ai.norm(item["ru"])
                for item in bank["items"].values()
            )
        ]
        values, error, _ = await runtime.choose(
            "Выбери наиболее подходящий номер нового примера по материалу.",
            dict(
                fragment=excerpt[:360],
                slot="K01",
                examples={i: ai.DOMAINS[int(i)][:2] for i in choices},
            ),
            choices,
            1,
            timeout=11,
        )
        if error:
            return error
        draft = ai.draft(bank, "K01", int(values[0]))
        ok = bool(draft["ru"] and draft["kk"] and draft["key"] == "LEFT JOIN")
    elif agent in ("A03", "A07", "A09"):
        data = dict(
            language="ru",
            answers=[
                dict(
                    item="E01",
                    text="Левая таблица сохраняется, справа будет NULL при отсутствии совпадения.",
                ),
                dict(
                    item="A01",
                    text="Для двух совпадений будет две строки, по одной на каждую пару.",
                ),
                dict(
                    item="T01",
                    text="LEFT JOIN сохраняет все строки слева, включая строки без совпадения.",
                ),
            ],
        )
        output, error, _ = await runtime.compute(agent, dict(turn=0), bank, data)
        if error:
            return error
        if agent == "A03":
            ok = isinstance(output["issues"], list) and not ai.inspect_bank(bank)
        elif agent == "A07":
            ok = output["label"] == "FULL" and output["end"] > output["start"]
        else:
            ok = any(v["status"] == "PROPOSED" for v in output["suggestions"].values())
    elif agent == "A04":
        bank["items"]["E01"]["kk"] = bank["items"]["E01"]["kk"].replace("LEFT JOIN", "INNER JOIN")
        ok = any(i["code"] == "SQL_CHANGED" for i in ai.inspect_bank(bank))
    elif agent == "A08":
        signal = ai.classify("всегда одна строка", "E01")
        ok = ai.transition("C", "E01", signal, bank, "ru")["next_item_id"] == "A02"
    elif agent == "A10":
        manifest = dict(
            bank=bank,
            exercises=EXERCISES,
            source_hash=source_digest(bank),
        )
        result = ai.tutor(manifest, "TARGET", "T", "ru")
        ok = not result["deviation"] and result["example"] == EXERCISES["T"]["ru"]
    elif agent == "A12":
        stats = analysis.report(
            [dict(code=a, arm=a, prediction=True, outcome=a == "C", language="ru") for a in "ABC"]
        )
        lines = ai.explain(stats)
        ok = ai.verify_explanation(lines, stats) and lines[-1]["delta_pp"] == -100
    else:
        raise ValueError("Unknown agent")
    return None if ok else "CHECK_FAILED"


async def run(slug):
    from app.db import get_session_factory

    cfg = get_settings()
    if not (cfg.is_development and cfg.studies_enabled and cfg.study_model_enabled):
        raise RuntimeError("Requires DEV studies and local inference")
    factory = get_session_factory()
    async with factory() as db:
        org = (
            await db.scalars(
                select(Organization.id).where(Organization.slug == slug, Organization.is_active)
            )
        ).one()
    redis = get_redis()
    failures = 0
    for i in range(1, 13):
        agent = f"A{i:02}"
        start = time.monotonic()
        try:
            async with asyncio.timeout(100):
                failure = await check(agent, factory, org)
        except Exception as exc:
            failure = type(exc).__name__
        ms = max(1, round(1000 * (time.monotonic() - start)))
        item = dict(at=utc_now().isoformat(), duration_ms=ms, failure=failure)
        async with redis.pipeline() as pipe:
            pipe.hset(key(org), agent, json.dumps(item))
            pipe.hincrby(key(org), agent + ":count", 1)
            await pipe.execute()
        failures += int(bool(failure))
        print(agent, failure or "OK", ms, "ms", flush=True)
    return int(failures > 0)


if __name__ == "__main__":
    raise SystemExit(asyncio.run(run(sys.argv[1])))
