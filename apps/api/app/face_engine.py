"""Серверное распознавание лиц (ТЗ §12): детекция YuNet и биометрический шаблон SFace.

Эталон снимается при первом входе студента, перед экзаменом снимок сравнивается с эталоном
здесь, на сервере: результат клиента подделать нельзя. Модели (OpenCV Zoo) лежат рядом
с кодом (``apps/api/models/face``), контрольные суммы сверяются при загрузке; сеть наружу
не нужна (on-premise).

- Шаблон — 128 чисел float32, нормированных на единичную длину; сходство — косинус.
- Порог по умолчанию 0,363 — рекомендованный авторами SFace (``FACE_MATCH_THRESHOLD``).
- Анализ нагружает CPU: не больше ``FACE_ANALYSIS_CONCURRENCY`` снимков одновременно
  (отдельный пул потоков), у каждого потока свой экземпляр сетей (``cv2.dnn`` не
  потокобезопасен).
- Шаблон хранится только зашифрованным (тот же MultiFernet, что и секреты интеграций).
"""

import asyncio
import base64
import hashlib
import logging
import math
import os
import queue
import struct
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from functools import lru_cache
from pathlib import Path
from typing import Any, Protocol

from app.config import get_settings
from app.integration_secrets import decrypt_secret, encrypt_secret

logger = logging.getLogger(__name__)

DETECTOR_FILE = "face_detection_yunet_2023mar.onnx"
RECOGNIZER_FILE = "face_recognition_sface_2021dec.onnx"
MODEL_SHA256 = {
    DETECTOR_FILE: "8f2383e4dd3cfbb4553ea8718107fc0423210dc964f9f4280604804ed2552fa4",
    RECOGNIZER_FILE: "0ba9fbfa01b5270c96627c4ef784da859931e02f04419c829e83484087c34e79",
}
MODEL_VERSION = "opencv-yunet-2023mar+sface-2021dec"
EMBEDDING_SIZE = 128
# Детекция на уменьшенном кадре: снимок веб-камеры (640–1920 px) → не больше 960 px.
MAX_ANALYSIS_SIDE = 960
# Лица меньше 40 % ширины самого крупного — фон (фото на стене, люди вдали), не второй человек.
SECONDARY_FACE_RATIO = 0.4
# Защита от «бомб» распаковки: снимок ≤ 2 МБ, но JPEG может заявить огромное разрешение.
os.environ.setdefault("OPENCV_IO_MAX_IMAGE_PIXELS", str(40_000_000))

# Причины, по которым шаблон не построен (коды ошибок API: FACE_<причина>).
NO_FACE = "NO_FACE"
MULTIPLE_FACES = "MULTIPLE_FACES"
FACE_TOO_SMALL = "FACE_TOO_SMALL"
IMAGE_INVALID = "IMAGE_INVALID"

MATCH = "MATCH"
MISMATCH = "MISMATCH"
MANUAL_REVIEW = "MANUAL_REVIEW"


class FaceEngineUnavailableError(Exception):
    """OpenCV или файлы моделей недоступны."""


@dataclass(frozen=True)
class FaceAnalysis:
    faces: int
    embedding: tuple[float, ...] | None = None
    score: float | None = None
    problem: str | None = None

    def details(self) -> dict[str, Any]:
        result: dict[str, Any] = {"faces": self.faces}
        if self.score is not None:
            result["score"] = round(self.score, 4)
        if self.problem is not None:
            result["problem"] = self.problem
        return result


class FaceEngine(Protocol):
    model_version: str

    def analyze(self, image: bytes) -> FaceAnalysis:
        """Одно лицо → шаблон; иначе ``problem``. Вызывается в потоке пула."""


def default_model_dir() -> Path:
    return Path(__file__).resolve().parents[1] / "models" / "face"


def _verify_file(path: Path) -> None:
    if not path.is_file():
        raise FaceEngineUnavailableError(f"model file is missing: {path.name}")
    digest = hashlib.sha256(path.read_bytes()).hexdigest()
    if digest != MODEL_SHA256[path.name]:
        raise FaceEngineUnavailableError(f"model checksum mismatch: {path.name}")


