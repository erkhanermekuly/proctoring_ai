#!/usr/bin/env python3
"""Check the traffic of a LOCAL_ONLY stand for student media (plan T01 and T02).

    infra/scripts/check-local-traffic.py --gateway-log web.log
    infra/scripts/check-local-traffic.py --gateway-log web.log --since 2027-02-01T09:00:00+05:00 \\
        --har session.har --origin https://pilot.example.edu

In LOCAL_ONLY camera, microphone, screen and biometrics stay on the student's device. The
script reads what the stand recorded and names every request that carried, or could carry,
student media to the server:

* the gateway log (`docker compose logs web`, JSON lines of apps/web/nginx.conf): a media route
  that was answered instead of refused, and a request body larger than an answer or an event
  batch can be;
* a HAR file saved from the browser of the participant (DevTools, "Save all as HAR with
  content"): a media content type, an embedded image or audio, a numeric array of samples, a
  binary WebSocket frame, a request to another host.

A HAR does not show WebRTC: open chrome://webrtc-internals during the session (no peer
connection may appear) and run apps/api/tests/browser_local_only.py, which watches the
interfaces themselves. Nothing from the files is printed except methods, paths and statuses.

Exit code 0 — nothing found; 1 — findings; 2 — a file cannot be read.
"""

from __future__ import annotations

import argparse
import base64
import binascii
import json
import re
import sys
from collections import Counter
from datetime import datetime
from pathlib import Path
from urllib.parse import urlsplit

API = "/api/v1"
# The same list as app.middleware.MEDIA_ROUTES (tests/test_local_traffic_check.py compares them).
MEDIA_ROUTES = (
    ("PUT", "/sessions/{session_id}/identity-check"),
    ("POST", "/sessions/{session_id}/identity-probe"),
    ("POST", "/sessions/{session_id}/identity-checks/{check_id}/download-url"),
    ("POST", "/sessions/{session_id}/identity-reference/download-url"),
    ("POST", "/sessions/{session_id}/evidence"),
    ("PUT", "/sessions/{session_id}/evidence/{evidence_id}/content"),
    ("POST", "/sessions/{session_id}/evidence/{evidence_id}/download-url"),
    ("POST", "/sessions/{session_id}/recording"),
    ("POST", "/sessions/{session_id}/live/signal"),
    ("POST", "/me/sessions/{session_id}/live/signal"),
    ("PUT", "/sessions/{session_id}/answers/{question_id}/file"),
    ("POST", "/sessions/{session_id}/post-test/{round_id}/transcribe/{number}"),
    ("PUT", "/account/face-reference"),
    ("POST", "/media/presign"),
)
# Uploads of the staff: teaching material and lists, never media of a student.
STAFF_UPLOADS = (
    "/question-banks/{bank_id}/import",
    "/questions/{question_id}/attachments",
    "/admin/users/import",
    "/admin/groups/{group_id}/import",
)
# An answer and an event batch are at most 64 KiB; the rest of the request is its headers.
REQUEST_LIMIT = 64 * 1024 + 8 * 1024
BODY_LIMIT = 64 * 1024
MEDIA_TYPES = ("image/", "audio/", "video/", "multipart/", "application/octet-stream")
MAGIC = (b"\xff\xd8\xff", b"\x89PNG", b"\x1a\x45\xdf\xa3", b"RIFF", b"OggS", b"GIF8", b"ID3")
MEDIA_KEYS = frozenset(
    "image frame photo snapshot audio video clip recording embedding descriptor template"
    " landmarks sdp candidate pcm samples waveform transcript".split()
)
BASE64 = re.compile(r"[A-Za-z0-9+/_-]{200,}={0,2}")


def pattern(template: str) -> re.Pattern[str]:
    return re.compile(
        "^"
        + re.sub(
            r"{\w+}", "[^/]+", re.escape(API + template).replace(r"\{", "{").replace(r"\}", "}")
        )
        + "/?$"
    )


MEDIA_PATTERNS = tuple((method, template, pattern(template)) for method, template in MEDIA_ROUTES)
STAFF_PATTERNS = tuple(pattern(template) for template in STAFF_UPLOADS)


def media_route(method: str, path: str) -> str | None:
    """The media route a request belongs to, as ``METHOD /template``."""
    for allowed, template, compiled in MEDIA_PATTERNS:
        if method == allowed and compiled.match(path):
            return f"{method} {API}{template}"
    return None


