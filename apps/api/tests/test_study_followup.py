"""Retention after 30 days: the recommendation, the new work and a reproducible report.

Plan P1-03 and acceptance test T06: a test clock passes day 30, the closing of the window and
a skipped work; the formula is checked on B = 12/40 and C = 8/40 (C − B = −10 p.p.).
"""

import asyncio
import json
from copy import deepcopy
from datetime import datetime, timedelta
from pathlib import Path
from types import SimpleNamespace

import pytest

from app.studies import agents as ai
from app.studies import api as module
from app.studies.analysis import EXPORT_COLUMNS, main, report, verify
from app.studies.bank import EXERCISES, FOCI, coverage, digest, source_digest, template
from app.studies.followup import advance, repeat_until

FIXED_EXPORT = Path(__file__).parent / "fixtures" / "study_export_fixed.json"
START = datetime.fromisoformat("2027-02-01T09:00:00+00:00")


def manifest(bank=None, **settings):
    bank = bank or template()
    return dict(
        bank=bank,
        exercises=EXERCISES,
        source_hash=source_digest(bank),
        minutes=15,
        window_days=7,
        delay_days=30,
        **settings,
    )


def test_a_targeted_recommendation_names_the_lecture_version_page_section_and_exercise():
    bank = template()
    for focus in FOCI:
        for language in ("ru", "kk"):
            target = ai.tutor(manifest(bank), "TARGET", focus, language)
            assert not target["deviation"]
            assert target["lecture_version"] == bank["lecture_version"]
            assert target["page"] == bank["references"][focus]["page"]
            assert target["section"] == bank["references"][focus]["section"]
            assert target["example"] == EXERCISES[focus][language]
            # The general recommendation: the same lecture without a pointer to the error.
            general = ai.tutor(manifest(bank), "GENERAL", focus, language)
            assert general["lecture_version"] == bank["lecture_version"]
            assert general["section"] == bank["section"]
            assert "page" not in general and "example" not in general
            assert general["exercises"] == target["exercises"]


def test_a_reference_changed_after_approval_is_not_shown():
    approved = manifest()
    changed = deepcopy(approved)
    changed["bank"]["references"]["T"]["page"] = "99"
    shown = ai.tutor(changed, "TARGET", "T", "ru")
    assert shown["deviation"] and "page" not in shown and "example" not in shown
    # A protocol approved before lecture references keeps working, without a page.
    legacy = template()
    del legacy["lecture_version"], legacy["references"]
    old = dict(
        bank=legacy,
        exercises=EXERCISES,
        source_hash=digest([legacy["source"], legacy["section"], legacy["lesson"]]),
    )
    shown = ai.tutor(old, "TARGET", "T", "ru")
    assert not shown["deviation"] and shown["example"] == EXERCISES["T"]["ru"]
    assert "page" not in shown and "lecture_version" not in shown


@pytest.mark.parametrize(
    "change, slot",
    [
        (lambda bank: bank.pop("lecture_version"), "lecture_version"),
        (lambda bank: bank.update(lecture_version="v" * 65), "lecture_version"),
        (lambda bank: bank["references"].pop("R"), "references.R"),
        (lambda bank: bank["references"]["A"].update(page=""), "references.A.page"),
        (lambda bank: bank["references"]["A"].update(page="p. 4"), "references.A.page"),
        (lambda bank: bank["references"]["E"].update(section=" "), "references.E.section"),
    ],
)
def test_the_bank_needs_a_lecture_version_and_a_reference_for_every_error(change, slot):
    bank = template()
    change(bank)
    assert coverage(bank)["missing_slots"] == [slot]
    bank = template()
    bank["references"]["T"]["page"] = "12–14"
    assert coverage(bank)["missing_slots"] == []


def reviewed(arm, feedback=None, position=0):
    """A participation whose practice was rated; `feedback` marks an earlier release."""
    data = dict(
        arm=arm,
        language="ru",
        level="L1",
        works=[dict(ratings=[dict(scores=[2, 1, 2]), dict(scores=[2, 1, 2])])],
    )
    if feedback:
        data.update(feedback=feedback, feedback_pos=position)
    return SimpleNamespace(state="REVIEWED", data=data, version=1)


