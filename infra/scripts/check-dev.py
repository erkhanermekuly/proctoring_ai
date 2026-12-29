"""Check the rendered Compose model without logging any secrets."""

import json
import sys
from ipaddress import IPv4Address
from pathlib import Path
from urllib.parse import urlsplit


def require(ok: bool, item: str) -> None:
    if not ok:
        raise SystemExit(f"Unsafe DEV configuration: {item}")


model = json.load(sys.stdin)
project = "kazutb-proctoring-dev"
require(model["name"] == project, "project")
services = model["services"]
lab = Path(".ops/dev-ad/lab.env").is_file()
if lab:
    require(model["networks"]["directory"]["internal"], "directory isolation")
    require(set(services["directory"]["networks"]) == {"directory"}, "isolated test domain")
    require("directory" in services["api"]["networks"], "directory API link")

require(
    set(services)
    == {
        "api",
        "web",
        "worker",
        "mysql",
        "redis",
        "minio",
        "minio-init",
        "migrate",
        "bootstrap",
        "llm",
        "question-ai",
    }
    | ({"directory"} if lab else set()),
    "services",
)
lan = Path(".ops/lan/enabled").is_file()
lan_files = {
    "/etc/nginx/tls/tls.crt": Path(".ops/lan/certs/tls.crt").resolve(),
    "/etc/nginx/tls/tls.key": Path(".ops/lan/certs/tls.key").resolve(),
    "/etc/nginx/conf.d/10-dev-access.conf": Path(".ops/lan/access.conf").resolve(),
}
if lan:
    require(services["web"]["environment"]["WEB_TLS"] == "on", "DEV TLS")
    require(services["api"]["environment"]["COOKIE_SECURE"] == "true", "secure cookie")
    require(services["api"]["environment"]["DEV_LAN_ORIGIN"] == "https://192.0.2.26:18090", "origin")
    require({v["target"] for v in services["web"]["volumes"]} == set(lan_files), "DEV mounts")
    acl = Path(".ops/lan/access.conf").read_text().splitlines()
    expected_acl = ["allow 127.0.0.1;", "allow 192.0.2.2;", "allow 192.0.2.26;"]
    extra_client = Path(".ops/lan/additional-client-ip")
    if extra_client.is_file():
        address = IPv4Address(extra_client.read_text().strip())
        expected_acl.append(f"allow {address};")
    require(acl == [*expected_acl, "deny all;"], "DEV access")
for section in ("networks", "volumes"):
    for key, resource in model[section].items():
        require(resource["name"] == f"{project}_{key}" and not resource.get("external"), section)
for network in ("edge", "backend"):
    require(model["networks"][network]["internal"], network)
for name, service in services.items():
    if name != "web":
        allowed = {"edge", "backend"}
        if lab and name in {"api", "directory"}:
            allowed.add("directory")
        require(set(service["networks"]) <= allowed, f"{name} network")
    else:
        require(set(service["networks"]) == {"edge", "ingress"}, "gateway networks")
    require(not service.get("privileged") and not service.get("network_mode"), name)
    expected = "no" if name in {"migrate", "minio-init", "bootstrap"} else "always"
    require(service.get("restart") == expected, f"{name} restart policy")
    ports = service.get("ports", [])
    if name == "web":
        require(
            len(ports) == 1
            and ports[0]["host_ip"] == ("192.0.2.26" if lan else "127.0.0.1")
            and str(ports[0]["published"]) == "18090"
            and ports[0]["target"] == (8443 if lan else 8080),
            name,
        )
    else:
        require(not ports, name)
    for mount in service.get("volumes", []):
        if mount["type"] == "bind":
            require(
                mount.get("read_only")
                and (
                    (
                        lan
                        and name == "web"
                        and lan_files.get(mount["target"]) == Path(mount["source"])
                    )
                    or (
                        lab
                        and name == "directory"
                        and mount["target"] == "/certs"
                        and Path(mount["source"]) == Path(".ops/dev-ad/certs").resolve()
                    )
                    or (
                        lab
                        and name == "api"
                        and mount["target"] == "/etc/proctoring/dev-ad.crt"
                        and Path(mount["source"]) == Path(".ops/dev-ad/certs/dc.crt").resolve()
                    )
                    or (
                        name == "llm"
                        and mount["target"] == "/models"
                        and Path(mount["source"]) == Path("models/llm").resolve()
                    )
                    or (
                        name == "mysql"
                        and Path(mount["source"]) == Path("infra/docker/mysql/initdb.d").resolve()
                    )
                    or (
                        name == "api"
                        and mount["target"] == "/app/dev_login.py"
                        and Path(mount["source"]) == Path("infra/docker/dev_login.py").resolve()
                    )
                ),
                "bind",
            )
    if name == "llm":
        require(
            service["image"] == "ghcr.io/ggml-org/llama.cpp:server@sha256:"
            "23fd59bc5e5b06ca68003a5772d441f0411fb723eeaff850b9111bcd2ac4fd33",
            "model image",
        )
        require(
            set(service["networks"]) == {"backend"} and not service.get("environment"),
            "model isolation",
        )
    elif name not in {"mysql", "redis"}:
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
    if name in {"api", "worker"}:
        require(env.get("POST_TEST_ENABLED") == "true", "post-test enabled")
    if name in {"api", "question-ai"}:
        require(env.get("AI_QUESTIONS_BASE_URL") == "http://llm:8080/v1", "local question model")
    if name == "question-ai":
        require(set(service["networks"]) == {"backend"}, "local generator network")
        require(not env.get("AI_QUESTIONS_API_KEY"), "no external key")
        require(env.get("AI_QUESTIONS_MODEL") == "qwen2.5:3b", "local model alias")
    if name in {"api", "worker", "bootstrap", "question-ai"}:
        require(
            env["JWT_ISSUER"] == "kazutb-dev" and env["APP_ENV"] == "development", "environment"
        )
        require(
            env["MINIO_ENDPOINT"] == "minio:9000"
            and env["MINIO_EVIDENCE_BUCKET"] == "proctoring-dev-evidence",
            "storage",
        )
    if lab and name == "api":
        require(
            env["AD_HOST"] == "dc.ad.dev.example.edu"
            and env["AD_PORT"] == "636"
            and env["AD_CA_CERT_FILE"] == "/etc/proctoring/dev-ad.crt"
            and env["AD_ORGANIZATION_SLUG"] == "university"
            and env["AD_BIND_PASSWORD"] == services["directory"]["environment"]["LAB_READER"],
            "synthetic LDAPS only",
        )
    else:
        require(not env.get("AD_HOST") and not env.get("AD_BIND_PASSWORD"), "directory")
args = services["web"]["build"]["args"]
require(args.get("VITE_DEV_INSTANCE") == "true", "DEV title")
require(not any(key.startswith("VITE_DEMO_") for key in args), "demo")
print("DEV configuration OK")
