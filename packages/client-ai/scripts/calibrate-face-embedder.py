"""Калибровка face_embedder: воспроизводит браузерный пайплайн и подбирает Platt-калибровку (ТЗ §12).

Пайплайн совпадает с движком Client AI: MediaPipe Face Landmarker → 5 точек (радужки, нос, углы рта) →
преобразование подобия по Умеяме в шаблон ArcFace 112×112 → MobileFaceNet → L2 → косинус.
Для сравнения считается и «кроп по рамке» — прежний способ, непригодный для сверки.

Подгонка — на парах LFW train, проверка — на LFW test (модель их не видела). Результат — коэффициенты
a, b для models/face_embedder/<версия>/manifest.json и таблица FAR/TAR для выбора порога политики.

Запуск (скачает LFW ≈ 250 МБ в ./lfw):
    uv run --python 3.12 --with mediapipe --with onnxruntime --with numpy --with opencv-python-headless \
        --with scikit-learn python scripts/calibrate-face-embedder.py
"""
from __future__ import annotations

from pathlib import Path

import cv2
import mediapipe as mp
import numpy as np
import onnxruntime as ort
from mediapipe.tasks import python as mpt
from mediapipe.tasks.python import vision

MODELS = str(Path(__file__).resolve().parent.parent / 'models')
landmarker = vision.FaceLandmarker.create_from_options(vision.FaceLandmarkerOptions(
    base_options=mpt.BaseOptions(model_asset_path=f'{MODELS}/face_landmarker/face_landmarker-v1.0/face_landmarker.task'),
    running_mode=vision.RunningMode.IMAGE, num_faces=2))
emb = ort.InferenceSession(f'{MODELS}/face_embedder/face_embedder-1.0/model.onnx')

# ArcFace-шаблон 112×112: левый глаз, правый глаз, нос, левый и правый угол рта (в координатах изображения)
TEMPLATE = np.array([[38.2946, 51.6963], [73.5318, 51.5014], [56.0252, 71.7366], [41.5493, 92.3655], [70.7299, 92.2041]], dtype=np.float64)
IRIS_A, IRIS_B, NOSE, MOUTH_A, MOUTH_B = 468, 473, 1, 61, 291


def umeyama(src: np.ndarray, dst: np.ndarray) -> np.ndarray:
    """Подобие (масштаб + поворот + сдвиг) src → dst по методу Умеямы; 2×3."""
    n = src.shape[0]
    mu_s, mu_d = src.mean(0), dst.mean(0)
    s, d = src - mu_s, dst - mu_d
    cov = d.T @ s / n
    u, sig, vt = np.linalg.svd(cov)
    sgn = np.eye(2)
    if np.linalg.det(u) * np.linalg.det(vt) < 0:
        sgn[1, 1] = -1
    r = u @ sgn @ vt
    var_s = (s ** 2).sum() / n
    scale = np.trace(np.diag(sig) @ sgn) / var_s
    t = mu_d - scale * r @ mu_s
    return np.hstack([scale * r, t[:, None]])


def detect(rgb: np.ndarray):
    res = landmarker.detect(mp.Image(image_format=mp.ImageFormat.SRGB, data=np.ascontiguousarray(rgb)))
    if len(res.face_landmarks) != 1:
        return None
    return np.array([[p.x, p.y] for p in res.face_landmarks[0]], dtype=np.float64)


def crop_bbox(rgb: np.ndarray, lm: np.ndarray, margin: float = 0.25) -> np.ndarray:
    """Точная копия cropRect() из embedder-task.ts: квадрат по большей стороне рамки, поле 25%."""
    h, w = rgb.shape[:2]
    x0, y0 = lm[:, 0].min(), lm[:, 1].min()
    bw, bh = lm[:, 0].max() - x0, lm[:, 1].max() - y0
    side = max(bw * w, bh * h) * (1 + 2 * margin)
    cx, cy = (x0 + bw / 2) * w, (y0 + bh / 2) * h
    sx, sy = max(0.0, cx - side / 2), max(0.0, cy - side / 2)
    sw, sh = min(w - sx, side), min(h - sy, side)
    patch = rgb[int(sy):int(sy + sh), int(sx):int(sx + sw)]
    return cv2.resize(patch, (112, 112), interpolation=cv2.INTER_LINEAR)