class OpenCvFaceEngine:
    model_version = MODEL_VERSION

    def __init__(self, model_dir: Path, *, score_threshold: float, min_size: int, pool: int):
        try:
            import cv2
            import numpy
        except ImportError as exc:  # pragma: no cover - зависит от окружения
            raise FaceEngineUnavailableError("opencv-python-headless is not installed") from exc
        for name in MODEL_SHA256:
            _verify_file(model_dir / name)
        self._cv2 = cv2
        self._np = numpy
        self._detector_path = str(model_dir / DETECTOR_FILE)
        self._recognizer_path = str(model_dir / RECOGNIZER_FILE)
        self._score_threshold = score_threshold
        self._min_size = min_size
        self._nets: queue.Queue[tuple[Any, Any]] = queue.Queue()
        for _ in range(pool):
            self._nets.put(self._create_nets())

    def _create_nets(self) -> tuple[Any, Any]:
        detector = self._cv2.FaceDetectorYN.create(
            self._detector_path, "", (320, 320), self._score_threshold, 0.3, 50
        )
        recognizer = self._cv2.FaceRecognizerSF.create(self._recognizer_path, "")
        return detector, recognizer

    def analyze(self, image: bytes) -> FaceAnalysis:
        cv2, np = self._cv2, self._np
        frame = cv2.imdecode(np.frombuffer(image, dtype=np.uint8), cv2.IMREAD_COLOR)
        if frame is None or frame.size == 0:
            return FaceAnalysis(faces=0, problem=IMAGE_INVALID)
        height, width = frame.shape[:2]
        scale = min(1.0, MAX_ANALYSIS_SIDE / max(height, width))
        if scale < 1.0:
            frame = cv2.resize(
                frame, (round(width * scale), round(height * scale)), interpolation=cv2.INTER_AREA
            )
            height, width = frame.shape[:2]
        detector, recognizer = self._nets.get()
        try:
            detector.setInputSize((width, height))
            _, detected = detector.detect(frame)
            faces = [] if detected is None else sorted(detected, key=lambda row: -row[2] * row[3])
            if not faces:
                return FaceAnalysis(faces=0, problem=NO_FACE)
            largest = faces[0]
            significant = [row for row in faces if row[2] >= largest[2] * SECONDARY_FACE_RATIO]
            score = float(largest[-1])
            if len(significant) > 1:
                return FaceAnalysis(faces=len(significant), score=score, problem=MULTIPLE_FACES)
            if min(largest[2], largest[3]) / scale < self._min_size:
                return FaceAnalysis(faces=1, score=score, problem=FACE_TOO_SMALL)
            aligned = recognizer.alignCrop(frame, largest)
            feature = recognizer.feature(aligned).flatten().astype(np.float64)
        finally:
            self._nets.put((detector, recognizer))
        return FaceAnalysis(faces=1, embedding=normalized(feature.tolist()), score=score)


def normalized(values: list[float]) -> tuple[float, ...]:
    norm = math.sqrt(sum(value * value for value in values)) or 1.0
    return tuple(value / norm for value in values)


def cosine_similarity(left: tuple[float, ...], right: tuple[float, ...]) -> float:
    return sum(a * b for a, b in zip(left, right, strict=True))


def seal_embedding(embedding: tuple[float, ...]) -> str:
    packed = struct.pack(f"<{len(embedding)}f", *embedding)
    sealed = encrypt_secret(base64.b64encode(packed).decode())
    if sealed is None:  # pragma: no cover - шаблон всегда непустой
        raise ValueError("empty embedding")
    return sealed


def open_embedding(sealed: str | None) -> tuple[float, ...] | None:
    """None — шаблон удалён или не расшифровывается (ключ шифрования сменили без ротации)."""
    raw = decrypt_secret(sealed)
    if raw is None:
        return None
    packed = base64.b64decode(raw)
    if len(packed) != EMBEDDING_SIZE * 4:
        return None
    return normalized(list(struct.unpack(f"<{EMBEDDING_SIZE}f", packed)))


@lru_cache
def _engine() -> OpenCvFaceEngine:
    settings = get_settings()
    return OpenCvFaceEngine(
        Path(settings.face_model_dir) if settings.face_model_dir else default_model_dir(),
        score_threshold=settings.face_detection_score_threshold,
        min_size=settings.face_min_size_px,
        pool=settings.face_analysis_concurrency,
    )


def get_face_engine() -> FaceEngine | None:
    """Зависимость FastAPI: None, если движок недоступен (причина — в журнале, один раз)."""
    try:
        return _engine()
    except FaceEngineUnavailableError as exc:
        _log_unavailable(str(exc))
        return None


@lru_cache
def _log_unavailable(reason: str) -> None:
    logger.error("face engine unavailable: %s", reason)


@lru_cache
def _executor() -> ThreadPoolExecutor:
    # Отдельный пул: очередь снимков не занимает общий пул потоков (хранилище, хеширование).
    return ThreadPoolExecutor(
        max_workers=get_settings().face_analysis_concurrency, thread_name_prefix="face"
    )


async def analyze_face(engine: FaceEngine, image: bytes) -> FaceAnalysis:
    """Анализ в отдельном пуле: не больше FACE_ANALYSIS_CONCURRENCY снимков на процесс."""
    return await in_face_pool(engine.analyze, image)


async def in_face_pool[T](task: Callable[[bytes], T], image: bytes) -> T:
    """Вывод модели лица (распознавание, PAD) в общем ограниченном пуле потоков."""
    return await asyncio.get_running_loop().run_in_executor(_executor(), task, image)


def match_decision(similarity: float) -> str:
    return MATCH if similarity >= get_settings().face_match_threshold else MISMATCH
