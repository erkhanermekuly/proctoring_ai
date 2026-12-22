from collections.abc import AsyncIterator
from contextlib import asynccontextmanager

from fastapi import FastAPI

from app.account_api import router as account_router
from app.admin_api import router as admin_router
from app.analytics_api import router as analytics_router
from app.api import router
from app.appeals_api import router as appeals_router
from app.auth_api import router as auth_router
from app.config import get_settings
from app.db import engine
from app.device_enrollment_api import router as device_enrollment_router
from app.directory_api import router as directory_router
from app.exam_api import router as exam_router
from app.exam_retake_api import router as exam_retake_router
from app.face_api import router as face_router
from app.gradebook_api import router as gradebook_router
from app.grading_api import router as grading_router
from app.group_import_api import router as group_import_router
from app.groups_api import router as groups_router
from app.hybrid_identity_api import router as hybrid_identity_router
from app.hybrid_reference_api import router as hybrid_reference_router
from app.identity_api import router as identity_router
from app.integrations_api import router as integrations_router
from app.live_view_api import router as live_view_router
from app.lms_api import router as lms_router
from app.media_api import router as media_router
from app.media_presign_api import router as media_presign_router
from app.middleware import (
    CorrelationIdMiddleware,
    LargeBodyAuthMiddleware,
    LocalOnlyMediaMiddleware,
    UnreadBodyMiddleware,
)
from app.monitoring_api import router as monitoring_router
from app.observability import setup_observability
from app.policies_api import router as policies_router
from app.post_test import router as post_test_router
from app.processing_policy import ensure_deployment_compatible
from app.proctor_live_api import router as proctor_live_router
from app.proctoring_api import router as proctoring_router
from app.question_api import router as question_router
from app.rate_limit import install_rate_limits
from app.realtime import router as realtime_router
from app.redis_client import close_redis
from app.reports_api import router as reports_router
from app.review_api import router as review_router
from app.session_api import router as session_router
from app.session_reopen_api import router as session_reopen_router
from app.session_runtime_api import router as session_runtime_router
from app.studies.api import router as studies_router

settings = get_settings()
# An origin of a local profile with recording or Live View enabled must not serve a request.
ensure_deployment_compatible(settings)


@asynccontextmanager
async def lifespan(_: FastAPI) -> AsyncIterator[None]:
    yield
    await close_redis()
    await engine.dispose()


# Схема и документация API — только в development (как и обещает .env.example): на staging и
# других стендах с настоящими данными карта эндпоинтов не публикуется.
production = settings.app_env != "development"
app = FastAPI(
    title=settings.app_name,
    version=settings.app_version,
    # Документация — под префиксом API (nginx проксирует только /api/v1/), вне development
    # отключена вместе со схемой OpenAPI.
    docs_url=None if production else f"{settings.api_prefix}/docs",
    openapi_url=None if production else f"{settings.api_prefix}/openapi.json",
    redoc_url=None,
    lifespan=lifespan,
)
setup_observability(app)
install_rate_limits(app)
if settings.controls_active:
    from app.admin_email import router as controls_router

    app.include_router(controls_router, prefix=settings.api_prefix)
if settings.post_test_enabled:
    app.include_router(post_test_router, prefix=settings.api_prefix)
if settings.studies_active:
    app.include_router(studies_router, prefix=settings.api_prefix)
app.add_middleware(LargeBodyAuthMiddleware)
app.add_middleware(LocalOnlyMediaMiddleware)
app.add_middleware(CorrelationIdMiddleware)
app.add_middleware(UnreadBodyMiddleware)
for api_router in (
    router,
    auth_router,
    account_router,
    admin_router,
    groups_router,
    group_import_router,
    directory_router,
    question_router,
    exam_router,
    session_router,
    session_runtime_router,
    session_reopen_router,
    exam_retake_router,
    identity_router,
    device_enrollment_router,
    hybrid_identity_router,
    hybrid_reference_router,
    face_router,
    grading_router,
    proctoring_router,
    monitoring_router,
    proctor_live_router,
    appeals_router,
    policies_router,
    reports_router,
    gradebook_router,
    analytics_router,
    review_router,
    integrations_router,
    lms_router,
    media_router,
    media_presign_router,
    realtime_router,
    live_view_router,
):
    app.include_router(api_router, prefix=settings.api_prefix)
