"""The traffic of a LOCAL_ONLY stand is read by infra/scripts/check-local-traffic.py (T01, T02)."""

import base64
import importlib.util
import json
from datetime import UTC, datetime
from pathlib import Path

import pytest

from app.middleware import HYBRID_FACE_ROUTES, MEDIA_ROUTES
from tests import helpers_local

ROOT = Path(__file__).resolve().parents[3]
SCRIPT = ROOT / "infra" / "scripts" / "check-local-traffic.py"
SID = "6ce521df-51bd-4a45-b261-14271d1c668a"
JPEG = b"\xff\xd8\xff\xe0" + b"\x00" * 300

pytestmark = pytest.mark.skipif(not SCRIPT.exists(), reason="infra/ is not available")


@pytest.fixture(scope="module")
def check():
    spec = importlib.util.spec_from_file_location("check_local_traffic", SCRIPT)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def line(method, path, status, size=600, ts="2027-02-01T09:10:00+05:00", **extra):
    record = dict(ts=ts, service="web", method=method, path=path, status=status, bytes=120)
    if size is not None:
        record["request_bytes"] = size
    return json.dumps({**record, **extra})


SESSION = [
    line("GET", "/", 200),
    line("GET", "/assets/index.js", 200),
    line("GET", "/api/v1/auth/me", 200),
    line("POST", "/api/v1/account/device-enrollments", 201),
    line("POST", "/api/v1/sessions", 201),
    line("POST", f"/api/v1/sessions/{SID}/identity-local", 200),
    line("GET", f"/api/v1/ws/sessions/{SID}", 101),
    line("PATCH", f"/api/v1/sessions/{SID}/answers", 200, size=2400),
    line("POST", f"/api/v1/sessions/{SID}/events", 200, size=900),
    line("POST", f"/api/v1/sessions/{SID}/submit", 200),
    line("POST", "/studies/commands", 200, size=1500),
]


def test_the_script_knows_every_media_route_of_the_api(check):
    assert check.MEDIA_ROUTES == MEDIA_ROUTES
    assert check.HYBRID_FACE_ROUTES == HYBRID_FACE_ROUTES
    assert check.media_route("PUT", f"/api/v1/sessions/{SID}/identity-check")
    assert check.media_route("POST", f"/api/v1/sessions/{SID}/post-test/r1/transcribe/2")
    assert check.media_route("GET", f"/api/v1/sessions/{SID}/identity-check") is None
    assert check.media_route("PATCH", f"/api/v1/sessions/{SID}/answers") is None
    # The route of the on-device check is not a media route.
    assert check.media_route("POST", f"/api/v1/sessions/{SID}/identity-local") is None


def test_a_clean_session_has_no_findings(check):
    records, skipped = check.gateway_lines("\n".join([*SESSION, "nginx: worker started", ""]))
    findings, counted, refused = check.check_gateway(records)
    assert findings == [] and refused == {}
    assert (counted["api"], counted["static"], counted["websocket"], skipped) == (9, 2, 1, 1)
    # Compose prefixes each line with the name of the container.
    prefixed = "\n".join("web-1  | " + item for item in SESSION)
    assert len(check.gateway_lines(prefixed)[0]) == len(SESSION)


def test_an_answered_media_route_is_a_finding_and_a_refused_one_is_counted(check):
    log = [
        *SESSION,
        line("PUT", f"/api/v1/sessions/{SID}/identity-check", 403, size=180_000),
        line("PUT", f"/api/v1/sessions/{SID}/evidence/e1/content", 403, size=4_000_000),
        line("PUT", f"/api/v1/sessions/{SID}/evidence/e2/content", 403),
        line("POST", f"/api/v1/sessions/{SID}/live/signal", 422),
    ]
    findings, _, refused = check.check_gateway(check.gateway_lines("\n".join(log))[0])
    assert findings == []
    assert refused == {
        "PUT /api/v1/sessions/{session_id}/identity-check": 1,
        "PUT /api/v1/sessions/{session_id}/evidence/{evidence_id}/content": 2,
        "POST /api/v1/sessions/{session_id}/live/signal": 1,
    }
    for method, path, status in (
        ("PUT", f"/api/v1/sessions/{SID}/identity-check", 201),
        ("POST", f"/api/v1/sessions/{SID}/identity-probe", 200),
        ("POST", f"/api/v1/sessions/{SID}/evidence", 201),
        ("POST", f"/api/v1/sessions/{SID}/live/signal", 204),
        ("PUT", "/api/v1/account/face-reference", 200),
        ("POST", "/api/v1/media/presign", 200),
    ):
        found, _, _ = check.check_gateway(
            check.gateway_lines("\n".join([*SESSION, line(method, path, status)]))[0]
        )
        assert len(found) == 1 and found[0].startswith("media route answered"), path
        assert path in found[0] and str(status) in found[0]


