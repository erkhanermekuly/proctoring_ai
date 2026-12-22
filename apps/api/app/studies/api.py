"""DEV-only, manually approved single-competence pilot. No gradebook writes."""

import secrets
from copy import deepcopy
from datetime import datetime, timedelta
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, HTTPException, Response
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.authz import authorize_session, owned_session
from app.config import get_settings
from app.db import get_db
from app.dependencies import Principal, current_principal
from app.models import (
    AuditLog,
    Exam,
    ExamSession,
    GradingStatus,
    Organization,
    Role,
    User,
    UserStatus,
    uuid_str,
)
from app.processing_policy import (
    POLICY_VERSIONS,
    ensure_pilot_running,
    local_processing,
    organization_profile,
    pilot_paused,
)
from app.studies import agents as ai
from app.studies import assistant_views, design, graph, monitor, observations, runtime, voice
from app.studies.analysis import EXPORT_COLUMNS, report
from app.studies.bank import (
    EXERCISES,
    coverage,
    digest,
    knowledge_summary,
    source_digest,
    template,
)
from app.studies.followup import practice_until, repeat_until
from app.studies.models import AgentRun, CommandRecord, Participation, Protocol
from app.studies.rules import (
    block,
    clean_sql,
    delivered_items,
    judge,
    knowledge_score,
    matches_key,
    predict,
)
from app.timeutils import utc_now

DB = Annotated[AsyncSession, Depends(get_db)]
Auth = Annotated[Principal, Depends(current_principal)]
router = APIRouter(prefix="/studies", tags=["SQL pilot"])
ADMIN = "ADMINISTRATOR"
AUTHOR = "TEACHER"
EXPERT = "EXAM_COMMITTEE"
STUDENT = "STUDENT"
OPERATOR = "PROCTOR"
OPEN = ("PILOT", "MAIN")
# Version of the protocol settings. An older draft is saved again before review.
ALGORITHM = "sql-v4"
# One item is not a set; the number itself is approved with the protocol.
MIN_KNOWLEDGE = 2
NOTICES = {
    "STORAGE_UNAVAILABLE": "study.storage_unavailable",
    "CAMERA_DENIED": "study.camera_denied",
    "CAMERA_UNAVAILABLE": "study.camera_unavailable",
    # The device check before a spoken answer failed; the participant answers in text.
    "VOICE_UNAVAILABLE": "study.voice_unavailable",
}


def ensure(ok, code="FORBIDDEN", status=403):
    if not ok:
        raise HTTPException(status, detail={"code": code})


def role(p):
    cfg = get_settings()
    ensure(cfg.studies_active, "DISABLED", 404)
    roles = {r.code for r in p.user.roles}
    # Do not mix participant, author and expert views.
    selected = roles & {ADMIN, AUTHOR, STUDENT, EXPERT, OPERATOR}
    ensure(len(selected) == 1 and (EXPERT not in roles or roles == {EXPERT}))
    return selected.pop()


def cache(response):
    response.headers["Cache-Control"] = "private, no-store"


class Strict(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)


class BranchProposal(Strict):
    """What the browser proposes after classifying a confirmed answer (plan P0-09).

    The proposal names a label and a step of the public graph, never an item: which task
    comes next is decided by the server.
    """

    version: str = Field(min_length=1, max_length=32)
    label: Literal["MULTIPLICITY_ERROR", "MATCHES_ONLY", "PARTIAL", "UNCERTAIN"]
    step: Literal["CLARIFY", "ADVANCE"]


class VoiceLine(Strict):
    """A recorded question as the manifest of the web application describes it."""

    file: str = Field(pattern=voice.FILE)
    sha256: str = Field(pattern=r"^[0-9a-f]{64}$")


class ConsentText(Strict):
    version: str = Field(min_length=1, max_length=64)
    ru: str = Field(min_length=40, max_length=6000)
    kk: str = Field(min_length=40, max_length=6000)


class Baseline(Strict):
    """The entry exam of the main sample and the score from which the level is L2."""

    exam_id: str = Field(min_length=1, max_length=36)
    cutoff: int = Field(ge=1, le=100)


class SamplePlan(Strict):
    """Assumptions approved before recruitment; the size follows from them."""

    error_b: float = Field(gt=0, lt=1)
    effect_pp: float = Field(gt=0, lt=100)
    alpha: float = Field(default=0.05, gt=0, le=0.2)
    power: float = Field(default=0.8, ge=0.5, lt=1)
    dropout: float = Field(default=0.2, ge=0, le=0.8)


class Command(Strict):
    idempotency_key: str = Field(pattern=r"^[a-zA-Z0-9_-]{8,64}$")
    expected_version: int = Field(ge=0)
    target: str = Field(max_length=36, default="")
    action: Literal[
        "save",
        "publish",
        "approve",
        "reject",
        "freeze",
        "open",
        "close",
        "join",
        "withdraw",
        "answer",
        "score",
        "correction",
        "start",
        "submit",
        "rate",
        "release",
        "read",
        "export",
    ]
    bank: dict | None = None
    mode: Literal["PILOT", "MAIN"] = "PILOT"
    practice_window_days: int = Field(default=7, ge=1, le=30)
    threshold: int = Field(default=70, ge=1, le=100)
    minutes: int = Field(default=15, ge=1, le=60)
    language: Literal["ru", "kk"] = "ru"
    level: Literal["L1", "L2"] = "L1"
    consent: bool = False
    session_id: str | None = Field(default=None, max_length=36)
    turn_id: str = Field(default="", max_length=36)
    text: str = Field(default="", max_length=8000)
    scores: list[Annotated[int, Field(ge=0, le=2)] | None] | None = Field(
        default=None, min_length=3, max_length=3
    )
    branch: BranchProposal | None = None
    # TEXT_FALLBACK: typed after the voice input failed or was unavailable on the device.
    answer_method: Literal["TEXT", "VOICE_CONFIRMED", "TEXT_FALLBACK"] = "TEXT"
    voice_trial: bool = False
    # Recording limit of a spoken answer, an attempt setting (plan P0-07).
    voice_seconds: int = Field(default=30, ge=5, le=30)
    # A separate consent of the participant to answer by voice (plan P1-02).
    voice_consent: bool = False
    # Recordings of the questions the author offers for approval (plan HYB-08).
    voice_lines: dict[Annotated[str, Field(pattern=r"^[0-9a-f]{64}$")], VoiceLine] = Field(
        default_factory=dict, max_length=500
    )
    # How the participant got the question: the approved recording, a voice of the device, not
    # played by choice, or no voice at all.
    # The design of the study, approved with the protocol (plan HYB-10).
    consent_text: ConsentText | None = None
    baseline: Baseline | None = None
    sample: SamplePlan | None = None
    question_voice: Literal["RECORDED", "DEVICE", "NOT_PLAYED", "UNAVAILABLE"] | None = None
    fragments: list[str] | None = Field(default=None, min_length=3, max_length=3)


def version(c, v):
    ensure(c.expected_version == v, "VERSION_CONFLICT", 409)


def stamp(d, t):
    d["deadline"] = (utc_now() + timedelta(minutes=t)).isoformat()


def turn(d, item):
    d.update(turn=uuid_str(), item=item)


def protocol_view(p, uid):
    issues = coverage(p.manifest["bank"])
    return dict(
        id=p.id,
        revision=p.revision,
        state=p.state,
        version=p.version,
        own=p.owner == uid,
        reviewed=any(r["user"] == uid for r in p.reviews),
        reviews=len(p.reviews),
        digest=p.fingerprint,
        agent_issues=ai.inspect_bank(p.manifest["bank"]),
        dictionary_version=ai.DICTIONARY,
        voice_missing=voice.missing(p.manifest),
        unsettled=design.unsettled(p.manifest),
        **p.manifest,
        **issues,
    )


