"""Time, throughput, memory and the queue of the server check. Accuracy is not measured here."""

import asyncio
import os
import platform
import random
import resource
import time
from pathlib import Path
from typing import Any

from app.config import get_settings
from app.face_engine import FaceEngine, analyze_face, in_face_pool
from app.hybrid_identity_api import ProbeQueue
from app.identity_baseline import probe_slots
from evaluation.identity import LiveScorer
from evaluation.stats import percentile

BURSTS = ((30, 0.5), (100, 2.0), (300, 10.0))  # students, seconds


def memory_mb() -> float:
    pages = int(Path("/proc/self/statm").read_text().split()[1])
    return round(pages * os.sysconf("SC_PAGE_SIZE") / 1024**2, 1)


async def check(engine: FaceEngine, pad: LiveScorer, image: bytes) -> None:
    await analyze_face(engine, image)
    await in_face_pool(pad.live_score, image)


async def burst(engine, pad, image, students: int, seconds: float) -> dict[str, Any]:  # noqa: ANN001
    """Students who press the button at random moments of a short interval."""
    generator = random.Random(students)  # noqa: S311 - arrival times
    queue, slots = ProbeQueue(), probe_slots()
    waited: list[float] = []
    refused = 0

    async def one(moment: float) -> None:
        nonlocal refused
        await asyncio.sleep(moment)
        started = time.perf_counter()
        if not await queue.enter(slots):
            refused += 1
            return
        try:
            await check(engine, pad, image)
        finally:
            slots.release()
        waited.append((time.perf_counter() - started) * 1000)

    await asyncio.gather(*(one(generator.uniform(0, seconds)) for _ in range(students)))
    return dict(
        students=students,
        seconds=seconds,
        sent_to_staff=refused,
        p50_ms=round(percentile(waited, 0.5) or 0),
        p95_ms=round(percentile(waited, 0.95) or 0),
    )


async def run(engine: FaceEngine, pad: LiveScorer, image: bytes, rounds: int) -> dict[str, Any]:
    before = memory_mb()
    threads = get_settings().face_analysis_concurrency
    await asyncio.gather(*(check(engine, pad, image) for _ in range(threads * 2)))  # warm up
    stages: dict[str, list[float]] = {"comparison": [], "pad": [], "both": []}
    cpu = time.process_time()
    for _ in range(rounds):
        moments = [time.perf_counter()]
        await analyze_face(engine, image)
        moments.append(time.perf_counter())
        await in_face_pool(pad.live_score, image)
        moments.append(time.perf_counter())
        stages["comparison"].append((moments[1] - moments[0]) * 1000)
        stages["pad"].append((moments[2] - moments[1]) * 1000)
        stages["both"].append((moments[2] - moments[0]) * 1000)
    cpu = (time.process_time() - cpu) * 1000 / rounds
    started = time.perf_counter()
    await asyncio.gather(*(check(engine, pad, image) for _ in range(rounds)))
    return dict(
        processor=platform.processor() or platform.machine(),
        cores=os.cpu_count(),
        threads=threads,
        rounds=rounds,
        time_ms={
            name: dict(p50=round(percentile(v, 0.5), 1), p95=round(percentile(v, 0.95), 1))
            for name, v in stages.items()
        },
        cpu_ms_per_check=round(cpu, 1),
        checks_per_second=round(rounds / (time.perf_counter() - started), 1),
        memory_mb=dict(
            before=before,
            after=memory_mb(),
            peak=round(resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / 1024, 1),
        ),
        bursts=[await burst(engine, pad, image, *item) for item in BURSTS],
    )
