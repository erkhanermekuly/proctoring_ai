"""Check the rendered Compose model without logging any secrets."""

import json
import sys
from pathlib import Path
from urllib.parse import urlsplit


def require(ok: bool, item: str) -> None:
    if not ok:
        raise SystemExit(f"Unsafe DEV configuration: {item}")


model = json.load(sys.stdin)
project = "kazutb-proctoring-dev"
require(model["name"] == project, "project")
services = model["services"]
require(
    set(services)
    == {"api", "web", "worker", "mysql", "redis", "minio", "minio-init", "migrate", "bootstrap"},
    "services",
)
for section in ("networks", "volumes"):
    for key, resource in model[section].items():
        require(resource["name"] == f"{project}_{key}" and not resource.get("external"), section)
for network in ("edge", "backend"):
    require(model["networks"][network]["internal"], network)
for name, service in services.items():
    if name != "web":
        require(set(service["networks"]) <= {"edge", "backend"}, f"{name} network")
    else:
        require(set(service["networks"]) == {"edge", "ingress"}, "gateway networks")
    require(not service.get("privileged") and not service.get("network_mode"), name)
    expected = "no" if name in {"migrate", "minio-init", "bootstrap"} else "always"
    require(service.get("restart") == expected, f"{name} restart policy")
    ports = service.get("ports", [])
    if name == "web":
        require(
            len(ports) == 1
            and ports[0]["host_ip"] == "127.0.0.1"
            and str(ports[0]["published"]) == "18090"
            and ports[0]["target"] == 8080,
            name,
        )
    else:
        require(not ports, name)
    for mount in service.get("volumes", []):
        if mount["type"] == "bind":
            require(
                name == "mysql"
                and mount.get("read_only")
                and Path(mount["source"]) == Path("infra/docker/mysql/initdb.d").resolve(),
                "bind",
            )
    if name not in {"mysql", "redis"}:
        require(service["image"].startswith("kazutb-dev-"), "image")
    env = service.get("environment", {})
    for key, host in (
        ("DATABASE_URL", "mysql"),
        ("MIGRATION_DATABASE_URL", "mysql"),
        ("REDIS_URL", "redis"),
    ):
        if key in env:
            url = urlsplit(env[key])
            require(
                url.hostname == host and (host != "mysql" or url.path == "/proctoring_dev"), key
            )
    if name in {"api", "worker", "bootstrap"}:
        require(
            env["JWT_ISSUER"] == "kazutb-dev" and env["APP_ENV"] == "development", "environment"
        )
        require(
            env["MINIO_ENDPOINT"] == "minio:9000"
            and env["MINIO_EVIDENCE_BUCKET"] == "proctoring-dev-evidence",
            "storage",
        )
        require(not env.get("AD_HOST") and not env.get("AD_BIND_PASSWORD"), "directory")
args = services["web"]["build"]["args"]
require(not any(key.startswith("VITE_DEMO_") for key in args), "demo")
print("DEV configuration OK")