def blind(a):
    return a.data["works"][-1]


def assigned(a, uid):
    if a.state != "REVIEW":
        return False
    w = blind(a)
    return (
        uid in w["experts"]
        and uid not in [r["by"] for r in w["ratings"]]
        and uid not in (a.student, a.data.get("scorer"))
    )


def local_signal(label, text):
    gap = label if label in {"MULTIPLICITY_ERROR", "MATCHES_ONLY"} else None
    return dict(
        label="MISCONCEPTION" if gap else label,
        gap=gap,
        start=0,
        end=len(text) if label != "UNCERTAIN" else 0,
    )


def student_view(a, p):
    d = a.data
    state = a.state
    view = dict(
        id=a.id,
        version=a.version,
        state=state,
        language=d["language"],
        receipts=[t["receipt"] for t in d["answers"]] + [w["receipt"] for w in d["works"]],
    )
    if state == "DIALOGUE":
        # Public position only: no item identifier, no group and no future task.
        view.update(step=graph.node(d["item"]), progress=graph.progress(d["answers"]))
    if state == "DIALOGUE" and d.get("local_dialogue"):
        approved = graph.reference()
        view.update(
            graph_version=approved["version"],
            graph_digest=approved["digest"],
            voice_trial=d.get("voice_trial", False),
            voice_seconds=p.manifest.get("voice_seconds", 30),
        )
        if d.get("voice_trial"):
            view["voice_line"] = voice.approved_line(p.manifest, d["item"], d["language"])
    if state == "PREDICTED":
        view["practice_until"] = practice_until(d).isoformat()
    if state in ("TEST", "DIALOGUE", "PRACTICE", "REPEAT"):
        view.update(
            turn_id=d["turn"],
            prompt=p.manifest["bank"]["items"][d["item"]][d["language"]],
            deadline_at=d["deadline"],
        )
        if a.state == "TEST":
            ordered = delivered_items(p.manifest["bank"], d["language"])
            if d["item"] in ordered:
                view["test"] = dict(position=ordered.index(d["item"]) + 1, total=len(ordered))
            choices = p.manifest["bank"]["items"][d["item"]].get("choices")
            if choices:
                view["choices"] = choices
    if (
        "feedback" in d
        and state in ("FEEDBACK", "FOLLOWUP", "REPEAT", "MISSING", "DONE")
        or state == "REVIEW"
        and len(d["works"]) == 2
    ):
        view.update(
            **ai.tutor(p.manifest, d["feedback"], d["focus"], d["language"]),
            due=d["due"],
            window_until=repeat_until(d).isoformat(),
            opened=bool(d.get("opened")) or p.state == "CLOSED",
        )
    return view


def days_between(start, end):
    if not start or not end:
        return None
    return (datetime.fromisoformat(end) - datetime.fromisoformat(start)).days


def dataset(p, people):
    rows = []
    for a in people:
        d = a.data
        w = d["works"][0] if d["works"] else {}
        ratings = w.get("ratings", [])
        if a.state == "WITHDRAWN":
            # The assignment stays, or the groups would look balanced when they are not. What the
            # person did is not used: that is what the consent promises.
            rows.append(
                {
                    **dict.fromkeys(EXPORT_COLUMNS),
                    "code": digest([p.fingerprint, a.id])[:24],
                    "arm": d["arm"],
                    "language": d["language"],
                    "level": d["level"],
                    "status": a.state,
                    "missing": "WITHDRAWN",
                    "feedback": d.get("feedback"),
                }
            )
            continue
        rows.append(
            dict(
                code=digest([p.fingerprint, a.id])[:24],
                arm=d["arm"],
                language=d["language"],
                level=d["level"],
                status=a.state,
                prediction=d.get("prediction", {}).get("decision"),
                missing=d.get("prediction", {}).get("missing"),
                practice_missing=d.get("absence")
                if d.get("absence") in ("TIMEOUT_PRACTICE", "PRACTICE_NOT_STARTED")
                else None,
                followup_missing=d.get("absence")
                if d.get("absence") in ("WINDOW_CLOSED", "TIMEOUT_REPEAT")
                else None,
                K=d.get("prediction", {}).get("K"),
                correct=d.get("prediction", {}).get("correct"),
                valid=d.get("prediction", {}).get("valid"),
                session=a.session_id is not None,
                D=d.get("prediction", {}).get("D"),
                practical=w.get("total"),
                dialogue_seconds=d.get("dialogue_seconds"),
                clarifications=sum(d["dialogue"]["clarifications"].values())
                if "dialogue" in d
                else None,
                voice=bool(d.get("voice_trial")),
                input_deviations=sum(x["type"] == "INPUT_FORMAT" for x in d.get("deviations", [])),
                question_deviations=sum(
                    x["type"] == "QUESTION_FORMAT" for x in d.get("deviations", [])
                ),
                disagreements=sum(
                    not t.get("proposal", {}).get("agreed", True) for t in d.get("answers", [])
                ),
                outcome=w.get("outcome"),
                first=ratings[0]["decision"] if len(ratings) >= 1 else None,
                second=ratings[1]["decision"] if len(ratings) >= 2 else None,
                feedback=d.get("feedback"),
                used=bool(d.get("opened")),
                repeat_opened=bool(d.get("repeat_started")),
                repeat_day=days_between(d.get("released"), d["works"][1].get("at"))
                if len(d["works"]) > 1
                else None,
                repeat=d["works"][1].get("total") if len(d["works"]) > 1 else None,
            )
        )
    rows.sort(key=lambda r: r["code"])
    try:
        stats = report(rows)
    except ValueError:
        raise HTTPException(409, "DUPLICATE") from None
    lines = ai.explain(stats)
    return dict(
        explanation=lines if ai.verify_explanation(lines, stats) else [],
        rows=rows,
        stats=stats,
        protocol=p.fingerprint,
        hash=digest(rows),
        report_hash=digest([p.fingerprint, rows, stats]),
        algorithm="sql-pilot-v2",
        settings={k: v for k, v in p.manifest.items() if k not in {"bank", "exercises"}},
        dictionary={
            "arm": "A test / B fixed / C adaptive",
            "K": "100 × correct / valid; empty when no valid item or the test was not finished",
            "correct": "correct answers to valid knowledge items",
            "valid": "valid knowledge items of the approved set",
            "session": "the attempt is linked to a completed exam session",
            "D": "E+A+T",
            "first": "blind 1",
            "second": "blind 2",
            "outcome": "after adjudication",
            "repeat": "day 30 score",
            "used": "material opened",
            "feedback": "assigned recommendation: GENERAL or TARGET",
            "repeat_opened": "the day 30 work was opened",
            "repeat_day": "whole days from the recommendation to the submitted day 30 work",
            "missing": "prediction gap or planned omission; WITHDRAWN: no data of the person",
            "level": "entry level: see allocation.level_source in settings",
            "practice_missing": "initial practice gap",
            "followup_missing": "day 30 gap",
            "clarifications": "clarifying questions asked in the dialogue",
            "voice": "spoken answers were enabled for the participant",
            "input_deviations": "text answers in a voice trial (protocol deviation)",
            "question_deviations": "questions without the approved recording (protocol deviation)",
            "disagreements": "answers where browser and server labels differed (main branch)",
        },
    )


async def people(db, p):
    return list(
        await db.scalars(
            select(Participation).where(Participation.protocol == p.id).order_by(Participation.id)
        )
    )


