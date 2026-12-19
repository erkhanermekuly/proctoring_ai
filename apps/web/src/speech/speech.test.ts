import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { Downsampler } from "./downsample";
import {
  SPEECH_LIMITS,
  assess,
  memoryStatus,
  microphoneStatus,
  probeSample,
  rememberReady,
  runSpeechDiagnostics,
  wasReady,
  type DiagnosticsDeps,
} from "./diagnostics";
import {
  MAX_RECORDING_SECONDS,
  MIN_RECORDING_SECONDS,
  SAMPLE_RATE,
  SPEECH_CACHE,
  SPEECH_MODEL,
  SPEECH_MODEL_PATH,
  SpeechError,
  recordingSeconds,
  verifiedModel,
  wave,
  wipe,
  within,
  type SpeechResult,
} from "./speechModel";

const PUBLIC_DIR = join(__dirname, "..", "..", "public");
const sources = import.meta.glob("../**/*.{ts,tsx}", { query: "?raw", import: "default", eager: true }) as Record<
  string,
  string
>;

function speech(amplitude: number, seconds = 1.5): ArrayBuffer {
  const samples = new Int16Array(Math.round(seconds * SAMPLE_RATE));
  for (let index = 0; index < samples.length; index++) samples[index] = index % 2 ? amplitude : -amplitude;
  return samples.buffer;
}

function deps(overrides: Partial<DiagnosticsDeps> = {}): DiagnosticsDeps {
  return {
    deviceMemoryGb: 8,
    recognize: async (): Promise<SpeechResult> => ({ text: "", timings: { loadMs: 900, recognizeMs: 4200 } }),
    recordProbe: async () => speech(900),
    ...overrides,
  };
}

const live = () => new AbortController().signal;

afterEach(() => vi.useRealTimers());

