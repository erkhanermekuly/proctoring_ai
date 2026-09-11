#!/usr/bin/env python3
"""Seed для нагрузочных тестов: N студентов (student{N}@example.edu / Demo-Pass-123!), группа, экзамен и назначения через admin API.

    pip install httpx
    python tests/load/seed_users.py --base-url http://localhost:8080 --count 500 [--exam-id <uuid>] [--mfa-code 123456]

Endpoints (ТЗ §17–§18, docs/architecture/backend-conventions.md): POST /auth/login (+ /auth/mfa/verify), POST /users,
POST /courses/{id}/groups | POST /groups, POST /groups/{id}/members, POST /exams, POST /exams/{id}/publish,
POST /exams/{id}/assignments. Скрипт идемпотентен: существующие сущности пропускаются (409/поиск по email).
Только для dev/staging — пароль демо-пользователей одинаковый.
"""

from __future__ import annotations

import argparse
import os
import sys
import time
from datetime import UTC, datetime, timedelta

try:
    import httpx
except ImportError:  # pragma: no cover
    print("pip install httpx", file=sys.stderr)
    raise

DEMO_PASSWORD = "Demo-Pass-123!"


def log(msg: str) -> None:
    print(f"[seed] {msg}", flush=True)


class Api:
    def __init__(self, base_url: str, prefix: str = "/api/v1", timeout: float = 30.0):
        self.c = httpx.Client(base_url=base_url.rstrip("/") + prefix, timeout=timeout)
        self.token: str | None = None

    def _h(self) -> dict[str, str]:
        return {"Authorization": f"Bearer {self.token}"} if self.token else {}

    def login(self, email: str, password: str, organization: str | None, mfa_code: str | None, totp_secret: str | None) -> None:
        r = self.c.post("/auth/login", json={"email": email, "password": password, "organization": organization})
        r.raise_for_status()
        data = r.json()
        if data.get("mfa_required") and data.get("mfa_token"):
            code = mfa_code
            if not code and totp_secret:
                import pyotp  # type: ignore

                code = pyotp.TOTP(totp_secret).now()
            if not code:
                sys.exit("admin требует MFA: передайте --mfa-code или ADMIN_TOTP_SECRET")
            r = self.c.post("/auth/mfa/verify", json={"mfa_token": data["mfa_token"], "code": code})
            r.raise_for_status()
            data = r.json()
        self.token = data["access_token"]

    def post(self, path: str, json: dict, ok=(200, 201), tolerate=(409,)) -> httpx.Response:
        r = self.c.post(path, json=json, headers=self._h())
        if r.status_code in ok or r.status_code in tolerate:
            return r
        if r.status_code == 429:
            time.sleep(2)
            return self.post(path, json, ok, tolerate)
        raise RuntimeError(f"POST {path} -> {r.status_code}: {r.text[:300]}")

    def get(self, path: str, params: dict | None = None) -> httpx.Response:
        r = self.c.get(path, params=params, headers=self._h())
        r.raise_for_status()
        return r


