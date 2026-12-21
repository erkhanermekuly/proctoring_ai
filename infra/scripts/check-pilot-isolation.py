#!/usr/bin/env python3
"""Check that the pilot stack is separated from the main stack (plan P0-03, ADR-013).

    infra/scripts/check-pilot-isolation.py --main .env --pilot .env.pilot

The pilot runs on its own origin and its own storage: nothing of the main stack (database,
object storage, sessions, browser queues) may be reachable from it and the other way round.
The script compares the two env files and prints the names of the settings that break this.
Values are never printed: both files hold secrets.

Exit code 0 — separated; 1 — problems found; 2 — a file cannot be read.
"""

from __future__ import annotations

import argparse
import sys
from pathlib import Path

# Compose names volumes and networks after the project: a shared name means shared storage.
DISTINCT = (
    "COMPOSE_PROJECT_NAME",
    # A token or a refresh cookie of one stack must not be accepted by the other. Cookies are
    # scoped by host, not by port: two stacks on one host name need different cookie names.
    "JWT_SECRET",
    "REFRESH_COOKIE_NAME",
    # Separate credentials: one stack cannot open the database, cache or objects of the other.
    "MYSQL_PASSWORD",
    "MYSQL_ROOT_PASSWORD",
    "REDIS_PASSWORD",
    "MINIO_ROOT_PASSWORD",
    "MINIO_SECRET_KEY",
    "MINIO_KMS_SECRET_KEY",
    "INTEGRATION_ENCRYPTION_KEY",
    "SHUFFLE_KEY",
    # Docker networks and the published web port: two stacks on one host must not collide.
    "PROCTORING_SUBNET",
    "PROCTORING_BACKEND_SUBNET",
    "PROCTORING_MONITORING_SUBNET",
    "WEB_HTTPS_PUBLISH",
)
# Must be set in both files: an empty secret is not a separation.
REQUIRED = frozenset(DISTINCT) - {
    "PROCTORING_SUBNET",
    "PROCTORING_BACKEND_SUBNET",
    "PROCTORING_MONITORING_SUBNET",
    "WEB_HTTPS_PUBLISH",
    "REFRESH_COOKIE_NAME",
}
DEFAULTS = {
    "COMPOSE_PROJECT_NAME": "proctoring",
    "REFRESH_COOKIE_NAME": "proctoring_refresh",
    "PROCTORING_SUBNET": "172.28.0.0/24",
    "PROCTORING_BACKEND_SUBNET": "172.28.1.0/24",
    "PROCTORING_MONITORING_SUBNET": "172.28.2.0/24",
    "WEB_HTTPS_PUBLISH": "443",
    "MINIO_ENDPOINT": "minio:9000",
    "MINIO_EVIDENCE_BUCKET": "proctoring-evidence",
    "MYSQL_DATABASE": "proctoring",
    "PROCESSING_PROFILE": "SERVER_ASSISTED",
    "SESSION_RECORDING_ENABLED": "false",
    "LIVE_VIEW_ENABLED": "true",
}
# What the pilot itself must say, whatever the main stack is.
PILOT = {
    "SESSION_RECORDING_ENABLED": "false",
    "LIVE_VIEW_ENABLED": "false",
}
# Profiles of a pilot: proctoring on the device (HYBRID_IDENTITY checks identity on the server
# before admission only). SERVER_ASSISTED is never a pilot profile, not even as a fallback.
PILOT_PROFILES = ("LOCAL_ONLY", "HYBRID_IDENTITY")


def read_env(path: Path) -> dict[str, str]:
    """KEY=value lines of an env file; the last assignment wins, as in Docker Compose."""
    values: dict[str, str] = {}
    for line in path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, _, value = line.partition("=")
        value = value.strip()
        if len(value) >= 2 and value[0] == value[-1] and value[0] in "\"'":
            value = value[1:-1]
        values[key.strip()] = value
    return values


def setting(env: dict[str, str], key: str) -> str:
    return env.get(key, "") or DEFAULTS.get(key, "")


def problems(main: dict[str, str], pilot: dict[str, str]) -> list[str]:
    """Names of the settings that break the separation, with the reason (never the value)."""
    found: list[str] = []
    if setting(pilot, "PROCESSING_PROFILE").upper() not in PILOT_PROFILES:
        found.append("PROCESSING_PROFILE: the pilot must set " + " or ".join(PILOT_PROFILES))
    for key, expected in PILOT.items():
        if setting(pilot, key).lower() != expected.lower():
            found.append(f"{key}: the pilot must set {expected}")
    for key in DISTINCT:
        ours, theirs = setting(pilot, key), setting(main, key)
        if key in REQUIRED and not ours:
            found.append(f"{key}: not set for the pilot")
        elif ours == theirs:
            found.append(f"{key}: the same as in the main stack")
    # External object storage or database shared by both stacks: the names must differ.
    if setting(pilot, "MINIO_ENDPOINT") == setting(main, "MINIO_ENDPOINT") != DEFAULTS[
        "MINIO_ENDPOINT"
    ] and setting(pilot, "MINIO_EVIDENCE_BUCKET") == setting(main, "MINIO_EVIDENCE_BUCKET"):
        found.append("MINIO_EVIDENCE_BUCKET: the same bucket on a shared object storage")
    if pilot.get("DATABASE_URL") and pilot.get("DATABASE_URL") == main.get("DATABASE_URL"):
        found.append("DATABASE_URL: the same database as the main stack")
    return found


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--main", required=True, type=Path, help="env file of the main stack")
    parser.add_argument("--pilot", required=True, type=Path, help="env file of the pilot stack")
    arguments = parser.parse_args(argv)
    try:
        main_env, pilot_env = read_env(arguments.main), read_env(arguments.pilot)
    except OSError as error:
        print(f"Cannot read an env file: {error.filename}", file=sys.stderr)
        return 2
    found = problems(main_env, pilot_env)
    if found:
        print("The pilot stack is not separated from the main stack:", file=sys.stderr)
        for item in found:
            print(f"  - {item}", file=sys.stderr)
        return 1
    print("The pilot stack is separated: project, secrets, cookie, networks and port differ.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
