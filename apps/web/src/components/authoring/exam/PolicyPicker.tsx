import { useId } from "react";
import { useTranslation } from "react-i18next";

import type { Policy } from "../../../lib/types";

interface PolicyPickerProps {
  /** Policy versions (GET /policies, `policies.manage`); the caller hides the picker without it. */
  policies: Policy[];
  value: string;
  onChange: (policyId: string) => void;
}

/**
 * Policy version for the exam. Without a choice the organisation's active policy applies when
 * an attempt is created; a chosen version is fixed in every attempt.
 */
export function PolicyPicker({ policies, value, onChange }: PolicyPickerProps) {
  const { t } = useTranslation();
  const id = useId();
  const hintId = useId();
  return (
    <div className="field">
      <label htmlFor={id}>{t("authoring.exams.policy")}</label>
      <select id={id} value={value} aria-describedby={hintId} onChange={(event) => onChange(event.target.value)}>
        <option value="">{t("authoring.exams.policyDefault")}</option>
        {policies.map((policy) => (
          <option key={policy.id} value={policy.id}>
            {t("authoring.exams.policyOption", {
              name: policy.name,
              version: policy.version,
              // Названия режимов — общие с разделом «Политики» (policies.modes.*).
              mode: t(`policies.modes.${policy.mode}`, { defaultValue: policy.mode }),
            })}
            {policy.is_active ? ` · ${t("authoring.exams.policyIsActive")}` : ""}
          </option>
        ))}
        {value && !policies.some((policy) => policy.id === value) && <option value={value}>{t("authoring.exams.policyUnknown")}</option>}
      </select>
      <small id={hintId}>{t("authoring.exams.policyHint")}</small>
    </div>
  );
}
