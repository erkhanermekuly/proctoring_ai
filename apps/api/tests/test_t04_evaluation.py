"""The T04 tools (HYB-07) count correctly and do not let thresholds be fitted to the test set.

Everything here is synthetic: these tests say nothing about the accuracy of the models.
"""

import csv
import json
import math

import evaluation.__main__ as cli
import pytest
from evaluation import identity, signals
from evaluation.dataset import DatasetError, fingerprint, load
from evaluation.protocol import (
    CRITERIA,
    JOURNAL,
    ProtocolError,
    open_test_set,
    problems,
    template,
    verdicts,
)
from evaluation.stats import Rate, needed_trials, percentile, rate, upper_bound

from tests.conftest import FakeFaceEngine

THRESHOLDS = dict(match=0.5, live=0.8, attack=0.3)
VERSIONS = dict(engine="fake-face-v1", pad="fake-pad")


class FakePad:
    version = "fake-pad"

    def __init__(self, *_, **__):
        pass

    def live_score(self, image):
        return 0.05 if b"PRINT" in image else 0.9 if b"PERSON" in image else None


def write(path, rows):
    with path.open("w", newline="") as output:
        table = csv.DictWriter(output, fieldnames=list(rows[0]))
        table.writeheader()
        table.writerows(rows)


def make_set(folder, people=6, change=None):
    """Two people for tuning, the rest for the test; each has a reference and two pictures, and
    is attacked with a print of the face and with a screen."""
    folder.mkdir()
    names = [f"p{n}" for n in range(people)]
    person = [
        dict(participant=n, split="dev" if i < 2 else "test", consent_id=f"c{i}")
        for i, n in enumerate(names)
    ]
    samples = []

    def add(who, kind, content, target="", pai=""):
        name = f"s{len(samples)}"
        (folder / f"{name}.jpg").write_bytes(content + name.encode())
        samples.append(
            dict(
                sample=name,
                participant=who,
                kind=kind,
                path=f"{name}.jpg",
                target=target,
                pai=pai,
                device="laptop",
                browser="chromium",
                light="day",
            )
        )

    for index, name in enumerate(names):
        face = f"PERSON:{name} ".encode()
        add(name, "reference", face)
        add(name, "genuine", face)
        add(name, "genuine", face)
        other = names[index ^ 1]
        add(name, "attack", f"PERSON:{other} PRINT ".encode(), other, "print")
        add(name, "attack", f"PERSON:{other} ".encode(), other, "screen")
    if change:
        change(person, samples)
    write(folder / "participants.csv", person)
    write(folder / "samples.csv", samples)
    return folder


def approved(test_set, **changes):
    return {
        **template(),
        **VERSIONS,
        "thresholds": THRESHOLDS,
        "criteria": dict.fromkeys(CRITERIA, 0.5),
        "minimum": dict(people=4, attacks_of_each_kind=4),
        "attack_kinds": ["print"],
        "test_set": test_set,
        "approved": [dict(name="A", role="ИБ", date="2027-01-15")],
        **changes,
    }


def test_bounds_agree_with_known_values():
    # No errors: 1 - 0.05 ** (1 / n), the exact form of the rule of three.
    for trials in (10, 59, 300):
        assert upper_bound(0, trials) == pytest.approx(1 - 0.05 ** (1 / trials), abs=1e-9)
    # P(X <= 2 | n = 10, p) = 0.05 at p = 0.5069.
    assert upper_bound(2, 10) == pytest.approx(0.5069, abs=1e-4)
    assert upper_bound(5, 5) == upper_bound(0, 0) == 1.0
    assert (needed_trials(0.05), needed_trials(0.01)) == (59, 299)
    assert needed_trials(0.05, 1) == 93
    assert percentile([5, 1, 3], 0.5) == 3 and percentile(range(1, 101), 0.95) == 95
    assert percentile([], 0.5) is None


def test_a_few_people_with_many_attempts_do_not_look_like_many_people():
    even = rate([(f"p{i}", i % 10 == 0) for i in range(100)])
    # The same ten errors of a hundred, but all of them belong to one person of ten.
    one = rate([(f"p{i % 10}", i % 10 == 0) for i in range(100)])
    assert (even.errors, even.trials) == (one.errors, one.trials) == (10, 100)
    assert (even.people, one.people) == (100, 10)
    assert one.upper > even.upper > 0.1
    assert rate([]) == Rate(0, 0, 0, None, 1.0)


