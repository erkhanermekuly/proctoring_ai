"""Bootstrap: роли/permissions, организация, администратор, политики, AI-профили/модели, retention, demo-данные.

Идемпотентен. Запуск: ``python -m app.bootstrap`` (переменные BOOTSTRAP_* / SEED_DEMO_DATA).
"""

from __future__ import annotations

import asyncio
import json
from datetime import timedelta
from pathlib import Path
from typing import Any

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import selectinload

from .core.config import settings
from .core.db import get_session_factory
from .core.rbac import PERMISSION_DESCRIPTIONS, ROLE_PERMISSIONS, ROLE_TITLES, Perm, RoleCode
from .core.security import hash_password
from .core.states import ExamStatus, ProctoringMode
from .core.time import utcnow
from .models import (
    AIModel,
    AIModelVersion,
    AIProfile,
    AnswerOption,
    Course,
    Exam,
    ExamAssignment,
    ExamSection,
    ExamSectionQuestion,
    Group,
    GroupMember,
    Organization,
    Permission,
    ProctoringPolicy,
    Question,
    QuestionBank,
    QuestionType,
    RetentionRule,
    Role,
    RolePermission,
    User,
    UserRole,
)
from .services.policies import SENSITIVITY_DEFAULTS

DEMO_PASSWORD = "Demo-Pass-123!"
IDENTITY_THRESHOLD = 0.4  # confidence = 1 − евклидово расстояние face-api; 0.4 ⇔ distance < 0.6 (ADR-022)
LEGACY_IDENTITY_THRESHOLD = 0.6  # дефолт шаблонов до ADR-022 (MobileFaceNet)


def _profiles_doc() -> dict[str, Any]:
    from risk_engine import load_profiles_document

    return load_profiles_document()


# --------------------------------------------------------------------------- RBAC
async def ensure_rbac(db: AsyncSession) -> dict[str, Role]:
    perms: dict[str, Permission] = {p.code: p for p in (await db.execute(select(Permission))).scalars().all()}
    for p in Perm:
        if p.value not in perms:
            perm = Permission(code=p.value, description=PERMISSION_DESCRIPTIONS.get(p, None))
            db.add(perm)
            perms[p.value] = perm
    await db.flush()
    roles: dict[str, Role] = {r.code: r for r in (await db.execute(select(Role))).scalars().all()}
    for code, perm_codes in ROLE_PERMISSIONS.items():
        role = roles.get(code)
        if role is None:
            role = Role(code=code, name=ROLE_TITLES[code]["ru"], description=ROLE_TITLES[code]["en"], is_system=True)
            db.add(role)
            await db.flush()
            roles[code] = role
        existing_ids = set(
            (await db.execute(select(RolePermission.permission_id).where(RolePermission.role_id == role.id))).scalars().all()
        )
        for pc in perm_codes:
            if perms[pc].id not in existing_ids:
                db.add(RolePermission(role_id=role.id, permission_id=perms[pc].id))
    await db.flush()
    return roles


# ------------------------------------------------------------------- organization
async def ensure_organization(db: AsyncSession, name: str, slug: str) -> Organization:
    org = (await db.execute(select(Organization).where(Organization.slug == slug))).scalar_one_or_none()
    if org is None:
        org = Organization(name=name, slug=slug, locale_default="ru", timezone="Asia/Almaty", branding={"product_name": "Proctoring"})
        db.add(org)
        await db.flush()
    return org


async def ensure_user(db: AsyncSession, org: Organization, *, email: str, full_name: str, password: str | None, roles: list[str], role_map: dict[str, Role], **extra: Any) -> User:
    email = email.lower()
    user = (await db.execute(select(User).where(User.organization_id == org.id, User.email == email))).scalar_one_or_none()
    if user is None:
        user = User(organization_id=org.id, email=email, username=email.split("@")[0], full_name=full_name, password_hash=hash_password(password) if password else None, locale="ru", **extra)
        db.add(user)
        await db.flush()
    existing_role_ids = set((await db.execute(select(UserRole.role_id).where(UserRole.user_id == user.id))).scalars().all())
    for r in roles:
        if role_map[r].id not in existing_role_ids:
            db.add(UserRole(user_id=user.id, role_id=role_map[r].id))
    await db.flush()
    db.expunge(user)
    user = (
        await db.execute(select(User).options(selectinload(User.roles).selectinload(UserRole.role)).where(User.id == user.id))
    ).scalar_one()
    return user


