/** Вероятность речи по кадрам 32 мс (Silero VAD). Используется воркером `voice.worker.ts`. */
import * as ort from "onnxruntime-web/wasm";

import { sha256Hex } from "../identity/engine";
import { VOICE_CONTEXT, VOICE_FRAME, VOICE_MODEL, VOICE_SAMPLE_RATE } from "./voiceModel";

const STATE_SIZE = 2 * 1 * 128;

export class VoiceEngine {
  private state = new Float32Array(STATE_SIZE);
  private readonly input = new Float32Array(VOICE_CONTEXT + VOICE_FRAME);

  private constructor(private readonly session: ort.InferenceSession) {}

  static async create(model: ArrayBuffer | Uint8Array, wasmUrl?: string): Promise<VoiceEngine> {
    if ((await sha256Hex(model)) !== VOICE_MODEL.sha256) throw new Error("MODEL_HASH_MISMATCH");
    ort.env.logLevel = "error";
    ort.env.wasm.numThreads = 1;
    if (wasmUrl) ort.env.wasm.wasmPaths = { wasm: wasmUrl };
    const bytes = model instanceof Uint8Array ? model : new Uint8Array(model);
    return new VoiceEngine(await ort.InferenceSession.create(bytes, { executionProviders: ["wasm"], logSeverityLevel: 3 }));
  }

  /** Вероятности речи для каждого полного кадра `samples`; отсчёты после расчёта затираются. */
  async probabilities(samples: Float32Array): Promise<number[]> {
    const result: number[] = [];
    try {
      for (let offset = 0; offset + VOICE_FRAME <= samples.length; offset += VOICE_FRAME) {
        this.input.copyWithin(0, VOICE_FRAME);
        this.input.set(samples.subarray(offset, offset + VOICE_FRAME), VOICE_CONTEXT);
        const output = await this.session.run({
          input: new ort.Tensor("float32", this.input, [1, this.input.length]),
          state: new ort.Tensor("float32", this.state, [2, 1, 128]),
          sr: new ort.Tensor("int64", BigInt64Array.from([BigInt(VOICE_SAMPLE_RATE)]), []),
        });
        const probability = Number((output.output?.data as Float32Array | undefined)?.[0]);
        const state = output.stateN?.data as Float32Array | undefined;
        if (!Number.isFinite(probability) || state?.length !== STATE_SIZE) throw new Error("MODEL_OUTPUT_INVALID");
        this.state = Float32Array.from(state);
        result.push(probability);
      }
      return result;
    } finally {
      samples.fill(0);
    }
  }
}
