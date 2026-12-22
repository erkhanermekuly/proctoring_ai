"""Кандидат PAD: MiniFASNetV2 + MiniFASNetV1SE (Minivision Silent-Face-Anti-Spoofing, Apache-2.0).

НЕ подключён к допуску: ``app.face_pad.get_pad_engine`` возвращает None, пока нет подписанного
отчёта T04 (HYB-07). Класс нужен испытаниям (``apps/api/evaluation``): измеряется ровно тот код,
который потом может быть включён.

Файлы моделей в репозиторий не входят; адреса, контрольные суммы и происхождение —
docs/ai/t04-protocol.md. Обработка повторяет код авторов: вырез лица с полями 2,7 и 4,0, размер
80×80, BGR без нормировки, softmax, среднее двух сетей; класс 1 — живое лицо. Отличие одно: рамку
лица даёт YuNet, а не RetinaFace авторов, поэтому их показатели сюда не переносятся.
"""

import hashlib
import queue
from pathlib import Path
from typing import Any

from app.face_engine import DETECTOR_FILE, MAX_ANALYSIS_SIDE, MODEL_SHA256
from app.face_pad import ATTACK, LIVE, UNCERTAIN, PadResult

# Файл → (SHA-256, поля вокруг лица).
MODELS = {
    "MiniFASNetV2.onnx": (
        "b32929adc2d9c34b9486f8c4c7bc97c1b69bc0ea9befefc380e4faae4e463907",
        2.7,
    ),
    "MiniFASNetV1SE.onnx": (
        "ebab7f90c7833fbccd46d3a555410e78d969db5438e169b6524be444862b3676",
        4.0,
    ),
}
INPUT_SIDE = 80
LIVE_CLASS = 1


class PadModelError(Exception):
    """Файла модели нет или он не тот."""


def checked(path: Path, digest: str) -> str:
    if not path.is_file() or hashlib.sha256(path.read_bytes()).hexdigest() != digest:
        raise PadModelError(f"model file is missing or altered: {path.name}")
    return str(path)


def patch_box(
    width: int, height: int, box: tuple[float, ...], scale: float
) -> tuple[int, int, int, int]:
    """Рамка с полями внутри кадра: у края кадра она сдвигается, а не обрезается."""
    x, y, face_width, face_height = box
    scale = min((height - 1) / face_height, (width - 1) / face_width, scale)
    half_width, half_height = face_width * scale / 2, face_height * scale / 2
    left, right = x + face_width / 2 - half_width, x + face_width / 2 + half_width
    top, bottom = y + face_height / 2 - half_height, y + face_height / 2 + half_height
    shift_x = max(0.0, -left) - max(0.0, right - (width - 1))
    shift_y = max(0.0, -top) - max(0.0, bottom - (height - 1))
    return (
        int(left + shift_x),
        int(top + shift_y),
        int(right + shift_x),
        int(bottom + shift_y),
    )


class MiniFasNetPad:
    version = "minifasnet-v2+v1se@b32929ad+ebab7f90"

    def __init__(
        self,
        model_dir: Path,
        face_model_dir: Path,
        *,
        live_threshold: float,
        attack_threshold: float,
        score_threshold: float = 0.8,
        pool: int = 2,
    ) -> None:
        """Пороги обязательны: значений по умолчанию нет, их задаёт утверждённый протокол."""
        import cv2
        import numpy

        if not 0 <= attack_threshold <= live_threshold <= 1:
            raise ValueError("0 <= attack_threshold <= live_threshold <= 1")
        self._cv2, self._np = cv2, numpy
        self.live_threshold, self.attack_threshold = live_threshold, attack_threshold
        detector = checked(face_model_dir / DETECTOR_FILE, MODEL_SHA256[DETECTOR_FILE])
        paths = [(checked(model_dir / name, sha), side) for name, (sha, side) in MODELS.items()]
        self._nets: queue.Queue[tuple[Any, list[tuple[Any, float]]]] = queue.Queue()
        for _ in range(pool):
            self._nets.put(
                (
                    cv2.FaceDetectorYN.create(detector, "", (320, 320), score_threshold, 0.3, 50),
                    [(cv2.dnn.readNetFromONNX(path), side) for path, side in paths],
                )
            )

    def live_score(self, image: bytes) -> float | None:
        """Вероятность живого лица для самого крупного лица кадра; None — лица нет."""
        cv2, np = self._cv2, self._np
        frame = cv2.imdecode(np.frombuffer(image, dtype=np.uint8), cv2.IMREAD_COLOR)
        if frame is None or frame.size == 0:
            return None
        height, width = frame.shape[:2]
        scale = min(1.0, MAX_ANALYSIS_SIDE / max(height, width))
        if scale < 1.0:
            size = (round(width * scale), round(height * scale))
            frame = cv2.resize(frame, size, interpolation=cv2.INTER_AREA)
            height, width = frame.shape[:2]
        nets = self._nets.get()
        try:
            detector, classifiers = nets
            detector.setInputSize((width, height))
            _, faces = detector.detect(frame)
            if faces is None or len(faces) == 0:
                return None
            box = tuple(float(value) for value in max(faces, key=lambda row: row[2] * row[3])[:4])
            total = 0.0
            for net, margin in classifiers:
                left, top, right, bottom = patch_box(width, height, box, margin)
                patch = frame[top : bottom + 1, left : right + 1]
                patch = cv2.resize(patch, (INPUT_SIDE, INPUT_SIDE))
                net.setInput(cv2.dnn.blobFromImage(patch))
                logits = net.forward()[0].astype(np.float64)
                shares = np.exp(logits - logits.max())
                total += float(shares[LIVE_CLASS] / shares.sum())
            return total / len(classifiers)
        finally:
            self._nets.put(nets)

    def decide(self, score: float | None) -> str:
        if score is None:
            return UNCERTAIN
        if score >= self.live_threshold:
            return LIVE
        return ATTACK if score < self.attack_threshold else UNCERTAIN

    def assess(self, image: bytes) -> PadResult:
        return PadResult(self.decide(self.live_score(image)))