def moment(value: str) -> datetime | None:
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return None
    return parsed if parsed.tzinfo else parsed.astimezone()


def gateway_lines(text: str):
    """Records of the gateway among the lines of a log; other lines are counted as skipped."""
    skipped = 0
    records = []
    for line in text.splitlines():
        start = line.find("{")
        try:
            record = json.loads(line[start:]) if start >= 0 else None
        except ValueError:
            record = None
        if isinstance(record, dict) and record.get("service") == "web" and "path" in record:
            records.append(record)
        elif line.strip():
            skipped += 1
    return records, skipped


def check_gateway(records, since: datetime | None = None, until: datetime | None = None):
    """Findings and counters for the records of the gateway inside the time window."""
    findings: list[str] = []
    counted: Counter[str] = Counter()
    refused: Counter[str] = Counter()
    for record in records:
        at = moment(str(record.get("ts", "")))
        if at and ((since and at < since) or (until and at > until)):
            continue
        method = str(record.get("method", "")).upper()
        path = str(record.get("path", ""))
        status = record.get("status")
        status = status if isinstance(status, int) else 0
        if not path.startswith((API + "/", "/studies")):
            counted["static"] += 1
            continue
        counted["api"] += 1
        where = f"{record.get('ts', '?')} {method} {path} -> {status}"
        if status == 101:
            counted["websocket"] += 1
        route = media_route(method, path)
        if route:
            if status < 400:
                findings.append(f"media route answered: {where}")
            else:
                refused[route] += 1
            continue
        if path.startswith(API + "/media/") and status < 400:
            # Teaching material of a question; media of a student is refused by the API (403).
            counted["teaching_media_downloads"] += 1
        size = record.get("request_bytes")
        if not isinstance(size, int):
            counted["unsized"] += 1
        elif size > REQUEST_LIMIT and status < 400:
            if any(compiled.match(path) for compiled in STAFF_PATTERNS):
                counted["staff_uploads"] += 1
            else:
                findings.append(f"request of {size} bytes accepted: {where}")
    return findings, counted, refused


def media_in(value, path="body"):
    """Places of a JSON value that look like media or biometric features."""
    found = []
    if isinstance(value, dict):
        for key, item in value.items():
            if str(key).lower() in MEDIA_KEYS:
                found.append(f"{path}.{key}: media field")
            found.extend(media_in(item, f"{path}.{key}"))
    elif isinstance(value, list):
        numeric = [x for x in value if isinstance(x, int | float) and not isinstance(x, bool)]
        if len(numeric) >= 32 and len(numeric) == len(value):
            found.append(f"{path}: numeric array of {len(value)} (samples or a template)")
        for index, item in enumerate(value):
            found.extend(media_in(item, f"{path}[{index}]"))
    elif isinstance(value, str):
        if value.startswith(("data:", "blob:")):
            found.append(f"{path}: embedded data")
        elif BASE64.fullmatch(value):
            padded = value.replace("-", "+").replace("_", "/") + "=" * (-len(value) % 4)
            try:
                decoded = base64.b64decode(padded)
            except (ValueError, binascii.Error):
                decoded = b""
            if decoded.startswith(MAGIC):
                found.append(f"{path}: encoded media")
    return found


def body_findings(content_type: str, body: bytes) -> list[str]:
    """Why a request body carries, or may carry, media."""
    found = []
    if content_type.lower().startswith(MEDIA_TYPES):
        found.append(content_type.split(";")[0])
    if len(body) > BODY_LIMIT:
        found.append(f"body of {len(body)} bytes")
    if body.startswith(MAGIC):
        found.append("binary media")
    if body:
        try:
            found.extend(media_in(json.loads(body)))
        except ValueError:
            found.append("body is not JSON")
    return found