def test_rates_have_the_right_errors_and_trials(tmp_path):
    rows = identity.score(load(make_set(tmp_path / "set"), "test"), FakeFaceEngine(), FakePad())
    found = identity.rates(rows, THRESHOLDS)
    counted = {name: (item.errors, item.trials) for name, item in found.items()}
    assert counted == {
        "unusable": (0, 8),
        "bpcer": (0, 8),
        "pad_uncertain": (0, 8),
        "fnmr": (0, 8),
        "not_admitted": (0, 8),
        "fmr": (0, 24),  # 8 pictures against the 3 other people
        "apcer:print": (0, 4),
        "attack_admitted:print": (0, 4),
        "apcer:screen": (4, 4),  # the screen shows the right face and passes everything
        "attack_admitted:screen": (4, 4),
    }
    # Stricter thresholds move genuine students to «uncertain» and to «not matched».
    strict = identity.rates(rows, dict(match=1.01, live=0.95, attack=0.5))
    assert strict["pad_uncertain"].errors == strict["fnmr"].errors == 8
    assert strict["not_admitted"].errors == 8 and strict["bpcer"].errors == 0
    # Scores can be kept: no picture and no template in them.
    text = json.dumps(rows)
    assert "PERSON" not in text and "embedding" not in text
    assert not any(isinstance(value, list) for row in rows for value in row.values())


@pytest.mark.parametrize(
    ("change", "expected"),
    [
        (lambda p, s: p.append({**p[0], "split": "test"}), "listed twice"),
        (lambda p, s: p[3].update(consent_id=""), "no consent_id"),
        (lambda p, s: s[13].update(target="p0"), "the target is in the other split"),
        (lambda p, s: s[13].update(pai=""), "an attack needs pai"),
        (lambda p, s: s[10].update(kind="genuine"), "p2: no reference"),
        (lambda p, s: s[11].update(path="../outside.jpg"), "no such file in the set"),
        (lambda p, s: s[11].update(kind="reference"), "more than one reference"),
    ],
)
def test_a_set_that_breaks_the_rules_is_refused(tmp_path, change, expected):
    (tmp_path / "outside.jpg").write_bytes(b"x")
    with pytest.raises(DatasetError, match=expected):
        load(make_set(tmp_path / "set", change=change), "test")


def test_the_test_set_opens_only_with_an_approved_protocol_and_only_with_one(tmp_path):
    empty = problems(template())
    for name in ("thresholds.live", "criteria.apcer", "minimum.people", "approved", "test_set"):
        assert any(item.startswith(name) for item in empty), name
    good = approved("set-1")
    assert problems(good) == []
    for change, expected in (
        (dict(approved=[dict(name="A", role="", date="x")]), "approved"),
        (dict(pad="another-pad"), "pad: the protocol approves"),
        (dict(test_set="set-2"), "another set"),
        (dict(thresholds=dict(match=0.5, live=0.2, attack=0.3)), "attack is above live"),
        (dict(criteria={**good["criteria"], "fmr": None}), "criteria.fmr"),
    ):
        with pytest.raises(ProtocolError, match=expected):
            open_test_set({**good, **change}, "set-1", VERSIONS, tmp_path)
    assert not (tmp_path / JOURNAL).exists()
    first = open_test_set(good, "set-1", VERSIONS, tmp_path)
    assert open_test_set(good, "set-1", VERSIONS, tmp_path) == first
    # Thresholds changed after the set was seen: refused, new people are needed.
    moved = {**good, "thresholds": {**THRESHOLDS, "live": 0.7}}
    with pytest.raises(ProtocolError, match="new participants"):
        open_test_set(moved, "set-1", VERSIONS, tmp_path)
    assert open_test_set({**moved, "test_set": "set-2"}, "set-2", VERSIONS, tmp_path)


def test_a_verdict_needs_the_bound_and_enough_data():
    protocol = approved("x", criteria=dict.fromkeys(CRITERIA, 0.05))
    good, few = Rate(0, 100, 50, 0.0, 0.03), Rate(0, 3, 3, 0.0, 0.63)
    found = {name: good for name in CRITERIA[:4]}
    found |= {"apcer:print": good, "attack_admitted:print": few}
    found |= {"apcer:mask": Rate(3, 100, 50, 0.03, 0.08), "fnmr": Rate(4, 100, 50, 0.04, 0.09)}
    result = {row["criterion"]: row["verdict"] for row in verdicts(protocol, found)}
    assert result["fmr"] == result["apcer:print"] == "PASS"
    assert result["attack_admitted:print"] == "NOT_ENOUGH_DATA"
    # The measured share is below the limit, but the bound is not.
    assert result["fnmr"] == result["apcer:mask"] == "FAIL"
    # An approved kind of attack that nobody tried is not a success.
    missing = {row["criterion"]: row["verdict"] for row in verdicts(protocol, {"fmr": good})}
    assert missing["apcer:print"] == missing["bpcer"] == "NOT_ENOUGH_DATA"


