"""DEV operations view. Never select actor, scope or result payloads."""

import json

import httpx
from redis.exceptions import RedisError
from sqlalchemy import func, select

from app.config import get_settings
from app.redis_client import get_redis
from app.studies import agents, diagnostics, runtime
from app.studies.models import AgentRun
from app.timeutils import utc_now


async def dependencies():
    if not get_settings().study_model_enabled:
        return "disabled", "disabled"
    try:
        pulse = await get_redis().get(runtime.PULSE)
        worker = "recent" if pulse else "missing"
    except (RedisError, TimeoutError):
        worker = "unknown"
    try:
        async with httpx.AsyncClient(timeout=2, trust_env=False) as client:
            response = await client.get("http://llm:8080/health")
            model = "ready" if response.status_code == 200 else "unavailable"
    except httpx.HTTPError:
        model = "unavailable"
    return worker, model


async def snapshot(db, org):
    worker, model = await dependencies()
    now = utc_now()
    items = {f"A{i:02}": dict(id=f"A{i:02}", counts={}, recent=[]) for i in range(1, 13)}
    if get_settings().study_model_enabled:
        try:
            checks = await get_redis().hgetall(diagnostics.key(org))
        except (RedisError, TimeoutError):
            checks = {}
        for agent, item in items.items():
            raw = checks.get(agent.encode())
            if raw:
                try:
                    check = json.loads(raw)
                    item["check"] = dict(
                        count=int(checks[(agent + ":count").encode()]),
                        at=check["at"],
                        duration_ms=check["duration_ms"],
                        failure=check["failure"],
                    )
                except (ValueError, TypeError, KeyError):
                    continue
    runs = AgentRun
    totals = await db.execute(
        select(runs.agent_id, runs.status, func.count(), func.min(runs.lease))
        .where(runs.org == org)
        .group_by(runs.agent_id, runs.status)
    )
    for key, status, count, lease in totals:
        if key in items:
            items[key]["counts"][status] = count
            if status == "RUNNING" and lease and lease < now:
                items[key]["expired"] = True
    ranked = (
        select(
            runs.agent_id,
            runs.status,
            runs.duration_ms,
            runs.created_at,
            runs.failure,
            runs.model_version,
            runs.prompt_version,
            runs.schema_version,
            func.row_number()
            .over(partition_by=runs.agent_id, order_by=(runs.created_at.desc(), runs.id.desc()))
            .label("position"),
        )
        .where(runs.org == org)
        .subquery()
    )
    rows = await db.execute(
        select(ranked).where(ranked.c.position <= 5).order_by(ranked.c.position)
    )
    for row in rows.mappings():
        if row["agent_id"] in items:
            items[row["agent_id"]]["recent"].append(
                {k: v for k, v in row.items() if k not in ("position", "agent_id")}
            )
    return dict(
        at=now,
        worker=worker,
        model=model,
        model_version=runtime.MODEL,
        rules=agents.VERSION,
        items=list(items.values()),
    )
