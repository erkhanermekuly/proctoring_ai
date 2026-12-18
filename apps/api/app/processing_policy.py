"""Media policy for the dedicated pilot deployment and persisted attempts."""

from app.config import get_settings
from app.errors import api_error
from app.models import ExamSession


def require_server_media(session: ExamSession | None = None) -> None:
    if get_settings().processing_profile == "LOCAL_ONLY" or (
        session is not None and session.processing_profile not in (None, "SERVER_ASSISTED")
    ):
        raise api_error(403, "MEDIA_DISABLED", "Media is disabled by the processing policy")
