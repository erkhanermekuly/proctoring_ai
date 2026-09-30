import { useId } from "react";
import { useTranslation } from "react-i18next";

import { useCan } from "../../../lib/currentUser";
import { describeError } from "../../../lib/errors";
import { useNavigation } from "../../../lib/navigation";
import { PERMISSIONS } from "../../../lib/permissions";
import { PolicyDetectorsFieldset } from "../../admin/PolicyDetectorsFieldset";
import { Alert } from "../../Alert";
import { Icon } from "../../Icon";
import { PolicyPicker } from "./PolicyPicker";
import type { ExamPolicyInfo, ExamPolicyState } from "./useExamPolicy";

function policyLine(info: ExamPolicyInfo, t: (key: string, options?: Record<string, unknown>) => string): string {
  if (!info.policy) return t("adminUi.policy.sourceDEFAULT");
  return t(`adminUi.policy.source${info.source}`, { name: info.policy.name, version: info.policy.version });
}

interface ExamAiCardProps {
  state: ExamPolicyState;
  policyId: string;
  /** Change the exam's policy version (draft, administrator); omitted — read-only. */
  onPolicyChange?: (policyId: string) => void;
}

/** «Что отслеживает ИИ»: detectors of the exam's policy with their models (read-only here). */
export function ExamAiCard({ state, policyId, onPolicyChange }: ExamAiCardProps) {
  const titleId = useId();
  const { t } = useTranslation();
  const { navigate } = useNavigation();
  const canManagePolicies = useCan(PERMISSIONS.policiesManage);
  const { info } = state;
  return (
    <section className="ap-card" aria-labelledby={titleId}>
      <div className="ap-card-head">
        <h2 className="ap-card-title" id={titleId}>
          <span className="ap-ai-mark" aria-hidden="true">
            <Icon name="sparkle" size={18} strokeWidth={2} />
          </span>
          {t("adminUi.exam.aiTitle")}
        </h2>
        {info && <span className="badge ai">{t(`policies.modes.${info.mode}`, { defaultValue: info.mode })}</span>}
      </div>
      {state.error !== null && <Alert tone="error">{describeError(state.error, t)}</Alert>}
      {state.loading && <p className="muted" role="status">{t("common.loading")}</p>}
      {info && <p className="ap-card-note">{policyLine(info, t)}</p>}
      {onPolicyChange && state.versions && <PolicyPicker policies={state.versions} value={policyId} onChange={onPolicyChange} />}
      {!onPolicyChange && state.versions === null && info && (
        <p className="muted small-text">{policyId ? t("authoring.exams.policyFixed") : t("authoring.exams.policyActive")}</p>
      )}
      {info && <PolicyDetectorsFieldset detectors={info.settings.detectors} manual={info.mode === "MANUAL"} readOnly />}
      <p className="ap-card-foot">
        <Icon name="info" size={16} />
        <span>{t("adminUi.exam.aiPerPolicy")}</span>
        {canManagePolicies && (
          <button type="button" className="text-button small" onClick={() => navigate("policies")}>
            {t("adminUi.exam.openPolicies")}
          </button>
        )}
      </p>
    </section>
  );
}

const PROFILE_LEVEL: Record<string, number> = { LOW: 1, BALANCED: 2, STRICT: 3 };

/** «Чувствительность ИИ»: the policy's risk profile (lenient / balanced / strict / own weights). */
export function RiskProfileView({ profile, customWeights = 0 }: { profile: string; customWeights?: number }) {
  const { t } = useTranslation();
  const level = PROFILE_LEVEL[profile] ?? 0;
  return (
    <div className="ap-profile-body">
      <div className="ap-profile-name">{t(`adminUi.profile.name.${profile}`, { defaultValue: profile })}</div>
      {level > 0 ? (
        <>
          <div className="ap-meter" aria-hidden="true">
            {[1, 2, 3].map((step) => (
              <span key={step} data-on={step <= level || undefined} />
            ))}
          </div>
          <div className="ap-meter-scale" aria-hidden="true">
            <span>{t("adminUi.profile.soft")}</span>
            <span>{t("adminUi.profile.strict")}</span>
          </div>
        </>
      ) : (
        <p className="ap-profile-custom">{t("adminUi.profile.customCount", { count: customWeights })}</p>
      )}
      <p className="ap-profile-help">{t(`policies.profileHelp.${profile}`, { defaultValue: "" })}</p>
    </div>
  );
}

export function RiskProfileCard({ info }: { info: ExamPolicyInfo | null }) {
  const titleId = useId();
  const { t } = useTranslation();
  return (
    <section className="ap-card ap-profile" aria-labelledby={titleId}>
      <div className="ap-card-head">
        <h2 className="ap-card-title" id={titleId}>
          {t("adminUi.profile.title")}
        </h2>
        {info && <span className="ap-chip mono">{info.profile}</span>}
      </div>
      {info ? <RiskProfileView profile={info.profile} customWeights={Object.keys(info.settings.risk_weights).length} /> : <p className="muted">{t("common.loading")}</p>}
    </section>
  );
}

const MODES = ["HYBRID", "FULL_AI", "RECORDED_REVIEW", "MANUAL"];

/** «Когда ИИ замечает нарушение»: the policy's proctoring mode, offline action and browser rules. */
export function ModeCard({ info }: { info: ExamPolicyInfo | null }) {
  const titleId = useId();
  const { t } = useTranslation();
  return (
    <section className="ap-card" aria-labelledby={titleId}>
      <h2 className="ap-card-title" id={titleId}>
        {t("adminUi.mode.title")}
      </h2>
      {info && (
        <>
          <ul className="ap-mode-list">
            {MODES.map((mode) => {
              const current = mode === info.mode;
              return (
                <li key={mode} className="ap-mode-item" data-current={current || undefined}>
                  <span className="ap-mode-mark" aria-hidden="true">
                    {current && <Icon name="check" size={14} strokeWidth={2.6} />}
                  </span>
                  <span>
                    <b>
                      {t(`policies.modes.${mode}`)}
                      {current && <span className="sr-only"> — {t("adminUi.mode.current")}</span>}
                    </b>
                    {current && <small>{t(`policies.modeHelp.${mode}`)}</small>}
                  </span>
                </li>
              );
            })}
          </ul>
          <dl className="ap-facts">
            <dt>{t("adminUi.mode.offline")}</dt>
            <dd>{t(`policies.summary.offline.${info.settings.offline_action}`, { minutes: info.settings.offline_terminate_minutes })}</dd>
            <dt>{t("adminUi.mode.fullscreen")}</dt>
            <dd>{info.settings.require_fullscreen ? t("adminUi.mode.required") : t("adminUi.mode.notRequired")}</dd>
            <dt>{t("adminUi.mode.copyPaste")}</dt>
            <dd>{info.settings.allow_copy_paste ? t("adminUi.mode.allowed") : t("adminUi.mode.recorded")}</dd>
          </dl>
        </>
      )}
    </section>
  );
}