def test_general_and_target_are_balanced_inside_every_group(monkeypatch):
    protocol = SimpleNamespace(manifest=manifest())
    released = []

    async def everyone(db, pr):
        return released

    monkeypatch.setattr(module, "people", everyone)
    # The groups arrive interleaved; every pair of releases in a group gets both kinds.
    for arm in "BCABCACBABCCBA" * 2:
        row = reviewed(arm)
        data = deepcopy(row.data)
        asyncio.run(module.release(None, protocol, row, data))
        row.data = data
        assert row.state == "FEEDBACK" and data["focus"] == "A"
        released.append(row)
    for arm in "ABC":
        modes = [
            x.data["feedback"]
            for x in sorted(
                (x for x in released if x.data["arm"] == arm),
                key=lambda x: x.data["feedback_pos"],
            )
        ]
        assert len(modes) >= 8
        pairs = [set(modes[i : i + 2]) for i in range(0, len(modes) - len(modes) % 2, 2)]
        assert all(pair == {"GENERAL", "TARGET"} for pair in pairs), (arm, modes)


class Clock:
    """A test clock for the study API and the scheduler."""

    def __init__(self, monkeypatch, now=START):
        self.now = now
        monkeypatch.setattr(module, "utc_now", lambda: self.now)

    def day(self, number, hours=0):
        self.now = START + timedelta(days=number, hours=hours)
        return self.now


def released_row(clock, monkeypatch, **settings):
    protocol = SimpleNamespace(manifest=manifest(**settings))

    async def nobody(db, pr):
        return []

    async def experts(db, pr, a, d):
        a.state = "REVIEW"

    monkeypatch.setattr(module, "people", nobody)
    monkeypatch.setattr(module, "assign", experts)
    row = reviewed("C")
    data = deepcopy(row.data)
    asyncio.run(module.release(None, protocol, row, data))
    row.data = data
    return protocol, row


def start(protocol, row, status=None):
    data = deepcopy(row.data)
    command = SimpleNamespace(action="start", turn_id="", text="")
    if status:
        with pytest.raises(module.HTTPException) as refused:
            asyncio.run(module.practice(None, protocol, row, data, command, "r"))
        assert refused.value.status_code == status
        return refused.value.detail["code"]
    asyncio.run(module.practice(None, protocol, row, data, command, "r"))
    row.data = data
    return None


def test_the_new_work_opens_on_day_30_and_its_opening_and_completion_are_recorded(monkeypatch):
    clock = Clock(monkeypatch)
    protocol, row = released_row(clock, monkeypatch)
    assert row.data["released"] == START.isoformat()
    assert row.data["due"] == (START + timedelta(days=30)).isoformat()
    assert repeat_until(row.data) == START + timedelta(days=37)
    # Before day 30 nothing changes and the work cannot be started.
    assert not advance(row, clock.day(29, hours=23))
    assert row.state == "FEEDBACK"
    assert start(protocol, row, 409) == "NOT_PREDICTED"
    assert advance(row, clock.day(30))
    assert row.state == "FOLLOWUP" and row.data["reminder"] == clock.now.isoformat()
    assert not advance(row, clock.day(31))
    row.data["locked"] = START.isoformat()
    start(protocol, row)
    assert row.state == "REPEAT" and row.data["item"] == "F01"
    assert row.data["repeat_started"] == clock.now.isoformat()
    # The work is a new one, never the practice of day 0.
    assert protocol.manifest["bank"]["items"]["F01"] != protocol.manifest["bank"]["items"]["P01"]
    clock.day(31, hours=0.2)
    data = deepcopy(row.data)
    command = SimpleNamespace(
        action="submit",
        turn_id=data["turn"],
        text="SELECT r.id, COUNT(t.id) FROM routes r LEFT JOIN trips t ON t.route_id = r.id"
        " GROUP BY r.id",
    )
    asyncio.run(module.practice(None, protocol, row, data, command, "receipt"))
    row.data = data
    assert row.data["works"][-1]["item"] == "F01"
    assert row.data["works"][-1]["at"] == clock.now.isoformat()
    assert module.days_between(row.data["released"], row.data["works"][-1]["at"]) == 31


