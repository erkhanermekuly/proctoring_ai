import { useId } from "react";
import { useTranslation } from "react-i18next";

import { localInputToIso } from "../../../lib/exams/datetime";
import type { ExamFormState } from "../../../lib/exams/examForm";
import { formatDateTime } from "../../../lib/format";
import type { ResultsVisibility } from "../../../lib/types";
import { Icon, type IconName } from "../../Icon";
import { ExamAiCard, ModeCard, RiskProfileCard } from "./ExamPolicyPanel";
import type { ExamPolicyState } from "./useExamPolicy";

interface ExamRulesFieldsProps {
  form: ExamFormState;
  /** Omitted: read-only (published exam or a viewer without the right to change it). */
  onChange?: (patch: Partial<ExamFormState>) => void;
  policy: ExamPolicyState;
  onEditBasics?: () => void;
}

const VISIBILITY: ResultsVisibility[] = ["AFTER_GRADING", "IMMEDIATE", "HIDDEN"];
const CHECKS: Array<{ field: "requiresCamera" | "requiresMicrophone" | "requiresScreenShare" | "requiresIdentityCheck"; key: string; icon: IconName }> = [
  { field: "requiresCamera", key: "camera", icon: "camera" },
  { field: "requiresMicrophone", key: "microphone", icon: "mic" },
  { field: "requiresScreenShare", key: "screen", icon: "screen" },
  { field: "requiresIdentityCheck", key: "identity", icon: "face" },
];

/** Summary of the step «Основное» on the rules step, with a way back to edit it. */
function BasicsSummary({ form, onEdit }: { form: ExamFormState; onEdit?: () => void }) {
  const { t, i18n } = useTranslation();
  const starts = localInputToIso(form.startsAt);
  const parts = [
    starts ? formatDateTime(starts, i18n.language) : null,
    form.duration ? t("common.minutes", { count: Number(form.duration) || 0 }) : null,
    t("adminUi.exam.questionCount", { count: form.questions.length }),
    t("adminUi.exam.attemptCount", { count: Number(form.maxAttempts) || 0 }),
  ].filter(Boolean);
  return (
    <section className="ap-card ap-summary" aria-label={t("adminUi.exam.steps.basics")}>
      <span className="ap-summary-icon" aria-hidden="true">
        <Icon name="exams" size={22} />
      </span>
      <div className="grow">
        <div className="ap-summary-title">{form.title.trim() || t("adminUi.exam.untitled")}</div>
        <div className="ap-summary-meta">{parts.join(" · ")}</div>
      </div>
      {onEdit && (
        <button type="button" className="tonal small" onClick={onEdit}>
          {t("adminUi.exam.edit")}
        </button>
      )}
    </section>
  );
}

/**
 * Step «Правила прокторинга»: checks before the exam (real exam fields), what the AI tracks and how
 * it reacts (the exam's proctoring policy), allowed materials, result visibility and consent.
 */
export function ExamRulesFields({ form, onChange, policy, onEditBasics }: ExamRulesFieldsProps) {
  const { t } = useTranslation();
  const prefix = useId();
  const ids = { materials: useId(), materialsHint: useId(), consent: useId(), visibility: useId(), checks: useId() };
  const readOnly = !onChange;
  const materials = form.allowedMaterials
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  return (
    <div className="ap-rules-grid">
      <div className="ap-col">
        <BasicsSummary form={form} onEdit={onEditBasics} />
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
        <ExamAiCard state={policy} policyId={form.policyId} onPolicyChange={readOnly ? undefined : (policyId) => onChange({ policyId })} />
      </div>
      <div className="ap-col">
        <RiskProfileCard info={policy.info} />
        <ModeCard info={policy.info} />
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
  );
}