async def eligible(db, pr, uid):
    # A person is assigned to a group once. A withdrawal or a timeout in another protocol is
    # still a prior exposure to the items, so a new protocol never assigns a group again.
    previous = await db.scalar(
        select(Participation.id)
        .join(Protocol, Participation.protocol == Protocol.id)
        .where(Protocol.org == pr.org, Participation.student == uid, Protocol.id != pr.id)
        .limit(1)
    )
    return previous is None


async def diagnostics(db, org):
    reasons = {v: k for k, v in NOTICES.items()}
    events = await db.scalars(
        select(AuditLog)
        .where(
            AuditLog.organization_id == org,
            AuditLog.action.in_(list(reasons)),
            AuditLog.object_type == "study_attempt",
        )
        .order_by(AuditLog.created_at.desc())
        .limit(100)
    )
    return [dict(reason=reasons[e.action], target=e.object_id, at=e.created_at) for e in events]


@router.get("")
async def home(db: DB, p: Auth, response: Response):
    cache(response)
    who = role(p)
    uid = p.user.id
    base = dict(role=who, server_time=utc_now(), protocols=[], tasks=[])
    local = local_processing(await organization_profile(db, p.organization_id))
    paused = pilot_paused(
        await db.scalar(select(Organization.controls).where(Organization.id == p.organization_id))
    )
    if who in (OPERATOR, ADMIN):
        base["diagnostics"] = await diagnostics(db, p.organization_id)
        if "proctoring.review" in p.permissions:
            base["camera_help"] = await camera_help_list(db, p)
        if who == OPERATOR:
            return base
        base["originals"] = []
        base["agent_counts"] = await assistant_views.counts(db, p.organization_id)
    protocols = list(
        await db.scalars(
            select(Protocol)
            .where(Protocol.org == p.organization_id)
            .order_by(Protocol.revision.desc())
        )
    )
    if who in (AUTHOR, ADMIN):
        base["template"] = template()
        base["consent_template"] = design.consent_template()
        base["algorithm"] = ALGORITHM
        base["protocols"] = [
            dict(protocol_view(pr, uid), check=await assistant_views.checks(db, pr))
            for pr in protocols
        ]
        if who == AUTHOR:
            base["shadow"] = []
    for pr in protocols:
        if pr.state not in (*OPEN, "CLOSED"):
            continue
        bank = pr.manifest["bank"]
        if who == STUDENT:
            a = await db.scalar(
                select(Participation).where(
                    Participation.student == uid, Participation.protocol == pr.id
                )
            )
            if a:
                base["tasks"].append(student_view(a, pr))
            elif pr.state in OPEN and await eligible(db, pr, uid):
                base["protocols"].append(
                    dict(
                        id=pr.id,
                        version=pr.version,
                        revision=pr.revision,
                        minutes=pr.manifest["minutes"],
                        mode=pr.manifest["mode"],
                        voice_trial=pr.manifest.get("voice_trial", False),
                        session_required=local,
                        consent=pr.manifest.get("consent"),
                        # The server takes the level from the entry exam and asks nobody.
                        level_required=not pr.manifest.get("baseline"),
                        full=await sample_full(db, pr),
                        paused=local and paused,
                    )
                )
            continue
        if who == AUTHOR and pr.owner != uid:
            continue
        participants = await people(db, pr)
        if who == AUTHOR:
            base["shadow"].extend(await assistant_views.comparisons(db, pr, participants, uid))
        for a in participants:
            d = a.data
            if who == EXPERT and assigned(a, uid):
                w = blind(a)
                base["tasks"].append(
                    dict(
                        id=w["code"],
                        version=w["expert_versions"][uid],
                        state="ARBITRATE" if len(w["ratings"]) == 2 else "RATE",
                        prompt=bank["items"][w["item"]][d["language"]],
                        solution=w["clean"],
                    )
                )
            if (
                who == AUTHOR
                and (a.state == "SCORE" or (a.state == "PREDICTED" and d.get("scorer") == uid))
                and uid != a.student
            ):
                base["tasks"].append(
                    dict(
                        id=a.id,
                        version=a.version,
                        state=a.state,
                        answers=[
                            dict(
                                stage=t["item"][0],
                                text=t["text"],
                                prompt=bank["items"][t["item"]][d["language"]],
                            )
                            for t in d["answers"]
                            if t["item"][0] != "K"
                        ],
                        rubric=bank["rubric"],
                    )
                )
            if who == ADMIN and may_inspect(pr, a, uid):
                base["originals"].extend(
                    dict(target=a.id, work=i, revision=pr.revision) for i in range(len(d["works"]))
                )
            if who == ADMIN and a.state in ("REVIEWED", "UNASSIGNED"):
                base["tasks"].append(dict(id=a.id, version=a.version, state=a.state))
    if who == EXPERT:
        base["tasks"].sort(key=lambda t: t["id"])
        base["notifications"] = dict(pending=len(base["tasks"]))
    return base


