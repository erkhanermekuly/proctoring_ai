"""Opt-in Chromium run of the voice trial of the study (plan HYB-08, criterion H08).

    PHD_DIST=<build with VITE_STUDY_RELEASE=true> PHD_MODULES=.../node_modules \
    PHD_BROWSER=<Playwright image> PHD_VOICE=<API image of the voice target> \
    pytest -s apps/api/tests/browser_voice.py

The browser has no network. Its microphone plays a synthetic voice (Piper, RU) and the Whisper
model of the bundle recognizes it on the page. The recordings of the questions are synthetic as
well: they show how the approval works, not how the approved lines will sound. Nothing here
measures the quality of recognition; Kazakh is not spoken in this run.
"""

import base64
import json
import os
import subprocess
from pathlib import Path

import pytest

from app.studies.bank import template
from app.studies.voice import required
from tests.conftest import bearer
from tests.helpers_study import stored

ROOT = Path(__file__).resolve().parents[3]
NEEDED = ("PHD_DIST", "PHD_MODULES", "PHD_BROWSER", "PHD_VOICE")
ANSWER = "Левая таблица сохраняет все строки."


def speak(text: str) -> bytes:
    """Synthetic speech from the voice image, without a network."""
    command = ["docker", "run", "--rm", "--network", "none", "-i", "--entrypoint", "python"]
    command += [os.environ["PHD_VOICE"], "-m", "app.neural_voice"]
    made = subprocess.run(command, input=text.encode(), capture_output=True, check=True)  # noqa: S603
    assert made.stdout.startswith(b"RIFF")
    return made.stdout


def record_lines(folder: Path) -> dict:
    """Files and manifest.json for every line, made with the script of the methodologist."""
    bank, sheet = template(), []
    voice = speak("Прочитайте вопрос на экране и ответьте своими словами.")
    for key, name in required(bank).items():
        item, language = name.rsplit(".", 1)
        (folder / language).mkdir(exist_ok=True)
        (folder / language / f"{key}.wav").write_bytes(voice)
        sheet.append(dict(item=item, language=language, text=bank["items"][item][language]))
    lines = folder.parent / "lines.json"
    lines.write_text(json.dumps(sheet, ensure_ascii=False))
    script = ROOT / "apps/web/scripts/prompt-audio.mjs"
    for arguments in (["manifest", folder], ["check", lines, folder]):
        subprocess.run(["node", script, *arguments], check=True, capture_output=True)  # noqa: S603, S607
    return json.loads((folder / "manifest.json").read_text())["lines"]


@pytest.mark.skipif(
    not all(os.environ.get(name) for name in NEEDED), reason="Opt-in Docker and Chromium run"
)
def test_browser_voice(
    client, study, student_tokens, teacher_tokens, admin_tokens, session_factory, tmp_path
):
    out = Path(os.environ.get("PHD_OUT") or tmp_path / "out")
    prompts = tmp_path / "prompts"
    out.mkdir(parents=True, exist_ok=True)
    prompts.mkdir()
    lines = record_lines(prompts)
    active = study.open_pilot("B", voice_trial=True, voice_seconds=10, voice_lines=lines)
    joined = study.send(student_tokens, "join", active, consent=True, voice_consent=True)
    study.pass_test(student_tokens)
    # The file of A01 is replaced after the approval.
    altered = next(key for key, name in required(template()).items() if name == "A01.ru")
    (prompts / "ru" / f"{altered}.wav").write_bytes(speak("Правильный ответ три."))
    mic = tmp_path / "mic.wav"
    mic.write_bytes(speak(ANSWER))

    mounts = {
        os.environ["PHD_DIST"]: "/dist:ro",
        os.environ["PHD_MODULES"]: "/work/node_modules:ro",
        str(ROOT / "tests/e2e/scripts/voice-session.cjs"): "/work/run.cjs:ro",
        str(prompts): "/prompts:ro",
        str(mic): "/work/mic.wav:ro",
        str(out): "/out",
    }
    image = os.environ["PHD_BROWSER"]
    assert not image.startswith("-")
    command = ["docker", "run", "--rm", "-i", "--network", "none", "--cpus=2", "--memory=2g"]
    command += ["--oom-score-adj=1000", "--user", f"{os.getuid()}:{os.getgid()}", "-e", "HOME=/tmp"]
    for source, target in mounts.items():
        command += ["-v", f"{source}:{target}"]
    command += ["-w", "/work", "--entrypoint", "node", image, "run.cjs"]
    users = dict(student=student_tokens, reviewer=admin_tokens)
    result = {}
    with subprocess.Popen(  # noqa: S603 - fixed Docker command, explicit local test image
        command, stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True, bufsize=1
    ) as child:
        for line in child.stdout:
            message = json.loads(line)
            reply = {}
            if message["op"] == "result":
                result = message["result"]
            else:
                path = message["path"]
                studies = path.startswith("/api/v1/studies")
                headers = dict(bearer(users[message["who"]]))
                if message["type"]:
                    headers["Content-Type"] = message["type"]
                response = (study.http if studies else client).request(
                    message["method"],
                    path.removeprefix("/api/v1") if studies else path,
                    headers=headers,
                    content=base64.b64decode(message["body"]) or None,
                )
                kind = response.headers.get("content-type", "application/json")
                reply = dict(
                    status=response.status_code,
                    headers={"content-type": kind},
                    body=base64.b64encode(response.content).decode(),
                )
            print(json.dumps(reply), file=child.stdin, flush=True)
        code = child.wait(timeout=60)
    assert code == 0, result.get("steps")
    assert (result["lines"], result["recorded"]) == (16, 16)

    # The speech was recognized on the page; the draft and the sound stayed there.
    assert result["heard"].strip(), "nothing was recognized"
    requests = result["requests"]
    first_word = result["heard"].split()[0]
    assert not [x for x in result["beforeConfirmation"] if first_word in x["body"]]
    assert not [x for x in result["beforeConfirmation"] if x["path"].endswith("/commands")]
    assert result["uses"] == [], result["uses"]
    for item in requests:
        assert not item.get("foreign"), item
        assert item["type"] in ("", "application/json"), item
        assert item["length"] < 4096, item
        for sign in ("RIFF", "data:audio", "base64", "transcript"):
            assert sign not in item["body"], item
    sent = [
        json.loads(x["body"])
        for x in requests
        if x["path"].endswith("/studies/commands") and x["who"] == "student"
    ]
    assert [(x["answer_method"], x["question_voice"]) for x in sent] == [
        ("VOICE_CONFIRMED", "RECORDED"),
        ("TEXT", "UNAVAILABLE"),
        ("TEXT_FALLBACK", "NOT_PLAYED"),
    ]
    # The corrected text was sent once and as the student left it.
    assert sent[0]["text"] == f"{result['heard']} исправлено".strip()
    # No sound, transcript or command stays in the browser; the cache holds the model only.
    assert set(result["left"]["databases"].values()) <= {0}, result["left"]
    assert all(name.startswith("local-speech-") for name in result["left"]["caches"])

    data = stored(session_factory, joined["id"])
    assert [(x["type"], x["item"], x["method"]) for x in data["deviations"]] == [
        ("QUESTION_FORMAT", "A01", "UNAVAILABLE"),
        ("INPUT_FORMAT", "A01", "TEXT"),
        ("INPUT_FORMAT", "T01", "TEXT_FALLBACK"),
    ]
    print(json.dumps({k: result[k] for k in ("steps", "heard", "played", "left")}, indent=2))
    print("requests:", len(requests))
