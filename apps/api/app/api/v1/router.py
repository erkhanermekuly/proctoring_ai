"""Сборка версии API /api/v1 (ТЗ §17: версионирование)."""

from __future__ import annotations

from fastapi import APIRouter

from . import (
    admin,
    ai,
    appeals,
    audit,
    auth,
    courses,
    exams,
    health,
    identity,
    incidents,
    integrations,
    localization,
    media,
    monitoring,
    notifications,
    organizations,
    policies,
    proctor,
    questions,
    reports,
    risk,
    sessions,
    users,
    webrtc,
)

api_router = APIRouter()
for mod in (
    health, auth, users, organizations, courses, questions, exams, sessions, identity, media, proctor, incidents, risk,
    reports, appeals, notifications, ai, policies, integrations, admin, audit, monitoring, localization, webrtc,
):
    api_router.include_router(mod.router)
