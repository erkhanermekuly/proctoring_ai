# Local speech model

The pilot candidate is the multilingual Whisper tiny model quantized to Q5_1.
Source: https://huggingface.co/ggerganov/whisper.cpp/blob/5359861c739e955e79d9a303bcbc70fb988958b1/ggml-tiny-q5_1.bin
SHA-256: 818710568da3ca15689e31a743197b520007872ff9576237bda97bd1b469c3d7
The upstream Whisper weights use the MIT license in LICENSE. The browser runtime
is @fugood/node-whisper-wasm 1.2.0-rc.3 (MIT), pinned in package-lock.json.
RU and KK quality thresholds and device qualification require pilot validation.

The version, checksum and size are duplicated in `src/speech/speechModel.ts`; `speech.test.ts`
compares them with this file and with the model. The worker (`src/speech/speech.worker.ts`)
loads the model from the application origin, verifies SHA-256 before start and keeps only the
model in Cache Storage (`local-speech-<sha256>`); caches of earlier versions are removed.
Audio and text never leave the device from the worker.