def five_points(lm: np.ndarray, w: int, h: int) -> np.ndarray:
    pts = lm[[IRIS_A, IRIS_B, NOSE, MOUTH_A, MOUTH_B]] * [w, h]
    eyes = sorted(pts[:2].tolist(), key=lambda p: p[0])
    mouth = sorted(pts[3:].tolist(), key=lambda p: p[0])
    return np.array([eyes[0], eyes[1], pts[2].tolist(), mouth[0], mouth[1]], dtype=np.float64)


def crop_aligned(rgb: np.ndarray, lm: np.ndarray) -> np.ndarray:
    h, w = rgb.shape[:2]
    m = umeyama(five_points(lm, w, h), TEMPLATE)
    return cv2.warpAffine(rgb, m, (112, 112), flags=cv2.INTER_LINEAR, borderMode=cv2.BORDER_CONSTANT, borderValue=0)


def embed(face112: np.ndarray) -> np.ndarray:
    x = (face112.astype(np.float32) / 255.0).transpose(2, 0, 1)[None]
    v = emb.run(None, {'image': x})[0].reshape(-1)
    return v / (np.linalg.norm(v) or 1)


def roc(sims: np.ndarray, labels: np.ndarray) -> tuple[float, float]:
    order = np.argsort(-sims)
    y = labels[order]
    tpr = np.cumsum(y) / y.sum()
    fpr = np.cumsum(1 - y) / (1 - y).sum()
    fnr = 1 - tpr
    i = int(np.argmin(np.abs(fnr - fpr)))
    return float(np.trapezoid(tpr, fpr)), float((fnr[i] + fpr[i]) / 2)


def lfw_sims(subset: str, data_home: str) -> dict[str, np.ndarray]:
    from sklearn.datasets import fetch_lfw_pairs

    d = fetch_lfw_pairs(subset=subset, color=True, resize=1.0, slice_=None, data_home=data_home)
    bbox, aligned, labels = [], [], []
    for (a, b), t in zip(d.pairs, d.target):
        a8, b8 = (a * 255).astype(np.uint8), (b * 255).astype(np.uint8)
        la, lb = detect(a8), detect(b8)
        if la is None or lb is None:  # на кадре не ровно одно лицо — в движке это тоже отказ
            continue
        bbox.append(float(embed(crop_bbox(a8, la)) @ embed(crop_bbox(b8, lb))))
        aligned.append(float(embed(crop_aligned(a8, la)) @ embed(crop_aligned(b8, lb))))
        labels.append(int(t))
    return {"bbox": np.array(bbox), "aligned": np.array(aligned), "labels": np.array(labels)}


if __name__ == "__main__":
    from sklearn.linear_model import LogisticRegression

    train, test = lfw_sims("train", "./lfw"), lfw_sims("test", "./lfw")
    print(f"LFW: train {len(train['labels'])} пар, test {len(test['labels'])} пар")
    for mode in ("bbox", "aligned"):
        auc, eer = roc(test[mode], test["labels"])
        print(f"  [{mode:7}] test AUC={auc:.4f}  EER={eer * 100:.1f}%")

    lr = LogisticRegression(C=1e6).fit(train["aligned"][:, None], train["labels"])
    a, b = float(lr.coef_[0, 0]), float(lr.intercept_[0])
    print(f"\nPlatt: score = sigmoid({a:.4f}·cos {b:+.4f})  → manifest.json calibration: {{\"method\": \"platt\", \"a\": {a:.4f}, \"b\": {b:.4f}}}")
    s = test["aligned"]; y = test["labels"]
    score = 1 / (1 + np.exp(-(a * s + b)))
    for thr in (0.5, 0.6, 0.7, 0.8, 0.9):
        far = (score[y == 0] >= thr).mean(); tar = (score[y == 1] >= thr).mean()
        print(f"  порог политики {thr:.1f} ⇔ cos ≥ {(np.log(thr / (1 - thr)) - b) / a:.3f}:  FAR {far * 100:5.2f}%   TAR {tar * 100:5.1f}%")