# --------------------------------------------------------------- policies/profiles
def _policy_config(mode: str) -> dict[str, Any]:
    detectors = {
        "face_presence": True, "multiple_faces": True, "identity_drift": mode != "MANUAL", "head_pose": mode != "MANUAL",
        # взгляд (gaze_proxy) отслеживается по умолчанию, как в OpenProctorAI (ADR-022)
        "gaze_proxy": mode != "MANUAL", "phone_object": mode != "MANUAL", "voice_activity": mode != "MANUAL", "multiple_speakers": False,
        "scene_quality": True, "browser_guard": True, "sensor_guard": True,
    }
    if mode == "MANUAL":
        detectors = {k: (k in {"browser_guard", "sensor_guard", "scene_quality"}) for k in detectors}
    return {
        "detectors": detectors,
        # identity threshold 0.4: confidence = 1 − расстояние face-api, т.е. distance < 0.6 как в OpenProctorAI (ADR-022)
        "thresholds": {"face_missing_seconds": 3, "head_away_seconds": 4, "gaze_away_seconds": 6, "phone_confirmation_seconds": 2, "multiple_faces_seconds": 1.5, "voice_activity_seconds": 1, "identity_periodic_minutes": 10, "identity_threshold": IDENTITY_THRESHOLD},
        # liveness "passive": живое лицо в кадре, без задания «моргните» — проверка одним снимком (ADR-024)
        "identity": {"face_verification": mode != "MANUAL", "liveness": "passive", "threshold": IDENTITY_THRESHOLD, "periodic_minutes": 10, "store_biometric_template": False},
        # 10 с до нарушения и 8 после (ТЗ §16 допускает 5–10); окно доезжает до движка студента (ADR-025)
        "evidence": {"pre_seconds": 10, "post_seconds": 8, "retention_days": 90, "screen_clips": True, "audio": True},
        "offline": {"policy": "continue", "grace_seconds": 300, "heartbeat_seconds": 10},
        "browser": {"require_fullscreen": True, "require_screen_share": True, "block_copy_paste": True, "lockdown": "web"},
        "privacy": {"notice_version": "2026-09", "live_video_allowed": mode in {"MANUAL", "HYBRID"}, "screen_monitoring": mode in {"MANUAL", "HYBRID"}},
        "inference": {"min_fps": 2, "max_fps": 10, "backend_preference": ["webgpu", "wasm", "cpu"]},
        "sensitivity": dict(SENSITIVITY_DEFAULTS),
    }


async def ensure_ai_profiles(db: AsyncSession, admin_id: str | None) -> dict[str, AIProfile]:
    doc = _profiles_doc()
    out: dict[str, AIProfile] = {}
    for kind, cfg in doc["profiles"].items():
        row = (await db.execute(select(AIProfile).where(AIProfile.organization_id.is_(None), AIProfile.kind == kind, AIProfile.version == cfg["version"]))).scalar_one_or_none()
        if row is None:
            row = AIProfile(organization_id=None, name=cfg["name"], kind=kind, version=cfg["version"], rule_version=doc["rule_version"], config=cfg, is_active=True, is_default=(kind == "balanced"), created_by=admin_id, change_note="Системный профиль из profiles.json")
            db.add(row)
            await db.flush()
        out[kind] = row
    return out