def test_the_window_closes_and_a_skipped_work_keeps_its_reason(monkeypatch):
    clock = Clock(monkeypatch)
    # Never opened: the window closes seven days after day 30.
    protocol, skipped = released_row(clock, monkeypatch)
    assert advance(skipped, clock.day(30))
    assert not advance(skipped, clock.day(36, hours=23))
    assert advance(skipped, clock.day(37))
    assert skipped.state == "MISSING" and skipped.data["absence"] == "WINDOW_CLOSED"
    assert "repeat_started" not in skipped.data and len(skipped.data["works"]) == 1
    # Not even the reminder was seen: the scheduler ran only after the window.
    clock.day(0)
    protocol, late = released_row(clock, monkeypatch)
    assert advance(late, clock.day(40))
    assert late.state == "MISSING" and late.data["absence"] == "WINDOW_CLOSED"
    # Opened on the last day and not finished: the time limit ends with the window, and the
    # reason differs from a work that was never opened.
    clock.day(0)
    protocol, unfinished = released_row(clock, monkeypatch)
    assert advance(unfinished, clock.day(30))
    unfinished.data["locked"] = START.isoformat()
    clock.day(36, hours=23.9)
    start(protocol, unfinished)
    assert unfinished.data["deadline"] == (START + timedelta(days=37)).isoformat()
    assert advance(unfinished, clock.day(37))
    assert unfinished.state == "MISSING" and unfinished.data["absence"] == "TIMEOUT_REPEAT"
    assert unfinished.data["repeat_started"] and len(unfinished.data["works"]) == 1
    # After the window the work cannot be opened.
    clock.day(0)
    protocol, closed = released_row(clock, monkeypatch)
    assert advance(closed, clock.day(30))
    closed.data["locked"] = START.isoformat()
    clock.day(37)
    assert start(protocol, closed, 409) == "EXPIRED"
    # A missing work is never a zero score.
    for row in (skipped, late, unfinished):
        assert all("total" not in work for work in row.data["works"][1:])


def test_the_delay_and_the_window_are_protocol_settings(monkeypatch):
    clock = Clock(monkeypatch)
    protocol, row = released_row(clock, monkeypatch)
    protocol.manifest.update(delay_days=14, window_days=3)
    row = reviewed("B")
    data = deepcopy(row.data)
    asyncio.run(module.release(None, protocol, row, data))
    row.data = data
    assert row.data["due"] == (START + timedelta(days=14)).isoformat()
    assert not advance(row, clock.day(13))
    assert advance(row, clock.day(14)) and row.state == "FOLLOWUP"
    assert not advance(row, clock.day(16, hours=23))
    assert advance(row, clock.day(17)) and row.data["absence"] == "WINDOW_CLOSED"


def participant(index, arm, **data):
    base = dict(arm=arm, language="ru", level="L1", works=[], answers=[])
    return SimpleNamespace(
        id=f"p-{index}", version=1, state="DONE", session_id=None, data=base | data
    )


def test_the_export_is_a_closed_list_of_columns_without_personal_data():
    work = dict(total=4.5, outcome=True, ratings=[dict(decision=True), dict(decision=True)])
    repeat = dict(total=5.0, at=(START + timedelta(days=32, hours=5)).isoformat())
    rows = [
        participant(
            1,
            "C",
            prediction=dict(decision=True, missing=None, K=70, correct=7, valid=10, D=5),
            works=[work, repeat],
            feedback="TARGET",
            opened=START.isoformat(),
            released=START.isoformat(),
            repeat_started=(START + timedelta(days=32)).isoformat(),
        ),
        participant(
            2,
            "B",
            prediction=dict(decision=False, missing=None, K=40, correct=4, valid=10, D=3),
            works=[work],
            feedback="GENERAL",
            released=START.isoformat(),
            absence="WINDOW_CLOSED",
        ),
    ]
    rows[1].session_id = "0f8fad5b-d9cb-469f-a165-70867728950e"
    protocol = SimpleNamespace(fingerprint="f" * 64, manifest={"bank": {}, "threshold": 70})
    export = module.dataset(protocol, rows)
    assert all(tuple(row) == EXPORT_COLUMNS for row in export["rows"])
    done = next(row for row in export["rows"] if row["arm"] == "C")
    assert (done["feedback"], done["used"], done["repeat_opened"]) == ("TARGET", True, True)
    assert (done["repeat_day"], done["repeat"]) == (32, 5.0)
    missed = next(row for row in export["rows"] if row["arm"] == "B")
    assert (missed["feedback"], missed["used"], missed["repeat_opened"]) == (
        "GENERAL",
        False,
        False,
    )
    assert (missed["repeat_day"], missed["repeat"]) == (None, None)
    assert missed["followup_missing"] == "WINDOW_CLOSED" and missed["session"] is True
    text = json.dumps(export, ensure_ascii=False)
    for private in ("p-1", "p-2", rows[1].session_id, START.isoformat()[:10]):
        assert private not in text
    assert set(export["dictionary"]) >= {"feedback", "used", "repeat_opened", "repeat_day"}
    assert verify(json.loads(text)) == []


