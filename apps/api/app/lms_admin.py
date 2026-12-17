"""Клиенты LMS (ключи API интеграции с MOOC) из командной строки сервера — запасной путь;
обычно ими управляет администратор в интерфейсе (Интеграции → MOOC / LMS).

    docker compose ... run --rm api python -m app.lms_admin create --organization university \\
        --name "MOOC KazUTB" \\
        --callback-url https://mooc.kaztbu.edu.kz/api/integrations/proctoring/events \\
        --return-origin https://mooc.kaztbu.edu.kz
    ... python -m app.lms_admin list
    ... python -m app.lms_admin rotate-secret <client_key>
    ... python -m app.lms_admin update <client_key> [--callback-url URL]
        [--return-origin ORIGIN ...] [--active/--inactive]

Ключ и секрет печатаются один раз (секрет хранится зашифрованным INTEGRATION_ENCRYPTION_KEY) —
их вводят в настройках прокторинга LMS. Логика — app/lms_service.py.
"""

import argparse
import asyncio
import sys

from sqlalchemy import select

from app.db import engine, get_session_factory
from app.lms_models import LmsClient
from app.lms_service import create_client, rotate_client_secret, update_client
from app.models import Organization


async def create(args: argparse.Namespace) -> None:
    async with get_session_factory()() as db:
        organization = await db.scalar(
            select(Organization).where(Organization.slug == args.organization.strip().lower())
        )
        if organization is None:
            raise SystemExit(f"Organization not found: {args.organization}")
        try:
            client, secret = await create_client(
                db,
                organization_id=organization.id,
                name=args.name,
                callback_url=args.callback_url,
                return_origins=args.return_origin or [],
            )
        except ValueError as exc:
            raise SystemExit(str(exc)) from exc
        client_key = client.client_key
        await db.commit()
    print(f"client_key: {client_key}")
    print(f"secret:     {secret}")
    print("Сохраните секрет сейчас: повторно его не показать (только rotate-secret).")


async def find_client(db, client_key: str) -> LmsClient:  # noqa: ANN001
    client = await db.scalar(select(LmsClient).where(LmsClient.client_key == client_key))
    if client is None:
        raise SystemExit(f"Client not found: {client_key}")
    return client


async def rotate_secret(args: argparse.Namespace) -> None:
    async with get_session_factory()() as db:
        secret = await rotate_client_secret(db, await find_client(db, args.client_key))
        await db.commit()
    print(f"secret: {secret}")


async def update(args: argparse.Namespace) -> None:
    changes: dict[str, object] = {}
    if args.callback_url is not None:
        changes["callback_url"] = args.callback_url
    if args.return_origin is not None:
        changes["return_origins"] = args.return_origin
    if args.active is not None:
        changes["is_active"] = args.active
    async with get_session_factory()() as db:
        try:
            applied = update_client(db, await find_client(db, args.client_key), changes)
        except ValueError as exc:
            raise SystemExit(str(exc)) from exc
        await db.commit()
    print("updated:", applied)


async def list_clients(_: argparse.Namespace) -> None:
    state = {True: "active", False: "inactive"}
    async with get_session_factory()() as db:
        for client in await db.scalars(select(LmsClient).order_by(LmsClient.created_at)):
            print(
                f"{client.client_key}  {state[client.is_active]}  {client.name}"
                f"  callback={client.callback_url}  origins={client.return_origins_json}"
                f"  last_used={client.last_used_at}"
            )


def parser() -> argparse.ArgumentParser:
    root = argparse.ArgumentParser(description="LMS integration clients")
    sub = root.add_subparsers(dest="command", required=True)
    p = sub.add_parser("create")
    p.add_argument("--organization", required=True)
    p.add_argument("--name", required=True)
    p.add_argument("--callback-url")
    p.add_argument("--return-origin", action="append")
    p.set_defaults(handler=create)
    p = sub.add_parser("rotate-secret")
    p.add_argument("client_key")
    p.set_defaults(handler=rotate_secret)
    p = sub.add_parser("update")
    p.add_argument("client_key")
    p.add_argument("--callback-url")
    p.add_argument("--return-origin", action="append")
    p.add_argument("--active", dest="active", action="store_true", default=None)
    p.add_argument("--inactive", dest="active", action="store_false")
    p.set_defaults(handler=update)
    p = sub.add_parser("list")
    p.set_defaults(handler=list_clients)
    return root


async def main(argv: list[str] | None = None) -> None:
    args = parser().parse_args(argv)
    try:
        await args.handler(args)
    finally:
        await engine.dispose()


if __name__ == "__main__":
    asyncio.run(main(sys.argv[1:]))
