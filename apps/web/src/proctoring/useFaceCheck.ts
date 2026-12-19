import { useCallback, useEffect, useRef, useState } from "react";

import { ClientAiPipeline, type WorkerObservation } from "./aiRuntime";
import { assessFrame, type FrameAssessment, type FrameSample } from "./liveness";

export type FaceCheckStatus = "idle" | "starting" | "ready" | "unavailable";

export interface FaceCheck {
  status: FaceCheckStatus;
  assessment: FrameAssessment | null;
  sample: FrameSample | null;
  modelVersion: string | null;
}

/** Проверка кадра и доступ к выровненному лицу для сверки на устройстве (LOCAL_ONLY). */
export interface FaceCheckHandle extends FaceCheck {
  /** Выровненное лицо следующего пригодного кадра; null — кадр непригоден или камера выключена. */
  faceCrop: () => Promise<ArrayBuffer | null>;
}

const UI_UPDATE_MS = 250;

/**
 * Локальный анализ кадра для шага проверки личности (тот же AI-воркер, без детектора
 * предметов и без событий): качество кадра и ключевые точки лица для liveness. Каждое
 * наблюдение передаётся в `onSample` (для liveness), состояние UI обновляется реже.
 */
export function useFaceCheck(stream: MediaStream | null, onSample?: (sample: FrameSample, at: number) => void): FaceCheckHandle {
  const [state, setState] = useState<FaceCheck>({ status: "idle", assessment: null, sample: null, modelVersion: null });
  const sampleRef = useRef(onSample);
  sampleRef.current = onSample;
  const pipelineRef = useRef<ClientAiPipeline | null>(null);
  const faceCrop = useCallback(() => pipelineRef.current?.requestFaceCrop() ?? Promise.resolve(null), []);

  useEffect(() => {
    const [track] = stream?.getVideoTracks() ?? [];
    if (!track) {
      setState({ status: "idle", assessment: null, sample: null, modelVersion: null });
      return;
    }
    if (typeof Worker === "undefined") {
      setState({ status: "unavailable", assessment: null, sample: null, modelVersion: null });
      return;
    }
    let active = true;
    let lastUiUpdate = 0;
    const pipeline = new ClientAiPipeline({
      source: track,
      detectObjects: false,
      detectFaces: false,
      detectHeadPose: false,
      emit: () => undefined,
      onStatus: (status) => {
        if (!active) return;
        if (status === "unavailable") setState((current) => ({ ...current, status: "unavailable" }));
        else if (status === "starting") setState((current) => ({ ...current, status: "starting" }));
      },
      onReady: (info) => {
        if (active) setState((current) => ({ ...current, status: "ready", modelVersion: info.models.face }));
      },
      onObservation: (observation: WorkerObservation) => {
        if (!active) return;
        const sample: FrameSample = {
          faceCount: observation.faceCount,
          quality: observation.quality,
          confidence: observation.confidence,
          face: observation.face ?? null,
        };
        const now = Date.now();
        sampleRef.current?.(sample, now);
        if (now - lastUiUpdate < UI_UPDATE_MS) return;
        lastUiUpdate = now;
        setState((current) => ({ ...current, status: "ready", sample, assessment: assessFrame(sample) }));
      },
    });
    pipelineRef.current = pipeline;
    pipeline.start().catch(() => {
      if (active) setState((current) => ({ ...current, status: "unavailable" }));
    });
    return () => {
      active = false;
      if (pipelineRef.current === pipeline) pipelineRef.current = null;
      pipeline.stop();
    };
  }, [stream]);

  return { ...state, faceCrop };
}
