import { useAsyncData } from "../../../hooks/useAsyncData";
import { useCan } from "../../../lib/currentUser";
import { request } from "../../../lib/exams/http";
import { PERMISSIONS } from "../../../lib/permissions";
import type { DetectorFlags, Policy } from "../../../lib/types";
import type { PolicySettings } from "../../../lib/types/accounts";
import { isAiDetector, settingsFrom } from "../../admin/policySettings";

export type PolicySource = "EXAM" | "ACTIVE" | "DEFAULT";

/** GET /policies/effective: the policy a new attempt gets (read-only for exam staff). */
interface EffectivePolicy {
  source: PolicySource;
  policy: Policy | null;
  mode: string;
  risk_profile: string;
  settings: PolicySettings;
  detectors: DetectorFlags;
}

export interface ExamPolicyInfo {
  source: PolicySource;
  policy: Policy | null;
  mode: string;
  profile: string;
  settings: PolicySettings;
  /** Detectors that will run (MANUAL mode switches the AI detectors off). */
  detectors: DetectorFlags;
}

export interface ExamPolicyState {
  info: ExamPolicyInfo | null;
  /** Policy versions for the picker (only with `policies.manage`), otherwise null. */
  versions: Policy[] | null;
  loading: boolean;
  error: unknown;
}

function effectiveFlags(mode: string, detectors: DetectorFlags): DetectorFlags {
  if (mode !== "MANUAL") return detectors;
  return Object.fromEntries(Object.entries(detectors).map(([name, on]) => [name, on && !isAiDetector(name)])) as unknown as DetectorFlags;
}

/**
 * Policy of the exam. Administrators (`policies.manage`) get the versions and see the result of
 * their choice at once; other staff read the saved exam's policy from GET /policies/effective.
 */
export function useExamPolicy(examId: string | null, policyId: string): ExamPolicyState {
  const canList = useCan(PERMISSIONS.policiesManage);
  const versions = useAsyncData((signal) => request<Policy[]>("/policies", { signal }), [], canList);
  const effective = useAsyncData(
    (signal) => request<EffectivePolicy>(`/policies/effective${examId ? `?exam_id=${encodeURIComponent(examId)}` : ""}`, { signal }),
    [examId],
    !canList,
  );
  if (canList) {
    const list = versions.data;
    if (!list) return { info: null, versions: null, loading: versions.loading, error: versions.error };
    const chosen = policyId ? list.find((item) => item.id === policyId) ?? null : list.find((item) => item.is_active) ?? null;
    const source: PolicySource = policyId && chosen ? "EXAM" : chosen ? "ACTIVE" : "DEFAULT";
    const settings = settingsFrom(chosen);
    const mode = chosen?.mode ?? "HYBRID";
    return {
      info: { source, policy: chosen, mode, profile: chosen?.risk_profile ?? "BALANCED", settings, detectors: effectiveFlags(mode, settings.detectors) },
      versions: list,
      loading: false,
      error: null,
    };
  }
  const data = effective.data;
  if (!data) return { info: null, versions: null, loading: effective.loading, error: effective.error };
  // Сервер отдаёт уже нормализованные настройки; settingsFrom лишь страхует от старых версий API.
  const settings = settingsFrom({ settings_json: data.settings as unknown as Record<string, unknown> } as Policy);
  return {
    info: { source: data.source, policy: data.policy, mode: data.mode, profile: data.risk_profile, settings, detectors: data.detectors },
    versions: null,
    loading: false,
    error: null,
  };
}