def fixed_rows():
    """Synthetic rows: 40 per group, B wrong in 12 and C in 8 predictions."""
    rows = []
    for arm, errors in (("A", 14), ("B", 12), ("C", 8)):
        for i in range(40):
            outcome = i % 2 == 0
            wrong = i < errors
            missed = i % 10 == 9
            mode = "TARGET" if i % 2 else "GENERAL"
            practical = [3.0, 4.5, 6.0, 2.0, 5.0][i % 5]
            gain = (1.0 if mode == "TARGET" else 0.0) + (0.5 if arm == "C" else 0.0)
            correct = [4, 7, 9, 10, 6][i % 5]
            rows.append(
                dict(
                    code=digest(["fixed-export", arm, i])[:24],
                    arm=arm,
                    language="ru" if i % 2 == 0 else "kk",
                    level="L1" if i % 4 < 2 else "L2",
                    status="MISSING" if missed else "DONE",
                    prediction=outcome != wrong,
                    missing="SKIPPED_BY_DESIGN" if arm == "A" else None,
                    practice_missing=None,
                    followup_missing="WINDOW_CLOSED" if missed else None,
                    K=100 * correct / 10,
                    correct=correct,
                    valid=10,
                    session=True,
                    D=None if arm == "A" else [5, 6, 3, 4, 6][i % 5],
                    practical=practical,
                    dialogue_seconds=None if arm == "A" else 300.0 + i,
                    clarifications=None if arm == "A" else i % 3,
                    voice=False,
                    input_deviations=0,
                    disagreements=0,
                    outcome=outcome,
                    first=outcome,
                    second=outcome if i % 8 else not outcome,
                    feedback=mode,
                    used=i % 3 != 0,
                    repeat_opened=not missed,
                    repeat_day=None if missed else 30 + i % 7,
                    repeat=None if missed else min(6.0, practical + gain),
                )
            )
    rows.sort(key=lambda row: row["code"])
    return rows


def fixed_export():
    rows = fixed_rows()
    stats = json.loads(json.dumps(report(rows)))
    protocol = digest("fixed-export-protocol")
    return dict(
        note="Synthetic export for the reproducibility check. No participant took part.",
        protocol=protocol,
        rows=rows,
        stats=stats,
        hash=digest(rows),
        report_hash=digest([protocol, rows, stats]),
    )


def test_the_fixed_export_reproduces_the_report(capsys):
    stored = json.loads(FIXED_EXPORT.read_text(encoding="utf-8"))
    # The stored file is the generated one: rows and hashes exactly, figures up to float noise.
    generated = fixed_export()
    assert stored["rows"] == generated["rows"]
    assert (stored["hash"], stored["protocol"]) == (generated["hash"], generated["protocol"])
    assert verify(stored) == []
    # The file is older than the column of question deviations (HYB-08) and is still verified.
    older = tuple(name for name in EXPORT_COLUMNS if name != "question_deviations")
    assert all(tuple(row) == older for row in stored["rows"])
    stats = stored["stats"]
    # T06: B = 12/40 and C = 8/40 give C − B = −10 percentage points.
    assert (stats["B"]["errors"], stats["B"]["full"]) == (12, 40)
    assert (stats["C"]["errors"], stats["C"]["full"]) == (8, 40)
    assert (stats["B"]["rate"], stats["C"]["rate"]) == (0.3, 0.2)
    assert stats["delta_pp"] == -10
    assert stats["ci95"][0] < -10 < stats["ci95"][1]
    assert stats["n"] == 120
    # P1-03: the size of the sample, the effect, its 95% interval and the gaps.
    effect = stats["recommendation"]
    assert (effect["assigned"], effect["complete"], effect["missing"]) == (120, 108, 12)
    assert effect["by_assignment"] == dict(
        GENERAL=dict(assigned=60, complete=60, missing=0),
        TARGET=dict(assigned=60, complete=48, missing=12),
    )
    assert 0 < effect["ci95"][0] < effect["effect_points"] < effect["ci95"][1] <= 1.0
    assert main([str(FIXED_EXPORT)]) == 0
    printed = json.loads(capsys.readouterr().out)
    assert printed["reproduced"] is True and printed["delta_pp"] == -10 and printed["rows"] == 120


def test_a_changed_export_does_not_reproduce(tmp_path, capsys):
    stored = json.loads(FIXED_EXPORT.read_text(encoding="utf-8"))
    edited = deepcopy(stored)
    row = next(row for row in edited["rows"] if row["arm"] == "C" and not row["prediction"])
    row["prediction"] = True
    assert verify(edited) == ["hash", "report_hash", "stats"]
    figures = deepcopy(stored)
    figures["stats"]["delta_pp"] = -20
    assert verify(figures) == ["report_hash", "stats"]
    personal = deepcopy(stored)
    personal["rows"][0]["email"] = "someone@example.edu"
    assert verify(personal)[0] == "columns:email"
    path = tmp_path / "export.json"
    path.write_text(json.dumps(dict(dataset=edited)), encoding="utf-8")
    assert main([str(path)]) == 1
    assert json.loads(capsys.readouterr().out)["failed"] == ["hash", "report_hash", "stats"]
    assert main([]) == 2
