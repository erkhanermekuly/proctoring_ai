import { useId } from "react";
import { useTranslation } from "react-i18next";

import type { DetectorFlags } from "../../lib/types";
import { DETECTOR_ORDER, detectorModel, isAiDetector } from "./policySettings";

interface PolicyDetectorsFieldsetProps {
  detectors: DetectorFlags;
  manual: boolean;
  aiDisabled?: boolean;
  onChange?: (detectors: DetectorFlags) => void;
  /** Show the state without controls (the exam's rules: detectors belong to the policy). */
  readOnly?: boolean;
}

/**
 * Detector rows «что отслеживает ИИ»: a switch (a checkbox styled as a switch), the name, the
 * client model that produces the events and an explanation. In MANUAL mode the AI detectors are
 * off by design; browser control stays.
 */
export function PolicyDetectorsFieldset({ detectors, manual, aiDisabled = false, onChange, readOnly = false }: PolicyDetectorsFieldsetProps) {
  const { t } = useTranslation();
  const prefix = useId();
  const rows = DETECTOR_ORDER.map((name) => {
    const forcedOff = (manual || aiDisabled) && isAiDetector(name);
    const on = detectors[name] && !forcedOff;
    const model = detectorModel(name);
    const inputId = `${prefix}-${name}`;
    const helpId = `${prefix}-${name}-help`;
    return (
      <div key={name} className="ap-detector" data-on={on || undefined}>
        {readOnly ? (
          <span className="ap-switch-view" data-on={on || undefined} aria-hidden="true" />
        ) : (
          <input
            id={inputId}
            type="checkbox"
            className="ap-switch"
            checked={on}
            disabled={forcedOff}
            aria-describedby={helpId}
            onChange={(event) => onChange?.({ ...detectors, [name]: event.target.checked })}
          />
        )}
        <div className="ap-detector-body">
          <div className="ap-detector-name">
            {readOnly ? <span>{t(`policies.detectorNames.${name}`)}</span> : <label htmlFor={inputId}>{t(`policies.detectorNames.${name}`)}</label>}
            {model ? (
              <span className="ap-chip mono" title={t("adminUi.detectors.modelTitle")}>
                {model}
              </span>
            ) : (
              <span className="ap-chip mono muted-chip">{t("adminUi.detectors.rules")}</span>
            )}
            {readOnly && (
              <span className={on ? "badge success" : "badge neutral"}>
                {on ? t("adminUi.detectors.on") : forcedOff ? t(aiDisabled ? "adminUi.detectors.off" : "adminUi.detectors.offManual") : t("adminUi.detectors.off")}
              </span>
            )}
          </div>
          <small id={helpId}>{t(`policies.detectorHelp.${name}`)}</small>
        </div>
      </div>
    );
  });
  if (readOnly) {
    return (
      <div className="ap-detectors" role="list" aria-label={t("policies.detectors")}>
        {rows.map((row) => (
          <div role="listitem" key={row.key}>
            {row}
          </div>
        ))}
      </div>
    );
  }
  return (
    <fieldset className="ap-detectors">
      <legend className="sr-only">{t("policies.detectors")}</legend>
      <p className="ap-card-note">{aiDisabled ? t("policies.disableAiHelp") : manual ? t("policies.detectorsManual") : t("policies.detectorsHelp")}</p>
      {rows}
    </fieldset>
  );
}