async def ensure_policies(db: AsyncSession, profiles: dict[str, AIProfile], admin_id: str | None) -> dict[str, ProctoringPolicy]:
    out: dict[str, ProctoringPolicy] = {}
    for mode, title in (("MANUAL", "Manual / AI OFF"), ("HYBRID", "Hybrid (рекомендуемый)"), ("FULL_AI", "Full AI"), ("RECORDED_REVIEW", "Recorded Review")):
        row = (await db.execute(select(ProctoringPolicy).where(ProctoringPolicy.organization_id.is_(None), ProctoringPolicy.mode == mode, ProctoringPolicy.is_template.is_(True)))).scalar_one_or_none()
        if row is None:
            cfg = _policy_config(mode)
            row = ProctoringPolicy(organization_id=None, name=f"Шаблон: {title}", version="policy-1.0.0", is_template=True, is_default=(mode == "HYBRID"), mode=mode, ai_profile_id=profiles["balanced"].id, created_by=admin_id, **cfg)
            db.add(row)
            await db.flush()
        elif not row.sensitivity:
            # существующая БД: системный шаблон получает секцию чувствительности и порог identity под face-api (ADR-022).
            # Шаблон только для чтения, активные сессии работают со своим snapshot (ADR-007) — меняются лишь будущие сессии
            row.sensitivity = dict(SENSITIVITY_DEFAULTS)
            if mode != "MANUAL" and (row.detectors or {}).get("gaze_proxy") is False:
                row.detectors = {**row.detectors, "gaze_proxy": True}
            for section, key in (("identity", "threshold"), ("thresholds", "identity_threshold")):
                cfg_section = dict(getattr(row, section) or {})
                if cfg_section.get(key) == LEGACY_IDENTITY_THRESHOLD:
                    cfg_section[key] = IDENTITY_THRESHOLD
                    setattr(row, section, cfg_section)
            db.add(row)
            await db.flush()
        if (row.identity or {}).get("liveness") == "active":
            # системный шаблон: активный liveness (задание «моргните») заменён пассивным — лицо в кадре (ADR-024).
            # Политики организаций не трогаем, активные сессии работают со своим snapshot (ADR-007)
            row.identity = {**row.identity, "liveness": "passive"}
            db.add(row)
            await db.flush()
        ev = row.evidence or {}
        if ev.get("pre_seconds") == 8 and ev.get("post_seconds") == 8:
            # системный шаблон со старым окном: пишем 10 с до нарушения — верхняя граница ТЗ §16 (ADR-025).
            # Меняем только нетронутый дефолт 8/8; осознанно выставленные значения сохраняются
            row.evidence = {**ev, "pre_seconds": 10, "post_seconds": 8}
            db.add(row)
            await db.flush()
        out[mode] = row
    return out


# модели эталона OpenProctorAI (ADR-022): face-api.js и COCO-SSD на TF.js, раздаются локально (on-prem, /models/...)
AI_MODELS: list[dict[str, Any]] = [
    {
        "code": "face_api", "name": "face-api.js (TinyFaceDetector + FaceLandmark68 + FaceRecognitionNet)", "task": "face", "vendor": "face-api.js (justadudewhohacks), рантайм — форк @vladmandic/face-api 1.7.15 на TF.js 4.22, лицензия MIT", "runtime": "tfjs",
        "version": "face_api-0.22.2", "backends": ["webgl", "cpu"], "license": "MIT",
        "description": "Детекция лица, 68 landmarks (взгляд/поворот головы, blink-liveness) и дескриптор 128-d для сверки с эталонным фото (евклидово расстояние < 0.6).",
        "limitations": "Чувствителен к освещению, маскам, очкам и углу камеры; TinyFaceDetector пропускает мелкие и повёрнутые лица (ложный FACE_MISSING). "
        "Взгляд оценивается эвристикой по landmarks, а не eye-tracking. Сверка лиц не предназначена для классификации по расе, полу или возрасту; точность на разных группах не валидирована. "
        "Единичный сигнал не является доказанным нарушением — решение принимает человек.",
    },
    {
        "code": "coco_ssd", "name": "COCO-SSD (MobileNet v2)", "task": "object", "vendor": "TensorFlow.js models (Google), лицензия Apache-2.0", "runtime": "tfjs",
        "version": "coco_ssd-mobilenet_v2-2.2.2", "backends": ["webgl", "cpu"], "license": "Apache-2.0",
        "description": "Детекция объектов 80 классов COCO; используются cell phone, book, remote, mouse, keyboard, tv (4 прохода по кадру, окно наблюдений 6.5 с).",
        "limitations": "Пульт, мышь, клавиатура и телевизор сопоставляются с телефоном, книга — с посторонним предметом: известный источник ложных срабатываний, перенесён из OpenProctorAI как есть. "
        "Мелкие и частично закрытые предметы пропускаются; нет классов «наушники» и «шпаргалка».",
    },
    {"code": "voice_activity", "name": "WebAudio VAD", "task": "audio", "vendor": "internal", "runtime": "webaudio", "version": "vad-1.0", "backends": ["webgpu", "wasm", "cpu"], "license": None, "description": None,
     "limitations": "Энергетический VAD (RMS); не распознаёт речь; multiple speakers — слабый эвристический сигнал."},
    {"code": "scene_quality", "name": "Scene Quality", "task": "pose", "vendor": "internal", "runtime": "webaudio", "version": "scene-1.0", "backends": ["webgpu", "wasm", "cpu"], "license": None, "description": None,
     "limitations": "Освещённость/blur/FPS; используется для снижения confidence."},
]
RETIRED_AI_MODELS = ("face_landmarker", "face_embedder", "object_detector")  # MediaPipe/ONNX до ADR-022: версии деактивируются, записи остаются для истории


