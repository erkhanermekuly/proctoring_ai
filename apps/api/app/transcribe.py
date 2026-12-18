"""Local CPU speech recognition. Input is bounded raw 16 kHz mono PCM on stdin."""

import sys


def main():
    import numpy as np
    from pywhispercpp.model import Model

    audio = np.frombuffer(sys.stdin.buffer.read(), dtype="<i2").astype(np.float32) / 32768
    # Reject silence before loading the model. Do not log samples or transcripts.
    energy = np.sqrt(np.mean(audio[: len(audio) // 320 * 320].reshape(-1, 320) ** 2, axis=1))
    if np.count_nonzero(energy > 0.006) < 8:
        return
    model = Model(
        "/opt/whisper-small.bin",
        language=sys.argv[1],
        n_threads=2,
        print_progress=False,
        print_timestamps=False,
        print_realtime=False,
        no_context=True,
        suppress_non_speech_tokens=True,
    )
    segments = model.transcribe(audio, extract_probability=True)
    print(" ".join(s.text.strip() for s in segments if s.probability >= 0.35))


if __name__ == "__main__":
    main()
