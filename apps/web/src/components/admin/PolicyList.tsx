import { useState } from "react";
import { useTranslation } from "react-i18next";

import { api } from "../../api";
import { useMountedRef } from "../account/useMountedRef";
import { describeError } from "../../lib/errors";
import { formatDateTime } from "../../lib/format";
import { timeoutSignal } from "../../lib/time";
import type { Policy } from "../../lib/types";
import { Alert } from "../Alert";
import { Icon } from "../Icon";
import { StatusBadge } from "../StatusBadge";
import { DETECTOR_ORDER, effectiveDetectors, settingsFrom } from "./policySettings";

interface PolicyListProps {
  policies: Policy[];
  onChanged: () => void;
  onCopy: (policy: Policy) => void;
}

/** Immutable policy versions; one active version per organization (fixed at session start). */
export function PolicyList({ policies, onChanged, onCopy }: PolicyListProps) {
  const { t, i18n } = useTranslation();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [message, setMessage] = useState("");
  const mounted = useMountedRef();

  const change = async (policyId: string, action: "activate" | "deactivate") => {
    setBusy(policyId);
    setError(null);
    setMessage("");
    try {
      await api(`/policies/${encodeURIComponent(policyId)}/${action}`, { method: "POST", signal: timeoutSignal() });
      if (!mounted.current) return;
      setMessage(action === "activate" ? t("policies.activated") : t("policies.deactivated"));
      onChanged();
    } catch (cause) {
      if (mounted.current) setError(cause);
    } finally {
      if (mounted.current) setBusy(null);
    }
  };

  return (
    <section className="ap-card" aria-labelledby="policy-versions-title">
      <div className="ap-card-head">
        <h2 className="ap-card-title" id="policy-versions-title">
          {t("policies.list")} <span className="count">{policies.length}</span>
        </h2>
      </div>
      {message && <Alert tone="success">{message}</Alert>}
      {error !== null && <Alert tone="error">{describeError(error, t)}</Alert>}
      {policies.length === 0 ? (
        <p className="ap-card-note">{t("adminUi.policies.none")}</p>
      ) : (
        <ul className="ap-policy-list">
          {policies.map((policy) => {
            const settings = settingsFrom(policy);
            const label = t("policies.versionLabel", { name: policy.name, version: policy.version });
            const detectors = new Set(effectiveDetectors(policy.mode, settings));
            return (
              <li key={policy.id} className="ap-policy-row" data-active={policy.is_active || undefined}>
                <div className="ap-policy-main">
                  <div className="ap-policy-name">
                    <b>{policy.name}</b>
                    <span className="ap-chip mono">v{policy.version}</span>
                    {policy.is_active && <StatusBadge kind="plain" value={t("policies.active")} tone="success" />}
                  </div>
                  <div className="ap-policy-meta">
                    <span className="badge ai">{t(`policies.modes.${policy.mode}`, { defaultValue: policy.mode })}</span>
                    <span className="badge outline">{t(`adminUi.profile.name.${policy.risk_profile}`, { defaultValue: policy.risk_profile })}</span>
                    <span className="muted">{formatDateTime(policy.created_at ?? null, i18n.language)}</span>
                  </div>
                  <ul className="ap-det-chips" aria-label={t("policies.detectors")}>
                    {DETECTOR_ORDER.map((name) => {
                      const on = detectors.has(name);
                      return (
                        <li key={name} className="ap-det-chip" data-on={on || undefined}>
                          <Icon name={on ? "check" : "close"} size={14} strokeWidth={2.4} />
                          {t(`policies.detectorNames.${name}`)}
                          <span className="sr-only"> — {on ? t("adminUi.detectors.on") : t("adminUi.detectors.off")}</span>
                        </li>
                      );
                    })}
                  </ul>
                  <small>
                    {t(`policies.summary.offline.${settings.offline_action}`, { minutes: settings.offline_terminate_minutes })} ·{" "}
                    {t("policies.summary.retention", { count: settings.retention_days })}
                  </small>
                </div>
                <div className="ap-policy-actions">
                  <button type="button" className="tonal small" onClick={() => onCopy(policy)} aria-label={t("policies.copyLabel", { name: label })}>
                    {t("policies.copy")}
                  </button>
                  {policy.is_active ? (
                    <button
                      type="button"
                      className="secondary small"
                      onClick={() => void change(policy.id, "deactivate")}
                      disabled={busy !== null}
                      aria-label={t("policies.deactivateLabel", { name: label })}
                    >
                      {t("policies.deactivate")}
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="secondary small"
                      onClick={() => void change(policy.id, "activate")}
                      disabled={busy !== null}
                      aria-label={t("policies.activateLabel", { name: label })}
                    >
                      {busy === policy.id ? t("policies.activating") : t("policies.activate")}
                    </button>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