def find_id(payload, **match) -> str | None:
    items = payload if isinstance(payload, list) else (payload.get("items") or payload.get("data") or payload.get("results") or [])
    for it in items:
        if all(str(it.get(k)) == str(v) for k, v in match.items()):
            return it.get("id")
    return None


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--base-url", default=os.environ.get("BASE_URL", "http://localhost:8080"))
    ap.add_argument("--count", type=int, default=int(os.environ.get("USER_COUNT", "500")))
    ap.add_argument("--start", type=int, default=1, help="номер первого студента (student{N})")
    ap.add_argument("--admin-email", default=os.environ.get("ADMIN_EMAIL", "admin@example.edu"))
    ap.add_argument("--admin-password", default=os.environ.get("ADMIN_PASSWORD", "ChangeMe-Admin-123!"))
    ap.add_argument("--organization", default=os.environ.get("ORG_SLUG", "university"))
    ap.add_argument("--mfa-code", default=os.environ.get("ADMIN_MFA_CODE"))
    ap.add_argument("--totp-secret", default=os.environ.get("ADMIN_TOTP_SECRET"))
    ap.add_argument("--group-name", default="load-test")
    ap.add_argument("--exam-id", default=os.environ.get("EXAM_ID"))
    ap.add_argument("--exam-title", default="Load test")
    ap.add_argument("--duration-minutes", type=int, default=60)
    ap.add_argument("--password", default=DEMO_PASSWORD)
    args = ap.parse_args()

    api = Api(args.base_url)
    api.login(args.admin_email, args.admin_password, args.organization, args.mfa_code, args.totp_secret)
    log(f"admin ok → {args.base_url}")

    # 1. группа (POST /organizations/groups — см. apps/api/app/api/v1/organizations.py)
    group_id = None
    r = api.post("/organizations/groups", {"name": args.group_name, "code": args.group_name})
    if r.status_code in (200, 201):
        group_id = r.json().get("id")
    else:
        try:
            data = api.get("/organizations/groups", {"page_size": 500}).json()
            items = data.get("items", data) if isinstance(data, dict) else data
            group_id = next((g["id"] for g in items if g.get("code") == args.group_name or g.get("name") == args.group_name), None)
        except (httpx.HTTPError, ValueError, AttributeError):
            pass
    log(f"group {args.group_name}={group_id}")

    # 2. студенты (UserCreate: email, password, full_name, roles, student_id, group_ids)
    user_ids: list[str] = []
    created = skipped = 0
    for n in range(args.start, args.start + args.count):
        email = f"student{n}@example.edu"
        body = {"email": email, "password": args.password, "full_name": f"Load Student {n}", "roles": ["student"], "student_id": f"LOAD{n:05d}", "locale": "ru"}
        if group_id:
            body["group_ids"] = [group_id]
        r = api.post("/users", body)
        if r.status_code in (200, 201):
            user_ids.append(r.json().get("id"))
            created += 1
        else:  # 409 — уже есть: ищем id
            skipped += 1
            try:
                uid = find_id(api.get("/users", {"search": email, "page_size": 5}).json(), email=email)
                if uid:
                    user_ids.append(uid)
                    if group_id:
                        api.post(f"/organizations/groups/{group_id}/members", {"user_ids": [uid]}, tolerate=(404, 409))
            except httpx.HTTPError:
                pass
        if n % 100 == 0:
            log(f"users: {n - args.start + 1}/{args.count} (created={created}, existing={skipped})")
    log(f"students created={created} existing={skipped} ids={len(user_ids)}")

    # 3. экзамен: банк вопросов → вопросы → экзамен → секция → publish (ТЗ §8, §11)
    exam_id = args.exam_id
    if not exam_id:
        now = datetime.now(UTC)
        bank = api.post("/questions/banks", {"title": f"{args.exam_title} — bank"}, tolerate=()).json()
        qids = []
        for i in range(1, 21):
            q = api.post(f"/questions/banks/{bank['id']}/questions", {"question_type": "single_choice", "text": f"Вопрос {i}", "default_points": 1, "options": [{"text": "A", "is_correct": True}, {"text": "B"}, {"text": "C"}]}, tolerate=()).json()
            qids.append(q["id"])
        body = {
            "title": args.exam_title,
            "description": "Нагрузочный тест k6",
            "duration_minutes": args.duration_minutes,
            "window_start": (now - timedelta(minutes=5)).isoformat(),
            "window_end": (now + timedelta(days=7)).isoformat(),
            "proctoring_mode": "HYBRID",
            "max_attempts": 20,
            "require_identity": False,
            "require_screen_share": False,
            "require_fullscreen": False,
            "results_visibility": "immediately",
            "shuffle_questions": True,
        }
        r = api.post("/exams", body, tolerate=())
        exam_id = r.json().get("id")
        api.post(f"/exams/{exam_id}/sections", {"title": "Load", "questions": [{"question_id": q} for q in qids]}, tolerate=())
        api.post(f"/exams/{exam_id}/publish", {}, tolerate=(409,))
        log(f"exam created {exam_id}")

    # 4. назначения (AssignmentCreate: user_ids | group_ids)
    if group_id:
        api.post(f"/exams/{exam_id}/assignments", {"group_ids": [group_id]}, tolerate=(404, 409))
    elif user_ids:
        for i in range(0, len(user_ids), 200):
            api.post(f"/exams/{exam_id}/assignments", {"user_ids": user_ids[i : i + 200]}, tolerate=(404, 409))
    log(f"assignments ok → EXAM_ID={exam_id}")
    print(f"\nEXAM_ID={exam_id}\nUSER_COUNT={args.count}\nSTUDENT_PASSWORD={args.password}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
