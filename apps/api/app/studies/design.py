"""The design of the study that people approve with the protocol (plan HYB-10).

Consent text, the entry level and the size of the sample are settled before recruitment and are
part of the fingerprint the reviewers sign. A pilot may run on drafts; the main sample may not.

`python -m app.studies.design --error-b 0.30 --effect 10` prints the size of the sample.
"""

import argparse
import json
import math
from statistics import NormalDist

from app.studies.bank import digest, pair

CONSENT_VERSION = "draft-1"
GROUPS = 3
# GENERAL and TARGET alternate inside a group: a group is made of pairs.
RECOMMENDATIONS = 2


def consent_template():
    """A draft for the lawyer and the supervisor; nobody approved it."""
    return dict(
        version=CONSENT_VERSION,
        **pair(
            "Я добровольно участвую в исследовании обучения теме LEFT JOIN. Меня случайно"
            " определят в одну из трёх групп: тест, диалог с одинаковыми вопросами или диалог"
            " с подбором вопросов. Сохраняются мои учебные ответы, баллы и время; фото, видео,"
            " звук и события прокторинга в исследование не передаются. Экспертам и в выгрузке"
            " мои ответы видны без имени. Результаты не влияют на оценки и не попадают в"
            " ведомость. Через 30 дней мне предложат ещё одну работу. Я могу отказаться"
            " в любой момент без объяснений и последствий: мои ответы и баллы после этого не"
            " используются в расчётах. Если я не участвую, учебные материалы и экзамен для меня"
            " не меняются.",
            "Мен LEFT JOIN тақырыбын оқыту зерттеуіне өз еркіммен қатысамын. Мені үш топтың"
            " біріне кездейсоқ бөледі: тест, сұрақтары бірдей диалог немесе сұрақтары"
            " таңдалатын диалог. Менің оқу жауаптарым, балдарым және уақытым сақталады; фото,"
            " бейне, дыбыс және прокторинг оқиғалары зерттеуге берілмейді. Сарапшыларға және"
            " шығарылған деректерде жауаптарым атымсыз көрінеді. Нәтижелер бағаларға әсер"
            " етпейді және ведомосқа түспейді. 30 күннен кейін маған тағы бір жұмыс"
            " ұсынылады. Мен кез келген уақытта түсіндірмесіз және салдарсыз бас тарта"
            " аламын: содан кейін жауаптарым мен балдарым есептеуде қолданылмайды. Қатыспасам,"
            " оқу материалдары мен емтихан мен үшін өзгермейді.",
        ),
    )


def sample_size(error_b, effect_pp, alpha=0.05, power=0.8, dropout=0.2):
    """People for C against B: a two-sided test of two shares of wrong forecasts.

    ``error_b``: the share expected in the fixed group; ``effect_pp``: the smallest decrease in
    group C, in percentage points, that is worth noticing. The numbers come from the pilot and
    from the supervisor, not from this function."""
    error_c = error_b - effect_pp / 100
    if not (0 < error_c < error_b < 1 and 0 < alpha < 1 and 0.5 <= power < 1 and 0 <= dropout < 1):
        raise ValueError("SAMPLE_INVALID")
    normal = NormalDist()
    z = normal.inv_cdf(1 - alpha / 2) + normal.inv_cdf(power)
    variance = error_b * (1 - error_b) + error_c * (1 - error_c)
    complete = math.ceil(z**2 * variance / (effect_pp / 100) ** 2)
    invited = math.ceil(complete / (1 - dropout))
    per_group = math.ceil(invited / RECOMMENDATIONS) * RECOMMENDATIONS
    return dict(complete_per_group=complete, per_group=per_group, total=per_group * GROUPS)


def frozen_sample(plan):
    """The approved assumptions together with the size that follows from them."""
    return dict(plan, **sample_size(**plan)) if plan else None


def drafts(manifest):
    """Materials still marked as the developer's draft."""
    bank = manifest["bank"]
    versions = {
        "consent": (manifest.get("consent") or {}).get("version"),
        "lecture": bank.get("lecture_version"),
        **{f"item {code}": row.get("version") for code, row in bank["items"].items()},
    }
    return sorted(name for name, value in versions.items() if not value or "draft" in value.lower())


def unsettled(manifest):
    """What keeps the main sample from being approved; a pilot has none of these limits."""
    if manifest.get("mode") != "MAIN":
        return []
    found = [f"draft: {name}" for name in drafts(manifest)]
    if not manifest.get("baseline"):
        found.append("baseline")
    if not manifest.get("sample"):
        found.append("sample")
    return found


def entry_level(earned, possible, cutoff):
    """L2 from the cutoff of the entry exam up. The participant does not choose the level."""
    return "L2" if 100 * earned >= cutoff * possible else "L1"


def consent_receipt(manifest, language):
    """What exactly the participant agreed to."""
    text = manifest.get("consent")
    if not text:
        return None
    return dict(version=text["version"], language=language, sha256=digest(text[language]))


def main(argv=None):
    parser = argparse.ArgumentParser(description="Size of the main sample")
    parser.add_argument("--error-b", type=float, required=True, help="wrong forecasts in group B")
    parser.add_argument("--effect", type=float, required=True, help="percentage points")
    parser.add_argument("--alpha", type=float, default=0.05)
    parser.add_argument("--power", type=float, default=0.8)
    parser.add_argument("--dropout", type=float, default=0.2)
    args = parser.parse_args(argv)
    try:
        size = sample_size(args.error_b, args.effect, args.alpha, args.power, args.dropout)
    except ValueError as error:
        parser.error(str(error))
    print(json.dumps(size))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