async def ensure_ai_models(db: AsyncSession) -> None:
    for spec in AI_MODELS:
        code, version = spec["code"], spec["version"]
        m = (await db.execute(select(AIModel).where(AIModel.code == code))).scalar_one_or_none()
        if m is None:
            m = AIModel(code=code, name=spec["name"], task=spec["task"], vendor=spec["vendor"], runtime=spec["runtime"], description=spec["description"], limitations=spec["limitations"])
            db.add(m)
            await db.flush()
        v = (await db.execute(select(AIModelVersion).where(AIModelVersion.model_id == m.id, AIModelVersion.version == version))).scalar_one_or_none()
        if v is None:
            db.add(AIModelVersion(
                model_id=m.id, version=version, is_active=True, supported_backends=spec["backends"], released_at=utcnow(), metrics={"precision": None, "recall": None, "f1": None, "fpr": None, "fnr": None},
                artifact_url=f"/models/{code}/{version}", notes=f"Лицензия: {spec['license']}" if spec["license"] else None,
            ))
    retired = (await db.execute(select(AIModelVersion).join(AIModel, AIModel.id == AIModelVersion.model_id).where(AIModel.code.in_(RETIRED_AI_MODELS), AIModelVersion.is_active.is_(True)))).scalars().all()
    for v in retired:
        v.is_active = False  # иначе попадут в model_versions snapshot новых сессий
        db.add(v)
    await db.flush()


async def ensure_retention(db: AsyncSession) -> None:
    defaults = {"evidence": settings.evidence_retention_days_default, "identity_capture": 30, "exports": 30, "audit": settings.audit_retention_days_default, "events": 365, "notifications": 90}
    for target, days in defaults.items():
        row = (await db.execute(select(RetentionRule).where(RetentionRule.organization_id.is_(None), RetentionRule.target == target))).scalar_one_or_none()
        if row is None:
            db.add(RetentionRule(organization_id=None, target=target, days=days, keep_confirmed_incidents=True))
    await db.flush()