HYBRID = f"/api/v1/sessions/{SID}/identity-hybrid"
START = line("POST", f"/api/v1/sessions/{SID}/start", 200)


def gateway(check, *log, profile="HYBRID_IDENTITY"):
    return check.check_gateway(check.gateway_lines("\n".join(log))[0], profile=profile)


def test_hybrid_identity_allows_only_the_check_before_the_start(check):
    probe = line("POST", f"{HYBRID}/verify", 200, size=90_000)
    reference = line("PUT", f"{HYBRID}/reference", 200, size=200_000)
    findings, counted, refused = gateway(check, *SESSION, reference, probe, START)
    assert findings == [] and refused == {}
    assert (counted["probes"], counted["probe_bytes"]) == (1, 90_000)
    assert (counted["references"], counted["reference_bytes"]) == (1, 200_000)
    # The same log of a LOCAL_ONLY stand: both photos are findings.
    assert len(gateway(check, *SESSION, reference, probe, START, profile="LOCAL_ONLY")[0]) == 2
    # After the start, one photo too many, a photo above the limit, another media route.
    for log, expected in (
        ([START, probe], "photo accepted after the start"),
        ([START, reference], "photo accepted after the start"),
        ([probe] * 4, "more than 3 probes accepted"),
        ([line("POST", f"{HYBRID}/verify", 200, size=3_000_000)], "photo of"),
        ([line("PUT", f"/api/v1/sessions/{SID}/identity-check", 201)], "media route answered"),
    ):
        found, _, _ = gateway(check, *SESSION, *log)
        assert len(found) == 1 and found[0].startswith(expected), (expected, found)
    # A late photo that was refused is an old client, not a leak; so is a refused start.
    late = line("POST", f"{HYBRID}/verify", 409, size=90_000)
    findings, _, refused = gateway(check, *SESSION, START, late)
    assert findings == [] and sum(refused.values()) == 1
    early = line("POST", f"/api/v1/sessions/{SID}/start", 409)
    assert gateway(check, *SESSION, early, probe)[0] == []


def test_a_har_of_the_hybrid_check(check):
    photo = entry("POST", f"{HYBRID}/verify", "\u0000" * 500, "image/jpeg")
    start = entry("POST", f"/api/v1/sessions/{SID}/start", "{}")

    def found(*added, profile="HYBRID_IDENTITY"):
        entries = [*CLEAN_HAR["log"]["entries"], *added]
        return check.check_har(har(*entries), "https://pilot.example.edu", profile)

    findings, counted = found(photo, start)
    assert findings == [] and (counted["probes"], counted["probe_bytes"]) == (1, 500)
    assert "photo accepted after the start" in found(start, photo)[0][0]
    assert found(photo, start, profile="LOCAL_ONLY")[0]


def test_a_large_request_is_a_finding_unless_it_is_a_staff_upload(check):
    large = 300_000
    log = [
        *SESSION,
        line("POST", f"/api/v1/sessions/{SID}/events", 200, size=large),
        line("PATCH", f"/api/v1/sessions/{SID}/answers", 413, size=large),
        line("POST", "/api/v1/question-banks/b1/import", 200, size=large),
        line("POST", "/api/v1/questions/q1/attachments", 201, size=large),
        line("POST", "/api/v1/admin/users/import", 200, size=large),
        line("GET", "/api/v1/media/:token", 200),
        line("GET", "/api/v1/me/results", 200, size=None),
    ]
    findings, counted, _ = check.check_gateway(check.gateway_lines("\n".join(log))[0])
    assert len(findings) == 1 and f"/api/v1/sessions/{SID}/events" in findings[0]
    assert f"{large} bytes" in findings[0]
    assert counted["staff_uploads"] == 3 and counted["teaching_media_downloads"] == 1
    # A record of an old gateway has no size: the script says that it could not check it.
    assert counted["unsized"] == 1


