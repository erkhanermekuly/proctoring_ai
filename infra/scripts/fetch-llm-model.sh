#!/usr/bin/env bash
# Downloads the local language model for AI question generation (GGUF for llama.cpp).
# Default: Qwen2.5-3B-Instruct, Q4_K_M quantisation (~2 GB, Apache-2.0), good enough on CPU.
# Usage: infra/scripts/fetch-llm-model.sh [target_dir]   (default: models/llm in the repo)
#
# The file is verified against LLM_MODEL_SHA256 before it is used: the model is parsed by the
# llama.cpp server on the internal network, so a substituted file must not reach it. The default
# hash is that of the default file; for another model set LLM_MODEL_SHA256 (sha256sum of the
# file you trust) together with LLM_MODEL_FILE / LLM_MODEL_URL.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
TARGET="${1:-${ROOT}/models/llm}"
DEFAULT_FILE="qwen2.5-3b-instruct-q4_k_m.gguf"
DEFAULT_SHA256="5ee4f07cdb9beadbbb293e85803c569b01bd37ed059d2715faa7bb405f31caa6"
FILE="${LLM_MODEL_FILE:-${DEFAULT_FILE}}"
URL="${LLM_MODEL_URL:-https://huggingface.co/Qwen/Qwen2.5-3B-Instruct-GGUF/resolve/main/${FILE}}"
if [[ -n "${LLM_MODEL_SHA256:-}" ]]; then
  EXPECTED="${LLM_MODEL_SHA256}"
elif [[ "${FILE}" == "${DEFAULT_FILE}" ]]; then
  EXPECTED="${DEFAULT_SHA256}"
else
  echo "Set LLM_MODEL_SHA256 for ${FILE} (sha256sum of the trusted file)" >&2
  exit 1
fi

verify() {
  echo "${EXPECTED}  $1" | sha256sum -c --quiet - || {
    echo "SHA-256 mismatch for $1 (expected ${EXPECTED})" >&2
    return 1
  }
}

mkdir -p "${TARGET}"
if [[ -s "${TARGET}/${FILE}" ]]; then
  verify "${TARGET}/${FILE}"
  echo "Model already present and verified: ${TARGET}/${FILE}"
  exit 0
fi
echo "Downloading ${URL}"
curl -fL --proto '=https' --retry 3 -C - -o "${TARGET}/${FILE}.part" "${URL}"
verify "${TARGET}/${FILE}.part"
mv "${TARGET}/${FILE}.part" "${TARGET}/${FILE}"
echo "Saved and verified ${TARGET}/${FILE}"
