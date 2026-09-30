import { useEffect, useState } from "react";

import { API_BASE, apiFetch, isAbortError } from "../api";
import type { HealthResponse, ReadinessResponse } from "../lib/types";

export type ServiceState = "checking" | "ok" | "degraded" | "down" | "unknown";

export interface ServiceStatus {
  state: ServiceState;
  apiOk: boolean | null;
  dependenciesOk: boolean | null;
  version: string | null;
}

const INITIAL: ServiceStatus = { state: "checking", apiOk: null, dependenciesOk: null, version: null };

/** Polls `GET /health` and `GET /ready`; the UI shows only what the API reports. */
export function useServiceStatus(intervalMs = 60_000): ServiceStatus {
  const [status, setStatus] = useState<ServiceStatus>(INITIAL);

  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;

    const probe = async () => {
      let apiOk: boolean | null = null;
      let dependenciesOk: boolean | null = null;
      let version: string | null = null;
      try {
        const health = await apiFetch(`${API_BASE}/health`, { signal: controller.signal });
        apiOk = health.ok;
        if (health.ok) {
          const body = (await health.json()) as HealthResponse;
          version = body.version ?? null;
        }
      } catch (cause) {
        if (isAbortError(cause)) return;
        apiOk = false;
      }
      try {
        const ready = await apiFetch(`${API_BASE}/ready`, { signal: controller.signal });
        if (ready.ok || ready.status === 503) {
          const body = (await ready.json().catch(() => null)) as ReadinessResponse | null;
          dependenciesOk = body ? body.status === "ready" : ready.ok;
        } else {
          dependenciesOk = null;
        }
      } catch (cause) {
        if (isAbortError(cause)) return;
        dependenciesOk = null;
      }
      if (controller.signal.aborted) return;
      const state: ServiceState =
        apiOk === false ? "down" : dependenciesOk === false ? "degraded" : apiOk ? "ok" : "unknown";
      setStatus({ state, apiOk, dependenciesOk, version });
      timer = setTimeout(() => void probe(), intervalMs);
    };

    void probe();
    return () => {
      controller.abort();
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [intervalMs]);

  return status;
}
