"""Organization-scoped controls. Deployment secrets stay outside the API."""

from typing import Annotated, Literal

from fastapi import APIRouter, Depends, Request, Response
from pydantic import BaseModel, ConfigDict, Field, field_validator
from sqlalchemy.ext.asyncio import AsyncSession

from app.audit import add_audit_log
from app.config import get_settings
from app.db import get_db
from app.dependencies import Principal, require_permission
from app.errors import api_error
from app.event_catalog import CLIENT_EVENT_TYPES
from app.models import Organization
from app.processing_policy import (
    LOCAL_ONLY,
    PROFILES,
    deployment_conflicts,
    effective_profile,
    ensure_pause_allowed,
    ensure_profile_allowed,
    stored_pause,
)

router = APIRouter(tags=["organization-settings"])
DB = Annotated[AsyncSession, Depends(get_db)]
Admin = Annotated[Principal, Depends(require_permission("policies.manage"))]


class Strict(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid")


class ExamDefaults(Strict):
    duration: int = Field(60, ge=1, le=1440)
    maxAttempts: int = Field(1, ge=1, le=100)
    randomizeQuestions: bool = False
    randomizeOptions: bool = False
    requiresCamera: bool = True
    requiresMicrophone: bool = True
    requiresScreenShare: bool = True
    requiresIdentityCheck: bool = True
    resultsVisibility: Literal["HIDDEN", "IMMEDIATE", "AFTER_GRADING"] = "AFTER_GRADING"
    allowedMaterials: str = Field("", max_length=10000)


class Oral(Strict):
    total: int = Field(3, ge=1, le=3)
    seconds: int = Field(30, ge=5, le=30)
    autoplay: bool = True
    speed: int = Field(100, ge=75, le=125)
    handsFree: bool = True


class CameraFeedback(Strict):
    identity_mismatch: bool = True
    multiple_faces: bool = True
    phone: bool = True
    book: bool = True
    no_face: bool = True
    dark: bool = True
    look_away: bool = True


class AlertDelay(Strict):
    multiple_faces: int = Field(0, ge=0, le=10000)
    phone: int = Field(0, ge=0, le=10000)
    book: int = Field(0, ge=0, le=10000)
    no_face: int = Field(1000, ge=0, le=10000)
    dark: int = Field(1500, ge=0, le=10000)


class Monitoring(Strict):
    events: dict[str, bool] = Field(
        default_factory=lambda: dict.fromkeys(sorted(CLIENT_EVENT_TYPES), True)
    )
    alerts: CameraFeedback = Field(default_factory=CameraFeedback)
    delay: AlertDelay = Field(default_factory=AlertDelay)
    clearMs: int = Field(1500, ge=100, le=10000)
    objectConfidence: int = Field(60, ge=10, le=100)
    minQuality: int = Field(15, ge=1, le=90)

    @field_validator("events")
    @classmethod
    def validate_events(cls, values):
        if not values.keys() <= CLIENT_EVENT_TYPES:
            raise ValueError("Unknown monitoring event")
        return {**dict.fromkeys(sorted(CLIENT_EVENT_TYPES), True), **values}


class Processing(Strict):
    """Where proctoring signals are processed. LOCAL_ONLY: on the student's device only;
    HYBRID_IDENTITY: identity is checked by the server before admission, then as LOCAL_ONLY."""

    profile: Literal["SERVER_ASSISTED", "LOCAL_ONLY", "HYBRID_IDENTITY"] = Field(
        default_factory=lambda: get_settings().processing_profile
    )
    # Pilot pause after a critical failure: no new attempts of a local profile, the profile stays.
    paused: bool = False


class Controls(Strict):
    processing: Processing = Field(default_factory=Processing)
    monitoring: Monitoring = Field(default_factory=Monitoring)
    exam: ExamDefaults = Field(default_factory=ExamDefaults)
    oral: Oral = Field(default_factory=Oral)
    followUp: bool = True
    generation: bool = True
    limit: int = Field(
        default_factory=lambda: get_settings().ai_questions_max_per_job, ge=1, le=200
    )


class Update(Strict):
    revision: int = Field(ge=0)
    values: Controls


def unpack(org):
    """Stored controls with the effective profile: the origin's profile is never relaxed, and an
    unknown stored profile is shown as LOCAL_ONLY (media stays closed until it is corrected)."""
    stored = dict(org.controls or {})
    profile = effective_profile(stored)
    stored["processing"] = {
        "profile": profile if profile in PROFILES else LOCAL_ONLY,
        "paused": stored_pause(stored),
    }
    return Controls.model_validate(stored)


async def read_controls(db, org_id):
    if not get_settings().controls_active:
        return Controls()
    return unpack(await db.get(Organization, org_id))


def verify(p):
    roles = {r.code for r in p.user.roles}
    if "ADMINISTRATOR" not in roles or roles & {"STUDENT", "TEACHER", "PROCTOR", "EXAM_COMMITTEE"}:
        raise api_error(403, "FORBIDDEN", "Administrator required")


def output(org, response):
    response.headers["Cache-Control"] = "private, no-store"
    settings = get_settings()
    return dict(
        revision=org.controls_revision,
        values=unpack(org),
        defaults=Controls(),
        ceiling=settings.ai_questions_max_per_job,
        # What the administrator may choose here: the origin's own profile is a floor, and
        # Local profiles are unavailable while recording or Live View is enabled on the server.
        processing=dict(
            deployment=settings.processing_profile,
            conflicts=deployment_conflicts(settings),
            # The origin itself is paused (PILOT_PAUSED): it cannot be lifted here.
            paused=settings.pilot_paused,
        ),
    )


@router.get("/organization-settings")
async def get_controls(db: DB, p: Admin, response: Response):
    verify(p)
    return output(await db.get(Organization, p.organization_id), response)


@router.put("/organization-settings")
async def update(body: Update, db: DB, p: Admin, request: Request, response: Response):
    verify(p)
    if body.values.limit > get_settings().ai_questions_max_per_job:
        raise api_error(422, "GENERATION_TOO_LARGE", "Server limit exceeded")
    ensure_profile_allowed(body.values.processing.profile)
    org = await db.get(
        Organization, p.organization_id, with_for_update=True, populate_existing=True
    )
    if org.controls_revision != body.revision:
        raise api_error(409, "SETTINGS_CHANGED", "Reload settings")
    previous = unpack(org).model_dump()
    ensure_pause_allowed(
        previous["processing"]["profile"],
        previous["processing"]["paused"],
        body.values.processing.profile,
        body.values.processing.paused,
    )
    org.controls = body.values.model_dump()
    org.controls_revision += 1
    org.follow_up = body.values.followUp
    add_audit_log(
        db,
        request=request,
        action="organization.settings.updated",
        object_type="organization",
        object_id=org.id,
        organization_id=org.id,
        actor_id=p.user.id,
        old_values=previous,
        new_values=org.controls,
    )
    result = output(org, response)
    await db.commit()
    return result


@router.get("/exam-defaults")
async def exam_defaults(
    db: DB, response: Response, p: Annotated[Principal, Depends(require_permission("exams.manage"))]
):
    response.headers["Cache-Control"] = "private, no-store"
    return (await read_controls(db, p.organization_id)).exam
