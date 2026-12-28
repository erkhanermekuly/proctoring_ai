"""Эксплуатация: .env.example и compose согласованы с Settings и принципом наименьших привилегий."""

import re
from pathlib import Path

import yaml

from app.config import Settings

ROOT = Path(__file__).resolve().parents[3]
COMPOSE = ROOT / "infra" / "docker" / "compose.yml"
ENV_EXAMPLE = ROOT / ".env.example"


def _compose() -> dict:
    return yaml.safe_load(COMPOSE.read_text(encoding="utf-8"))


def _env_keys() -> set[str]:
    keys = set()
    for line in ENV_EXAMPLE.read_text(encoding="utf-8").splitlines():
        match = re.match(r"^#?([A-Z][A-Z0-9_]*)=", line)
        if match:
            keys.add(match.group(1))
    return keys


def test_env_example_documents_every_setting() -> None:
    missing = {name.upper() for name in Settings.model_fields} - _env_keys()
    assert not missing, f".env.example lacks {sorted(missing)}"


def test_env_example_defines_each_setting_once() -> None:
    # Compose берёт последнее определение: при дубле правка первой строки ничего не меняет.
    text = ENV_EXAMPLE.read_text(encoding="utf-8")
    names = re.findall(r"^([A-Z][A-Z0-9_]*)=", text, flags=re.MULTILINE)
    repeated = sorted({name for name in names if names.count(name) > 1})
    assert not repeated, f".env.example defines {repeated} more than once"


def test_compose_passes_every_runtime_setting_to_the_api() -> None:
    api_env = set(_compose()["services"]["api"]["environment"])
    # API_PREFIX is fixed by the gateway; the migration URL is given to `migrate` only and the
    # language model key to `question-ai` only.
    dev_only = {
        "DEV_ADMIN_USER_ID",
        "DEV_EMAIL_MAILBOX",
        "ADMIN_SMTP_HOST",
        "ADMIN_SMTP_PORT",
        "ADMIN_SMTP_FROM",
        "ADMIN_SMTP_USER",
        "ADMIN_SMTP_PASSWORD",
    }
    # Ignore Compose list merge tags when reading the independent API environment mapping.
    source = COMPOSE.with_name("compose.dev.yml").read_text(encoding="utf-8")
    overlay = yaml.safe_load(re.sub(r"(?<=: )!(?:reset|override)\b", "", source))
    assert dev_only <= set(overlay["services"]["api"]["environment"])
    assert not dev_only.intersection(api_env)
    expected = {name.upper() for name in Settings.model_fields} - {
        *dev_only,
        "API_PREFIX",
        "MIGRATION_DATABASE_URL",
        "AI_QUESTIONS_API_KEY",
    }
    assert expected <= api_env, sorted(expected - api_env)


def test_removed_public_minio_settings_are_gone() -> None:
    text = COMPOSE.read_text(encoding="utf-8") + ENV_EXAMPLE.read_text(encoding="utf-8")
    assert "MINIO_PUBLIC_" not in text


def test_root_credentials_only_where_needed() -> None:
    services = _compose()["services"]
    for name, service in services.items():
        environment = service.get("environment") or {}
        if name != "migrate":
            assert "MIGRATION_DATABASE_URL" not in environment, name
        if name not in {"minio", "minio-init"}:
            assert "MINIO_ROOT_PASSWORD" not in environment, name
        if name != "minio":
            assert "MINIO_KMS_SECRET_KEY" not in environment, name
        if name != "mysql":
            assert "MYSQL_ROOT_PASSWORD" not in environment, name
        if name != "question-ai":
            assert "AI_QUESTIONS_API_KEY" not in environment, name
        if name != "api":
            assert "AD_BIND_PASSWORD" not in environment, name
    mysql_env = services["mysql"]["environment"]
    # MYSQL_USER/MYSQL_PASSWORD would make the image grant ALL PRIVILEGES to the runtime account.
    assert "MYSQL_USER" not in mysql_env and "MYSQL_PASSWORD" not in mysql_env


def test_healthchecks_match_each_service() -> None:
    services = _compose()["services"]
    worker_check = " ".join(services["worker"]["healthcheck"]["test"])
    assert "WORKER_HEARTBEAT_FILE" in worker_check and "8000" not in worker_check
    assert services["migrate"]["healthcheck"] == {"disable": True}
    assert "/healthz" in " ".join(services["web"]["healthcheck"]["test"])
    assert "/minio/health/live" in " ".join(services["minio"]["healthcheck"]["test"])
    dockerfile = (ROOT / "apps" / "api" / "Dockerfile").read_text(encoding="utf-8")
    assert "HEALTHCHECK" not in "\n".join(
        line for line in dockerfile.splitlines() if not line.lstrip().startswith("#")
    )


def test_gateway_is_the_only_trusted_proxy() -> None:
    compose = _compose()
    web = compose["services"]["web"]
    assert "ipv4_address" in web["networks"]["edge"]
    forwarded = compose["services"]["api"]["environment"]["FORWARDED_ALLOW_IPS"]
    assert "WEB_IPV4_ADDRESS" in forwarded and "/" not in forwarded.split(":-")[-1]
    assert compose["networks"]["backend"]["internal"] is True
    assert "backend" not in web["networks"]
    proxy = (ROOT / "apps" / "web" / "nginx" / "proxy_params.conf").read_text(encoding="utf-8")
    assert "proxy_set_header X-Forwarded-For $remote_addr;" in proxy
    assert "proxy_add_x_forwarded_for" not in proxy


def test_every_service_has_cpu_memory_and_pid_limits() -> None:
    for name, service in _compose()["services"].items():
        limits = service.get("deploy", {}).get("resources", {}).get("limits", {})
        assert {"cpus", "memory", "pids"} <= set(limits), name


def test_api_and_gateway_hold_a_thousand_websockets() -> None:
    services = _compose()["services"]
    # Docker's default soft limit of 1024 files stops one API process at about 1000 students.
    assert services["api"]["ulimits"]["nofile"]["soft"] >= 8192
    memory = services["web"]["deploy"]["resources"]["limits"]["memory"]
    assert memory == "${WEB_MEMORY_LIMIT:-512M}"
    assert "\nWEB_MEMORY_LIMIT=512M\n" in ENV_EXAMPLE.read_text(encoding="utf-8")


def test_minio_server_side_encryption_is_configured() -> None:
    services = _compose()["services"]
    assert ":?" in services["minio"]["environment"]["MINIO_KMS_SECRET_KEY"]  # required
    assert services["minio-init"]["environment"]["MINIO_BUCKET_SSE"].endswith(":-on}")
    init_script = (ROOT / "infra" / "docker" / "minio" / "minio-init.sh").read_text("utf-8")
    assert "mc encrypt set sse-s3" in init_script


def test_web_build_never_forwards_demo_credentials() -> None:
    args = _compose()["services"]["web"]["build"]["args"]
    assert set(args) == {
        "VITE_ORGANIZATION",
        "VITE_POST_TEST",
        "VITE_ADMIN_CONTROLS",
        "VITE_STUDY_RELEASE",
    }
    assert args["VITE_ADMIN_CONTROLS"] == "${ADMIN_CONTROLS_ENABLED:-false}"
    assert args["VITE_STUDY_RELEASE"] == "${STUDY_RELEASE_ENABLED:-false}"
    assert args["VITE_POST_TEST"] == "${POST_TEST_ENABLED:-false}"
    web = ROOT / "apps" / "web"
    assert "VITE_DEMO_" not in (web / "Dockerfile").read_text()
    assert {".env", ".env.*"} <= set((web / ".dockerignore").read_text().splitlines())
