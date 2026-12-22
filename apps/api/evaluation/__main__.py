"""T04 trials (docs/ai/t04-protocol.md). Run from apps/api:

python -m evaluation sizes                          how many trials a limit needs
python -m evaluation template > protocol.json       an empty protocol
python -m evaluation check SET --split test         rules of the set and its fingerprint
python -m evaluation dev SET --models DIR --out DIR scores and a table for choosing thresholds
python -m evaluation test SET --models DIR --protocol protocol.json --out DIR
python -m evaluation events DIR                     detectors on the device
python -m evaluation speech speech.csv              WER and CER
python -m evaluation bench PICTURE --models DIR     time, memory, queue

Dialogue of the study (docs/ai/semantics-protocol.md):

python -m evaluation semantics CORPUS --split dev --model rules-2 --model rules
python -m evaluation semantics CORPUS --split dev --llm CONTAINER --predictions FILE
python -m evaluation semantics-template > protocol.json
python -m evaluation semantics-test CORPUS --model rules --protocol FILE --out DIR
"""

import argparse
import asyncio
import json
import sys
from pathlib import Path
from typing import Any

from app.config import get_settings
from app.face_engine import default_model_dir, get_face_engine
from app.face_pad_minifasnet import MiniFasNetPad, PadModelError
from evaluation import bench, identity, semantics, signals
from evaluation.dataset import DatasetError, fingerprint, load, read_csv
from evaluation.protocol import ProtocolError, open_test_set, sizes, template, verdicts


def models(folder: Path, thresholds: dict[str, float] | None = None):  # noqa: ANN201
    engine = get_face_engine()
    if engine is None:
        raise PadModelError("the face engine is unavailable")
    settings = get_settings()
    own = Path(settings.face_model_dir) if settings.face_model_dir else default_model_dir()
    # While the thresholds are being chosen only scores are used: any pair will do.
    limits = thresholds or dict(live=1.0, attack=0.0)
    pad = MiniFasNetPad(
        folder,
        own,
        live_threshold=limits["live"],
        attack_threshold=limits["attack"],
        score_threshold=settings.face_detection_score_threshold,
        pool=settings.face_analysis_concurrency,
    )
    return engine, pad


