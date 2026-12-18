"""Expose findings only to the review roles and after the independent mark."""

from sqlalchemy import func, select

from app.studies import runtime
from app.studies.agents import grounded_issue
from app.studies.models import AgentRun


async def checks(db, pr):
    row = await db.scalar(
        select(AgentRun)
        .where(AgentRun.org == pr.org, AgentRun.scope_id == pr.id, AgentRun.agent_id == "A03")
        .order_by(AgentRun.created_at.desc())
        .limit(1)
    )
    if not row or row.result["digest"] != pr.fingerprint:
        return {"status": "RESAVE", "issues": []}
    items = pr.manifest["bank"]["items"]
    raw = row.result.get("issues", [])
    verified = [entry for finding in raw if (entry := grounded_issue(items, finding))]
    return dict(
        status=row.status,
        failure=row.failure,
        model=row.model_version,
        issues=verified,
        unconfirmed=len(raw) - len(verified),
    )


async def counts(db, org):
    rows = await db.execute(
        select(AgentRun.agent_id, AgentRun.status, func.count())
        .where(AgentRun.org == org)
        .group_by(AgentRun.agent_id, AgentRun.status)
        .order_by(AgentRun.agent_id, AgentRun.status)
    )
    return [dict(agent=agent, status=status, count=count) for agent, status, count in rows]


def citation(turns, proposal, stage):
    idx = proposal.get("index", -1)
    if 0 <= idx < len(turns) and turns[idx]["item"].startswith(stage):
        text = turns[idx]["text"]
        a, b = proposal.get("start", 0), proposal.get("end", 0)
        if not turns[idx].get("disclosed") and 0 <= a < b <= len(text):
            return text[a:b]
    return None


async def comparisons(db, pr, participants, uid):
    visible = {
        a.id: a.data
        for a in participants
        if a.state != "WITHDRAWN"
        and a.data.get("scorer") == uid
        and a.data.get("scores")
        and a.student != uid
    }
    if not visible:
        return []
    runs = await db.scalars(
        select(AgentRun).where(
            AgentRun.org == pr.org,
            AgentRun.scope_id.in_(list(visible)),
            AgentRun.model_version == runtime.MODEL,
            AgentRun.agent_id.in_(("A07", "A09")),
        )
    )
    index = {(r.scope_id, r.agent_id, r.result.get("turn")): r for r in runs}
    result = []
    for target, d in visible.items():
        run = index.get((target, "A09", None))
        if not run:
            continue
        path = []
        turns = d["answers"]
        for i, turn in enumerate(turns):
            if "route" not in turn:
                continue
            compare = index.get((target, "A07", i))
            path.append(
                dict(
                    item=turn["item"],
                    label=turn["label"],
                    **turn["route"],
                    model=compare.result.get("label") if compare else None,
                    status=compare.status if compare else "NONE",
                )
            )
        criteria = []
        for i, stage in enumerate("EAT"):
            proposal = run.result.get("suggestions", {}).get(stage, {})
            quote = citation(turns, proposal, stage)
            teacher = d["scores"][0]["values"][i]
            points = proposal.get("points") if quote else None
            criteria.append(
                dict(
                    stage=stage,
                    teacher=teacher,
                    points=points,
                    quote=quote,
                    reason=proposal.get("reason") if quote else "ABSTAIN",
                    delta=points - teacher if points is not None and teacher is not None else None,
                )
            )
        result.append(
            dict(
                target=target,
                revision=pr.revision,
                language=d["language"],
                path=path,
                status=run.status,
                failure=run.failure,
                criteria=criteria,
            )
        )
    return result