describe("local speech model (plan P0-07)", () => {
  it("ships the model the worker verifies before start", () => {
    const file = join(PUBLIC_DIR, SPEECH_MODEL_PATH);
    expect(statSync(file).size).toBe(SPEECH_MODEL.bytes);
    expect(createHash("sha256").update(readFileSync(file)).digest("hex")).toBe(SPEECH_MODEL.sha256);
    expect(SPEECH_MODEL.version).toContain(SPEECH_MODEL.sha256.slice(0, 8));
    expect(SPEECH_CACHE).toContain(SPEECH_MODEL.sha256);
    expect(readFileSync(join(PUBLIC_DIR, "models", "speech", "MODEL.md"), "utf8")).toContain(SPEECH_MODEL.sha256);
  });

  it("refuses a model with another checksum", async () => {
    const bytes = new TextEncoder().encode("not the model").buffer as ArrayBuffer;
    await expect(verifiedModel(bytes)).rejects.toMatchObject({ code: "MODEL_INTEGRITY" });
    const digest = createHash("sha256").update(new Uint8Array(bytes)).digest("hex");
    await expect(verifiedModel(bytes, digest)).resolves.toHaveLength(bytes.byteLength);
  });

  it("keeps the recording inside the 5–30 second attempt setting", () => {
    expect(recordingSeconds(MIN_RECORDING_SECONDS)).toBe(5);
    expect(recordingSeconds(MAX_RECORDING_SECONDS)).toBe(30);
    for (const value of [4, 31, 12.5, 0, -5, Number.NaN, "20", undefined]) {
      expect(() => recordingSeconds(value)).toThrow("RECORDING_LIMIT");
    }
  });

  it("wraps PCM for local playback and wipes buffers", async () => {
    const pcm = speech(1200, 0.25);
    const blob = wave(pcm);
    expect(blob.type).toBe("audio/wav");
    const view = new DataView(await blob.arrayBuffer());
    expect(view.byteLength).toBe(44 + pcm.byteLength);
    expect(view.getUint32(24, true)).toBe(SAMPLE_RATE);
    expect(view.getUint16(22, true)).toBe(1);
    expect(view.getUint16(34, true)).toBe(16);
    expect(view.getUint32(40, true)).toBe(pcm.byteLength);
    wipe(pcm);
    expect(new Int16Array(pcm).every((value) => value === 0)).toBe(true);
    expect(() => wipe(null)).not.toThrow();
  });

  it("brings a device-rate recording down to 16 kHz", () => {
    const collect = (rate: number, input: number[]) => {
      const out: number[] = [];
      new Downsampler(rate, SAMPLE_RATE).push(input, (value) => out.push(value));
      return out;
    };
    expect(collect(16000, [0.1, -0.2, 0.3])).toEqual([0.1, -0.2, 0.3]);
    const thirds = collect(48000, [0.3, 0.3, 0.3, -0.6, 0, 0.6, 0.9, 0.9, 0.9]);
    expect(thirds).toHaveLength(3);
    thirds.forEach((value, index) => expect(value).toBeCloseTo([0.3, 0, 0.9][index], 6));
    // 44,1 кГц: дробный шаг, секунда записи даёт секунду на 16 кГц, уровень сохраняется.
    const second = Array.from({ length: 44100 }, (_, index) => 0.5 * Math.sin((2 * Math.PI * 200 * index) / 44100));
    const resampled = collect(44100, second);
    expect(Math.abs(resampled.length - SAMPLE_RATE)).toBeLessThanOrEqual(1);
    expect(Math.max(...resampled)).toBeGreaterThan(0.48);
    expect(Math.max(...resampled)).toBeLessThanOrEqual(0.5);
    // Блоки по 128 отсчётов дают тот же результат, что и один блок.
    const streamed: number[] = [];
    const sampler = new Downsampler(44100, SAMPLE_RATE);
    for (let start = 0; start < second.length; start += 128) {
      sampler.push(second.slice(start, start + 128), (value) => streamed.push(value));
    }
    expect(streamed).toEqual(resampled);
    expect(() => new Downsampler(8000, SAMPLE_RATE)).toThrow("SAMPLE_RATE");
  });

  it("turns a stalled start into a failure instead of waiting forever", async () => {
    vi.useFakeTimers();
    const stalled = within(new Promise(() => undefined), 10_000, "CAPTURE_UNAVAILABLE");
    const outcome = expect(stalled).rejects.toThrow("CAPTURE_UNAVAILABLE");
    await vi.advanceTimersByTimeAsync(10_000);
    await outcome;
    await expect(within(Promise.resolve(7), 10_000, "X")).resolves.toBe(7);
    await expect(within(Promise.reject(new Error("denied")), 10_000, "X")).rejects.toThrow("denied");
    expect(sources["./captureSpeech.ts"]).toContain('"CAPTURE_UNAVAILABLE"');
  });

  it("recognizes on the device only: one model request and no server fallback", () => {
    const worker = sources["./speech.worker.ts"];
    expect(worker.match(/\bfetch\(/g)).toHaveLength(1);
    expect(worker).toContain('fetch(path, { mode: "same-origin", redirect: "error", credentials: "omit" })');
    for (const name of ["./recognizeLocal.ts", "./captureSpeech.ts", "./diagnostics.ts", "./speechModel.ts"]) {
      expect(sources[name], name).not.toMatch(/\bfetch\(|XMLHttpRequest|WebSocket|sendBeacon|RTCPeerConnection/);
    }
    // Серверного распознавания клиент не вызывает ни напрямую, ни как резерв.
    const callers = Object.entries(sources).filter(
      ([name, text]) => !name.endsWith(".test.ts") && /transcribe\//.test(text),
    );
    expect(callers.map(([name]) => name)).toEqual([]);
  });
});

describe("speech diagnostics (plan P0-08)", () => {
  it("reads the device memory hint", () => {
    expect(memoryStatus(undefined)).toBe("UNKNOWN");
    expect(memoryStatus(SPEECH_LIMITS.minDeviceMemoryGb)).toBe("OK");
    expect(memoryStatus(1)).toBe("LOW");
  });

  it("probes with a quiet deterministic sample", () => {
    const first = new Int16Array(probeSample());
    expect(first).toHaveLength(SPEECH_LIMITS.probeSeconds * SAMPLE_RATE);
    expect(Math.max(...first.slice(0, 4000))).toBeLessThan(256);
    expect(new Int16Array(probeSample())).toEqual(first);
  });

  it("tells a silent microphone from a working one", () => {
    expect(microphoneStatus(speech(900))).toBe("OK");
    expect(microphoneStatus(speech(0))).toBe("SILENT");
    expect(microphoneStatus(new ArrayBuffer(0))).toBe("UNAVAILABLE");
  });

  it("allows voice only when every check passes", async () => {
    const check = await runSpeechDiagnostics(deps(), "kk", live());
    expect(check).toEqual({
      memory: "OK",
      model: "OK",
      microphone: "OK",
      recognition: "OK",
      recognitionMs: 4200,
      verdict: "READY",
      problems: [],
    });
    expect((await runSpeechDiagnostics(deps({ deviceMemoryGb: undefined }), "ru", live())).verdict).toBe("READY");
  });

  it.each([
    ["MODEL_UNAVAILABLE", "UNAVAILABLE"],
    ["MODEL_INTEGRITY", "INTEGRITY"],
    ["RUNTIME_UNAVAILABLE", "RUNTIME"],
  ] as const)("falls back to text when the model fails with %s", async (code, model) => {
    const check = await runSpeechDiagnostics(
      deps({ recognize: () => Promise.reject(new SpeechError(code)) }),
      "ru",
      live(),
    );
    expect(check).toMatchObject({ model, recognition: "SKIPPED", recognitionMs: null, verdict: "TEXT_ONLY" });
    expect(check.problems).toEqual([code]);
    expect(check.microphone).toBe("OK");
  });

  it("falls back to text on low memory, slow or failed recognition", async () => {
    const low = await runSpeechDiagnostics(deps({ deviceMemoryGb: 1 }), "ru", live());
    expect(low).toMatchObject({ verdict: "TEXT_ONLY", problems: ["LOW_MEMORY"] });
    const slow = await runSpeechDiagnostics(
      deps({ recognize: async () => ({ text: "", timings: { loadMs: 1, recognizeMs: SPEECH_LIMITS.maxRecognitionMs + 1 } }) }),
      "ru",
      live(),
    );
    expect(slow).toMatchObject({ recognition: "SLOW", verdict: "TEXT_ONLY", problems: ["RECOGNITION_SLOW"] });
    const failed = await runSpeechDiagnostics(
      deps({ recognize: () => Promise.reject(new Error("boom")) }),
      "ru",
      live(),
    );
    expect(failed).toMatchObject({ recognition: "FAILED", verdict: "TEXT_ONLY", problems: ["RECOGNITION_FAILED"] });
  });

  it("stops a probe that never finishes and reports slow recognition", async () => {
    vi.useFakeTimers();
    const pending = runSpeechDiagnostics(
      deps({
        recognize: (_pcm, _language, signal) =>
          new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason))),
      }),
      "ru",
      live(),
    );
    await vi.advanceTimersByTimeAsync(SPEECH_LIMITS.probeTimeoutMs + 1);
    await expect(pending).resolves.toMatchObject({ recognition: "SLOW", verdict: "TEXT_ONLY" });
  });

  it("falls back to text when the microphone is denied, missing or silent", async () => {
    const error = (name: string) => Object.assign(new Error(name), { name });
    const denied = await runSpeechDiagnostics(
      deps({ recordProbe: () => Promise.reject(error("NotAllowedError")) }),
      "ru",
      live(),
    );
    expect(denied).toMatchObject({ microphone: "DENIED", verdict: "TEXT_ONLY", problems: ["MICROPHONE_DENIED"] });
    const missing = await runSpeechDiagnostics(
      deps({ recordProbe: () => Promise.reject(error("NotFoundError")) }),
      "ru",
      live(),
    );
    expect(missing.problems).toEqual(["MICROPHONE_UNAVAILABLE"]);
    const silent = await runSpeechDiagnostics(deps({ recordProbe: async () => speech(0) }), "ru", live());
    expect(silent.problems).toEqual(["MICROPHONE_SILENT"]);
  });

  it("does not keep the test recording", async () => {
    const recording = speech(900);
    await runSpeechDiagnostics(deps({ recordProbe: async () => recording }), "ru", live());
    expect(new Int16Array(recording).every((value) => value === 0)).toBe(true);
  });

  it("stops when the step is left", async () => {
    const controller = new AbortController();
    const pending = runSpeechDiagnostics(
      deps({
        recordProbe: (_seconds, signal) =>
          new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason))),
      }),
      "ru",
      controller.signal,
    );
    controller.abort(new Error("left"));
    await expect(pending).rejects.toThrow("left");
  });

  it("remembers only a passed check of this model version", () => {
    const stored = new Map<string, string>();
    const storage = {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => void stored.set(key, value),
    };
    expect(wasReady(storage, SPEECH_MODEL.sha256)).toBe(false);
    rememberReady(storage, SPEECH_MODEL.sha256);
    expect(wasReady(storage, SPEECH_MODEL.sha256)).toBe(true);
    expect(wasReady(storage, "0".repeat(64))).toBe(false);
    expect([...stored.values()]).toEqual(["READY"]);
    expect(wasReady(undefined, SPEECH_MODEL.sha256)).toBe(false);
    const broken = {
      getItem: () => {
        throw new Error("blocked");
      },
      setItem: () => {
        throw new Error("blocked");
      },
    };
    expect(() => rememberReady(broken, SPEECH_MODEL.sha256)).not.toThrow();
    expect(wasReady(broken, SPEECH_MODEL.sha256)).toBe(false);
  });

  it("reports a combined verdict", () => {
    expect(
      assess({ memory: "LOW", model: "OK", microphone: "SILENT", recognition: "SLOW", recognitionMs: 50_000 }).problems,
    ).toEqual(["LOW_MEMORY", "RECOGNITION_SLOW", "MICROPHONE_SILENT"]);
    expect(
      assess({ memory: "UNKNOWN", model: "OK", microphone: "OK", recognition: "SKIPPED", recognitionMs: null }).verdict,
    ).toBe("TEXT_ONLY");
  });
});
