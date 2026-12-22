"""HYB-09: denials in the rules, the frozen shadow experiment and the trial of the labels."""

import csv
import json
from pathlib import Path

import evaluation.__main__ as cli
import pytest
from evaluation import semantics
from evaluation.dataset import DatasetError
from evaluation.protocol import ProtocolError

from app.config import get_settings
from app.studies import agents, graph, runtime
from app.studies.bank import digest, template
from tests.helpers_study import stored

PROBE = Path(semantics.__file__).parent / "data" / "semantic-probe.csv"


@pytest.mark.parametrize(
    ("text", "label"),
    [
        ("Не всегда одна строка", "UNCERTAIN"),
        ("Всегда одна строка? Нет, не всегда одна строка.", "UNCERTAIN"),
        ("Неверно, что всегда одна строка", "UNCERTAIN"),
        ("НЕ ТОЛЬКО совпадения", "UNCERTAIN"),
        ("Әрқашан бір жол емес", "UNCERTAIN"),
        ("Тек сәйкестіктер деген қате", "UNCERTAIN"),
        # A denial of something else in another clause leaves the error an error.
        ("Всегда одна строка, даже если совпадений нет", "MULTIPLICITY_ERROR"),
        ("Нет. Всегда одна строка", "MULTIPLICITY_ERROR"),
        ("Учитываем только совпадения, остальные не нужны", "MATCHES_ONLY"),
        ("Әрқашан бір жол, NULL жоқ", "MULTIPLICITY_ERROR"),
        # «не» inside a word is not a denial.
        ("Всегда одна строка независимо от работ", "MULTIPLICITY_ERROR"),
    ],
)
def test_a_denied_error_is_not_an_error(text, label):
    assert graph.classify(text) == label
    found = agents.classify(text, "A01")
    assert (found["gap"] == label) is (label != "UNCERTAIN")
    assert found["label"] == ("UNCERTAIN" if label == "UNCERTAIN" else "MISCONCEPTION")


def test_the_words_of_a_full_answer_do_not_make_a_denial_full():
    for text in ("LEFT не сохраняет строку, там NULL", "LEFT солжақ жолды сақтамайды, NULL"):
        assert agents.classify(text, "E01")["label"] != "FULL", text
    kept = "LEFT сохраняет строку, совпадения нет, справа NULL"
    assert agents.classify(kept, "E01")["label"] == "FULL"
    sql = "SELECT t.id, COUNT(c.id) FROM t LEFT JOIN c ON c.t = t.id GROUP BY t.id"
    assert agents.classify(sql, "T01")["label"] == "FULL"
    assert agents.classify("LEFT JOIN не нужен, " + sql, "T01")["label"] == "UNCERTAIN"


def test_the_baseline_of_the_plan_is_kept_and_differs_only_in_denials():
    for text in graph.CASES:
        old, new = semantics.baseline(text, "E01"), graph.classify(text)
        assert old == new or (new == "UNCERTAIN" and old in semantics.ERRORS), text
    assert semantics.baseline("Не всегда одна строка", "E01") == "MULTIPLICITY_ERROR"


def test_the_shadow_model_is_approved_with_the_protocol(
    study, student_tokens, session_factory, monkeypatch
):
    from sqlalchemy import select

    from app.studies.models import AgentRun, Protocol
    from tests.helpers_proctoring import run

    active = study.open_pilot("B")

    async def shadows():
        async with session_factory() as db:
            pr = await db.get(Protocol, active["id"])
            rows = await db.scalars(select(AgentRun).where(AgentRun.agent_id == "A07"))
            queued = [(r.status, r.failure) for r in rows if r.model_version == runtime.MODEL]
            return pr.manifest["shadow"], queued

    # Approved without a model. The server gets one later: the answers still do not go to it.
    assert run(shadows())[0] is None
    monkeypatch.setattr(get_settings(), "study_model_enabled", True)
    joined = study.send(student_tokens, "join", active, consent=True)
    study.pass_test(student_tokens)
    study.answer(student_tokens, "Строка остаётся")
    assert run(shadows())[1] == [("FALLBACK", "SHADOW_NOT_APPROVED")]
    assert stored(session_factory, joined["id"])["item"] == "A01"
    # The approved model and another one.
    assert runtime.shadow_problem(dict(shadow=runtime.shadow())) is None
    replaced = dict(runtime.shadow(), model="another")
    assert runtime.shadow_problem(dict(shadow=replaced)) == "MODEL_CHANGED"


