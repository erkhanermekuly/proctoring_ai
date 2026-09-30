import { useEffect, useId, useState } from "react";
import { useTranslation } from "react-i18next";

import { api } from "../../api";
import { timeoutSignal } from "../../lib/time";

interface RiskDefaults {
  rule_version: string;
  weights: Record<string, number>;
}

interface PolicyRiskWeightsFieldsetProps {
  weights: Record<string, number>;
  onChange: (weights: Record<string, number>) => void;
}

/**
 * Weights of academic signals for the CUSTOM risk profile. An empty field keeps the default
 * weight of the current rule version (GET /policies/risk-defaults); values are 0–1.
 */
export function PolicyRiskWeightsFieldset({ weights, onChange }: PolicyRiskWeightsFieldsetProps) {
  const { t } = useTranslation();
  const helpId = useId();
  const [defaults, setDefaults] = useState<RiskDefaults | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    api<RiskDefaults>("/policies/risk-defaults", { signal: timeoutSignal(undefined, controller.signal) })
      .then((result) => setDefaults(result))
      .catch(() => {
        if (!controller.signal.aborted) setFailed(true);
      });
    return () => controller.abort();
  }, []);

  const signals = Object.keys(defaults?.weights ?? weights).sort();
  const change = (signal: string, raw: string) => {
    const next = { ...weights };
    if (raw.trim() === "") delete next[signal];
    else next[signal] = Number(raw);
    onChange(next);
  };

  return (
    <fieldset className="ap-card ap-fieldset">
      <legend className="ap-card-title">{t("policies.riskWeights")}</legend>
      <p className="ap-card-note" id={helpId}>
        {t("policies.riskWeightsHelp", { version: defaults?.rule_version ?? "—" })}
      </p>
      {failed && <p className="ap-card-note">{t("policies.riskWeightsUnavailable")}</p>}
      <div className="weights-grid">
        {signals.map((signal) => (
          <label key={signal} className="field">
            <span>{t(`proctoring.eventType.${signal}`, { defaultValue: signal })}</span>
            <input
              type="number"
              min={0}
              max={1}
              step={0.01}
              inputMode="decimal"
              value={weights[signal] ?? ""}
              placeholder={defaults ? String(defaults.weights[signal]) : ""}
              aria-describedby={helpId}
              onChange={(event) => change(signal, event.target.value)}
            />
            {defaults && <small>{t("policies.riskWeightDefault", { value: defaults.weights[signal] })}</small>}
          </label>
        ))}
      </div>
    </fieldset>
  );
}
