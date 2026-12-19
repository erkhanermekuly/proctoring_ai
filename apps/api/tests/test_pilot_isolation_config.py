"""The pilot stack is checked against the main one before it starts (plan P0-03)."""

import importlib.util
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[3]
SCRIPT = ROOT / "infra" / "scripts" / "check-pilot-isolation.py"
PILOT_EXAMPLE = ROOT / "infra" / "docker" / "pilot.env.example"

pytestmark = pytest.mark.skipif(not SCRIPT.exists(), reason="infra/ is not available")


def load():  # noqa: ANN201
    spec = importlib.util.spec_from_file_location("check_pilot_isolation", SCRIPT)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


SECRETS = (
    "JWT_SECRET",
    "MYSQL_PASSWORD",
    "MYSQL_ROOT_PASSWORD",
    "REDIS_PASSWORD",
    "MINIO_ROOT_PASSWORD",
    "MINIO_SECRET_KEY",
    "MINIO_KMS_SECRET_KEY",
    "INTEGRATION_ENCRYPTION_KEY",
    "SHUFFLE_KEY",
)


def stack(tag: str, **extra: str) -> dict[str, str]:
    return {**{key: f"{tag}-{key.lower()}-value" for key in SECRETS}, **extra}


def pilot_stack(**extra: str) -> dict[str, str]:
    check = load()
    return {**stack("pilot"), **check.read_env(PILOT_EXAMPLE), **extra}


def test_the_example_pilot_stack_is_separated_from_a_default_main_stack():
    check = load()
    assert check.problems(stack("main"), pilot_stack()) == []


def test_the_pilot_must_process_media_on_the_device_only():
    check = load()
    for key, value in (
        ("PROCESSING_PROFILE", "SERVER_ASSISTED"),
        ("SESSION_RECORDING_ENABLED", "true"),
        ("LIVE_VIEW_ENABLED", "true"),
    ):
        found = check.problems(stack("main"), pilot_stack(**{key: value}))
        assert [item.split(":")[0] for item in found] == [key]


@pytest.mark.parametrize(
    "key",
    [
        "COMPOSE_PROJECT_NAME",
        "JWT_SECRET",
        "REFRESH_COOKIE_NAME",
        "MYSQL_PASSWORD",
        "MINIO_SECRET_KEY",
        "PROCTORING_SUBNET",
        "WEB_HTTPS_PUBLISH",
    ],
)
def test_shared_project_secret_cookie_network_or_port_is_reported(key):
    check = load()
    main = stack("main")
    shared = main.get(key) or check.DEFAULTS[key]
    found = check.problems(main, pilot_stack(**{key: shared}))
    assert found == [f"{key}: the same as in the main stack"]


def test_missing_secret_and_shared_external_storage_are_reported():
    check = load()
    found = check.problems(stack("main"), pilot_stack(JWT_SECRET=""))
    assert found == ["JWT_SECRET: not set for the pilot"]
    external = {"MINIO_ENDPOINT": "s3.university.example:9000"}
    found = check.problems({**stack("main"), **external}, pilot_stack(**external))
    assert found == ["MINIO_EVIDENCE_BUCKET: the same bucket on a shared object storage"]
    separate = pilot_stack(**external, MINIO_EVIDENCE_BUCKET="proctoring-pilot")
    assert check.problems({**stack("main"), **external}, separate) == []
    url = {"DATABASE_URL": "mysql+asyncmy://app@db.example/proctoring"}
    found = check.problems({**stack("main"), **url}, pilot_stack(**url))
    assert found == ["DATABASE_URL: the same database as the main stack"]


def test_the_report_names_settings_and_never_prints_values(tmp_path, capsys):
    check = load()
    main_file, pilot_file = tmp_path / "main.env", tmp_path / "pilot.env"
    secret = "s3cr3t-shared-value"
    main_file.write_text(
        "\n".join(f"{key}={value}" for key, value in stack("main", JWT_SECRET=secret).items()),
        encoding="utf-8",
    )
    pilot_file.write_text(
        "# comment\n"
        + "\n".join(f'{key}="{value}"' for key, value in pilot_stack(JWT_SECRET=secret).items()),
        encoding="utf-8",
    )
    assert check.main(["--main", str(main_file), "--pilot", str(pilot_file)]) == 1
    output = capsys.readouterr()
    assert "JWT_SECRET: the same as in the main stack" in output.err
    assert secret not in output.err + output.out
    pilot_file.write_text(
        "\n".join(f"{key}={value}" for key, value in pilot_stack().items()), encoding="utf-8"
    )
    assert check.main(["--main", str(main_file), "--pilot", str(pilot_file)]) == 0
    assert check.main(["--main", str(tmp_path / "absent.env"), "--pilot", str(pilot_file)]) == 2


def test_the_example_only_uses_settings_the_stack_knows():
    check = load()
    known = set()
    for line in (ROOT / ".env.example").read_text(encoding="utf-8").splitlines():
        if "=" in line and not line.startswith("# "):
            known.add(line.lstrip("#").split("=", 1)[0])
    assert set(check.read_env(PILOT_EXAMPLE)) <= known