def check_har(har: dict, origin: str | None = None):
    """Findings and counters for the requests and WebSocket frames of a HAR file."""
    findings: list[str] = []
    counted: Counter[str] = Counter()
    host = urlsplit(origin).netloc if origin else None
    for entry in har.get("log", {}).get("entries", []):
        request = entry.get("request", {})
        url = urlsplit(str(request.get("url", "")))
        method = str(request.get("method", "")).upper()
        if url.scheme in ("data", "blob", "chrome-extension", "devtools"):
            continue
        where = f"{method} {url.path}"
        if host and url.netloc != host:
            findings.append(f"request to another host: {method} {url.netloc}{url.path}")
            continue
        frames = entry.get("_webSocketMessages")
        if frames is not None:
            counted["websockets"] += 1
            for frame in frames:
                if frame.get("type") != "send":
                    continue
                counted["websocket_frames"] += 1
                data = str(frame.get("data", ""))
                if frame.get("opcode") == 2:
                    findings.append(f"binary WebSocket frame of {len(data)} characters: {url.path}")
                    continue
                try:
                    found = media_in(json.loads(data))
                except ValueError:
                    found = ["frame is not JSON"]
                findings.extend(f"WebSocket {url.path}: {item}" for item in found)
            continue
        if not url.path.startswith((API + "/", "/studies")):
            counted["static"] += 1
            if method not in ("GET", "HEAD", "OPTIONS"):
                findings.append(f"request outside the API: {where}")
            continue
        counted["api"] += 1
        post = request.get("postData") or {}
        text = post.get("text") or ""
        body = base64.b64decode(text) if post.get("encoding") == "base64" else text.encode()
        declared = request.get("bodySize")
        if not body and isinstance(declared, int) and declared > 0:
            # The browser did not keep the body: binary data, or the HAR was saved without content.
            findings.append(f"{where}: body of {declared} bytes is not in the HAR")
        route = media_route(method, url.path)
        status = entry.get("response", {}).get("status", 0)
        if route and isinstance(status, int) and 0 < status < 400:
            findings.append(f"media route answered: {where} -> {status}")
        findings.extend(
            f"{where}: {item}" for item in body_findings(post.get("mimeType") or "", body)
        )
    return findings, counted


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--gateway-log", type=Path, help="log of the web service (JSON lines)")
    parser.add_argument(
        "--har", type=Path, action="append", default=[], help="HAR of a browser session"
    )
    parser.add_argument("--origin", help="origin of the pilot, e.g. https://pilot.example.edu")
    parser.add_argument("--since", help="start of the session (ISO 8601)")
    parser.add_argument("--until", help="end of the session (ISO 8601)")
    args = parser.parse_args(argv)
    if not args.gateway_log and not args.har:
        parser.error("give --gateway-log, --har or both")
    window = []
    for name in ("since", "until"):
        value = getattr(args, name)
        parsed = moment(value) if value else None
        if value and parsed is None:
            parser.error(f"--{name}: not an ISO 8601 time: {value}")
        window.append(parsed)
    findings: list[str] = []
    try:
        if args.gateway_log:
            records, skipped = gateway_lines(
                args.gateway_log.read_text(encoding="utf-8", errors="replace")
            )
            found, counted, refused = check_gateway(records, *window)
            findings += found
            print(
                f"gateway: {counted['api']} API requests, {counted['static']} static, "
                f"{counted['websocket']} WebSocket upgrades, {skipped} other lines"
            )
            if counted["api"] == 0:
                findings.append("gateway log: no API request in the window, nothing was checked")
            for route, count in sorted(refused.items()):
                print(f"  refused media request (an old client): {route} x{count}")
            if counted["teaching_media_downloads"]:
                print(f"  teaching material downloads: {counted['teaching_media_downloads']}")
            if counted["staff_uploads"]:
                print(f"  staff uploads: {counted['staff_uploads']}")
            if counted["unsized"]:
                print(
                    f"  {counted['unsized']} records have no request_bytes: the size check was "
                    "skipped for them (update the gateway image)"
                )
        for path in args.har:
            found, counted = check_har(json.loads(path.read_text(encoding="utf-8")), args.origin)
            findings += [f"{path.name}: {item}" for item in found]
            print(
                f"{path.name}: {counted['api']} API requests, {counted['static']} static, "
                f"{counted['websockets']} WebSockets, {counted['websocket_frames']} frames sent"
            )
            if counted["api"] == 0:
                findings.append(f"{path.name}: no API request, nothing was checked")
    except (OSError, ValueError) as error:
        print(f"cannot read: {error}", file=sys.stderr)
        return 2
    for item in findings:
        print("FOUND", item)
    print("no student media in the traffic" if not findings else f"{len(findings)} finding(s)")
    return 1 if findings else 0


if __name__ == "__main__":
    sys.exit(main())
