"""The participant of the stand: Chromium in the gateway's network, observed from three sides.

The browser signs in to the TLS origin like a student, with a simulated camera. Its own record and
HAR files, a trace of the packets that leave its network interface and the gateway log of the stand
are compared by tests/stand_network.py.
"""

import base64
import json
import os
import subprocess
import time
from pathlib import Path

from tests.stand.deployment import HOST, NETWORK, ORIGIN, PARTICIPANT_IP, ROOT, Account, Stand, run

BROWSER, TRACE = "proctoring-stand-participant", "proctoring-stand-trace"
LIMITS = ("--cpus=2", "--memory=1700m", "--memory-swap=1700m", "--oom-score-adj=1000")


def trust(stand: Stand) -> Path:
    """A certificate database with the CA of the stand: the browser checks TLS for real."""
    folder = stand.work / "nssdb"
    if not (folder / "cert9.db").exists():
        run(ROOT / "tests" / "e2e" / "scripts" / "make-nssdb.sh", stand.certs / "ca.crt", folder)
    return folder


def image() -> str:
    return f"{os.environ['STAND_API_IMAGE']}:{os.environ['STAND_TAG']}"


def start_trace(target: Path) -> subprocess.Popen:
    here = Path(__file__).parent / "trace.py"
    command = ["docker", "run", "--rm", "--name", TRACE, "--network", f"container:{BROWSER}"]
    command += ["--cap-drop", "ALL", "--cap-add", "NET_RAW", "--user", "0", "--memory=64m"]
    command += ["--oom-score-adj=1000", "-v", f"{here}:/trace.py:ro", "--entrypoint", "python"]
    with target.open("w") as output:  # a file, because a full pipe would stop the trace
        child = subprocess.Popen([*command, image(), "-I", "/trace.py"], stdout=output)  # noqa: S603
    deadline = time.time() + 30
    while not target.read_text():
        assert time.time() < deadline and child.poll() is None, "the trace did not start"
        time.sleep(0.1)
    return child


def network(up: bool) -> None:
    """The cable of the participant: the container loses and gets back its interface."""
    if up:
        run("docker", "network", "connect", "--ip", PARTICIPANT_IP, NETWORK, BROWSER)
    else:
        run("docker", "network", "disconnect", "--force", NETWORK, BROWSER)


def attend(
    stand: Stand, student: Account, scenario: str, out: Path, *, on_step, staff, reference
) -> dict:  # noqa: ANN001
    """One attempt from the sign-in to the sign-out. ``on_step`` runs after each step while the
    browser waits; ``staff`` and ``reference`` are what the staff in the room does."""
    out.mkdir(parents=True, exist_ok=True)
    pictures = ROOT / "tests/e2e/fixtures-data"
    mounts = {
        os.environ["PHD_MODULES"]: "/work/node_modules:ro",
        str(ROOT / "tests/e2e/scripts/local-session.cjs"): "/work/run.cjs:ro",
        str(pictures / "face.jpg"): "/work/face.jpg:ro",
        str(pictures / "phone1.jpg"): "/work/phone.jpg:ro",
        str(trust(stand)): "/tmp/.pki/nssdb",  # noqa: S108
        str(out): "/out",
    }
    command = ["docker", "run", "--rm", "-i", "--name", BROWSER, *LIMITS]
    command += ["--network", NETWORK, "--ip", PARTICIPANT_IP, "--shm-size=512m"]
    command += ["--user", f"{os.getuid()}:{os.getgid()}", "-e", "HOME=/tmp"]
    command += ["-e", "EXAM_TITLE=Mathematics Exam", "-e", f"SCENARIO={scenario}"]
    command += ["-e", f"STAND_ORIGIN={ORIGIN}", "-e", f"STAND_LOGIN={student.email}"]
    command += ["-e", "STAND_PASSWORD"]
    for source, target in mounts.items():
        command += ["-v", f"{source}:{target}"]
    command += ["-w", "/work", "--entrypoint", "node", os.environ["PHD_BROWSER"], "run.cjs"]
    result, packets, trace = {}, [], None
    moments = {"begin": time.time()}
    with subprocess.Popen(  # noqa: S603
        command,
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        text=True,
        bufsize=1,
        env={**os.environ, "STAND_PASSWORD": student.password},
    ) as child:
        try:
            for line in child.stdout:
                message = json.loads(line)
                reply = {}
                if message["op"] == "ready":
                    trace = start_trace(out / "packets.jsonl")
                elif message["op"] == "capture":
                    result = message
                elif message["op"] == "code":
                    reply = {"code": student.code()}
                elif message["op"] == "session":
                    reply = {"id": latest_session(stand, student)}
                elif message["op"] == "network":
                    network(message["up"])
                    moments["network up" if message["up"] else "network down"] = time.time()
                elif message["op"] == "reference":
                    reference(latest_session(stand, student))
                elif message["op"] == "confirm":
                    reply = {"status": staff(message["code"])}
                elif message["op"] == "step":
                    moments[message["name"]] = message["at"] / 1000
                    on_step(message["name"], student)
                elif message["op"] == "closed":
                    run("docker", "stop", "--time", "5", TRACE, check=False)
                    if trace:
                        trace.wait(timeout=30)
                        lines = (out / "packets.jsonl").read_text().splitlines()
                        packets = [json.loads(row) for row in lines[1:]]
                print(json.dumps(reply), file=child.stdin, flush=True)
            code = child.wait(timeout=60)
        finally:
            for name in (TRACE, BROWSER):
                run("docker", "rm", "-f", name, check=False)
    moments["end"] = time.time()
    capture = result.get("capture") or {}
    # Synthetic accounts of a removed stand; still nothing of this is published.
    (out / "capture.json").write_text(json.dumps(capture, ensure_ascii=False, indent=1))
    assert code == 0 and not result.get("failed"), (result.get("failed"), capture.get("steps"))
    return dict(
        capture=capture, packets=packets, moments=moments, har=hars(out), host=HOST, out=out
    )


def latest_session(stand: Stand, student: Account) -> str:
    query = (
        f"SELECT id FROM exam_sessions WHERE student_id = '{student.id}' "  # noqa: S608
        "ORDER BY created_at DESC LIMIT 1"
    )
    return stand.sql(query)[0][0]


def hars(out: Path) -> dict[str, dict]:
    """HAR files with the request bodies inside, as DevTools saves them.

    Playwright keeps the bodies in files next to the HAR; the responses (models of tens of
    megabytes) stay there."""
    found = {}
    for path in sorted(out.glob("session-*.har")):
        har = json.loads(path.read_text(encoding="utf-8"))
        for entry in har["log"]["entries"]:
            post = entry["request"].get("postData")
            if post and post.get("_file"):
                body = (out / post.pop("_file")).read_bytes()
                try:
                    post["text"] = body.decode()
                except UnicodeDecodeError:
                    post.update(text=base64.b64encode(body).decode(), encoding="base64")
        path.write_text(json.dumps(har))
        found[path.name] = har
    return found
