"""Processing policy: which proctoring signals may leave the student's device.

``SERVER_ASSISTED`` is the original behaviour: snapshots, clips, recording, Live View and server
recognition are available. ``LOCAL_ONLY`` keeps camera, microphone, screen and biometrics on the
device; the server receives the closed event journal and the learning answers only.
``HYBRID_IDENTITY`` (ADR-013) is ``LOCAL_ONLY`` after admission; before it, and only in
``IDENTITY_CHECK``, the dedicated identity route may receive one limited face probe.

The profile is resolved in this order:

1. the deployment (``PROCESSING_PROFILE``) is a floor: an origin never relaxes to a profile that
   lets more leave the device (``LOCAL_ONLY`` > ``HYBRID_IDENTITY`` > ``SERVER_ASSISTED``);
2. otherwise the organization chooses it in ``/organization-settings`` (``processing.profile``);
3. an attempt freezes the profile at creation, so later changes never touch a started attempt.

Anything that is not exactly ``SERVER_ASSISTED`` (including an unknown stored value) closes media;
the only exception is the purpose ``HYBRID_IDENTITY_PROBE`` (``media_purpose_allowed``).

A pilot can be paused after a critical failure (``PILOT_PAUSED`` on the origin or
``processing.paused`` of the organization): no new attempt of a local profile starts, running
attempts keep their answers and their frozen profile, and the profile cannot be changed while
the pause lasts. A pause never moves a participant to recording.
"""

from typing import Any

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.config import Settings, get_settings
from app.errors import api_error
from app.models import ExamSession, Organization, SessionStatus

SERVER_ASSISTED = "SERVER_ASSISTED"
LOCAL_ONLY = "LOCAL_ONLY"
HYBRID_IDENTITY = "HYBRID_IDENTITY"
PROFILES = (SERVER_ASSISTED, LOCAL_ONLY, HYBRID_IDENTITY)
POLICY_VERSIONS = {SERVER_ASSISTED: "server-1", LOCAL_ONLY: "local-1", HYBRID_IDENTITY: "hybrid-1"}
# Profiles whose proctoring runs on the device: no recording, Live View or student media during
# the exam, the closed event schema, the pilot pause.
LOCAL_PROCESSING = frozenset({LOCAL_ONLY, HYBRID_IDENTITY})
# How much a profile lets leave the device: an origin never relaxes below its own profile.
STRICTNESS = {SERVER_ASSISTED: 0, HYBRID_IDENTITY: 1, LOCAL_ONLY: 2}
# Purposes of a media request (ADR-013 §3–4). Everything except the hybrid probe follows
# ``require_server_media``; an unknown purpose is refused.
HYBRID_IDENTITY_PROBE = "HYBRID_IDENTITY_PROBE"
SERVER_MEDIA_PURPOSES = frozenset(
    {"IDENTITY_SNAPSHOT", "IDENTITY_PROBE", "FACE_REFERENCE", "EVIDENCE", "RECORDING", "LIVE_VIEW"}
    | {"ANSWER_FILE", "SPEECH"}
)
RECORDED_REVIEW = "RECORDED_REVIEW"
# Media kinds of /media/<token> that carry teaching content, not student media.
TEACHING_MEDIA_KINDS = frozenset({"question"})


def stored_profile(controls: dict[str, Any] | None) -> str | None:
    """The organization's own choice, exactly as stored (may be unknown)."""
    raw = (controls or {}).get("processing")
    value = raw.get("profile") if isinstance(raw, dict) else None
    return value if isinstance(value, str) else None


def local_processing(profile: str | None) -> bool:
    """Whether proctoring of the profile runs on the device: ``LOCAL_ONLY``, ``HYBRID_IDENTITY``."""
    return profile in LOCAL_PROCESSING


def relaxes(profile: str, floor: str) -> bool:
    """Whether ``profile`` lets more leave the device than ``floor``; unknown values never relax
    anything (they close media and stop the launch on their own)."""
    if profile not in STRICTNESS or floor not in STRICTNESS:
        return False
    return STRICTNESS[profile] < STRICTNESS[floor]


def effective_profile(controls: dict[str, Any] | None) -> str:
    deployment = get_settings().processing_profile
    stored = stored_profile(controls)
    if deployment == SERVER_ASSISTED:
        return stored or deployment
    # The origin's profile is a floor: a stricter choice of the organization is kept, anything
    # else (a weaker or an unknown value) is replaced by the origin's own profile.
    if stored in STRICTNESS and STRICTNESS[stored] >= STRICTNESS[deployment]:
        return stored
    return deployment


