"""Processing policy: which proctoring signals may leave the student's device.

``SERVER_ASSISTED`` is the original behaviour: snapshots, clips, recording, Live View and server
recognition are available. ``LOCAL_ONLY`` keeps camera, microphone, screen and biometrics on the
device; the server receives the closed event journal and the learning answers only.

The profile is resolved in this order:

1. the deployment (``PROCESSING_PROFILE``) is a floor: a ``LOCAL_ONLY`` origin never relaxes it;
2. otherwise the organization chooses it in ``/organization-settings`` (``processing.profile``);
3. an attempt freezes the profile at creation, so later changes never touch a started attempt.

Anything that is not exactly ``SERVER_ASSISTED`` (including an unknown stored value) closes media.

A pilot can be paused after a critical failure (``PILOT_PAUSED`` on the origin or
``processing.paused`` of the organization): no new ``LOCAL_ONLY`` attempt starts, running
attempts keep their answers and their frozen profile, and the profile cannot be relaxed to
``SERVER_ASSISTED`` while the pause lasts. A pause never moves a participant to recording.
"""

from typing import Any

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.config import Settings, get_settings
from app.errors import api_error
from app.models import ExamSession, Organization

SERVER_ASSISTED = "SERVER_ASSISTED"
LOCAL_ONLY = "LOCAL_ONLY"
PROFILES = (SERVER_ASSISTED, LOCAL_ONLY)
POLICY_VERSIONS = {SERVER_ASSISTED: "server-1", LOCAL_ONLY: "local-1"}
RECORDED_REVIEW = "RECORDED_REVIEW"
# Media kinds of /media/<token> that carry teaching content, not student media.
TEACHING_MEDIA_KINDS = frozenset({"question"})


def stored_profile(controls: dict[str, Any] | None) -> str | None:
    """The organization's own choice, exactly as stored (may be unknown)."""
    raw = (controls or {}).get("processing")
    value = raw.get("profile") if isinstance(raw, dict) else None
    return value if isinstance(value, str) else None


def effective_profile(controls: dict[str, Any] | None) -> str:
    deployment = get_settings().processing_profile
    if deployment != SERVER_ASSISTED:
        return deployment
    return stored_profile(controls) or deployment


async def organization_profile(db: AsyncSession, organization_id: str) -> str:
    return effective_profile(
        await db.scalar(select(Organization.controls).where(Organization.id == organization_id))
    )


def stored_pause(controls: dict[str, Any] | None) -> bool:
    raw = (controls or {}).get("processing")
    return isinstance(raw, dict) and raw.get("paused") is True


def pilot_paused(controls: dict[str, Any] | None) -> bool:
    """Whether new LOCAL_ONLY attempts are stopped, by the origin or by the organization."""
    return get_settings().pilot_paused or stored_pause(controls)


async def ensure_pilot_running(db: AsyncSession, organization_id: str, profile: str) -> None:
    """Refuse to start a LOCAL_ONLY attempt while the pilot is paused."""
    if profile == SERVER_ASSISTED:
        return
    controls = await db.scalar(
        select(Organization.controls).where(Organization.id == organization_id)
    )
    if pilot_paused(controls):
        raise api_error(409, "PILOT_PAUSED", "The pilot is paused: new attempts are not started")


def ensure_pause_allowed(
    previous_profile: str, previous_pause: bool, profile: str, paused: bool
) -> None:
    """Organization settings: a pause belongs to LOCAL_ONLY and locks the profile."""
    if paused and profile != LOCAL_ONLY:
        raise policy_conflict(["PILOT_PAUSE"])
    locked = previous_pause or get_settings().pilot_paused
    if locked and previous_profile == LOCAL_ONLY and profile != LOCAL_ONLY:
        # Lifting the pause and changing the profile are two separate, audited decisions; a
        # pause of the origin locks the profile of every organization on it.
        raise api_error(
            409, "PILOT_PAUSED", "The profile cannot be changed while the pilot is paused"
        )


def deployment_conflicts(settings: Settings | None = None) -> list[str]:
    """Deployment switches that contradict LOCAL_ONLY, by environment variable name."""
    settings = settings or get_settings()
    conflicts = []
    if settings.session_recording_enabled:
        conflicts.append("SESSION_RECORDING_ENABLED")
    if settings.live_view_enabled:
        conflicts.append("LIVE_VIEW_ENABLED")
    return conflicts


def ensure_deployment_compatible(settings: Settings | None = None) -> None:
    """Startup check: a LOCAL_ONLY origin must not boot with recording or Live View enabled."""
    settings = settings or get_settings()
    conflicts = deployment_conflicts(settings)
    if settings.processing_profile == LOCAL_ONLY and conflicts:
        raise RuntimeError(
            "PROCESSING_PROFILE=LOCAL_ONLY conflicts with " + ", ".join(conflicts) + "=true"
        )


def policy_conflict(conflicts: list[str]):
    return api_error(
        409,
        "POLICY_CONFLICT",
        "The processing profile conflicts with recording or Live View",
        conflicts=conflicts,
    )


def ensure_profile_allowed(profile: str) -> None:
    """Organization settings: reject a choice the deployment cannot honour."""
    deployment = get_settings().processing_profile
    if deployment == LOCAL_ONLY and profile != LOCAL_ONLY:
        raise policy_conflict(["PROCESSING_PROFILE"])
    if profile == LOCAL_ONLY and (conflicts := deployment_conflicts()):
        raise policy_conflict(conflicts)


def freeze_attempt_policy(profile: str, snapshot: dict[str, Any]) -> str:
    """Validates the profile against the attempt's snapshot and returns the policy version.

    Called before the attempt row exists, i.e. before the equipment check and any permission.
    """
    if profile not in PROFILES:
        raise api_error(409, "POLICY_UNKNOWN", "The processing profile is not supported")
    if profile == LOCAL_ONLY:
        conflicts = deployment_conflicts()
        if snapshot.get("mode") == RECORDED_REVIEW:
            conflicts.append("PROCTORING_MODE")
        if conflicts:
            raise policy_conflict(conflicts)
        snapshot["full_recording"] = False
    version = POLICY_VERSIONS[profile]
    snapshot.update(processing_profile=profile, processing_policy_version=version)
    return version


def attempt_profile(session: ExamSession) -> str:
    """Frozen profile of an attempt; attempts created before the policy are SERVER_ASSISTED."""
    return session.processing_profile or SERVER_ASSISTED


def media_disabled(session: ExamSession | None = None, *, profile: str | None = None) -> bool:
    """Whether student media may not be accepted or served in this context.

    ``session`` — by the frozen attempt; ``profile`` — by the organization when there is no
    attempt (account-level operations such as the face reference at first login).
    """
    if get_settings().processing_profile != SERVER_ASSISTED:
        return True
    if session is not None:
        return attempt_profile(session) != SERVER_ASSISTED
    return profile is not None and profile != SERVER_ASSISTED


def require_server_media(session: ExamSession | None = None, *, profile: str | None = None) -> None:
    if media_disabled(session, profile=profile):
        raise api_error(403, "MEDIA_DISABLED", "Media is disabled by the processing policy")
