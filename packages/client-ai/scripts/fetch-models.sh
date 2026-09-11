#!/usr/bin/env bash
# Загрузка/раскладка моделей Client AI (ТЗ §13, §22: версии моделей фиксируются на старте сессии).
# Результат: <target>/<ai_models.code>/<ai_models.version>/… + wasm-рантаймы MediaPipe и onnxruntime-web.
#
#   ./scripts/fetch-models.sh [target_dir]      # по умолчанию ./models (apps/web раздаёт как /models)
#
# MediaPipe Face Landmarker скачивается с официального CDN Google. ONNX-модели (object detector, face
# embedder) не входят в поставку из-за лицензий/размера — см. models/README.md, как экспортировать и положить их.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PKG_DIR="$(cd "$HERE/.." && pwd)"
TARGET="${1:-$PKG_DIR/models}"
ROOT_NM="$(cd "$PKG_DIR/../.." && pwd)/node_modules"

FACE_LANDMARKER_VERSION="${FACE_LANDMARKER_VERSION:-face_landmarker-v1.0}"
OBJECT_DETECTOR_VERSION="${OBJECT_DETECTOR_VERSION:-object_detector-1.0}"
FACE_EMBEDDER_VERSION="${FACE_EMBEDDER_VERSION:-face_embedder-1.0}"

FACE_LANDMARKER_URL="https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task"

log() { printf '\033[1;34m[models]\033[0m %s\n' "$*"; }

mkdir -p "$TARGET"

# ---- MediaPipe Face Landmarker (.task) + wasm
dst="$TARGET/face_landmarker/$FACE_LANDMARKER_VERSION"
mkdir -p "$dst"
if [ ! -f "$dst/face_landmarker.task" ]; then
  log "face_landmarker → $dst"
  curl -fL --retry 3 -o "$dst/face_landmarker.task" "$FACE_LANDMARKER_URL"
else
  log "face_landmarker уже есть: $dst"
fi
cat > "$dst/manifest.json" <<JSON
{"code": "face_landmarker", "version": "$FACE_LANDMARKER_VERSION", "file": "face_landmarker.task", "source": "$FACE_LANDMARKER_URL", "license": "Apache-2.0"}
JSON

mp_wasm="$ROOT_NM/@mediapipe/tasks-vision/wasm"
if [ -d "$mp_wasm" ]; then
  mkdir -p "$TARGET/mediapipe/wasm"
  cp "$mp_wasm"/* "$TARGET/mediapipe/wasm/"
  log "mediapipe wasm → $TARGET/mediapipe/wasm"
else
  log "ВНИМАНИЕ: $mp_wasm не найден — выполните npm install в корне"
fi

# ---- onnxruntime-web wasm
ort_dist="$ROOT_NM/onnxruntime-web/dist"
if [ -d "$ort_dist" ]; then
  mkdir -p "$TARGET/onnxruntime"
  cp "$ort_dist"/*.wasm "$TARGET/onnxruntime/" 2>/dev/null || true
  cp "$ort_dist"/*.mjs "$TARGET/onnxruntime/" 2>/dev/null || true
  log "onnxruntime wasm → $TARGET/onnxruntime"
else
  log "ВНИМАНИЕ: $ort_dist не найден — выполните npm install в корне"
fi

# ---- face_embedder: Qualcomm MobileFaceNet (Apache-2.0), приводится к одному входу
FACE_EMBEDDER_URL="${FACE_EMBEDDER_URL:-https://qaihub-public-assets.s3.us-west-2.amazonaws.com/qai-hub-models/models/mobile_facenet/releases/v0.62.1/mobile_facenet-onnx-float.zip}"
emb_dst="$TARGET/face_embedder/$FACE_EMBEDDER_VERSION"
if [ ! -f "$emb_dst/model.onnx" ]; then
  if command -v uv >/dev/null 2>&1; then
    tmp="$(mktemp -d)"
    log "face_embedder ← $FACE_EMBEDDER_URL"
    curl -fL --retry 3 -o "$tmp/mfn.zip" "$FACE_EMBEDDER_URL"
    python3 -c "import zipfile,sys; zipfile.ZipFile(sys.argv[1]).extractall(sys.argv[2])" "$tmp/mfn.zip" "$tmp"
    uv run --quiet --with onnx --with onnxruntime --with numpy python "$HERE/prepare-face-embedder.py" \
      "$(find "$tmp" -name 'mobile_facenet.onnx' | head -1)" "$emb_dst"
    rm -rf "$tmp"
  else
    log "ВНИМАНИЕ: для face_embedder нужен uv (onnx + onnxruntime) — см. scripts/prepare-face-embedder.py"
  fi
else
  log "face_embedder уже есть: $emb_dst/model.onnx"
fi

# ---- object_detector: YOLO-подобная ONNX (лицензии YOLO различаются — выбор за оператором)
#   OBJECT_DETECTOR_ONNX=/путь/yolov8n.onnx OBJECT_DETECTOR_INPUT=320 ./scripts/fetch-models.sh
od_dst="$TARGET/object_detector/$OBJECT_DETECTOR_VERSION"
if [ -n "${OBJECT_DETECTOR_ONNX:-}" ] && [ ! -f "$od_dst/model.onnx" ]; then
  mkdir -p "$od_dst"
  cp "$OBJECT_DETECTOR_ONNX" "$od_dst/model.onnx"
  cat > "$od_dst/manifest.json" <<JSON
{"code": "object_detector", "version": "$OBJECT_DETECTOR_VERSION", "file": "model.onnx", "input_size": ${OBJECT_DETECTOR_INPUT:-640}, "score_threshold": 0.35, "source": "$(basename "$OBJECT_DETECTOR_ONNX")"}
JSON
  log "object_detector ← $OBJECT_DETECTOR_ONNX"
fi

# ---- проверка: каких ONNX-моделей не хватает
for pair in "object_detector:$OBJECT_DETECTOR_VERSION" "face_embedder:$FACE_EMBEDDER_VERSION"; do
  code="${pair%%:*}"; ver="${pair##*:}"
  d="$TARGET/$code/$ver"
  mkdir -p "$d"
  if [ -f "$d/model.onnx" ]; then
    log "$code уже есть: $d/model.onnx"
  else
    log "$code: положите model.onnx (+ manifest.json) в $d — см. models/README.md"
  fi
done

log "Готово. Раздавайте каталог как \$VITE_MODELS_BASE_URL (по умолчанию /models)."