def test_only_the_time_window_of_the_session_is_checked(check):
    early = line(
        "PUT", f"/api/v1/sessions/{SID}/identity-check", 201, ts="2027-02-01T08:00:00+05:00"
    )
    records, _ = check.gateway_lines("\n".join([*SESSION, early]))
    assert len(check.check_gateway(records)[0]) == 1
    since = check.moment("2027-02-01T09:00:00+05:00")
    until = check.moment("2027-02-01T10:00:00+05:00")
    assert check.check_gateway(records, since, until)[0] == []
    assert check.check_gateway(records, since, since)[1]["api"] == 0
    assert check.moment("2027-02-01T04:00:00Z") == datetime(2027, 2, 1, 4, tzinfo=UTC)
    assert check.moment("yesterday") is None


def har(*entries):
    return {"log": {"entries": list(entries)}}


def entry(
    method, path, body=None, mime="application/json", status=200, host="pilot.example.edu", **extra
):
    request = {"method": method, "url": f"https://{host}{path}"}
    if body is not None:
        request["postData"] = {"mimeType": mime, "text": body}
    return {"request": request, "response": {"status": status}, **extra}


CLEAN_HAR = har(
    entry("GET", "/"),
    entry("GET", "/models/face_landmarker.task"),
    entry("POST", "/api/v1/sessions", json.dumps({"assignment_id": "a1"}), status=201),
    entry(
        "POST",
        f"/api/v1/sessions/{SID}/events",
        json.dumps(helpers_local.local_event(1, "PHONE_DETECTED")),
    ),
    entry("PATCH", f"/api/v1/sessions/{SID}/answers", json.dumps({"value": "essay " * 400})),
    entry("POST", "/studies/commands", json.dumps({"action": "answer", "text": "LEFT JOIN"})),
    entry(
        "GET",
        f"/api/v1/ws/sessions/{SID}",
        status=101,
        _webSocketMessages=[
            {
                "type": "send",
                "opcode": 1,
                "data": json.dumps({"type": "auth", "access_token": "x"}),
            },
            {"type": "receive", "opcode": 1, "data": json.dumps({"type": "auth.ok"})},
        ],
    ),
    {
        "request": {"method": "GET", "url": "data:image/png;base64,AAAA"},
        "response": {"status": 200},
    },
)


def test_a_har_of_a_clean_session_has_no_findings(check):
    findings, counted = check.check_har(CLEAN_HAR, "https://pilot.example.edu")
    assert findings == []
    assert (counted["api"], counted["static"], counted["websockets"]) == (4, 2, 1)
    assert counted["websocket_frames"] == 1


@pytest.mark.parametrize(
    ("added", "expected"),
    [
        (
            entry("PUT", f"/api/v1/sessions/{SID}/identity-check", "x", "image/jpeg", 403),
            "image/jpeg",
        ),
        (
            entry(
                "POST",
                f"/api/v1/sessions/{SID}/events",
                "--x\r\n\r\n--x--",
                "multipart/form-data; boundary=x",
            ),
            "multipart/form-data",
        ),
        (
            entry(
                "POST",
                f"/api/v1/sessions/{SID}/events",
                json.dumps({"note": base64.b64encode(JPEG).decode()}),
            ),
            "encoded media",
        ),
        (
            entry("POST", f"/api/v1/sessions/{SID}/events", json.dumps({"vector": [0.5] * 128})),
            "numeric array of 128",
        ),
        (
            entry("POST", f"/api/v1/sessions/{SID}/events", json.dumps({"frame": "x"})),
            "media field",
        ),
        (
            entry(
                "POST",
                f"/api/v1/sessions/{SID}/live/signal",
                json.dumps({"type": "offer"}),
                status=204,
            ),
            "media route answered",
        ),
        (
            entry("POST", f"/api/v1/sessions/{SID}/events", "x" * 70_000, "text/plain"),
            "body of 70000 bytes",
        ),
        (entry("POST", "/collect", "{}"), "request outside the API"),
        (entry("POST", "/v1/track", "{}", host="telemetry.example.com"), "request to another host"),
        (
            {
                "request": {
                    "method": "PUT",
                    "url": f"https://pilot.example.edu/api/v1/sessions/{SID}/answers",
                    "bodySize": 48_000,
                },
                "response": {"status": 200},
            },
            "body of 48000 bytes is not in the HAR",
        ),
        (
            entry(
                "GET",
                f"/api/v1/ws/sessions/{SID}",
                status=101,
                _webSocketMessages=[{"type": "send", "opcode": 2, "data": "AAAA"}],
            ),
            "binary WebSocket frame",
        ),
        (
            entry(
                "GET",
                f"/api/v1/ws/sessions/{SID}",
                status=101,
                _webSocketMessages=[
                    {"type": "send", "opcode": 1, "data": json.dumps({"sdp": "v=0"})}
                ],
            ),
            "media field",
        ),
    ],
)
def test_a_har_with_media_is_reported(check, added, expected):
    findings, _ = check.check_har(
        har(*CLEAN_HAR["log"]["entries"], added), "https://pilot.example.edu"
    )
    assert findings and any(expected in item for item in findings), findings