def save(path: Path, value: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(value, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


def percent(value: float | None) -> str:
    return "—" if value is None else f"{value * 100:.2f} %"


def markdown(report: dict[str, Any]) -> str:
    passed = report["verdict"] == "PASS"
    lines = [
        f"# {report['protocol']['title']}",
        "",
        f"**Итог: {report['verdict']}.** "
        + (
            "Критерии протокола выполнены для этих версий, порогов и условий."
            if passed
            else "Автоматический допуск остаётся выключенным: личность подтверждает сотрудник."
        ),
        "",
        f"- Протокол: `{report['protocol_sha256']}`",
        f"- Тестовый набор: `{report['test_set']}`",
        f"- Модели: `{report['engine']}`, `{report['pad']}`",
        f"- Пороги: {report['protocol']['thresholds']}",
        "",
        "| Критерий | Ошибок | Попыток | Людей | Доля | Верхняя граница | Предел | Итог |",
        "|---|---|---|---|---|---|---|---|",
    ]
    lines += [
        f"| {row['criterion']} | {row['errors']} | {row['trials']} | {row['people']} "
        f"| {percent(row['value'])} | {percent(row['upper'])} | {percent(row['limit'])} "
        f"| {row['verdict']} |"
        for row in report["criteria"]
    ]
    lines += ["", "## Студент не допущен с первой попытки, по условиям", ""]
    lines += [
        "| Условие | Значение | Ошибок | Попыток | Людей | Доля |",
        "|---|---|---|---|---|---|",
    ]
    lines += [
        f"| {key} | {value} | {row['errors']} | {row['trials']} | {row['people']} "
        f"| {percent(row['value'])} |"
        for key, values in report["by_condition"].items()
        for value, row in values.items()
    ]
    signed = "; ".join(f"{x['name']}, {x['role']}, {x['date']}" for x in report["approved"])
    lines += ["", f"Протокол утвердили: {signed}.", "", "Отчёт подписали: ____________________", ""]
    return "\n".join(lines)


def run_test(args: argparse.Namespace) -> int:
    protocol = json.loads(args.protocol.read_text(encoding="utf-8"))
    samples = load(args.set, "test")
    thresholds = protocol.get("thresholds") or {}
    ready = all(isinstance(thresholds.get(name), int | float) for name in ("live", "attack"))
    engine, pad = models(args.models, thresholds if ready else None)
    signature = open_test_set(
        protocol,
        fingerprint(samples),
        dict(engine=engine.model_version, pad=pad.version),
        args.protocol.resolve().parent,
    )
    rows = identity.score(samples, engine, pad)
    found = identity.rates(rows, thresholds, protocol["confidence"])
    criteria = verdicts(protocol, found)
    states = {row["verdict"] for row in criteria}
    report = dict(
        verdict=next((x for x in ("FAIL", "NOT_ENOUGH_DATA") if x in states), "PASS"),
        protocol=protocol,
        protocol_sha256=signature,
        approved=protocol["approved"],
        test_set=protocol["test_set"],
        engine=engine.model_version,
        pad=pad.version,
        criteria=criteria,
        rates={key: value.as_dict() for key, value in found.items()},
        by_condition=identity.by_condition(rows, thresholds, protocol["confidence"]),
        timing=identity.timing(rows),
    )
    save(args.out / "test-scores.json", rows)
    save(args.out / "t04-report.json", report)
    (args.out / "t04-report.md").write_text(markdown(report), encoding="utf-8")
    print(report["verdict"])
    return 0 if report["verdict"] == "PASS" else 1


def run_semantics(args: argparse.Namespace) -> dict[str, Any]:
    """Side by side on train or dev; the test set needs ``semantics-test``."""
    rows = semantics.load(args.corpus, args.split)
    found = {}
    for name in args.model:
        version, classify = semantics.CLASSIFIERS[name]
        found[version] = semantics.predict(rows, classify)
    if args.llm:
        found[semantics.runtime.MODEL] = semantics.predict_model(rows, args.llm)
        if args.save:
            lines = [json.dumps(row) for row in found[semantics.runtime.MODEL]]
            args.save.write_text("\n".join(lines) + "\n", encoding="utf-8")
    for path in args.predictions:
        found[path.stem] = semantics.read_predictions(path)
    return dict(
        fingerprint=semantics.fingerprint(rows),
        answers=len(rows),
        models={name: semantics.measure(rows, values) for name, values in found.items()},
    )


def run_semantics_test(args: argparse.Namespace) -> int:
    protocol = json.loads(args.protocol.read_text(encoding="utf-8"))
    rows = semantics.load(args.corpus, "test")
    if args.predictions:
        # The device ran the model; the file is named after the approved version.
        version, classify = args.predictions.stem, None
    else:
        version, classify = semantics.CLASSIFIERS[args.model]
    signature = semantics.open_protocol(
        protocol, semantics.fingerprint(rows), version, args.protocol.resolve().parent
    )
    values = (
        semantics.predict(rows, classify)
        if classify
        else semantics.read_predictions(args.predictions)
    )
    found = semantics.measure(rows, values, protocol["confidence"])
    criteria = semantics.verdicts(protocol, found)
    states = {row["verdict"] for row in criteria}
    verdict = next((x for x in ("NOT_ENOUGH_DATA", "FAIL") if x in states), "PASS")
    save(
        args.out / "semantics-report.json",
        dict(
            verdict=verdict,
            protocol=protocol,
            protocol_sha256=signature,
            criteria=criteria,
            measured=found,
            predictions_sha256=semantics.digest(values) if args.predictions else None,
        ),
    )
    print(verdict)
    return 0 if verdict == "PASS" else 1


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        prog="python -m evaluation",
        description=__doc__,
        formatter_class=argparse.RawDescriptionHelpFormatter,
    )
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("sizes")
    commands.add_parser("template")
    for name in ("check", "dev", "test"):
        command = commands.add_parser(name)
        command.add_argument("set", type=Path)
        if name == "check":
            command.add_argument("--split", choices=("dev", "test"), required=True)
        else:
            command.add_argument("--models", type=Path, required=True)
            command.add_argument("--out", type=Path, required=True)
        if name == "test":
            command.add_argument("--protocol", type=Path, required=True)
    commands.add_parser("events").add_argument("folder", type=Path)
    commands.add_parser("speech").add_argument("file", type=Path)
    command = commands.add_parser("bench")
    command.add_argument("picture", type=Path)
    command.add_argument("--models", type=Path, required=True)
    command.add_argument("--rounds", type=int, default=100)
    command = commands.add_parser("semantics")
    command.add_argument("corpus", type=Path)
    command.add_argument("--split", choices=("train", "dev"), required=True)
    command.add_argument(
        "--model", action="append", default=[], choices=list(semantics.CLASSIFIERS)
    )
    command.add_argument("--llm", help="name of a running llama.cpp container")
    command.add_argument("--save", type=Path, help="keep the answers of the --llm model")
    command.add_argument("--predictions", type=Path, action="append", default=[])
    commands.add_parser("semantics-template")
    command = commands.add_parser("semantics-test")
    command.add_argument("corpus", type=Path)
    source = command.add_mutually_exclusive_group(required=True)
    source.add_argument("--model", choices=list(semantics.CLASSIFIERS))
    source.add_argument("--predictions", type=Path)
    command.add_argument("--protocol", type=Path, required=True)
    command.add_argument("--out", type=Path, required=True)
    args = parser.parse_args(argv)
    try:
        if args.command == "semantics-test":
            return run_semantics_test(args)
        if args.command == "test":
            return run_test(args)
        if args.command == "sizes":
            result: Any = sizes()
        elif args.command == "template":
            result = template()
        elif args.command == "check":
            samples = load(args.set, args.split)
            result = dict(
                split=args.split,
                samples=len(samples),
                people=len({item.participant for item in samples}),
                fingerprint=fingerprint(samples),
            )
        elif args.command == "dev":
            engine, pad = models(args.models)
            rows = identity.score(load(args.set, "dev"), engine, pad)
            save(args.out / "dev-scores.json", rows)
            save(args.out / "dev-thresholds.json", identity.tuning_table(rows, 0.95))
            result = dict(engine=engine.model_version, pad=pad.version, **identity.timing(rows))
        elif args.command == "events":
            tables = (
                read_csv(args.folder / f"{name}.csv") for name in ("truth", "found", "sessions")
            )
            result = signals.match_events(*tables)
        elif args.command == "semantics":
            result = run_semantics(args)
        elif args.command == "semantics-template":
            result = semantics.protocol_template()
        elif args.command == "speech":
            result = signals.speech(read_csv(args.file))
        else:
            engine, pad = models(args.models)
            result = asyncio.run(bench.run(engine, pad, args.picture.read_bytes(), args.rounds))
    except (DatasetError, ProtocolError, PadModelError, OSError, ValueError) as error:
        print(error, file=sys.stderr)
        return 2
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
