"""Events of the detectors on the device (A06) and speech recognition: metrics from log files.

truth.csv    session,participant,type,start,end          labelled intervals, seconds
found.csv    session,participant,type,start,end,reported events of the browser; reported: when sent
sessions.csv session,participant,duration                every session, also without any event
speech.csv   participant,language,reference,hypothesis,corrected,terms,ms
"""

import re
import unicodedata
from typing import Any

from evaluation.stats import edit_distance, grouped, percentile, rate

TOLERANCE_SECONDS = 2.0  # docs/ai/model-cards.md, 9.2


def match_events(
    truth: list[dict[str, str]],
    found: list[dict[str, str]],
    sessions: list[dict[str, str]],
    confidence: float = 0.95,
) -> dict[str, Any]:
    """An interval is found once; a second event for it is a false alarm."""
    hours = sum(float(row["duration"]) for row in sessions) / 3600
    known = {row["session"] for row in sessions}
    stray = {row["session"] for row in [*truth, *found]} - known
    if stray or not hours:
        raise ValueError(f"sessions.csv does not list: {sorted(stray)}")
    result = {}
    for kind in sorted({row["type"] for row in [*truth, *found]}):
        expected = [row for row in truth if row["type"] == kind]
        events = sorted(
            (row for row in found if row["type"] == kind), key=lambda row: float(row["start"])
        )
        taken: set[int] = set()
        delays: list[float] = []
        misses: list[tuple[str, bool]] = []
        for wanted in expected:
            start, end = float(wanted["start"]), float(wanted["end"])
            hit = next(
                (
                    index
                    for index, event in enumerate(events)
                    if index not in taken
                    and event["session"] == wanted["session"]
                    and float(event["start"]) <= end + TOLERANCE_SECONDS
                    and float(event["end"]) >= start - TOLERANCE_SECONDS
                ),
                None,
            )
            misses.append((wanted["participant"], hit is None))
            if hit is not None:
                taken.add(hit)
                delays.append(float(events[hit]["reported"]) - start)
        false = [(event["participant"], index not in taken) for index, event in enumerate(events)]
        hits, wrong = len(taken), len(events) - len(taken)
        precision = hits / len(events) if events else None
        recall = hits / len(expected) if expected else None
        total = 2 * hits + wrong + len(expected) - hits
        result[kind] = dict(
            true_positive=hits,
            false_positive=wrong,
            false_negative=len(expected) - hits,
            precision=precision,
            recall=recall,
            f1=2 * hits / total if total else None,
            missed=rate(misses, confidence).as_dict(),
            wrong_events=rate(false, confidence).as_dict(),
            false_alarms_per_hour=wrong / hours,
            hours=hours,
            delay_p50_s=percentile(delays, 0.5),
            delay_p95_s=percentile(delays, 0.95),
        )
    return result


def words(text: str) -> list[str]:
    """Letters of any alphabet and digits; case and punctuation do not count as mistakes."""
    return re.findall(r"[^\W_]+", unicodedata.normalize("NFC", text).casefold())


def speech(rows: list[dict[str, str]]) -> dict[str, Any]:
    """WER and CER of a language are sums over all its answers, not means of the answers."""
    result = {}
    for language, items in grouped(rows, lambda row: row["language"]).items():
        word_errors = word_count = letter_errors = letter_count = terms = lost = changed = empty = 0
        for row in items:
            expected, heard = words(row["reference"]), words(row["hypothesis"])
            if not expected:
                raise ValueError("speech.csv: an empty reference")
            word_errors += edit_distance(expected, heard)
            word_count += len(expected)
            letter_errors += edit_distance(" ".join(expected), " ".join(heard))
            letter_count += len(" ".join(expected))
            wanted = [term for term in row.get("terms", "").split("|") if term.strip()]
            line = f" {' '.join(heard)} "
            terms += len(wanted)
            lost += sum(f" {' '.join(words(term))} " not in line for term in wanted)
            changed += words(row.get("corrected", "")) not in ([], heard)
            empty += not heard
        spent = [float(row["ms"]) for row in items if row.get("ms")]
        result[language] = dict(
            answers=len(items),
            people=len({row["participant"] for row in items}),
            wer=word_errors / word_count,
            word_errors=word_errors,
            words=word_count,
            cer=letter_errors / letter_count,
            letter_errors=letter_errors,
            letters=letter_count,
            terms=terms,
            terms_lost=lost,
            corrected_by_student=changed,
            nothing_heard=empty,
            p50_ms=percentile(spent, 0.5),
            p95_ms=percentile(spent, 0.95),
        )
    return result
