"""Подготовка face_embedder для Client AI (ТЗ §12: сверка личности и identity drift).

Источник — Qualcomm AI Hub mobile_facenet (Apache-2.0): ONNX float, вход 112×112 RGB в [0, 1],
эмбеддинг 128-d. Модель поставляется «парной»: входы img1/img2 и выход embeddings[2, 128], веса —
во внешнем файле .data. Движку нужен один вход и один файл, поэтому:

  1. веса встраиваются в граф (один файл, onnxruntime-web не ищет .data рядом);
  2. вход img2 перенаправляется на img1 — строки батча в режиме инференса независимы;
  3. остаётся только путь до эмбеддинга первой строки, вход/выход переименовываются в image/embedding;
  4. эквивалентность с исходной моделью проверяется на случайных парах.

Запуск (нужны onnx, onnxruntime, numpy):
    uv run --with onnx --with onnxruntime --with numpy python scripts/prepare-face-embedder.py <mobile_facenet.onnx> <out_dir>
"""
from __future__ import annotations

import json
import sys
import tempfile
from pathlib import Path

import numpy as np
import onnx
import onnxruntime as ort
from onnx import utils

EMBEDDING_OUTPUT = "val_639"  # Unsqueeze(add_12): эмбеддинг img1 после TTA-суммы с отражением

# Platt-калибровка «косинус → вероятность, что это тот же человек» для этой модели и 5-точечного
# выравнивания. Получена scripts/calibrate-face-embedder.py: подгонка на LFW train, проверка на LFW test.
CALIBRATION = {
    "method": "platt",
    "a": 31.4549,
    "b": -9.6379,
    "dataset": "LFW pairs (sklearn fetch_lfw_pairs): подгонка на train (1925 пар), проверка на test (876 пар)",
    "pipeline": "MediaPipe Face Landmarker → 5 точек → подобие (Umeyama) в шаблон ArcFace 112×112 → MobileFaceNet",
    "test_metrics": {"auc": 0.9979, "eer": 0.011, "threshold_0.6": {"cos": 0.319, "far": 0.0045, "tar": 0.984}, "threshold_0.7": {"cos": 0.333, "far": 0.0, "tar": 0.984}},
}


def prepare(src: Path, out_dir: Path) -> Path:
    out_dir.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory() as tmp:
        tmp_dir = Path(tmp)
        full = onnx.load(str(src), load_external_data=True)
        inline = tmp_dir / "inline.onnx"
        onnx.save(full, str(inline))

        graph = full.graph
        for node in graph.node:
            node.input[:] = ["img1" if name == "img2" else name for name in node.input]
        kept_inputs = [i for i in graph.input if i.name != "img2"]
        del graph.input[:]
        graph.input.extend(kept_inputs)
        rewired = tmp_dir / "rewired.onnx"
        onnx.save(full, str(rewired))

        single = tmp_dir / "single.onnx"
        utils.extract_model(str(rewired), str(single), input_names=["img1"], output_names=[EMBEDDING_OUTPUT])
        model = onnx.load(str(single))
        rename = {"img1": "image", EMBEDDING_OUTPUT: "embedding"}
        for node in model.graph.node:
            node.input[:] = [rename.get(n, n) for n in node.input]
            node.output[:] = [rename.get(n, n) for n in node.output]
        model.graph.input[0].name = "image"
        model.graph.output[0].name = "embedding"
        model.producer_name = "proctoring: qualcomm mobile_facenet, single-input"
        onnx.checker.check_model(model)
        target = out_dir / "model.onnx"
        onnx.save(model, str(target))

        # эквивалентность с исходной парной моделью
        rng = np.random.default_rng(0)
        reference = ort.InferenceSession(str(inline))
        candidate = ort.InferenceSession(str(target))
        worst = 0.0
        for _ in range(5):
            a = rng.random((1, 3, 112, 112), dtype=np.float32)
            b = rng.random((1, 3, 112, 112), dtype=np.float32)
            ref = reference.run(None, {"img1": a, "img2": b})[0][0]
            got = candidate.run(None, {"image": a})[0].reshape(-1)
            worst = max(worst, float(np.abs(got - ref).max()))
        if worst > 1e-5:
            raise SystemExit(f"эмбеддинг расходится с исходной моделью: max |diff| = {worst}")

    manifest = {
        "code": "face_embedder",
        "version": out_dir.name,
        "file": "model.onnx",
        "input_size": 112,
        # вход в [0, 1]: движок считает (x − mean) / std по байтам 0..255
        "mean": 0,
        "std": 255,
        "embedding_size": 128,
        "source": "Qualcomm AI Hub mobile_facenet (onnx float), https://huggingface.co/qualcomm/MobileFaceNet",
        "license": "Apache-2.0",
        "training_data": "MS-Celeb-1M (ArcFace loss)",
        "note": f"img2 перенаправлен на img1, оставлен путь до эмбеддинга первой строки; max |diff| с исходником = {worst}",
        # движок выравнивает лицо по 5 точкам; калибровка измерена именно для такого пайплайна
        "alignment": "arcface-5pt",
        "calibration": CALIBRATION,
    }
    (out_dir / "manifest.json").write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"face_embedder → {target} (max |diff| = {worst})")
    return target


if __name__ == "__main__":
    if len(sys.argv) != 3:
        raise SystemExit(__doc__)
    prepare(Path(sys.argv[1]), Path(sys.argv[2]))
