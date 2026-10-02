#!/usr/bin/env bash
# Downloads the local language model for AI question generation (GGUF for llama.cpp).
# Default: Qwen2.5-3B-Instruct, Q4_K_M quantisation (~2 GB, Apache-2.0), good enough on CPU.
# Usage: infra/scripts/fetch-llm-model.sh [target_dir]   (default: models/llm in the repo)
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
TARGET="${1:-${ROOT}/models/llm}"
FILE="${LLM_MODEL_FILE:-qwen2.5-3b-instruct-q4_k_m.gguf}"
URL="${LLM_MODEL_URL:-https://huggingface.co/Qwen/Qwen2.5-3B-Instruct-GGUF/resolve/main/${FILE}}"

mkdir -p "${TARGET}"
if [[ -s "${TARGET}/${FILE}" ]]; then
  echo "Model already present: ${TARGET}/${FILE}"
  exit 0
fi
echo "Downloading ${URL}"
curl -fL --retry 3 -C - -o "${TARGET}/${FILE}.part" "${URL}"
mv "${TARGET}/${FILE}.part" "${TARGET}/${FILE}"
echo "Saved ${TARGET}/${FILE}"
