import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";

import { ApiError, api } from "../../api";
import { useMountedRef } from "../account/useMountedRef";
import { describeError } from "../../lib/errors";
import { timeoutSignal } from "../../lib/time";
import type { DetectorFlags, Policy } from "../../lib/types";
import type { PolicySettings, PolicySettingsFieldError } from "../../lib/types/accounts";
import { Alert } from "../Alert";
import { Icon } from "../Icon";
import { RiskProfileView } from "../authoring/exam/ExamPolicyPanel";
import { PolicyDetectorsFieldset } from "./PolicyDetectorsFieldset";
import { DisableAiSwitch, BrowserControlSwitches, OfflineChoices, ProctoringModeChoices, RiskProfileSegments } from "./PolicyFieldsets";
import { PolicyRiskWeightsFieldset } from "./PolicyRiskWeightsFieldset";
import { settingsFrom } from "./policySettings";

interface PolicyFormProps {
  /** Existing version to copy settings from (versions are immutable). */
  template?: Policy | null;
  onCreated: (policy: Policy) => void;
}

/**
 * New policy version (ТЗ §5, §10, §23) laid out like the exam's proctoring rules: what the AI
 * tracks (switch rows), browser control, the sensitivity as a segmented control, what happens
 * when the AI notices a violation (the proctoring mode) and on connection loss.
 */
export function PolicyForm({ template, onCreated }: PolicyFormProps) {
  const { t } = useTranslation();
  const ids = { title: useId(), name: useId(), retention: useId(), retentionHelp: useId(), profileHelp: useId() };
  const [name, setName] = useState(template?.name ?? "");
  const [mode, setMode] = useState(template?.mode ?? "HYBRID");
  const [profile, setProfile] = useState(template?.risk_profile ?? "BALANCED");
  const [settings, setSettings] = useState<PolicySettings>(() => settingsFrom(template));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [message, setMessage] = useState("");
  const mounted = useMountedRef();
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    // Новая версия на основе существующей: переводим фокус к форме, чтобы было видно, что она заполнена.
    if (template) heading.current?.focus();
  }, [template]);

  const update = <K extends keyof PolicySettings>(key: K, value: PolicySettings[K]) =>
    setSettings((current) => ({ ...current, [key]: value }));

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    setMessage("");
    try {
      const policy = await api<Policy>("/policies", {
        method: "POST",
        // Веса сигналов действуют только в профиле CUSTOM — в других версиях не сохраняются.
        body: JSON.stringify({ name, mode, risk_profile: profile, settings: profile === "CUSTOM" ? settings : { ...settings, risk_weights: {} } }),
        signal: timeoutSignal(),
      });
      if (!mounted.current) return;
      setMessage(t("policies.created"));
      onCreated(policy);
    } catch (cause) {
      if (mounted.current) setError(cause);
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  const fieldErrors: PolicySettingsFieldError[] =
    error instanceof ApiError && error.code === "POLICY_SETTINGS_INVALID"
      ? (((error.detail as { fields?: PolicySettingsFieldError[] })?.fields ?? []) as PolicySettingsFieldError[])
      : [];

  return (
    <form className="policy-form ap-policy-form" onSubmit={(event) => void submit(event)} aria-labelledby={ids.title}>
      <section className="ap-card ap-policy-head">
        <div className="ap-card-head">
          <h2 className="ap-card-title" id={ids.title} ref={heading} tabIndex={-1}>
            {template ? t("policies.newVersionOf", { name: template.name }) : t("policies.create")}
          </h2>
          <span className="badge outline">{t("adminUi.policies.immutable")}</span>
        </div>
        <div className="field">
          <label htmlFor={ids.name}>{t("policies.name")}</label>
          <input id={ids.name} value={name} onChange={(event) => setName(event.target.value)} required minLength={2} maxLength={255} />
        </div>
      </section>
      <div className="ap-rules-grid">
        <div className="ap-col">
          <section className="ap-card" aria-labelledby={`${ids.title}-ai`}>
            <h3 className="ap-card-title" id={`${ids.title}-ai`}>
              <span className="ap-ai-mark" aria-hidden="true">
                <Icon name="sparkle" size={18} strokeWidth={2} />
              </span>
              {t("adminUi.exam.aiTitle")}
            </h3>
            <DisableAiSwitch checked={settings.disable_ai ?? false} onChange={(disabled) => update("disable_ai", disabled)} />
            <PolicyDetectorsFieldset
              detectors={settings.detectors}
              manual={mode === "MANUAL"}
              aiDisabled={settings.disable_ai}
              onChange={(detectors: DetectorFlags) => update("detectors", detectors)}
            />
          </section>
          <fieldset className="ap-card ap-fieldset">
            <legend className="ap-card-title">{t("policies.browserControl")}</legend>
            <BrowserControlSwitches
              requireFullscreen={settings.require_fullscreen}
              allowCopyPaste={settings.allow_copy_paste}
              onChange={(patch) => setSettings((current) => ({ ...current, ...patch }))}
            />
          </fieldset>
          {profile === "CUSTOM" && <PolicyRiskWeightsFieldset weights={settings.risk_weights} onChange={(weights) => update("risk_weights", weights)} />}
          <section className="ap-card">
            <div className="field">
              <label htmlFor={ids.retention}>{t("policies.retention")}</label>
              <input
                id={ids.retention}
                type="number"
                min={1}
                max={3650}
                value={settings.retention_days}
                onChange={(event) => update("retention_days", Number(event.target.value))}
                aria-describedby={ids.retentionHelp}
                required
              />
              <small id={ids.retentionHelp}>{t("policies.retentionHelp")}</small>
            </div>
          </section>
        </div>
        <div className="ap-col">
          <fieldset className="ap-card ap-fieldset ap-profile" aria-describedby={ids.profileHelp}>
            <legend className="ap-card-title">
              {t("adminUi.profile.title")}
              <span className="sr-only"> ({t("policies.profile")})</span>
            </legend>
            <RiskProfileSegments value={profile} onChange={setProfile} label={t("policies.profile")} />
            <div id={ids.profileHelp}>
              <RiskProfileView profile={profile} customWeights={Object.keys(settings.risk_weights).length} />
            </div>
          </fieldset>
          <fieldset className="ap-card ap-fieldset">
            <legend className="ap-card-title">
              {t("adminUi.mode.title")}
              <span className="sr-only"> ({t("policies.mode")})</span>
            </legend>
            <ProctoringModeChoices value={mode} onChange={setMode} label={t("policies.mode")} />
          </fieldset>
          <fieldset className="ap-card ap-fieldset">
            <legend className="ap-card-title">{t("policies.offline")}</legend>
            <OfflineChoices
              action={settings.offline_action}
              minutes={settings.offline_terminate_minutes}
              onChange={(patch) => setSettings((current) => ({ ...current, ...patch }))}
              label={t("policies.offline")}
            />
          </fieldset>
        </div>
      </div>
      {error !== null && (
        <Alert tone="error">
          {describeError(error, t)}
          {fieldErrors.length > 0 && (
            <ul>
              {fieldErrors.map((item) => (
                <li key={item.field}>{t(`policies.fields.${item.field}`, { defaultValue: item.field })}</li>
              ))}
            </ul>
          )}
        </Alert>
      )}
      {message && <Alert tone="success">{message}</Alert>}
      <div className="ap-save-bar">
        <span className="ap-save-state">{t("adminUi.policies.saveHint")}</span>
        <button type="submit" className="btn btn-primary" disabled={busy}>
          {busy ? t("common.loading") : t("policies.submit")}
        </button>
      </div>
    </form>
  );
}