async def edit(db, pr, c, p, who, uid):
    if c.action == "save" and c.mode == "MAIN":
        ensure(who == AUTHOR)
        prior = await db.scalars(
            select(Protocol.manifest).where(
                Protocol.org == p.organization_id, Protocol.state.in_(("PILOT", "CLOSED"))
            )
        )
        ensure(any(m["mode"] == "PILOT" for m in prior), "PILOT_REQUIRED", 409)
    if c.action == "save" and not pr:
        ensure(who == AUTHOR)
        version(c, 0)
        last = await db.scalar(
            select(Protocol)
            .where(Protocol.org == p.organization_id)
            .order_by(Protocol.revision.desc())
            .limit(1)
        )
        ensure(not last or last.state in (*OPEN, "CLOSED"), "ACTIVE_DRAFT", 409)
        pr = Protocol(
            id=uuid_str(),
            org=p.organization_id,
            revision=last.revision + 1 if last else 1,
            owner=uid,
            state="DRAFT",
            version=0,
            reviews=[],
        )
        db.add(pr)
    ensure(pr, "NOT_FOUND", 404)
    version(c, pr.version)
    if c.action == "save":
        ensure(pr.owner == uid and who == AUTHOR and pr.state == "DRAFT")
        ensure(c.bank is not None, "BANK_REQUIRED", 422)
        ensure(not c.voice_trial or c.mode == "PILOT", "VOICE_TRIAL_ONLY", 409)
        issues = coverage(c.bank)
        ensure(not issues["missing_slots"] and not issues["duplicate_items"], "BANK_INVALID", 422)
        knowledge = knowledge_summary(c.bank)
        ensure(knowledge["valid"] >= MIN_KNOWLEDGE, "KNOWLEDGE_SET_REQUIRED", 422)
        ensure(c.mode == "MAIN" or not (c.baseline or c.sample), "MAIN_ONLY", 422)
        if c.baseline:
            # A new protocol is still incomplete here and must not be written by this query.
            with db.no_autoflush:
                known = await db.scalar(
                    select(Exam.id).where(
                        Exam.id == c.baseline.exam_id, Exam.organization_id == p.organization_id
                    )
                )
            ensure(known, "BASELINE_EXAM_NOT_FOUND", 422)
        try:
            sample = design.frozen_sample(c.sample.model_dump() if c.sample else None)
        except ValueError:
            raise HTTPException(422, detail={"code": "SAMPLE_INVALID"}) from None
        pr.manifest = dict(
            bank=c.bank,
            # The number and the comparability of the knowledge items the reviewers approve.
            knowledge=knowledge,
            # Groups are drawn in blocks inside a language and an entry level; the level is
            # the one the participant reports from the preliminary assessment.
            allocation=dict(
                arms=list("ABC"),
                strata=["language", "level"],
                level_source="BASELINE_EXAM" if c.baseline else "REPORTED_BY_PARTICIPANT",
                recommendation=["GENERAL", "TARGET"],
                recommendation_strata=["arm"],
            ),
            exercises=EXERCISES,
            consent=c.consent_text.model_dump() if c.consent_text else design.consent_template(),
            baseline=c.baseline.model_dump() if c.baseline else None,
            sample=sample,
            threshold=c.threshold,
            minutes=c.minutes,
            practice_cutoff=5,
            mode=c.mode,
            voice_trial=c.voice_trial,
            voice_seconds=c.voice_seconds,
            # The reviewers sign the checksums of the recordings together with the texts.
            voice_lines=voice.accepted(
                c.bank, {key: line.model_dump() for key, line in c.voice_lines.items()}
            )
            if c.voice_trial
            else {},
            graph=graph.reference(),
            practice_window_days=c.practice_window_days,
            algorithm=ALGORITHM,
            agents=ai.VERSION,
            # The model that reads the answers in the shadow; it never changes a branch or a mark.
            shadow=runtime.shadow(),
            source_hash=source_digest(c.bank),
            window_days=7,
            delay_days=30,
        )
        pr.fingerprint = digest(pr.manifest)
        pr.reviews = []
        findings = ai.inspect_bank(c.bank)
        for agent in ("A03", "A04"):
            codes = [x["code"] for x in findings if x["agent"] == agent]
            if agent == "A03":
                runtime.queue(
                    db, pr.org, uid, pr.id, agent, dict(digest=pr.fingerprint, codes=codes)
                )
            else:
                runtime.record(
                    db,
                    pr.org,
                    uid,
                    pr.id,
                    agent,
                    dict(digest=pr.fingerprint, codes=codes, dictionary=ai.DICTIONARY),
                )
    elif c.action == "publish":
        ensure(pr.owner == uid and who == AUTHOR and pr.state == "DRAFT")
        pr.state = "REVIEW"
    elif c.action in ("approve", "reject"):
        # Frozen settings of an earlier version cannot be opened; a reviewer returns them to
        # the author, who saves the protocol again with an approved knowledge set.
        outdated = pr.state == "FROZEN" and (
            pr.manifest.get("algorithm") != ALGORITHM
            or bool(voice.missing(pr.manifest) or design.unsettled(pr.manifest))
        )
        ensure(
            who in (ADMIN, AUTHOR)
            and uid != pr.owner
            and (pr.state == "REVIEW" or (c.action == "reject" and outdated))
        )
        ensure(
            c.action == "reject"
            or (len(pr.reviews) < 2 and not any(r["user"] == uid for r in pr.reviews)),
            "REVIEWED",
            409,
        )
        if c.action == "reject":
            pr.state = "DRAFT"
            pr.reviews = []
        else:
            pr.reviews = [
                *pr.reviews,
                {"user": uid, "at": utc_now().isoformat(), "digest": pr.fingerprint},
            ]
    elif c.action == "freeze":
        ensure(
            who == ADMIN
            and pr.state == "REVIEW"
            and len(pr.reviews) >= 2
            and digest(pr.manifest) == pr.fingerprint,
            "APPROVAL_REQUIRED",
            409,
        )
        pr.state = "FROZEN"
    elif c.action == "open":
        ensure(who == ADMIN and pr.state == "FROZEN")
        ensure(
            not await db.scalar(
                select(Protocol.id).where(Protocol.org == pr.org, Protocol.state.in_(OPEN))
            ),
            "PILOT_OPEN",
            409,
        )
        if pr.manifest["mode"] == "MAIN":
            closed = await db.scalars(
                select(Protocol.manifest).where(
                    Protocol.org == pr.org,
                    Protocol.state == "CLOSED",
                    Protocol.revision < pr.revision,
                )
            )
            ensure(any(m["mode"] == "PILOT" for m in closed), "PILOT_REQUIRED", 409)
        pr.state = pr.manifest["mode"]
    elif c.action == "close":
        ensure(who == ADMIN and pr.state in OPEN)
        ensure(
            all(a.state in ("WITHDRAWN", "MISSING", "DONE") for a in await people(db, pr)),
            "UNFINISHED",
            409,
        )
        pr.state = "CLOSED"
    else:
        ensure(False)
    if c.action in ("publish", "approve", "freeze", "open"):
        # Settings saved by an earlier version carry no approved knowledge set.
        ensure(pr.manifest.get("algorithm") == ALGORITHM, "RESAVE", 409)
        # Voice is approved as a whole or switched off: no half-recorded dialogue.
        ensure(not voice.missing(pr.manifest), "VOICE_LINES_REQUIRED", 409)
        ensure(not design.unsettled(pr.manifest), "DESIGN_UNSETTLED", 409)
    if c.action in ("publish", "approve", "freeze"):
        ensure(not ai.inspect_bank(pr.manifest["bank"]), "AGENT_ISSUES", 409)
        check = await assistant_views.checks(db, pr)
        ensure(check["status"] != "RESAVE", "RESAVE", 409)
        ensure(check["status"] in ("OK", "FALLBACK"), "CHECK_PENDING", 409)
    pr.version += 1
    return pr


async def sample_full(db, pr):
    """The size is fixed before recruitment: nobody stops or goes on after a look at the data."""
    sample = pr.manifest.get("sample")
    return bool(sample) and len(await people(db, pr)) >= sample["total"]


async def baseline_attempt(db, pr, p):
    """The first attempt of the entry exam: a later one would let the level be chosen."""
    session = await db.scalar(
        select(ExamSession).where(
            ExamSession.organization_id == p.organization_id,
            ExamSession.student_id == p.user.id,
            ExamSession.exam_id == pr.manifest["baseline"]["exam_id"],
            ExamSession.attempt_number == 1,
        )
    )
    ensure(session and session.status == "COMPLETED", "BASELINE_REQUIRED", 409)
    ensure(
        session.grading_status == GradingStatus.GRADED
        and session.score_earned is not None
        and session.score_possible,
        "BASELINE_PENDING",
        409,
    )
    return session


async def enroll(db, pr, c, p):
    ensure(pr and pr.state in OPEN, "NOT_FOUND", 404)
    ensure(await eligible(db, pr, p.user.id), "PILOT_PARTICIPANT")
    version(c, pr.version)
    ensure(c.consent, "CONSENT_REQUIRED", 422)
    profile = await organization_profile(db, p.organization_id)
    local = local_processing(profile)
    ensure(not local or c.session_id, "EXAM_SESSION_REQUIRED", 422)
    rows = await people(db, pr)
    for a in rows:
        if a.student == p.user.id:
            # The group is assigned once: a repeated request returns the same attempt.
            return a
    # A paused pilot recruits nobody; the attempts already started go on.
    await ensure_pilot_running(db, p.organization_id, profile)
    ensure(not await sample_full(db, pr), "SAMPLE_FULL", 409)
    level = c.level
    if pr.manifest.get("baseline"):
        entry = await baseline_attempt(db, pr, p)
        level = design.entry_level(
            entry.score_earned, entry.score_possible, pr.manifest["baseline"]["cutoff"]
        )
    if c.session_id:
        session = await owned_session(db, c.session_id, p)
        # Every group of the study works under the same profile and policy version.
        ensure(
            not local
            or (
                session.processing_profile == profile
                and session.policy_version == POLICY_VERSIONS[profile]
            ),
            "POLICY_CONFLICT",
            409,
        )
        ensure(session.status == "COMPLETED", "SESSION_PENDING", 409)
        # One exam session backs one study attempt.
        ensure(
            not await db.scalar(
                select(Participation.id).where(Participation.session_id == c.session_id).limit(1)
            ),
            "SESSION_LINKED",
            409,
        )
    ordered = delivered_items(pr.manifest["bank"], c.language)
    ensure(ordered, "KNOWLEDGE_SET_REQUIRED", 409)
    prior = sorted(
        [a.data for a in rows if a.data["language"] == c.language and a.data["level"] == level],
        key=lambda x: x["position"],
    )
    d = dict(
        language=c.language,
        level=level,
        arm=block([x["arm"] for x in prior], "ABC"),
        position=len(prior) + 1,
        consent_at=utc_now().isoformat(),
        consent=design.consent_receipt(pr.manifest, c.language),
        local_dialogue=local or pr.manifest.get("voice_trial", False),
        # Voice needs the protocol's trial and the participant's own consent.
        voice_trial=pr.manifest.get("voice_trial", False) and c.voice_consent,
        voice_consent_at=utc_now().isoformat() if c.voice_consent else None,
        practice_window_days=pr.manifest.get("practice_window_days", 7),
        answers=[],
        works=[],
    )
    stamp(d, pr.manifest["minutes"])
    turn(d, ordered[0])
    a = Participation(
        id=uuid_str(),
        protocol=pr.id,
        student=p.user.id,
        session_id=c.session_id,
        version=1,
        state="TEST",
        data=d,
    )
    db.add(a)
    return a