def corpus(path, change=None):
    """Four people for the test, two languages; the annotators differ once."""
    texts = {
        "MULTIPLICITY_ERROR": ("всегда одна строка", "әрқашан бір жол"),
        "MATCHES_ONLY": ("только совпадения", "тек сәйкестік"),
        "PARTIAL": ("потому что left", "өйткені left"),
        "UNCERTAIN": ("не знаю", "білмеймін"),
        "FULL": ("не всегда одна строка", "әрқашан бір жол емес"),
    }
    rows = []
    for person in range(8):
        split, language = "test" if person >= 4 else "dev", "ru" if person % 2 == 0 else "kk"
        for label, pair in texts.items():
            rows.append(
                dict(
                    answer=f"a{len(rows)}",
                    participant=f"p{person}",
                    split=split,
                    task_family=f"{split}-family",
                    item="E01",
                    language=language,
                    category="paraphrase",
                    text=pair[person % 2],
                    label_a=label,
                    label_b=label,
                    label="",
                )
            )
    rows[-1].update(label_b="PARTIAL", label="FULL")
    if change:
        change(rows)
    with path.open("w", newline="", encoding="utf-8") as output:
        table = csv.DictWriter(output, fieldnames=list(rows[0]))
        table.writeheader()
        table.writerows(rows)
    return path


@pytest.mark.parametrize(
    ("change", "expected"),
    [
        (lambda r: r[0].update(participant="p7"), "participant p7: in more than one split"),
        (lambda r: r[0].update(task_family="test-family"), "task_family test-family: in more"),
        (lambda r: r[0].update(label_b=""), "two labels are needed"),
        (lambda r: r[0].update(label_b="FULL"), "the annotators differ and nobody decided"),
        (lambda r: r[0].update(label="FULL"), "contradicts both annotators"),
        (lambda r: r[0].update(item="K01"), "answer a0: item"),
        (lambda r: r[0].update(answer="a1"), "listed twice"),
    ],
)
def test_a_corpus_that_breaks_the_rules_is_refused(tmp_path, change, expected):
    with pytest.raises(DatasetError, match=expected):
        semantics.load(corpus(tmp_path / "corpus.csv", change), "test")


def test_measures_of_a_known_corpus(tmp_path):
    rows = semantics.load(corpus(tmp_path / "corpus.csv"), "test")
    assert len(rows) == 20
    old = semantics.measure(rows, semantics.predict(rows, semantics.baseline))
    new = semantics.measure(rows, semantics.predict(rows, semantics.CLASSIFIERS["rules"][1]))
    # Version 2 leads all four right answers along the way of an error, version 3 none.
    assert (old["wrong_detour"]["errors"], new["wrong_detour"]["errors"]) == (4, 0)
    assert (old["wrong_branch"]["errors"], new["wrong_branch"]["errors"]) == (4, 0)
    # Groups A and B: an error does not change the way of the fixed group.
    assert old["wrong_branch_fixed_group"]["errors"] == 0
    assert new["labels"]["FULL"] == dict(expected=4, found=0, correct=0, precision=None, recall=0.0)
    assert new["confusion"]["FULL"] == {"UNCERTAIN": 4}
    # F1: three labels are perfect, UNCERTAIN has 4 of 8, FULL is never found.
    assert new["macro_f1"]["value"] == pytest.approx((3 + 2 * 4 / (4 + 8) + 0) / 5)
    assert new["macro_f1"]["people"] == 4 and new["macro_f1_kk"]["people"] == 2
    assert (new["uncertain"]["errors"], new["uncertain"]["trials"]) == (4, 16)
    assert new["annotators"]["differed"] == 1 and 0.9 < new["annotators"]["kappa"] < 1


