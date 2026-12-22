"""Recorded questions of the voice trial (plan HYB-08).

A voice trial opens only when every question of the dialogue has a recording in both languages.
The protocol freezes the file name and the SHA-256 of each recording, so the two reviewers sign
what the participant will hear, and the browser plays a file only if it is that very file. The
server holds and receives no sound: the recordings are static files of the web application, and
the answers of participants stay on their devices.

The key of a line is the digest of its language and text (`promptKey` in
`apps/web/src/speech/questionVoice.ts`): a changed text has no recording until it is made again.
"""

import hashlib
import re
from unicodedata import normalize

from app.studies.bank import LANGUAGES
from app.studies.graph import STAGES

# White space of JavaScript regular expressions, which differs from the one of Python.
_SPACE = re.compile(
    "[\t\n\x0b\x0c\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]+"
)
FILE = r"^(ru|kk)/[0-9a-f]{64}\.(ogg|mp3|wav|m4a)$"
# How the question reached the participant. DEVICE and UNAVAILABLE are deviations: the approved
# recording was not what the participant could hear.
QUESTION_DEVIATIONS = ("DEVICE", "UNAVAILABLE")


def prompt_key(language: str, text: str) -> str:
    line = _SPACE.sub(" ", normalize("NFC", text)).strip(" ")
    return hashlib.sha256(f"{language}\n{line}".encode()).hexdigest()


def spoken_items(bank: dict) -> list[str]:
    """The questions E, A, T and their neutral clarifications; the test and the works are read."""
    return sorted(code for code in bank["items"] if code[0] in STAGES)


def required(bank: dict) -> dict[str, str]:
    """Key of every line that needs a recording → «item.language» for messages."""
    return {
        prompt_key(language, bank["items"][code][language]): f"{code}.{language}"
        for code in spoken_items(bank)
        for language in LANGUAGES
    }


def accepted(bank: dict, lines: dict[str, dict]) -> dict[str, dict]:
    """The recordings of the lines of this bank; anything else is left out of the protocol."""
    result = {}
    for key, name in required(bank).items():
        line = lines.get(key)
        if line and line["file"].startswith(f"{name.rsplit('.', 1)[1]}/{key}."):
            result[key] = dict(file=line["file"], sha256=line["sha256"])
    return result


def missing(manifest: dict) -> list[str]:
    """Lines without an approved recording; empty for a protocol without voice."""
    if not manifest.get("voice_trial"):
        return []
    lines = manifest.get("voice_lines") or {}
    return sorted(name for key, name in required(manifest["bank"]).items() if key not in lines)


def approved_line(manifest: dict, item: str, language: str) -> dict | None:
    key = prompt_key(language, manifest["bank"]["items"][item][language])
    return (manifest.get("voice_lines") or {}).get(key)
