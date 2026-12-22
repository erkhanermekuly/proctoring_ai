"""The labelled set of volunteers: two CSV files and pictures next to them.

participants.csv  participant,split,consent_id
samples.csv       sample,participant,kind,path,target,pai,device,browser,light

``split`` belongs to the person, not to the picture: nobody can be in the tuning set and in the
test. ``kind``: reference (one for a person), genuine, attack. An attack has ``pai``, the kind of
the instrument (print, screen, mask, injection ...), and ``target``, whose account is attacked;
``participant`` is who presents it. The files stay outside the repository.
"""

import csv
import hashlib
from dataclasses import dataclass
from pathlib import Path

SPLITS = ("dev", "test")
KINDS = ("reference", "genuine", "attack")
CONDITIONS = ("device", "browser", "light")


class DatasetError(Exception):
    """The set breaks a rule of the protocol; the message names every problem."""


@dataclass(frozen=True)
class Sample:
    sample: str
    participant: str
    kind: str
    path: Path
    target: str
    pai: str
    device: str
    browser: str
    light: str


def read_csv(path: Path) -> list[dict[str, str]]:
    with path.open(encoding="utf-8-sig", newline="") as source:
        return [
            {key: (value or "").strip() for key, value in row.items() if key}
            for row in csv.DictReader(source)
        ]


def load(folder: Path, split: str) -> list[Sample]:
    if split not in SPLITS:
        raise DatasetError(f"split: {split}")
    problems: list[str] = []
    people: dict[str, str] = {}
    for row in read_csv(folder / "participants.csv"):
        name = row.get("participant", "")
        if not name or name in people:
            problems.append(f"participant {name!r}: empty or listed twice")
        if row.get("split") not in SPLITS:
            problems.append(f"participant {name}: split must be dev or test")
        if not row.get("consent_id"):
            problems.append(f"participant {name}: no consent_id")
        people[name] = row.get("split", "")
    samples: list[Sample] = []
    seen: set[str] = set()
    references: set[str] = set()
    root = folder.resolve()
    for row in read_csv(folder / "samples.csv"):
        name, person, kind = (row.get(key, "") for key in ("sample", "participant", "kind"))
        target, pai = row.get("target", ""), row.get("pai", "")
        if not name or name in seen:
            problems.append(f"sample {name!r}: empty or listed twice")
        seen.add(name)
        if kind not in KINDS:
            problems.append(f"sample {name}: kind {kind!r}")
        if person not in people:
            problems.append(f"sample {name}: unknown participant")
        path = (root / row.get("path", "")).resolve()
        if not path.is_relative_to(root) or not path.is_file():
            problems.append(f"sample {name}: no such file in the set")
        if kind == "reference":
            if person in references:
                problems.append(f"participant {person}: more than one reference")
            references.add(person)
        if kind == "attack":
            if not pai:
                problems.append(f"sample {name}: an attack needs pai")
            if target not in people:
                problems.append(f"sample {name}: unknown target")
            elif people.get(person) != people[target]:
                problems.append(f"sample {name}: the target is in the other split")
        if people.get(person) == split:
            conditions = {key: row.get(key, "") or "unknown" for key in CONDITIONS}
            samples.append(Sample(name, person, kind, path, target, pai, **conditions))
    needed = {x.participant for x in samples if x.kind == "genuine"}
    needed |= {x.target for x in samples if x.kind == "attack"}
    problems += [f"participant {name}: no reference" for name in sorted(needed - references)]
    if not samples:
        problems.append(f"no samples in split {split}")
    if problems:
        raise DatasetError("\n".join(problems))
    return samples


def fingerprint(samples: list[Sample]) -> str:
    """The same people, labels and bytes give the same value."""
    digest = hashlib.sha256()
    for item in sorted(samples, key=lambda value: value.sample):
        fields = (item.sample, item.participant, item.kind, item.target, item.pai)
        fields += (item.device, item.browser, item.light)
        digest.update("\x1f".join(fields).encode() + b"\x1e")
        digest.update(hashlib.sha256(item.path.read_bytes()).digest())
    return digest.hexdigest()