def answer(a, d, c, pr, rid):
    ensure(a.state in ("TEST", "DIALOGUE") and c.turn_id == d["turn"], "STEP_CHANGED", 409)
    text = c.text.strip()
    ensure(text, "EMPTY", 422)
    item = d["item"]
    testing = a.state == "TEST"
    choices = pr.manifest["bank"]["items"][item].get("choices") if testing else None
    # A closed question takes one of its options: a typo is not a knowledge error.
    ensure(not choices or any(matches_key(text, x) for x in choices), "CHOICE_REQUIRED", 422)
    spoken = not testing and bool(d.get("voice_trial"))
    ensure(
        spoken or (c.answer_method == "TEXT" and c.question_voice is None),
        "VOICE_TRIAL_ONLY",
        409,
    )
    proposal = None
    agreed = True
    if not testing and d.get("local_dialogue"):
        proposal = c.branch
        ensure(proposal is not None, "LOCAL_BRANCH_REQUIRED", 422)
        # The protocol froze one graph; a protocol saved before the graph existed uses this one.
        ensure(
            pr.manifest.get("graph", graph.reference()) == graph.reference(), "GRAPH_CHANGED", 409
        )
        ensure(proposal.version == graph.VERSION, "GRAPH_VERSION_MISMATCH", 409)
        permitted = graph.step(graph.node(item)["kind"], proposal.label)
        ensure(proposal.step == permitted, "INVALID_TRANSITION", 409)
        # The same signals on the confirmed text. A disagreement is an uncertainty:
        # the participant takes the main branch.
        agreed = graph.classify(text) == proposal.label
        signal = local_signal(proposal.label if agreed else graph.DEFAULT, text)
    else:
        signal = None if testing else ai.classify(text, item)
    result = signal["label"] if signal else None
    now = utc_now().isoformat()
    d["answers"].append(
        dict(
            item=item,
            text=text,
            receipt=rid,
            turn_id=d["turn"],
            label=result,
            at=now,
            classifier=graph.VERSION if proposal else ai.VERSION,
            method=c.answer_method,
            fallback=result == "UNCERTAIN",
        )
    )
    if proposal:
        d["answers"][-1]["proposal"] = dict(label=proposal.label, step=proposal.step, agreed=agreed)
    if spoken:
        # None: a client from before this field was open during the update.
        d["answers"][-1]["question_voice"] = c.question_voice
    if c.question_voice in voice.QUESTION_DEVIATIONS:
        d.setdefault("deviations", []).append(
            dict(type="QUESTION_FORMAT", item=item, method=c.question_voice, at=now)
        )
    if spoken and c.answer_method != "VOICE_CONFIRMED":
        # A text answer in a voice trial changes the input format: a protocol deviation.
        d.setdefault("deviations", []).append(
            dict(type="INPUT_FORMAT", item=item, method=c.answer_method, at=now)
        )
    if testing:
        bank = pr.manifest["bank"]
        ordered = delivered_items(bank, d["language"])
        index = ordered.index(item) + 1 if item in ordered else len(ordered)
        if index < len(ordered):
            turn(d, ordered[index])
            return
        # K = 100 × correct / valid over the approved set; every item counts once.
        d["correct"], d["valid"] = knowledge_score(bank, d["language"], d["answers"])
        d["test_at"] = utc_now().isoformat()
        if d["arm"] == "A":
            d["prediction"] = predict("A", d["correct"], d["valid"], None, pr.manifest["threshold"])
            d["locked"] = utc_now().isoformat()
            a.state = "PREDICTED"
            return
        nxt = "E01"
        stamp(d, pr.manifest["minutes"])
    else:
        try:
            step = ai.transition(d["arm"], item, signal, pr.manifest["bank"], d["language"])
        except ValueError:
            raise HTTPException(409, detail={"code": "NO_APPROVED_ITEM"}) from None
        step["remaining_time"] = max(
            0, int((datetime.fromisoformat(d["deadline"]) - utc_now()).total_seconds())
        )
        if proposal:
            step["graph_version"] = graph.VERSION
            if not agreed:
                step["reason_code"] = "DISAGREEMENT"
        d["answers"][-1].update(analysis=signal, route=step)
        # Mandatory E, A, T actions and clarifications: counters of the study dialogue only.
        d["dialogue"] = graph.progress(d["answers"])
        nxt = step["next_item_id"]
    if nxt:
        turn(d, nxt)
        a.state = "DIALOGUE"
    else:
        a.state = "SCORE"
        d["dialogue_seconds"] = (utc_now() - datetime.fromisoformat(d["test_at"])).total_seconds()


def score(a, d, c, pr, uid):
    ensure(uid == pr.owner and uid != a.student and d["arm"] != "A")
    ensure(
        (a.state == "SCORE" and c.action == "score")
        or (a.state == "PREDICTED" and c.action == "correction"),
        "LOCKED",
        409,
    )
    ensure(c.scores and c.fragments, "SCORES_REQUIRED", 422)
    for stage, value, fragment in zip("EAT", c.scores, c.fragments, strict=True):
        if value is not None:
            ensure(
                fragment.strip()
                and any(t["item"][0] == stage and fragment in t["text"] for t in d["answers"]),
                "INVALID_FRAGMENT",
                422,
            )
    entry = dict(values=c.scores, fragments=c.fragments, by=uid, at=utc_now().isoformat())
    d.setdefault("scores", []).append(entry)
    if c.action == "score":
        d["scorer"] = uid
        d["prediction"] = predict(
            d["arm"], d.get("correct", 0), d.get("valid", 0), c.scores, pr.manifest["threshold"]
        )
        d["locked"] = entry["at"]
        a.state = "PREDICTED"


async def assign(db, pr, a, d):
    w = d["works"][-1]
    exclude = {pr.owner, a.student, d.get("scorer"), *w["experts"]}
    exclude.update(
        await db.scalars(
            select(AuditLog.actor_id).where(
                AuditLog.organization_id == pr.org,
                AuditLog.action == "study.original",
                AuditLog.object_id == a.id,
            )
        )
    )
    users = await db.scalars(
        select(User).where(
            User.organization_id == pr.org,
            User.status == UserStatus.ACTIVE,
            User.roles.any(Role.code == EXPERT),
        )
    )
    pool = [u.id for u in users if u.id not in exclude and len(u.roles) == 1]
    need = 3 if len(w["ratings"]) == 2 else 2
    if len(pool) + len(w["experts"]) < need:
        a.state = "UNASSIGNED"
        return
    for uid in secrets.SystemRandom().sample(pool, need - len(w["experts"])):
        w["experts"].append(uid)
        w["expert_versions"][uid] = 1
    a.state = "REVIEW"