# ----------------------------------------------------------------------- demo data
def _demo_questions() -> list[dict[str, Any]]:
    return [
        {"type": QuestionType.SINGLE_CHOICE, "text": "Какой протокол используется для защищённого HTTP?", "options": [("HTTP", False), ("HTTPS", True), ("FTP", False), ("SMTP", False)], "category": "Сети", "difficulty": 1},
        {"type": QuestionType.MULTIPLE_CHOICE, "text": "Выберите реляционные СУБД.", "options": [("MySQL", True), ("PostgreSQL", True), ("Redis", False), ("MinIO", False)], "category": "Базы данных", "difficulty": 2},
        {"type": QuestionType.TRUE_FALSE, "text": "Единичный AI-сигнал является доказанным нарушением.", "options": [("Верно", False), ("Неверно", True)], "category": "Прокторинг", "difficulty": 1},
        {"type": QuestionType.SHORT_TEXT, "text": "Назовите формат хранения времени, используемый сервером (аббревиатура).", "config": {"accepted_answers": ["UTC"], "case_sensitive": False}, "category": "Архитектура", "difficulty": 1},
        {"type": QuestionType.ESSAY, "text": "Опишите принцип human-in-the-loop в системе прокторинга (5–7 предложений).", "config": {"min_words": 40}, "category": "Прокторинг", "difficulty": 3, "points": 5},
        {"type": QuestionType.NUMERIC, "text": "Сколько секунд контекста до события рекомендуется хранить в ring buffer (минимум по ТЗ)?", "config": {"answer": 5, "tolerance": 0}, "category": "Прокторинг", "difficulty": 2},
        {"type": QuestionType.MATCHING, "text": "Сопоставьте компонент и его назначение.", "config": {"pairs": [{"left": "MySQL", "right": "транзакционные данные"}, {"left": "MinIO", "right": "бинарные evidence"}, {"left": "Redis", "right": "очереди и pub/sub"}]}, "category": "Архитектура", "difficulty": 2, "points": 3},
        {"type": QuestionType.ORDERING, "text": "Расположите этапы экзамена в правильном порядке.", "config": {"items": ["system check", "идентификация", "тест", "отчёт", "апелляция"]}, "category": "Прокторинг", "difficulty": 2, "points": 2},
        {"type": QuestionType.FILL_IN_THE_BLANK, "text": "Risk Engine использует профили Low, ___ и Strict.", "config": {"blanks": [{"key": "b1", "accepted": ["Balanced"]}], "case_sensitive": False}, "category": "Прокторинг", "difficulty": 1},
        {"type": QuestionType.FILE_UPLOAD, "text": "Загрузите схему архитектуры (PNG/PDF) и кратко опишите её.", "config": {"allowed_extensions": ["png", "jpg", "pdf"], "max_size_mb": 10}, "media_url": "/assets/demo/architecture.png", "category": "Архитектура", "difficulty": 3, "points": 5},
    ]


