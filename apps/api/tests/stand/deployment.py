"""The closed stand of the network acceptance: start, accounts, evidence, removal (HYB-06).

A real installation (compose.yml and the images under test) in two internal Docker networks with
nothing published on the host; see infra/docker/compose.stand.yml. The host reaches the containers
through the bridge, the participant's browser is a container in the network of the gateway.
"""

import importlib.util
import json
import os
import secrets
import shutil
import ssl
import subprocess
import tarfile
import time
from pathlib import Path

import httpx

from app.mfa import current_step, totp_code
from tests.conftest import bearer

ROOT = Path(__file__).resolve().parents[4]
API = "/api/v1"
HOST = "pilot.stand.test"
ORIGIN = f"https://{HOST}:8443"
EDGE, BACKEND = "172.31.200", "172.31.201"
WEB_IP, PARTICIPANT_IP = f"{EDGE}.10", f"{EDGE}.50"
PROJECT = "proctoring-stand-hyb06"
NETWORK = f"{PROJECT}_edge"
SERVICES = ("web", "api", "worker", "mysql", "redis", "minio")
# The production stack of this project may live on the same host: the stand starts only when
# there is room for it.
NEEDED_MEMORY_MB, NEEDED_DISK_GB = 2600, 3


def script(name: str):  # noqa: ANN201
    path = ROOT / "infra" / "scripts" / f"{name}.py"
    spec = importlib.util.spec_from_file_location(name.replace("-", "_"), path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def run(*command, check=True, **options):  # noqa: ANN001, ANN201
    options.setdefault("text", True)
    result = subprocess.run([*map(str, command)], capture_output=True, check=False, **options)  # noqa: S603
    if check and result.returncode:
        tail = f"{result.stdout}\n{result.stderr}"[-3000:]
        raise RuntimeError(f"{' '.join(map(str, command[:12]))}: {result.returncode}\n{tail}")
    return result


def room() -> None:
    memory = dict(
        line.split(":", 1) for line in Path("/proc/meminfo").read_text().splitlines() if ":" in line
    )
    free = int(memory["MemAvailable"].split()[0]) // 1024
    disk = shutil.disk_usage("/").free // 1024**3
    if free < NEEDED_MEMORY_MB or disk < NEEDED_DISK_GB:
        raise RuntimeError(f"no room for the stand: {free} MB of memory, {disk} GB of disk")


class Account:
    """A synthetic user: signs in with the password and, when enabled, with a TOTP code."""

    def __init__(self, stand: "Stand", email: str, password: str) -> None:
        self.stand, self.email, self.password = stand, email, password
        self.id = self.secret = self._tokens = None
        self.step = 0
        self.at = 0.0

    def code(self) -> str:
        """The next unused code: the server accepts each 30-second step once."""
        while current_step() <= self.step:
            time.sleep(0.5)
        self.step = current_step()
        return totp_code(self.secret, self.step)

    def sign_in(self) -> dict:
        reply = self.stand.http.post(
            f"{API}/auth/login",
            json=dict(organization_slug="university", email=self.email, password=self.password),
        )
        assert reply.status_code == 200, reply.text
        tokens = reply.json()
        if tokens.get("mfa_required") and "mfa_token" in tokens:
            reply = self.stand.http.post(
                f"{API}/auth/mfa/verify",
                json=dict(mfa_token=tokens["mfa_token"], code=self.code()),
            )
            assert reply.status_code == 200, reply.text
            tokens = reply.json()
        self._tokens, self.at = tokens, time.time()
        self.stand.http.cookies.clear()
        return tokens

    @property
    def tokens(self) -> dict:
        """An access token lives for 15 minutes, as in a real installation."""
        return self._tokens if time.time() - self.at < 600 else self.sign_in()

    def enable_mfa(self) -> None:
        setup = self.stand.http.post(f"{API}/account/mfa/setup", headers=bearer(self.tokens))
        assert setup.status_code == 200, setup.text
        self.secret = setup.json()["secret"]
        done = self.stand.http.post(
            f"{API}/account/mfa/enable", headers=bearer(self.tokens), json={"code": self.code()}
        )
        assert done.status_code == 200, done.text
        self.sign_in()


class Stand:
    def __init__(self, work: Path, profile: str, *, pad_stub: bool = False, **settings) -> None:
        self.work, self.profile = work, profile
        self.env_file, self.certs = work / "stand.env", work / "certs"
        self.settings = {
            "COMPOSE_PROJECT_NAME": PROJECT,
            "PROCESSING_PROFILE": profile,
            "SESSION_RECORDING_ENABLED": "false",
            "LIVE_VIEW_ENABLED": "false",
            "PILOT_PAUSED": "false",
            "API_IMAGE": os.environ["STAND_API_IMAGE"],
            "WEB_IMAGE": os.environ["STAND_WEB_IMAGE"],
            "APP_VERSION": os.environ["STAND_TAG"],
            "STAND_APP": "stand_app:app" if pad_stub else "app.main:app",
            "STAND_HOST": HOST,
            "WEB_TLS_DIR": str(self.certs),
            "WEB_PUBLIC_HTTPS_PORT": "8443",
            "WEB_HTTPS_PUBLISH": "127.0.0.1:18443",  # removed by the overlay
            "WEB_HTTP_PUBLISH": "127.0.0.1:18080",
            "WEB_IPV4_ADDRESS": WEB_IP,
            "PROCTORING_SUBNET": f"{EDGE}.0/24",
            "PROCTORING_BACKEND_SUBNET": f"{BACKEND}.0/24",
            "PROCTORING_MONITORING_SUBNET": "172.31.202.0/24",
            "REFRESH_COOKIE_NAME": "proctoring_stand_refresh",
            "JWT_ISSUER": "proctoring-stand-api",
            "MYSQL_MEMORY_LIMIT": "700M",
            "MYSQL_INNODB_BUFFER_POOL_SIZE": "64M",
            "MYSQL_MAX_CONNECTIONS": "80",
            "REDIS_MEMORY_LIMIT": "64M",
            "REDIS_MAXMEMORY": "32mb",
            "MINIO_MEMORY_LIMIT": "256M",
            "API_MEMORY_LIMIT": "600M",
            "WORKER_MEMORY_LIMIT": "256M",
            "WEB_MEMORY_LIMIT": "64M",
            "DB_POOL_SIZE": "5",
            "DB_MAX_OVERFLOW": "10",
            "WORKER_INTERVAL_SECONDS": "20",
            **settings,
        }
        self.http: httpx.Client | None = None
        self.logs: dict[str, str] = {}
        self.replaced = ""

    # --- compose -----------------------------------------------------------------------------

    def compose(self, *arguments, **options):  # noqa: ANN002, ANN003, ANN201
        files = ("compose.yml", "compose.stand.yml")
        chosen = [item for name in files for item in ("-f", ROOT / "infra" / "docker" / name)]
        base = ("docker", "compose", "--env-file", self.env_file, "-p", PROJECT, *chosen)
        # Variables of the caller's shell must not reach the stand: the env file is the only source.
        clean = {k: v for k, v in os.environ.items() if k in ("PATH", "HOME", "DOCKER_HOST")}
        clean.update(options.pop("extra_env", {}))
        return run(*base, *arguments, env=clean, **options)

    def write_env(self) -> None:
        if not self.env_file.exists():
            run(ROOT / "infra" / "scripts" / "generate-env.sh", self.env_file)
            self.generated = self.env_file.read_text()
        lines = [f"{key}={value}" for key, value in self.settings.items()]
        self.env_file.write_text(self.generated + "\n" + "\n".join(lines) + "\n")
        self.env_file.chmod(0o600)

    def up(self) -> None:
        room()
        self.write_env()
        run(
            ROOT / "infra" / "tls" / "make-dev-cert.sh",
            *("--out", self.certs, "--dns", HOST, "--ip", WEB_IP),
        )
        (self.certs / "tls.key").chmod(0o644)  # throw-away key, readable by uid 101 of nginx
        self.compose("up", "-d", "--no-build", "--pull", "never", "--wait", "--wait-timeout", "300")
        context = ssl.create_default_context(cafile=str(self.certs / "ca.crt"))
        self.tls = context
        self.http = httpx.Client(
            base_url=f"https://{WEB_IP}:8443",
            headers={"Host": f"{HOST}:8443", "Origin": ORIGIN},
            verify=context,
            timeout=60,
            # nginx may close an HTTP/1.1 connection after a refused upload: no reuse here.
            limits=httpx.Limits(max_keepalive_connections=0),
        )
        self.accounts()

    def restart_api(self, **settings: str) -> None:
        """The API with changed settings, as an operator applies them; attempts stay in MySQL."""
        self.keep_logs(replaced=True)
        self.settings.update(settings)
        self.write_env()
        self.compose(
            *("up", "-d", "--no-build", "--no-deps", "--wait", "--wait-timeout", "120"),
            *("--force-recreate", "api"),
        )
        deadline = time.time() + 60
        while time.time() < deadline:
            # nginx asks the DNS of Docker for the new address of the API every 10 seconds.
            if self.http.get(f"{API}/health").status_code == 200:
                return
            time.sleep(1)
        raise RuntimeError("the gateway does not see the new API")

    def switch_version(self, tag: str) -> str:
        """API, worker and gateway of another release over the same data, as in a rollback.

        The schema stays: nothing is downgraded. Returns the revision the images carry."""
        self.keep_logs(replaced=True)
        self.settings["APP_VERSION"] = tag
        self.write_env()
        self.compose(
            *("up", "-d", "--no-build", "--no-deps", "--wait", "--wait-timeout", "180"),
            *("--force-recreate", "api", "worker", "web"),
        )
        assert self.http.get(f"{API}/health").status_code == 200
        key = '{{index .Config.Labels "org.opencontainers.image.revision"}}'
        return run("docker", "inspect", "-f", key, self.container("api")).stdout.strip()

    def refuses_to_start(self, **settings: str) -> str:
        """Output of an API that must stop at once with an incompatible configuration."""
        extra = [item for pair in settings.items() for item in ("-e", "=".join(pair))]
        result = self.compose(
            "run", "--rm", "-T", "--no-deps", *extra, "api", check=False, timeout=90
        )
        assert result.returncode not in (0, None), settings
        return result.stdout + result.stderr

    def keep_logs(self, *, replaced: bool = False) -> None:
        """Reads the logs again; those of an API that is about to be replaced are kept."""
        for service in SERVICES:
            text = self.compose(
                "logs", "--no-color", "--no-log-prefix", service, check=False
            ).stdout
            self.logs[service] = (self.replaced if service == "api" else "") + text
        if replaced:
            self.replaced = self.logs["api"]

    def down(self) -> None:
        if self.http:
            self.http.close()
        self.compose("down", "-v", "--remove-orphans", "--timeout", "10", check=False)

    # --- accounts ----------------------------------------------------------------------------

    def accounts(self) -> None:
        first = secrets.token_urlsafe(18)
        self.compose(
            *("--profile", "bootstrap", "run", "--rm", "-T", "--no-deps"),
            *("-e", "BOOTSTRAP_ADMIN_PASSWORD", "bootstrap"),
            extra_env={"BOOTSTRAP_ADMIN_PASSWORD": first},
        )
        self.admin = Account(self, "admin@example.edu", first)
        self.admin.sign_in()
        fresh = secrets.token_urlsafe(18)
        changed = self.http.post(
            f"{API}/account/password",
            headers=bearer(self.admin.tokens),
            json={"new_password": fresh},
        )
        assert changed.status_code == 200, changed.text
        self.admin.password, self.admin._tokens = fresh, changed.json()
        self.admin.enable_mfa()
        self.teacher = self.user("teacher", "TEACHER")
        self.proctor = self.user("proctor", "PROCTOR")

    def user(self, name: str, role: str) -> Account:
        account = Account(self, f"{name}@example.edu", secrets.token_urlsafe(18))
        created = self.http.post(
            f"{API}/admin/users",
            headers=bearer(self.admin.tokens),
            json=dict(
                email=account.email,
                full_name=f"Synthetic {name.title()}",
                password=account.password,
                role_codes=[role],
                must_change_password=False,
            ),
        )
        assert created.status_code == 201, created.text
        account.id = created.json()["id"]
        account.sign_in()
        if role == "STUDENT":
            account.enable_mfa()  # mandatory for students in the local profiles
        return account

    # --- what the stand keeps -----------------------------------------------------------------

    def sql(self, query: str) -> list[list[str]]:
        command = 'MYSQL_PWD="$MYSQL_ROOT_PASSWORD" exec mysql -uroot -N -B proctoring'
        reply = self.compose("exec", "-T", "mysql", "sh", "-c", command, input=query)
        return [line.split("\t") for line in reply.stdout.splitlines()]

    def count(self, table: str) -> int:
        return int(self.sql(f"SELECT COUNT(*) FROM {table}")[0][0])  # noqa: S608 - fixed names

    def media(self) -> dict[str, int]:
        """Rows and objects that could hold media of a student, straight from MySQL and MinIO."""
        tables = ("evidence_artifacts", "identity_checks", "media_files", "face_references")
        found = {table: self.count(table) for table in tables}
        files = self.compose(
            *("exec", "-T", "minio", "sh", "-c"),
            "find /data -type f -not -path '/data/.minio.sys/*' | wc -l",
        )
        return {**found, "objects": int(files.stdout)}

    def container(self, service: str) -> str:
        return self.compose("ps", "-q", service).stdout.strip()

    def places_with(self, needles: dict[str, bytes]) -> dict[str, list[str]]:
        """Where the stand holds one of ``needles``: volumes, temporary files, changed files, logs.

        The binary log of MySQL, the append-only file of Redis and the objects of MinIO are files
        of the volumes, so they are read too."""
        found: dict[str, list[str]] = {name: [] for name in needles}
        scanned = {"files": 0, "bytes": 0}
        overlap = max(map(len, needles.values()))

        def look(where: str, stream) -> None:  # noqa: ANN001
            tail = b""
            scanned["files"] += 1
            while block := stream.read(4 * 1024 * 1024):
                scanned["bytes"] += len(block)
                window = tail + block
                for name, needle in needles.items():
                    if needle in window and where not in found[name]:
                        found[name].append(where)
                tail = window[-overlap:]

        def archive(where: str, *command: str) -> None:
            with subprocess.Popen(  # noqa: S603
                command, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL
            ) as child:
                try:
                    with tarfile.open(fileobj=child.stdout, mode="r|") as tar:
                        for member in tar:
                            if member.isfile():
                                look(f"{where}:{member.name}", tar.extractfile(member))
                except tarfile.ReadError:
                    if where.endswith("(required)"):
                        raise
                child.stdout.read()

        volumes = dict(mysql="/var/lib/mysql", redis="/data", minio="/data")
        for service, path in volumes.items():
            archive(f"{service}{path}", "docker", "cp", f"{self.container(service)}:{path}", "-")
        for service in SERVICES:
            box = self.container(service)
            changed = run("docker", "diff", box).stdout.splitlines()
            for line in changed:
                kind, path = line.split(" ", 1)
                if kind in "AC" and not path.startswith(("/proc", "/sys", "/dev")):
                    is_file = run("docker", "exec", box, "test", "-f", path, check=False)
                    if is_file.returncode == 0:
                        archive(f"{service}:changed", "docker", "cp", f"{box}:{path}", "-")
            archive(f"{service}:/tmp", "docker", "exec", box, "tar", "-cf", "-", "/tmp")  # noqa: S108
            # Deleted temporary files that a process still holds open.
            held = run(
                *("docker", "exec", box, "sh", "-c"),
                "ls -l /proc/1/fd 2>/dev/null | grep -i '(deleted)' || true",
            ).stdout.strip()
            if held and service in ("api", "web"):
                found.setdefault("held", []).append(f"{service}: {held}")
        self.keep_logs()
        for service, text in self.logs.items():
            for name, needle in needles.items():
                if needle.decode("latin-1") in text:
                    found[name].append(f"log of {service}")
        self.scanned = scanned
        return found

    def gateway(self) -> list[dict]:
        self.keep_logs()
        return script("check-local-traffic").gateway_lines(self.logs["web"])[0]

    def versions(self) -> dict[str, str]:
        def label(image: str) -> str:
            key = '{{index .Config.Labels "org.opencontainers.image.revision"}} {{.Id}}'
            return run("docker", "image", "inspect", "-f", key, image).stdout.strip()

        tag = os.environ["STAND_TAG"]
        nginx = self.compose("exec", "-T", "web", "nginx", "-v", check=False)
        return dict(
            api=label(f"{os.environ['STAND_API_IMAGE']}:{tag}"),
            web=label(f"{os.environ['STAND_WEB_IMAGE']}:{tag}"),
            mysql=self.sql("SELECT VERSION()")[0][0],
            nginx=nginx.stderr.strip(),
            migration=self.sql("SELECT version_num FROM alembic_version")[0][0],
            policy=self.http.get(f"{API}/processing-policy").text,
        )


def dump(path: Path, value) -> None:  # noqa: ANN001
    path.write_text(json.dumps(value, ensure_ascii=False, indent=2, default=str))