async def practice(db, pr, a, d, c, rid):
    if c.action == "start":
        ensure(a.state in ("PREDICTED", "FOLLOWUP") and "locked" in d, "NOT_PREDICTED", 409)
        repeat = a.state == "FOLLOWUP"
        ensure(utc_now() < (repeat_until(d) if repeat else practice_until(d)), "EXPIRED", 409)
        a.state = "REPEAT" if repeat else "PRACTICE"
        turn(d, "F01" if repeat else "P01")
        stamp(d, pr.manifest["minutes"])
        # When the work was opened: the practice, and the new work on day 30.
        d["repeat_started" if repeat else "practice_started"] = utc_now().isoformat()
        if repeat:
            d["deadline"] = min(d["deadline"], repeat_until(d).isoformat())
        return
    ensure(a.state in ("PRACTICE", "REPEAT") and c.turn_id == d["turn"], "STEP_CHANGED", 409)
    cleaned = clean_sql(c.text)
    ensure(cleaned, "SQL_ONLY", 422)
    d["works"].append(
        dict(
            item=d["item"],
            raw=c.text,
            clean=cleaned,
            code=uuid_str(),
            receipt=rid,
            at=utc_now().isoformat(),
            ratings=[],
            experts=[],
            expert_versions={},
        )
    )
    await assign(db, pr, a, d)


async def rate(db, pr, a, d, c, uid):
    w = d["works"][-1]
    ensure(assigned(a, uid), "NOT_FOUND", 404)
    version(c, w["expert_versions"][uid])
    ensure(c.scores and None not in c.scores and c.text.strip(), "RATING_REQUIRED", 422)
    total = sum(c.scores)
    w["ratings"].append(
        dict(
            by=uid,
            scores=c.scores,
            total=total,
            decision=total >= pr.manifest["practice_cutoff"],
            reason=c.text,
            at=utc_now().isoformat(),
        )
    )
    verdict = judge([r["decision"] for r in w["ratings"]])
    if verdict is not None:
        w.update(outcome=verdict, total=sum(r["total"] for r in w["ratings"]) / len(w["ratings"]))
        a.state = "REVIEWED" if len(d["works"]) == 1 else "DONE"
    elif len(w["ratings"]) == 2:
        await assign(db, pr, a, d)


async def release(db, pr, a, d):
    if a.state == "UNASSIGNED":
        await assign(db, pr, a, d)
        ensure(a.state == "REVIEW", "EXPERTS_REQUIRED", 409)
        return
    ensure(a.state == "REVIEWED", "REVIEW_REQUIRED", 409)
    previous = sorted(
        [
            x.data
            for x in await people(db, pr)
            if x.data["arm"] == d["arm"] and "feedback" in x.data
        ],
        key=lambda x: x["feedback_pos"],
    )
    mode = block([x["feedback"] for x in previous], ["GENERAL", "TARGET"])
    now = utc_now()
    totals = [sum(r["scores"][i] for r in d["works"][0]["ratings"]) for i in range(3)]
    d.update(
        feedback=mode,
        feedback_pos=len(previous) + 1,
        released=now.isoformat(),
        due=(now + timedelta(days=pr.manifest.get("delay_days", 30))).isoformat(),
        window_days=pr.manifest.get("window_days", 7),
        focus="R"
        if min(totals) == 2 * len(d["works"][0]["ratings"])
        else "EAT"[totals.index(min(totals))],
    )
    a.state = "FEEDBACK"


async def act(db, pr, a, c, who, uid, rid):
    ensure(pr.state in OPEN, "CLOSED", 409)
    d = deepcopy(a.data)
    if c.action == "rate":
        ensure(who == EXPERT)
        await rate(db, pr, a, d, c, uid)
    else:
        version(c, a.version)
        if c.action in ("score", "correction"):
            ensure(who == AUTHOR)
            score(a, d, c, pr, uid)
            if c.action == "score":
                runtime.queue(
                    db,
                    pr.org,
                    uid,
                    a.id,
                    "A09",
                    dict(digest=pr.fingerprint),
                    manifest=pr.manifest,
                )
        elif c.action == "release":
            ensure(who == ADMIN)
            await release(db, pr, a, d)
            if a.state == "FEEDBACK":
                material = ai.tutor(pr.manifest, d["feedback"], d["focus"], d["language"])
                runtime.record(
                    db,
                    pr.org,
                    uid,
                    a.id,
                    "A10",
                    dict(digest=pr.fingerprint, mode=d["feedback"]),
                    failure="SUBSTITUTION" if material["deviation"] else None,
                )
        else:
            ensure(who == STUDENT and a.student == uid, "NOT_FOUND", 404)
            if c.action == "withdraw":
                ensure(a.state not in ("WITHDRAWN", "DONE", "MISSING"))
                a.state = "WITHDRAWN"
            elif c.action == "read":
                ensure("feedback" in d and a.state != "WITHDRAWN")
                d.setdefault("opened", utc_now().isoformat())
            elif c.action in ("answer", "submit", "start"):
                if c.action != "start":
                    ensure(utc_now() < datetime.fromisoformat(d["deadline"]), "EXPIRED", 409)
                if c.action == "answer":
                    answer(a, d, c, pr, rid)
                    last = d["answers"][-1]
                    if "analysis" in last:
                        record = dict(digest=pr.fingerprint, turn=len(d["answers"]) - 1)
                        runtime.record(
                            db, pr.org, uid, a.id, "A07", dict(**record, **last["analysis"])
                        )
                        runtime.queue(db, pr.org, uid, a.id, "A07", record, manifest=pr.manifest)
                        runtime.record(
                            db, pr.org, uid, a.id, "A08", dict(**record, **last["route"])
                        )
                else:
                    await practice(db, pr, a, d, c, rid)
            else:
                ensure(False)
    a.version += 1
    a.data = d


async def execute(db, c, p, who, rid):
    uid = p.user.id
    org = p.organization_id
    if c.action == "rate":
        ensure(who == EXPERT)
        rows = await db.execute(
            select(Protocol, Participation)
            .join(Participation, Protocol.id == Participation.protocol)
            .where(Protocol.org == org, Participation.state == "REVIEW")
            .with_for_update()
        )
        for pr, a in rows:
            if blind(a)["code"] == c.target and assigned(a, uid):
                await act(db, pr, a, c, who, uid, rid)
                return dict(id=c.target, version=2, state="SIGNED")
        ensure(False, "NOT_FOUND", 404)
    if c.action in (
        "save",
        "publish",
        "approve",
        "reject",
        "freeze",
        "open",
        "close",
        "join",
        "export",
    ):
        pr = (
            await db.scalar(
                select(Protocol)
                .where(Protocol.org == org, Protocol.id == c.target)
                .with_for_update()
            )
            if c.target
            else None
        )
        ensure(not c.target or pr, "NOT_FOUND", 404)
        if c.action == "join":
            ensure(who == STUDENT)
            obj = await enroll(db, pr, c, p)
        elif c.action == "export":
            ensure(pr and who == ADMIN and pr.state == "CLOSED")
            version(c, pr.version)
            export = dataset(pr, await people(db, pr))
            runtime.record(
                db,
                pr.org,
                uid,
                pr.id,
                "A12",
                dict(report_hash=export["report_hash"]),
                failure=None if export["explanation"] else "INVALID_REPORT",
            )
            return dict(
                id=pr.id,
                version=pr.version,
                state="EXPORTED",
                dataset=export,
            )
        else:
            ensure(who in (AUTHOR, ADMIN))
            obj = await edit(db, pr, c, p, who, uid)
    else:
        row = (
            await db.execute(
                select(Protocol, Participation)
                .join(Participation, Protocol.id == Participation.protocol)
                .where(Protocol.org == org, Participation.id == c.target)
                .with_for_update()
            )
        ).first()
        ensure(
            row
            and (
                who == ADMIN
                or (who == AUTHOR and row[0].owner == uid)
                or (who == STUDENT and row[1].student == uid)
            ),
            "NOT_FOUND",
            404,
        )
        pr, obj = row
        await act(db, pr, obj, c, who, uid, rid)
    return dict(id=obj.id, version=obj.version, state=obj.state)