async def seed_demo(db: AsyncSession, org: Organization, roles: dict[str, Role], policies: dict[str, ProctoringPolicy], profiles: dict[str, AIProfile]) -> None:
    teacher = await ensure_user(db, org, email="teacher@example.edu", full_name="Айгерим Нурланова", password=DEMO_PASSWORD, roles=[RoleCode.TEACHER], role_map=roles)
    proctor = await ensure_user(db, org, email="proctor@example.edu", full_name="Дмитрий Ким", password=DEMO_PASSWORD, roles=[RoleCode.PROCTOR], role_map=roles)
    await ensure_user(db, org, email="committee@example.edu", full_name="Сауле Абдрахманова", password=DEMO_PASSWORD, roles=[RoleCode.COMMITTEE], role_map=roles)
    students = []
    for i, (email, name) in enumerate([("student@example.edu", "Алихан Серик"), ("student2@example.edu", "Мария Иванова"), ("student3@example.edu", "Ерлан Тлеубаев")]):
        students.append(await ensure_user(db, org, email=email, full_name=name, password=DEMO_PASSWORD, roles=[RoleCode.STUDENT], role_map=roles, student_id=f"S2026{i + 1:03d}"))
    group = (await db.execute(select(Group).where(Group.organization_id == org.id, Group.code == "IS-21"))).scalar_one_or_none()
    if group is None:
        group = Group(organization_id=org.id, name="ИС-21", code="IS-21", source="local")
        db.add(group)
        await db.flush()
        for s in students:
            db.add(GroupMember(group_id=group.id, user_id=s.id))
    course = (await db.execute(select(Course).where(Course.organization_id == org.id, Course.code == "CS301"))).scalar_one_or_none()
    if course is None:
        course = Course(organization_id=org.id, code="CS301", title="Архитектура информационных систем", owner_id=teacher.id, description="Demo-курс")
        db.add(course)
        await db.flush()
    bank = (await db.execute(select(QuestionBank).where(QuestionBank.organization_id == org.id, QuestionBank.title == "Demo bank CS301"))).scalar_one_or_none()
    if bank is None:
        bank = QuestionBank(organization_id=org.id, course_id=course.id, owner_id=teacher.id, title="Demo bank CS301", categories=["Сети", "Базы данных", "Прокторинг", "Архитектура"])
        db.add(bank)
        await db.flush()
        for q in _demo_questions():
            question = Question(organization_id=org.id, bank_id=bank.id, question_type=q["type"], text=q["text"], category=q.get("category"), difficulty=q.get("difficulty", 3), default_points=q.get("points", 1.0), config=q.get("config"), media_url=q.get("media_url"), created_by=teacher.id, tags=["demo"])
            db.add(question)
            await db.flush()
            for idx, (text, correct) in enumerate(q.get("options", [])):
                db.add(AnswerOption(question_id=question.id, text=text, is_correct=correct, order_index=idx))
        await db.flush()
    exam = (await db.execute(select(Exam).where(Exam.organization_id == org.id, Exam.title == "Demo: Архитектура ИС — итоговый тест"))).scalar_one_or_none()
    if exam is None:
        now = utcnow()
        exam = Exam(
            organization_id=org.id, course_id=course.id, owner_id=teacher.id, title="Demo: Архитектура ИС — итоговый тест",
            description="Демонстрационный экзамен со всеми типами вопросов", instructions="Разрешены: чистый лист бумаги. Запрещены: телефон, наушники, посторонние.",
            rules_text="Экзамен проходит с AI-прокторингом в режиме Hybrid. Решение о нарушении принимает человек.",
            status=ExamStatus.PUBLISHED, window_start=now - timedelta(hours=1), window_end=now + timedelta(days=30), duration_minutes=45, max_attempts=2,
            shuffle_questions=True, shuffle_options=True, proctoring_mode=ProctoringMode.HYBRID, policy_id=policies["HYBRID"].id, ai_profile_id=profiles["balanced"].id,
            allowed_materials=["чистый лист бумаги", "ручка"], allowed_urls=[], published_at=now,
        )
        db.add(exam)
        await db.flush()
        section = ExamSection(exam_id=exam.id, title="Основная часть", order_index=0, bank_id=bank.id)
        db.add(section)
        await db.flush()
        questions = (await db.execute(select(Question).where(Question.bank_id == bank.id).order_by(Question.created_at))).scalars().all()
        for idx, q in enumerate(questions):
            db.add(ExamSectionQuestion(section_id=section.id, question_id=q.id, order_index=idx, points=q.default_points))
        db.add(ExamAssignment(organization_id=org.id, exam_id=exam.id, group_id=group.id, assigned_by=teacher.id, proctor_ids=[proctor.id]))
        # второй экзамен — Recorded Review, черновик
        exam2 = Exam(organization_id=org.id, course_id=course.id, owner_id=teacher.id, title="Demo: Промежуточный тест (Recorded Review)", status=ExamStatus.DRAFT, duration_minutes=20, proctoring_mode=ProctoringMode.RECORDED_REVIEW, policy_id=policies["RECORDED_REVIEW"].id, ai_profile_id=profiles["low"].id)
        db.add(exam2)
    await db.flush()


# ----------------------------------------------------------------------------- run
async def run_bootstrap(*, demo: bool | None = None) -> dict[str, Any]:
    factory = get_session_factory()
    async with factory() as db:
        roles = await ensure_rbac(db)
        org = await ensure_organization(db, settings.bootstrap_organization_name, settings.bootstrap_organization_slug)
        admin = None
        if settings.bootstrap_admin_email and settings.bootstrap_admin_password:
            admin = await ensure_user(db, org, email=settings.bootstrap_admin_email, full_name="Администратор", password=settings.bootstrap_admin_password, roles=[RoleCode.ADMIN], role_map=roles)
        profiles = await ensure_ai_profiles(db, admin.id if admin else None)
        policies = await ensure_policies(db, profiles, admin.id if admin else None)
        await ensure_ai_models(db)
        await ensure_retention(db)
        do_demo = settings.seed_demo_data if demo is None else demo
        if do_demo and not settings.is_production:
            await seed_demo(db, org, roles, policies, profiles)
        await db.commit()
        return {"organization_id": org.id, "admin_id": admin.id if admin else None, "demo": bool(do_demo)}


def main() -> None:
    result = asyncio.run(run_bootstrap())
    print(json.dumps(result, ensure_ascii=False))


if __name__ == "__main__":
    main()
    _ = Path