async def organization_profile(db: AsyncSession, organization_id: str) -> str:
    return effective_profile(
        await db.scalar(select(Organization.controls).where(Organization.id == organization_id))
    )


def stored_pause(controls: dict[str, Any] | None) -> bool:
    raw = (controls or {}).get("processing")
    return isinstance(raw, dict) and raw.get("paused") is True


def pilot_paused(controls: dict[str, Any] | None) -> bool:
    """Whether new attempts of a local profile are stopped, by the origin or by the organization."""
    return get_settings().pilot_paused or stored_pause(controls)


async def ensure_pilot_running(db: AsyncSession, organization_id: str, profile: str) -> None:
    """Refuse to start an attempt of a local profile while the pilot is paused."""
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
    """Organization settings: a pause belongs to a local profile and locks the profile."""
    if paused and not local_processing(profile):
        raise policy_conflict(["PILOT_PAUSE"])
    locked = previous_pause or get_settings().pilot_paused
    if locked and local_processing(previous_profile) and profile != previous_profile:
        # Lifting the pause and changing the profile are two separate, audited decisions; a
        # pause of the origin locks the profile of every organization on it.
        raise api_error(
            409, "PILOT_PAUSED", "The profile cannot be changed while the pilot is paused"
        )


def deployment_conflicts(settings: Settings | None = None) -> list[str]:
    """Deployment switches that contradict a local profile, by environment variable name."""
    settings = settings or get_settings()
    conflicts = []
    if settings.session_recording_enabled:
        conflicts.append("SESSION_RECORDING_ENABLED")
    if settings.live_view_enabled:
        conflicts.append("LIVE_VIEW_ENABLED")
    return conflicts


def ensure_deployment_compatible(settings: Settings | None = None) -> None:
    """Startup check: an origin of a local profile must not boot with recording or Live View."""
    settings = settings or get_settings()
    conflicts = deployment_conflicts(settings)
    if local_processing(settings.processing_profile) and conflicts:
        raise RuntimeError(
            f"PROCESSING_PROFILE={settings.processing_profile} conflicts with "
            + ", ".join(conflicts)
            + "=true"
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
    if relaxes(profile, deployment):
        raise policy_conflict(["PROCESSING_PROFILE"])
    if local_processing(profile) and (conflicts := deployment_conflicts()):
        raise policy_conflict(conflicts)


def freeze_attempt_policy(profile: str, snapshot: dict[str, Any]) -> str:
    """Validates the profile against the attempt's snapshot and returns the policy version.

    Called before the attempt row exists, i.e. before the equipment check and any permission.
    """
    if profile not in PROFILES:
        raise api_error(409, "POLICY_UNKNOWN", "The processing profile is not supported")
    if relaxes(profile, get_settings().processing_profile):
        raise policy_conflict(["PROCESSING_PROFILE"])
    if local_processing(profile):
        conflicts = deployment_conflicts()
        if snapshot.get("mode") == RECORDED_REVIEW:
            conflicts.append("PROCTORING_MODE")
        if conflicts:
            raise policy_conflict(conflicts)
        snapshot["full_recording"] = False
    if profile == HYBRID_IDENTITY:
        # Admission is the server's identity decision: the exam setting cannot skip it.
        snapshot["requires_identity_check"] = True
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


def media_purpose_allowed(session: ExamSession, purpose: str) -> bool:
    """Server model of media permissions by purpose and phase of the frozen attempt (ADR-013).

    ``HYBRID_IDENTITY_PROBE`` — one face probe for the server identity decision: only for a
    ``HYBRID_IDENTITY`` attempt in ``IDENTITY_CHECK``, and never on a ``LOCAL_ONLY`` origin.
    Every other known purpose is student media of ``SERVER_ASSISTED``. Unknown purposes,
    unknown profiles and every phase after admission close media. The profile sent by a client
    is never read.
    """
    if purpose == HYBRID_IDENTITY_PROBE:
        return (
            attempt_profile(session) == HYBRID_IDENTITY
            and get_settings().processing_profile in (SERVER_ASSISTED, HYBRID_IDENTITY)
            and session.status == SessionStatus.IDENTITY_CHECK
        )
    if purpose in SERVER_MEDIA_PURPOSES:
        return not media_disabled(session)
    return False


def require_media_purpose(session: ExamSession, purpose: str) -> None:
    if not media_purpose_allowed(session, purpose):
        raise api_error(403, "MEDIA_DISABLED", "Media is disabled by the processing policy")