@router.post("/commands")
async def command(c: Command, db: DB, p: Auth, response: Response):
    cache(response)
    who = role(p)
    uid = p.user.id
    org = p.organization_id
    ensure(who != OPERATOR)
    if c.action != "save":
        ensure(
            not c.model_fields_set.intersection(
                {
                    "threshold",
                    "minutes",
                    "bank",
                    "mode",
                    "practice_window_days",
                    "voice_trial",
                    "voice_seconds",
                    "voice_lines",
                    "consent_text",
                    "baseline",
                    "sample",
                }
            ),
            "DRAFT_ONLY",
            422,
        )
    # Single-competence pilot. Order all allocations and retries by organization.
    await db.scalar(select(Organization.id).where(Organization.id == org).with_for_update())
    # Preserve keys of previously queued v1 commands that omit draft settings.
    fingerprint = digest(
        c.model_dump(
            exclude={
                "mode",
                "practice_window_days",
                "voice_trial",
                "voice_seconds",
                "voice_consent",
                "voice_lines",
                "consent_text",
                "baseline",
                "sample",
                "question_voice",
                "branch",
                "answer_method",
            }
            - c.model_fields_set
        )
    )
    prior = await db.scalar(
        select(CommandRecord).where(
            CommandRecord.org == org,
            CommandRecord.actor == uid,
            CommandRecord.token == c.idempotency_key,
        )
    )
    if prior:
        ensure(prior.fingerprint == fingerprint, "KEY_REUSED", 409)
        ensure("dataset" not in prior.receipt or who == ADMIN)
        return prior.receipt
    rid = uuid_str()
    result = await execute(db, c, p, who, rid)
    result.update(receipt_id=rid, server_time=utc_now().isoformat())
    db.add(
        CommandRecord(
            id=rid,
            org=org,
            actor=uid,
            token=c.idempotency_key,
            fingerprint=fingerprint,
            receipt=result,
        )
    )
    db.add(
        AuditLog(
            organization_id=org,
            actor_id=uid,
            action="study." + c.action,
            object_type="study_command",
            object_id=rid,
            new_values={"version": result["version"], "state": result["state"]},
        )
    )
    await db.commit()
    return result


class Technical(Strict):
    session_id: str = Field(max_length=36)
    event_id: str = Field(pattern=r"^c:[0-9a-fA-F-]{36}$")
    idempotency_key: str = Field(pattern=r"^[0-9a-fA-F-]{36}$")
    expected_version: Literal[0]
    reason: Literal["NO_BUFFER", "EMPTY", "EXTRACT", "QUEUE"]


@router.post("/technical")
async def technical(t: Technical, db: DB, p: Auth):
    ensure(role(p) == STUDENT)
    await owned_session(db, t.session_id, p, lock=True)
    token = "tech-" + t.idempotency_key
    fp = digest(t.model_dump())
    prior = await db.scalar(
        select(CommandRecord).where(
            CommandRecord.actor == p.user.id,
            CommandRecord.token == token,
            CommandRecord.org == p.organization_id,
        )
    )
    if prior:
        ensure(prior.fingerprint == fp, "KEY_REUSED", 409)
        return prior.receipt
    rid = uuid_str()
    result = dict(receipt_id=rid)
    db.add(
        CommandRecord(
            id=rid,
            org=p.organization_id,
            actor=p.user.id,
            token=token,
            fingerprint=fp,
            receipt=result,
        )
    )
    db.add(
        AuditLog(
            organization_id=p.organization_id,
            actor_id=p.user.id,
            action="study.clip." + t.reason,
            object_type="exam_session",
            object_id=t.session_id,
            new_values={"event": t.event_id, "receipt": rid},
        )
    )
    await db.commit()
    return result


class StorageNotice(Strict):
    reason: Literal[
        "STORAGE_UNAVAILABLE", "CAMERA_DENIED", "CAMERA_UNAVAILABLE", "VOICE_UNAVAILABLE"
    ] = "STORAGE_UNAVAILABLE"
    idempotency_key: str = Field(pattern=r"^[0-9a-fA-F-]{36}$")
    expected_version: int = Field(ge=1)
    target: str = Field(max_length=36)


@router.post("/storage")
async def storage_problem(t: StorageNotice, db: DB, p: Auth):
    """Notify operations without touching risk, version, allocation or answers."""
    ensure(role(p) == STUDENT)
    a = await db.scalar(
        select(Participation)
        .join(Protocol, Protocol.id == Participation.protocol)
        .where(
            Protocol.org == p.organization_id,
            Participation.student == p.user.id,
            Participation.id == t.target,
        )
        .with_for_update()
    )
    ensure(a, "NOT_FOUND", 404)
    version(t, a.version)
    # Dedupe per attempt/turn, including React remounts.
    key = (
        f"quota-{a.id}-{a.version}"
        if t.reason == "STORAGE_UNAVAILABLE"
        else digest([a.id, a.version, t.reason])
    )
    prior = await db.scalar(
        select(CommandRecord).where(
            CommandRecord.org == p.organization_id,
            CommandRecord.actor == p.user.id,
            CommandRecord.token == key,
        )
    )
    if prior:
        return prior.receipt
    rid = uuid_str()
    result = dict(receipt_id=rid)
    db.add(
        CommandRecord(
            id=rid,
            org=p.organization_id,
            actor=p.user.id,
            token=key,
            fingerprint=digest(key),
            receipt=result,
        )
    )
    db.add(
        AuditLog(
            organization_id=p.organization_id,
            actor_id=p.user.id,
            action=NOTICES[t.reason],
            object_type="study_attempt",
            object_id=a.id,
            new_values={"version": a.version},
        )
    )
    if t.reason.startswith("CAMERA"):
        runtime.record(
            db,
            p.organization_id,
            p.user.id,
            a.id,
            "A05",
            {"reason": t.reason},
            status="MANUAL_REVIEW",
        )
    await db.commit()
    return result


def may_inspect(pr, a, uid):
    return uid not in {pr.owner, a.student, a.data.get("scorer")} and all(
        uid not in w["experts"] for w in a.data["works"]
    )


class OriginalRequest(Strict):
    target: str = Field(min_length=1, max_length=36)
    work: int = Field(ge=0, le=1)
    reason: Literal["VERIFY_REDACTION", "APPEAL"]


