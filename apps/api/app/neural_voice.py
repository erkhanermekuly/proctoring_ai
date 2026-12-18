"""DEV Russian narration. Run in a bounded child process with no temporary files."""

import io
import json
import re
import sys
import wave


def pronounce(text: str) -> str:
    for sign, word in {
        "^2": "в квадрате",
        "²": "в квадрате",
        "³": "в кубе",
        "≈": "примерно равно",
        "≠": "не равно",
        "=": "равно",
        "+": "плюс",
        "−": "минус",
        "×": "умножить на",
        "*": "умножить на",
        "÷": "разделить на",
        "/": "разделить на",
    }.items():
        text = text.replace(sign, f" {word} ")
    text = re.sub(r"\b([xXхХ])\b|(?<=\d)[xх]\b", " икс ", text)
    text = re.sub(r"\b[yY]\b", " игрек ", text)
    return " ".join(re.sub(r"(?<=\d)-|-(?=\d)", " минус ", text).split())


def main():
    import onnxruntime as ort
    from piper_tts import PiperVoice, SynthesisConfig
    from piper_tts.config import PiperConfig

    options = ort.SessionOptions()
    options.intra_op_num_threads = options.inter_op_num_threads = 1
    with open("/opt/dmitri.onnx.json") as f:
        config = PiperConfig.from_dict(json.load(f))
    voice = PiperVoice(
        ort.InferenceSession("/opt/dmitri.onnx", options, providers=["CPUExecutionProvider"]),
        config,
    )
    wav = io.BytesIO()
    with wave.open(wav, "wb") as out:
        voice.synthesize_wav(
            pronounce(sys.stdin.read()),
            out,
            SynthesisConfig(
                length_scale=1.24,
                noise_scale=0.5,
                noise_w_scale=0.333,
                sentence_silence=0.22,
            ),
        )
    sys.stdout.buffer.write(wav.getvalue())


if __name__ == "__main__":
    main()
