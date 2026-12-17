import { useId } from "react";
import { useTranslation } from "react-i18next";

import { useCan } from "../../../lib/currentUser";
import { describeError } from "../../../lib/errors";
import { PROCTORING_MODES } from "../../../lib/exams/proctoringRules";
import { useNavigation } from "../../../lib/navigation";
import { PERMISSIONS } from "../../../lib/permissions";
import type { ExamProctoringRules } from "../../../lib/types";
import { PolicyDetectorsFieldset } from "../../admin/PolicyDetectorsFieldset";
import { DisableAiSwitch, BrowserControlSwitches, OfflineChoices, ProctoringModeChoices, RiskProfileSegments } from "../../admin/PolicyFieldsets";
import { Alert } from "../../Alert";
import { Icon } from "../../Icon";
import { PolicyPicker } from "./PolicyPicker";
import type { ExamPolicyInfo, ExamPolicyState } from "./useExamPolicy";

/**
 * Cards of the step «Правила прокторинга». They show the effective rules of the exam — its own
 * (`exams.proctoring`) or, until the author changes something, the policy's — and edit them
 * through `editing`; without it (a published exam, a viewer) they are read-only.
 */
export interface RulesEditing {
  onChange: (patch: Partial<ExamProctoringRules>) => void;
  /** Back to the policy's values; only while the exam keeps rules of its own. */
  onReset?: () => void;
}

interface RulesCardProps {
  /** Effective rules; null while the policy is loading. */
  rules: ExamProctoringRules | null;
  editing?: RulesEditing;
}

function policyLine(info: ExamPolicyInfo, t: (key: string, options?: Record<string, unknown>) => string): string {
  if (!info.policy) return t("adminUi.policy.sourceDEFAULT");
  return t(`adminUi.policy.source${info.source}`, { name: info.policy.name, version: info.policy.version });
}

interface ExamAiCardProps extends RulesCardProps {
  state: ExamPolicyState;
  policyId: string;
  /** Change the exam's policy version (draft, administrator); omitted — read-only. */
  onPolicyChange?: (policyId: string) => void;
  /** The exam keeps rules of its own (not the policy's values). */
  custom: boolean;
}

/** «Что отслеживает ИИ»: the detectors with their models, the policy behind them and the picker. */
export function ExamAiCard({ state, policyId, onPolicyChange, rules, custom, editing }: ExamAiCardProps) {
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
        {rules && (
          <span className="ap-head-badges">
            <span className="badge ai">{t(`policies.modes.${rules.mode}`, { defaultValue: rules.mode })}</span>
            <span className={custom ? "badge warning" : "badge neutral"}>{custom ? t("adminUi.exam.rulesCustom") : t("adminUi.exam.rulesFromPolicy")}</span>
          </span>
        )}
      </div>
      {state.error !== null && <Alert tone="error">{describeError(state.error, t)}</Alert>}
      {state.loading && <p className="muted" role="status">{t("common.loading")}</p>}
      {info && <p className="ap-card-note">{policyLine(info, t)}</p>}
      {onPolicyChange && state.versions && <PolicyPicker policies={state.versions} value={policyId} onChange={onPolicyChange} />}
      {!onPolicyChange && state.versions === null && info && !custom && (
        <p className="muted small-text">{policyId ? t("authoring.exams.policyFixed") : t("authoring.exams.policyActive")}</p>
      )}
      {rules && (
        <>
          <DisableAiSwitch checked={rules.disable_ai ?? false} onChange={editing ? (disable_ai) => editing.onChange({ disable_ai }) : undefined} />
          <PolicyDetectorsFieldset
            detectors={rules.detectors}
            manual={rules.mode === "MANUAL"}
            aiDisabled={rules.disable_ai}
            readOnly={!editing}
            onChange={editing ? (detectors) => editing.onChange({ detectors }) : undefined}
          />
        </>
      )}
      <p className="ap-card-foot">
        <Icon name="info" size={16} />
        <span>{t("adminUi.exam.aiFoot")}</span>
        {editing?.onReset && custom && (
          <button type="button" className="text-button small" onClick={editing.onReset}>
            {t("adminUi.exam.resetRules")}
          </button>
        )}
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

/** «Чувствительность ИИ»: the risk profile (lenient / balanced / strict / own weights). */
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

export function RiskProfileCard({ rules, editing }: RulesCardProps) {
  const titleId = useId();
  const { t } = useTranslation();
  return (
    <section className="ap-card ap-profile" aria-labelledby={titleId}>
      <div className="ap-card-head">
        <h2 className="ap-card-title" id={titleId}>
          {t("adminUi.profile.title")}
        </h2>
        {rules && <span className="ap-chip mono">{rules.risk_profile}</span>}
      </div>
      {rules ? (
        <>
          {editing && <RiskProfileSegments value={rules.risk_profile} onChange={(risk_profile) => editing.onChange({ risk_profile })} label={t("policies.profile")} />}
          <RiskProfileView profile={rules.risk_profile} customWeights={Object.keys(rules.risk_weights).length} />
        </>
      ) : (
        <p className="muted">{t("common.loading")}</p>
      )}
    </section>
  );
}

/** «Когда ИИ замечает нарушение»: the proctoring mode and what happens on connection loss. */
export function ModeCard({ rules, editing }: RulesCardProps) {
  const titleId = useId();
  const { t } = useTranslation();
  return (
    <section className="ap-card" aria-labelledby={titleId}>
      <h2 className="ap-card-title" id={titleId}>
        {t("adminUi.mode.title")}
      </h2>
      {rules && editing && (
        <>
          <ProctoringModeChoices value={rules.mode} onChange={(mode) => editing.onChange({ mode })} label={t("policies.mode")} />
          <h3 className="ap-subtitle">{t("policies.offline")}</h3>
          <OfflineChoices action={rules.offline_action} minutes={rules.offline_terminate_minutes} onChange={(patch) => editing.onChange(patch)} label={t("policies.offline")} />
        </>
      )}
      {rules && !editing && (
        <>
          <ul className="ap-mode-list">
            {PROCTORING_MODES.map((mode) => {
              const current = mode === rules.mode;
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
            <dd>{t(`policies.summary.offline.${rules.offline_action}`, { minutes: rules.offline_terminate_minutes })}</dd>
          </dl>
        </>
      )}
    </section>
  );
}

/** «Контроль браузера»: the full-screen requirement and copy/paste. */
export function BrowserCard({ rules, editing }: RulesCardProps) {
  const titleId = useId();
  const { t } = useTranslation();
  return (
    <section className="ap-card" aria-labelledby={titleId}>
      <h2 className="ap-card-title" id={titleId}>
        {t("policies.browserControl")}
      </h2>
      {rules && editing && (
        <BrowserControlSwitches requireFullscreen={rules.require_fullscreen} allowCopyPaste={rules.allow_copy_paste} onChange={(patch) => editing.onChange(patch)} />
      )}
      {rules && !editing && (
        <dl className="ap-facts">
          <dt>{t("adminUi.mode.fullscreen")}</dt>
          <dd>{rules.require_fullscreen ? t("adminUi.mode.required") : t("adminUi.mode.notRequired")}</dd>
          <dt>{t("adminUi.mode.copyPaste")}</dt>
          <dd>{rules.allow_copy_paste ? t("adminUi.mode.allowed") : t("adminUi.mode.recorded")}</dd>
        </dl>
      )}
    </section>
  );
}