def test_a_photo_whose_body_the_har_dropped_is_still_seen(check):
    """Chromium leaves out the body of a Blob and writes bodySize 0 (seen on the stand)."""

    def blob(path, size="75238"):
        item = entry("POST", path)
        headers = {"Content-Type": "image/jpeg", "Content-Length": size}
        item["request"]["headers"] = [dict(name=k, value=v) for k, v in headers.items()]
        item["request"]["bodySize"] = 0
        return item

    def found(item, profile):
        entries = [*CLEAN_HAR["log"]["entries"], item]
        return check.check_har(har(*entries), "https://pilot.example.edu", profile)

    findings, _ = found(blob(f"/api/v1/sessions/{SID}/events"), "LOCAL_ONLY")
    assert any("75238 bytes is not in the HAR" in item for item in findings)
    assert any(item.endswith("image/jpeg") for item in findings)
    findings, counted = found(blob(f"{HYBRID}/verify"), "HYBRID_IDENTITY")
    assert findings == [] and counted["probe_bytes"] == 75238
    assert found(blob(f"{HYBRID}/verify", "3000000"), "HYBRID_IDENTITY")[0]


def test_the_script_and_the_tests_read_a_body_the_same_way(check):
    samples = [
        {"frame": "x"},
        {"v": "data:image/png;base64,AA"},
        {"payload": {"note": base64.b64encode(JPEG).decode()}},
        {"vector": [0.1] * 128},
        {"type": "offer", "sdp": "v=0"},
        {"public_key": "A" * 124, "signature": "B" * 86},
        {"value": "essay " * 500},
        helpers_local.local_event(1, "PHONE_DETECTED"),
        [1, 2, 3],
    ]
    for sample in samples:
        assert check.media_in(sample) == helpers_local.media_in(sample), sample
    assert check.MEDIA_KEYS == helpers_local.MEDIA_KEYS
    assert check.BODY_LIMIT == helpers_local.BODY_LIMIT


def test_the_command_line_reports_and_sets_the_exit_code(check, tmp_path, capsys):
    log = tmp_path / "web.log"
    log.write_text("\n".join(SESSION))
    clean = tmp_path / "session.har"
    clean.write_text(json.dumps(CLEAN_HAR))
    arguments = [
        "--gateway-log",
        str(log),
        "--har",
        str(clean),
        "--origin",
        "https://pilot.example.edu",
    ]
    assert check.main(arguments) == 0
    assert "no student media in the traffic" in capsys.readouterr().out

    log.write_text(
        "\n".join([*SESSION, line("PUT", f"/api/v1/sessions/{SID}/identity-check", 201)])
    )
    assert check.main(["--gateway-log", str(log)]) == 1
    printed = capsys.readouterr().out
    assert "FOUND media route answered" in printed and "1 finding(s)" in printed

    # A window without requests proves nothing: it is a finding, not a pass.
    assert check.main(["--gateway-log", str(log), "--since", "2030-01-01T00:00:00+05:00"]) == 1
    assert "nothing was checked" in capsys.readouterr().out
    assert check.main(["--gateway-log", str(tmp_path / "missing.log")]) == 2
    broken = tmp_path / "broken.har"
    broken.write_text("{")
    assert check.main(["--har", str(broken)]) == 2
    with pytest.raises(SystemExit):
        check.main([])
    with pytest.raises(SystemExit):
        check.main(["--gateway-log", str(log), "--since", "monday"])
