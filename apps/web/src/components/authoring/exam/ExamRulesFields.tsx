import { useId } from "react";
import { useTranslation } from "react-i18next";

import type { ExamFormState } from "../../../lib/exams/examForm";
import { rulesFromPolicy } from "../../../lib/exams/proctoringRules";
import type { ResultsVisibility } from "../../../lib/types";
import { PolicyRiskWeightsFieldset } from "../../admin/PolicyRiskWeightsFieldset";
import { Icon, type IconName } from "../../Icon";
import { BrowserCard, ExamAiCard, ModeCard, RiskProfileCard, type RulesEditing } from "./ExamPolicyPanel";
import type { ExamPolicyState } from "./useExamPolicy";

interface ExamRulesFieldsProps {
  form: ExamFormState;
  /** Omitted: read-only (published exam or a viewer without the right to change it). */
  onChange?: (patch: Partial<ExamFormState>) => void;
  policy: ExamPolicyState;
}

const VISIBILITY: ResultsVisibility[] = ["AFTER_GRADING", "IMMEDIATE", "HIDDEN"];
const CHECKS: Array<{ field: "requiresCamera" | "requiresMicrophone" | "requiresScreenShare" | "requiresIdentityCheck"; key: string; icon: IconName }> = [
  { field: "requiresCamera", key: "camera", icon: "camera" },
  { field: "requiresMicrophone", key: "microphone", icon: "mic" },
  { field: "requiresScreenShare", key: "screen", icon: "screen" },
  { field: "requiresIdentityCheck", key: "identity", icon: "face" },
];

/**
 * Step «Правила прокторинга» — the first step of an exam: what the AI tracks, its sensitivity
 * and how it reacts (the exam's own rules, pre-filled from the proctoring policy), browser
 * control, checks before the exam, allowed materials, result visibility and consent.
 */
export function ExamRulesFields({ form, onChange, policy }: ExamRulesFieldsProps) {
  const { t } = useTranslation();
  const prefix = useId();
  const ids = { materials: useId(), materialsHint: useId(), consent: useId(), visibility: useId(), checks: useId() };
  const readOnly = !onChange;
  // The policy's values are the starting point; the first change gives the exam rules of its own.
  const baseline = policy.info ? rulesFromPolicy(policy.info.mode, policy.info.profile, policy.info.settings) : null;
  const rules = form.proctoring ?? baseline;
  const custom = form.proctoring !== null;
  const editing: RulesEditing | undefined =
    onChange && rules
      ? {
          onChange: (patch) => onChange({ proctoring: { ...rules, ...patch } }),
          onReset: custom ? () => onChange({ proctoring: null }) : undefined,
        }
      : undefined;
  const materials = form.allowedMaterials
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  return (
    <div className="ap-rules">
      <p className="ap-step-lead">{t(readOnly ? "adminUi.exam.rulesLeadReadOnly" : "adminUi.exam.rulesLead")}</p>
      <div className="ap-rules-grid">
        <div className="ap-col">
          <ExamAiCard
            state={policy}
            policyId={form.policyId}
            onPolicyChange={readOnly ? undefined : (policyId) => onChange({ policyId })}
            rules={rules}
            custom={custom}
            editing={editing}
          />
          {editing && rules?.risk_profile === "CUSTOM" && (
            <PolicyRiskWeightsFieldset weights={rules.risk_weights} onChange={(risk_weights) => editing.onChange({ risk_weights })} />
          )}
          <BrowserCard rules={rules} editing={editing} />
          <fieldset className="ap-card ap-fieldset" aria-describedby={ids.checks}>
            <legend className="ap-card-title">{t("adminUi.exam.checksTitle")}</legend>
            <p className="ap-card-note" id={ids.checks}>
              {t("adminUi.exam.checksHint")}
            </p>
            <div className="ap-check-grid">
              {CHECKS.map(({ field, key, icon }) => {
                const on = form[field];
                const inputId = `${prefix}-${key}`;
                return (
                  <div key={field} className="ap-check" data-on={on || undefined}>
                    <span className="ap-check-icon" aria-hidden="true">
                      <Icon name={icon} size={18} />
                    </span>
                    <span className="ap-check-text">
                      {readOnly ? <span className="ap-check-name">{t(`adminUi.exam.check.${key}`)}</span> : (
                        <label className="ap-check-name" htmlFor={inputId}>
                          {t(`adminUi.exam.check.${key}`)}
                        </label>
                      )}
                      <small>{t(`adminUi.exam.checkHint.${key}`)}</small>
                    </span>
                    {readOnly ? (
                      <span className={on ? "badge success" : "badge neutral"}>{on ? t("adminUi.exam.required") : t("adminUi.exam.notRequired")}</span>
                    ) : (
                      <input id={inputId} type="checkbox" className="ap-switch" checked={on} onChange={(event) => onChange({ [field]: event.target.checked })} />
                    )}
                  </div>
                );
              })}
            </div>
          </fieldset>
          <section className="ap-card" aria-labelledby={`${prefix}-allowed`}>
            <h2 className="ap-card-title" id={`${prefix}-allowed`}>
              {t("adminUi.exam.allowedTitle")}
            </h2>
            {readOnly ? (
              materials.length ? (
                <ul className="ap-allowed">
                  {materials.map((line) => (
                    <li key={line}>
                      <Icon name="check" size={16} strokeWidth={2.2} />
                      <span>{line}</span>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="muted">{t("adminUi.exam.nothingAllowed")}</p>
              )
            ) : (
              <div className="field">
                <label htmlFor={ids.materials}>{t("authoring.exams.allowedMaterials")}</label>
                <textarea
                  id={ids.materials}
                  rows={4}
                  maxLength={10000}
                  value={form.allowedMaterials}
                  aria-describedby={ids.materialsHint}
                  onChange={(event) => onChange({ allowedMaterials: event.target.value })}
                />
                <small id={ids.materialsHint}>{t("authoring.exams.allowedMaterialsHint")}</small>
              </div>
            )}
          </section>
        </div>
        <div className="ap-col">
          <RiskProfileCard rules={rules} editing={editing} />
          <ModeCard rules={rules} editing={editing} />
          <fieldset className="ap-card ap-fieldset" disabled={readOnly}>
            <legend className="ap-card-title" id={ids.visibility}>
              {t("authoring.exams.resultsVisibility")}
            </legend>
            <div className="ap-choice-stack">
              {VISIBILITY.map((value) => (
                <label key={value} className="choice">
                  <input
                    type="radio"
                    name={ids.visibility}
                    checked={form.resultsVisibility === value}
                    onChange={() => onChange?.({ resultsVisibility: value })}
                  />
                  <span>
                    <b>{t(`authoring.visibility.${value}`)}</b>
                    <small className="block muted">{t(`authoring.visibility.${value}Hint`)}</small>
                  </span>
                </label>
              ))}
            </div>
            <div className="field">
              <label htmlFor={ids.consent}>{t("authoring.exams.consentVersion")}</label>
              <input
                id={ids.consent}
                value={form.consentVersion}
                maxLength={64}
                readOnly={readOnly}
                onChange={(event) => onChange?.({ consentVersion: event.target.value })}
              />
            </div>
          </fieldset>
        </div>
      </div>
    </div>
  );
}
