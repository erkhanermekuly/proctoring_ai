"""DEV Russian narration. Run in a bounded child process with no temporary files."""

import io
import json
import re
import sys
import wave


def pronounce(text: str) -> str:
    # Pause before formulas. Hyphens inside ordinary words must stay intact.
    text = re.sub(r"(?i)\b(уравнения|уравнение|выражения|выражение)\s+(?=[(\dxхy])", r"\1: ", text)
    text = re.sub(r"=\s*0(?=\s*[?!.,;)]?(?:\s|$))", " равно нулю ", text)
    text = re.sub(r"(?<=[\dxхy²³)])\s*-\s*(?=[\dxхy(])|(?<!\w)-(?=\d)", " минус ", text)
    for sign, word in {
        "^2": "в квадрате",
        "²": "в квадрате",
        "³": "в кубе",
        "≈": "примерно равно",
        "≠": "не равно",
        "≤": "меньше или равно",
        "≥": "больше или равно",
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
    text = re.sub(r"\b[yY]\b|(?<=\d)[yY]\b", " игрек ", text)
    text = re.sub(r"(?<=\d)\s*(?=икс|игрек)", " ", text)
    text = re.sub(r"(?<!\d[.,])\b(\d{1,2})\b(?![.,]\d)", lambda match: number(int(match[1])), text)
    return re.sub(r" +([?.!,;:])", r"\1", " ".join(text.split()))


def number(n: int) -> str:
    units = (
        "ноль один два три четыре пять шесть семь восемь девять десять одиннадцать "
        "двенадцать тринадцать четырнадцать пятнадцать шестнадцать семнадцать "
        "восемнадцать девятнадцать"
    ).split()
    if n < 20:
        return units[n]
    tens = (
        "ноль десять двадцать тридцать сорок пятьдесят шестьдесят семьдесят восемьдесят девяносто"
    ).split()
    return tens[n // 10] + (" " + units[n % 10] if n % 10 else "")


def narration(text: str) -> str:
    # Keep raw Piper markup out of untrusted question text. Soften the final
    # consonant in ноль, which this voice otherwise pronounces like нон.
    text = re.sub(r"\[+|\]+", " ", text)
    text = re.sub(r"(?i)\b(почему) число (?=\d+ является\b)", r"\1 именно ", text)
    return re.sub(r"(?i)\bноль\b", "[[nˈolʲ]]", pronounce(text))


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
            narration(sys.stdin.read()),
            out,
            SynthesisConfig(
                length_scale=1.26,
                noise_scale=0.58,
                noise_w_scale=0.3,
                sentence_silence=0.29,
            ),
        )
    sys.stdout.buffer.write(wav.getvalue())


if __name__ == "__main__":
    main()