@router.post("/original")
async def original(t: OriginalRequest, db: DB, p: Auth, response: Response):
    """Read only under explicit authorization. Never persist the response in a receipt."""
    cache(response)
    ensure(role(p) == ADMIN)
    row = (
        await db.execute(
            select(Protocol, Participation)
            .join(Participation, Participation.protocol == Protocol.id)
            .where(Protocol.org == p.organization_id, Participation.id == t.target)
            .with_for_update()
        )
    ).first()
    ensure(row, "NOT_FOUND", 404)
    pr, a = row
    ensure(may_inspect(pr, a, p.user.id))
    ensure(t.work < len(a.data["works"]), "NOT_FOUND", 404)
    raw = a.data["works"][t.work]["raw"]
    db.add(
        AuditLog(
            organization_id=p.organization_id,
            actor_id=p.user.id,
            action="study.original",
            object_type="study_attempt",
            object_id=a.id,
            new_values={"reason": t.reason, "work": t.work},
        )
    )
    await db.commit()
    return {"text": raw}


class DraftTarget(Strict):
    target: str = Field(min_length=1, max_length=36)
    expected_version: int = Field(ge=1)


class SourceRequest(DraftTarget):
    topic: str = Field(min_length=2, max_length=80)
    language: Literal["ru", "kk"]


class DraftRequest(DraftTarget):
    reference: str = Field(min_length=1, max_length=36)
    confirmed: Literal[True]
    slot: Literal["K01", "E01", "A01", "A02", "T01", "T02"]


async def author_draft(db, p, request):
    ensure(role(p) == AUTHOR)
    pr = await db.scalar(
        select(Protocol)
        .where(
            Protocol.id == request.target,
            Protocol.org == p.organization_id,
            Protocol.owner == p.user.id,
            Protocol.state == "DRAFT",
        )
        .execution_options(populate_existing=True)
        .with_for_update()
    )
    ensure(pr, "NOT_FOUND", 404)
    version(request, pr.version)
    return pr


@router.post("/agents/source")
async def find_source(t: SourceRequest, db: DB, p: Auth, response: Response):
    cache(response)
    pr = await author_draft(db, p, t)
    bank = pr.manifest["bank"]
    result = ai.lookup(bank, t.language, t.topic)
    reference = runtime.record(
        db,
        pr.org,
        pr.owner,
        pr.id,
        "A01",
        dict(
            digest=pr.fingerprint,
            version=pr.version,
            language=t.language,
            source_id=result.get("source_id"),
            excerpt_hash=digest(result.get("excerpt")),
            page=result.get("page"),
        ),
        status=result["status"],
    )
    await db.commit()
    return dict(**result, reference=reference)


@router.post("/agents/draft")
async def propose(t: DraftRequest, db: DB, p: Auth, response: Response):
    cache(response)
    pr = await author_draft(db, p, t)
    ref = await db.get(AgentRun, t.reference)
    ensure(
        ref
        and ref.agent_id == "A01"
        and ref.status == "FOUND"
        and ref.scope_id == pr.id
        and ref.org == pr.org
        and ref.actor == pr.owner
        and ref.result["digest"] == pr.fingerprint
        and ref.result["version"] == pr.version,
        "NO_SOURCE",
        409,
    )
    bank = pr.manifest["bank"]
    lang = ref.result["language"]
    import json

    ensure(not ai.unsafe(json.dumps(bank, ensure_ascii=False)), "UNTRUSTED", 422)
    excerpt = next(
        (
            line.strip()
            for line in bank["lesson"][lang].split("\f")[ref.result["page"] - 1].splitlines()
            if digest(line.strip()) == ref.result["excerpt_hash"]
        ),
        None,
    )
    ensure(excerpt and "leftjoin" in ai.norm(excerpt), "NO_SOURCE", 409)
    choices = [
        str(i)
        for i in range(len(ai.DOMAINS))
        if all(
            ai.norm(ai.draft(bank, t.slot, i)[lang]) != ai.norm(v[lang])
            for v in bank["items"].values()
        )
    ]
    ensure(choices, "NO_DRAFT", 409)
    source = ref.result["source_id"]
    await db.commit()
    values, error, ms = await runtime.choose(
        "Выбери наиболее подходящий номер нового примера по материалу.",
        dict(
            fragment=excerpt[:360],
            slot=t.slot,
            examples={i: ai.DOMAINS[int(i)][:2] for i in choices},
        ),
        choices,
        1,
        timeout=11,
    )
    pr = await author_draft(db, p, t)
    index = int(values[0] if values else choices[0])
    draft = ai.draft(bank, t.slot, index)
    draft.update(
        source_id=source, section=ai.lookup(bank, lang, excerpt)["section"], page=ref.result["page"]
    )
    runtime.record(
        db,
        pr.org,
        pr.owner,
        pr.id,
        "A02",
        dict(
            digest=pr.fingerprint,
            source_id=source,
            reference=t.reference,
            slot=t.slot,
            variant=index,
        ),
        failure=error,
        model=runtime.MODEL,
        ms=ms,
    )
    await db.commit()
    return dict(**draft, fallback=error)


class CameraHelp(Strict):
    reason: Literal["LOW_LIGHT", "CAMERA_UNAVAILABLE"]


@router.post("/agents/help/{session_id}")
async def camera_help(session_id: str, t: CameraHelp, db: DB, p: Auth, response: Response):
    cache(response)
    ensure(role(p) == STUDENT)
    s = await owned_session(db, session_id, p, lock=True)
    ensure(s.status in ("CREATED", "SYSTEM_CHECK", "IDENTITY_CHECK"), "STEP_CHANGED", 409)
    previous = await db.scalar(
        select(AgentRun).where(
            AgentRun.scope_id == s.id,
            AgentRun.org == p.organization_id,
            AgentRun.agent_id == "A05",
            AgentRun.actor == p.user.id,
        )
    )
    if not previous:
        runtime.record(
            db,
            p.organization_id,
            p.user.id,
            s.id,
            "A05",
            {"reason": t.reason},
            status="MANUAL_REVIEW",
        )
        await db.commit()
    return {"status": "MANUAL_REVIEW"}


async def camera_help_list(db, p):
    from app.authz import accessible_exam_filter
    from app.models import Exam, ExamSession

    rows = await db.scalars(
        select(AgentRun)
        .join(ExamSession, ExamSession.id == AgentRun.scope_id)
        .join(Exam, Exam.id == ExamSession.exam_id)
        .where(
            AgentRun.org == p.organization_id,
            ExamSession.organization_id == p.organization_id,
            accessible_exam_filter(p),
            ExamSession.status.in_(("CREATED", "SYSTEM_CHECK", "IDENTITY_CHECK")),
            AgentRun.agent_id == "A05",
            AgentRun.status == "MANUAL_REVIEW",
        )
        .order_by(AgentRun.created_at.desc())
        .limit(100)
    )
    return [
        dict(session_id=row.scope_id, reason=row.result["reason"], at=row.created_at)
        for row in rows
    ]


@router.post("/agents/observations/{session_id}")
async def observations_report(
    session_id: str, db: DB, p: Auth, response: Response, incident_id: str | None = None
):
    cache(response)
    ensure(role(p) in (ADMIN, OPERATOR) and "proctoring.review" in p.permissions)
    s = await authorize_session(db, p, session_id)
    result = await observations.timeline(db, p.organization_id, s.id, incident_id)
    ensure(result, "NOT_FOUND", 404)
    for agent, summary in [
        ("A05", dict(identity=result["identity"])),
        ("A06", dict(events=len(result["events"]))),
        ("A11", dict(missing=len(result["missing"]), questions=result["questions"])),
    ]:
        runtime.record(db, p.organization_id, p.user.id, s.id, agent, summary)
    await db.commit()
    return result


@router.get("/agents/monitor")
async def agent_monitor(db: DB, p: Auth, response: Response):
    ensure(role(p) == ADMIN)
    cache(response)
    return await monitor.snapshot(db, p.organization_id)