def test_the_whole_trial_from_the_command_line(tmp_path, monkeypatch, capsys):
    monkeypatch.setattr(cli, "models", lambda *_: (FakeFaceEngine(), FakePad()))
    folder, out = make_set(tmp_path / "set"), tmp_path / "out"
    assert cli.main(["dev", str(folder), "--models", "x", "--out", str(out)]) == 0
    table = json.loads((out / "dev-thresholds.json").read_text())
    assert {row["threshold"] for row in table["match"]} >= {0.05, 0.5, 0.95}
    capsys.readouterr()
    assert cli.main(["check", str(folder), "--split", "test"]) == 0
    checked = json.loads(capsys.readouterr().out)
    assert (checked["people"], checked["samples"]) == (4, 20)
    assert checked["fingerprint"] == fingerprint(load(folder, "test"))

    path = tmp_path / "protocol.json"
    arguments = ["test", str(folder), "--models", "x", "--protocol", str(path), "--out", str(out)]
    path.write_text(json.dumps(template()))
    assert cli.main(arguments) == 2 and "approved" in capsys.readouterr().err
    path.write_text(json.dumps(approved(checked["fingerprint"])))
    # The screen attack passes: the trial fails although nobody listed this kind of attack.
    assert cli.main(arguments) == 1
    report = json.loads((out / "t04-report.json").read_text())
    assert report["verdict"] == "FAIL"
    failed = {row["criterion"] for row in report["criteria"] if row["verdict"] == "FAIL"}
    assert failed >= {"apcer:screen", "attack_admitted:screen"}
    text = (out / "t04-report.md").read_text()
    assert "остаётся выключенным" in text and "| apcer:screen | 4 | 4 |" in text


def test_events_are_matched_once_and_false_alarms_are_counted_by_the_hour():
    def item(session, kind, start, end, reported=None):
        row = dict(session=session, participant=session, type=kind, start=start, end=end)
        return {**row, "reported": reported} if reported is not None else row

    truth = [item("a", "PHONE", 10, 20), item("a", "PHONE", 60, 70), item("b", "PHONE", 5, 9)]
    found = [
        item("a", "PHONE", 12, 14, 15),  # the first interval
        item("a", "PHONE", 15, 16, 17),  # again the first one: a false alarm
        item("a", "PHONE", 71.5, 73, 75),  # the second, within the tolerance
        item("b", "PHONE", 200, 210, 211),  # nothing was there
        item("b", "FACE", 1, 2, 3),
    ]
    sessions = [dict(session=x, participant=x, duration=1800) for x in "abc"]
    result = signals.match_events(truth, found, sessions)
    phone = result["PHONE"]
    counted = [phone[f"{name}"] for name in ("true_positive", "false_positive", "false_negative")]
    assert counted == [2, 2, 1]
    assert (phone["precision"], phone["recall"]) == (0.5, pytest.approx(2 / 3))
    assert phone["f1"] == pytest.approx(4 / 7)
    assert phone["false_alarms_per_hour"] == pytest.approx(2 / 1.5)
    assert (phone["delay_p50_s"], phone["delay_p95_s"]) == (5, 15)
    assert result["FACE"]["recall"] is None and result["FACE"]["false_positive"] == 1
    with pytest.raises(ValueError, match="sessions.csv"):
        signals.match_events(truth, found, sessions[:1])


def test_word_and_letter_errors_in_russian_and_kazakh():
    def answer(language, reference, hypothesis, **extra):
        return dict(
            participant="p", language=language, reference=reference, hypothesis=hypothesis, **extra
        )

    result = signals.speech(
        [
            answer("ru", "Внешнее соединение LEFT JOIN.", "внешнее соединение лефт join", ms="900"),
            answer("ru", "Да", "", terms="да"),
            answer("ru", "Нужен LEFT JOIN", "нужен left join", terms="LEFT JOIN|INNER JOIN"),
            answer("kk", "Кестенің кілті", "кестенин кілті", corrected="Кестенің кілті"),
        ]
    )
    ru, kk = result["ru"], result["kk"]
    assert (ru["word_errors"], ru["words"]) == (2, 8) and ru["wer"] == 0.25
    assert (ru["terms"], ru["terms_lost"], ru["nothing_heard"]) == (3, 2, 1)
    assert (ru["p50_ms"], ru["corrected_by_student"]) == (900, 0)
    assert (kk["word_errors"], kk["words"], kk["letter_errors"]) == (1, 2, 2)
    assert kk["corrected_by_student"] == 1 and math.isclose(kk["cer"], 2 / 14)