def test_a_failure_is_not_an_opinion_and_predictions_must_fit(tmp_path):
    rows = semantics.load(corpus(tmp_path / "corpus.csv"), "test")
    values = semantics.predict(rows, semantics.CLASSIFIERS["rules"][1])
    values[0].update(label="FULL", failure="TIMEOUT")
    found = semantics.measure(rows, values)
    assert found["failures"] == {"TIMEOUT": 1} and found["labels"]["FULL"]["found"] == 0
    for wrong in (values[1:], [*values, values[0]], [dict(values[0], label="GOOD"), *values[1:]]):
        with pytest.raises(ValueError):
            semantics.measure(rows, wrong)
    assert semantics.kappa([]) is None and semantics.kappa([("FULL", "FULL")]) is None
    assert semantics.kappa([("A", "A"), ("B", "B"), ("A", "B"), ("B", "A")]) == 0


def test_the_trial_of_the_labels_opens_once_with_an_approved_protocol(tmp_path, capsys):
    path = corpus(tmp_path / "corpus.csv")
    rows = semantics.load(path, "test")
    file, out = tmp_path / "protocol.json", tmp_path / "out"
    arguments = ["semantics-test", str(path), "--protocol", str(file), "--out", str(out)]
    arguments += ["--model", "rules"]
    file.write_text(json.dumps(semantics.protocol_template()))
    assert cli.main(arguments) == 2 and "criteria.macro_f1: not set" in capsys.readouterr().err
    good = {
        **semantics.protocol_template(),
        **semantics.versions(graph.VERSION),
        "criteria": dict(
            macro_f1=0.5, macro_f1_ru=0.5, macro_f1_kk=0.5, uncertain=0.6, wrong_branch=0.3
        )
        | dict(wrong_detour=0.6),
        "minimum": dict(people_of_each_language=2, answers_of_each_label=4, kappa=0.6),
        "test_set": semantics.fingerprint(rows),
        "approved": [dict(name="A", role="методист", date="2027-01-15")],
    }
    with pytest.raises(ProtocolError, match="classifier: the protocol approves local-dialogue-3"):
        semantics.open_protocol(good, good["test_set"], "local-dialogue-2", tmp_path)
    file.write_text(json.dumps(good))
    assert cli.main(arguments) == 0
    report = json.loads((out / "semantics-report.json").read_text())
    assert report["verdict"] == "PASS" and report["protocol_sha256"] == digest(good)
    # Easier limits after the set was seen: refused.
    good["criteria"]["macro_f1"] = 0.1
    file.write_text(json.dumps(good))
    assert cli.main(arguments) == 2 and "new participants" in capsys.readouterr().err
    good["minimum"]["people_of_each_language"] = 30
    found = semantics.measure(rows, semantics.predict(rows, semantics.CLASSIFIERS["rules"][1]))
    assert {row["verdict"] for row in semantics.verdicts(good, found)} == {"NOT_ENOUGH_DATA"}


def test_the_probe_of_the_developer_cannot_be_taken_for_a_trial():
    rows = semantics.load(PROBE, "dev")
    assert {row["participant"] for row in rows} == {"developer"}
    with pytest.raises(DatasetError, match="no answers in split test"):
        semantics.load(PROBE, "test")
    found = semantics.measure(rows, semantics.predict(rows, semantics.CLASSIFIERS["rules"][1]))
    # One author: no interval can be given.
    assert found["macro_f1"]["lower"] is None
    assert found["wrong_detour"]["errors"] == 0
    keys = [item["key"] for item in template()["items"].values() if len(item["key"]) > 12]
    assert not any(key in row["text"] for key in keys for row in rows)
