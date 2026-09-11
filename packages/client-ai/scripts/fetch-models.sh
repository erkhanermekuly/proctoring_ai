#!/usr/bin/env bash
# Загрузка/раскладка моделей Client AI — логика OpenProctorAI (ADR-022): face-api.js + COCO-SSD mobilenet_v2.
# Результат: <target>/<ai_models.code>/<ai_models.version>/… (версии фиксируются на старте сессии, ТЗ §22).
#
#   ./scripts/fetch-models.sh [target_dir]      # по умолчанию ./models (apps/web раздаёт как /models)
#
# face-api.js: веса берутся из FACE_API_WEIGHTS_DIR (по умолчанию — копия OpenProctorAI рядом с проектом),
# иначе скачиваются из репозитория face-api.js (MIT). COCO-SSD: model.json + 17 шардов из tfjs-models (Apache-2.0).
# После раскладки всё раздаётся из инфраструктуры заказчика — внешние CDN в браузере не нужны (on-premise, ТЗ §2).
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PKG_DIR="$(cd "$HERE/.." && pwd)"
TARGET="${1:-$PKG_DIR/models}"

FACE_API_VERSION="${FACE_API_VERSION:-face_api-0.22.2}"
COCO_SSD_VERSION="${COCO_SSD_VERSION:-coco_ssd-mobilenet_v2-2.2.2}"
FACE_API_WEIGHTS_DIR="${FACE_API_WEIGHTS_DIR:-$PKG_DIR/../../../OpenProctorAI/frontend/public/models}"
FACE_API_URL="${FACE_API_URL:-https://raw.githubusercontent.com/justadudewhohacks/face-api.js/master/weights}"
COCO_SSD_URL="${COCO_SSD_URL:-https://storage.googleapis.com/tfjs-models/savedmodel/ssd_mobilenet_v2}"

FACE_API_FILES=(
  tiny_face_detector_model-weights_manifest.json tiny_face_detector_model-shard1
  face_landmark_68_model-weights_manifest.json face_landmark_68_model-shard1
  face_recognition_model-weights_manifest.json face_recognition_model-shard1 face_recognition_model-shard2
)

log() { printf '\033[1;34m[models]\033[0m %s\n' "$*"; }

mkdir -p "$TARGET"

# ---- face-api.js: TinyFaceDetector + 68 landmarks + FaceRecognitionNet
dst="$TARGET/face_api/$FACE_API_VERSION"
mkdir -p "$dst"
for f in "${FACE_API_FILES[@]}"; do
  if [ -f "$dst/$f" ]; then continue; fi
  if [ -f "$FACE_API_WEIGHTS_DIR/$f" ]; then
    cp "$FACE_API_WEIGHTS_DIR/$f" "$dst/$f"
  else
    curl -fL --retry 3 -o "$dst/$f" "$FACE_API_URL/$f"
  fi
done
cat > "$dst/manifest.json" <<JSON
{"code": "face_api", "version": "$FACE_API_VERSION", "runtime": "@vladmandic/face-api 1.7.15 (веса face-api.js 0.22.2), tfjs 4.22", "nets": ["tiny_face_detector", "face_landmark_68", "face_recognition"], "license": "MIT"}
JSON
log "face_api → $dst"

# ---- COCO-SSD mobilenet_v2 (@tensorflow-models/coco-ssd, base: 'mobilenet_v2')
dst="$TARGET/coco_ssd/$COCO_SSD_VERSION"
mkdir -p "$dst"
if [ ! -f "$dst/model.json" ]; then
  curl -fL --retry 3 -o "$dst/model.json" "$COCO_SSD_URL/model.json"
fi
python3 - "$dst/model.json" <<'PY' | while read -r shard; do
import json, sys
for m in json.load(open(sys.argv[1]))["weightsManifest"]:
    for p in m["paths"]:
        print(p)
PY
  [ -f "$dst/$shard" ] || curl -fL --retry 3 -o "$dst/$shard" "$COCO_SSD_URL/$shard"
done
cat > "$dst/manifest.json" <<JSON
{"code": "coco_ssd", "version": "$COCO_SSD_VERSION", "runtime": "@tensorflow-models/coco-ssd 2.2 (tfjs 4, WebGL → CPU)", "base": "mobilenet_v2", "source": "$COCO_SSD_URL", "license": "Apache-2.0"}
JSON
log "coco_ssd → $dst"

log "Готово. Раздавайте каталог как \$VITE_MODELS_BASE_URL (по умолчанию /models)."
