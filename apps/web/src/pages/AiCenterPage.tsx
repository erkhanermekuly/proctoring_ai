import "../styles/analytics.css";
import "../styles/ai.css";

import { useEffect } from "react";
import { useTranslation } from "react-i18next";

import { AiLog } from "../components/ai/AiLog";
import { AiPipeline } from "../components/ai/AiPipeline";
import { AiRuntimeCard } from "../components/ai/AiRuntimeCard";
import { ThroughputChart } from "../components/ai/ThroughputChart";
import type { AiStatus } from "../components/ai/types";
import { Alert } from "../components/Alert";
import { Sparkline } from "../components/analytics/Sparkline";
import { Icon, type IconName } from "../components/Icon";
import { useAsyncData } from "../hooks/useAsyncData";
import { intlLocale } from "../i18n";
import { request } from "../lib/exams/http";
import { describeError } from "../lib/errors";
import { formatNumber } from "../lib/format";

const REFRESH_MS = 30_000;

/**
 * «ИИ-центр» (policies.manage): the real state of the proctoring AI — dependency checks, the
 * server face model, client models and where they run, sensors of active attempts, the event
 * flow of the last hour and the latest AI events and identity decisions. Refreshes every 30 s.
 */
export function AiCenterPage() {
  const { t, i18n } = useTranslation();
  const status = useAsyncData((signal) => request<AiStatus>("/admin/ai/status", { signal }), []);
  const { reload } = status;
  const data = status.data;

  useEffect(() => {
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") reload();
    }, REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [reload]);

  const number = (value: number) => formatNumber(value, i18n.language);
  const time = new Intl.DateTimeFormat(intlLocale(i18n.language), { timeStyle: "medium" });
  const failing = data?.checks.filter((check) => check.status !== "ok") ?? [];

  const tiles: { key: string; icon: IconName; label: string; value: string; note: string; spark?: number[] }[] = data
    ? [
        {
          key: "active",
          icon: "monitor",
          label: t("aiCenter.metrics.active"),
          value: number(data.active_attempts),
          note: t("aiCenter.metrics.activeNote", { camera: data.sensors.camera, microphone: data.sensors.microphone }),
        },
        {
          key: "events",
          icon: "sparkle",
          label: t("aiCenter.metrics.events"),
          value: number(data.events_last_hour),
          note: t("aiCenter.metrics.eventsNote", {
            ai: data.events_last_hour_by_source.client_ai ?? 0,
            browser: data.events_last_hour_by_source.browser ?? 0,
          }),
          spark: data.throughput.map((bucket) => bucket.ai + bucket.browser + bucket.other),
        },
        {
          key: "identity",
          icon: "face",
          label: t("aiCenter.metrics.identity"),
          value: number(data.identity_last_24h.total),
          note: t("aiCenter.metrics.identityNote", {
            match: data.identity_last_24h.match,
            mismatch: data.identity_last_24h.mismatch,
            manual: data.identity_last_24h.manual_review,
          }),
        },
        {
          key: "incidents",
          icon: "flag",
          label: t("aiCenter.metrics.incidents"),
          value: number(data.open_incidents),
          note: t("aiCenter.metrics.incidentsNote"),
        },
      ]
    : [];

  return (
    <div className="ai-page">
      <header className="analytics-header ai-header">
        <div>
          <h1>{t("aiCenter.title")}</h1>
          <p>{t("aiCenter.subtitle")}</p>
        </div>
        {data && (
          <div className="ai-header-status">
            <span className={`ai-status-pill ${data.status}`} role="status">
              <span className={`pulse-dot ${data.status === "ok" ? "mint" : "red"}`} aria-hidden="true" />
              {data.status === "ok"
                ? t("aiCenter.status.ok")
                : t("aiCenter.status.degraded", { list: failing.map((check) => t(`aiCenter.checks.${check.name}`)).join(", ") })}
            </span>
            <span className="mono ai-version-chip">
              {t("aiCenter.status.version", { version: data.version, time: time.format(new Date(data.generated_at)) })}
            </span>
            <button type="button" className="secondary" onClick={reload} disabled={status.loading}>
              <Icon name="room" size={18} />
              {t("aiCenter.refresh")}
            </button>
          </div>
        )}
      </header>
      {status.error !== null && <Alert tone="error">{describeError(status.error, t)}</Alert>}
      {!data && status.loading && (
        <div className="analytics-skeleton" role="status" aria-label={t("common.loading")}>
          {Array.from({ length: 4 }, (_, index) => (
            <span key={index} className="skeleton" />
          ))}
        </div>
      )}
      {data && (
        <>
          <ul className="ai-checks" aria-label={t("aiCenter.checks.label")}>
            {data.checks.map((check) => (
              <li key={check.name} className={check.status === "ok" ? "ok" : "error"}>
                <Icon name={check.status === "ok" ? "check" : "warning"} size={16} />
                {t(`aiCenter.checks.${check.name}`)}: {t(`aiCenter.checks.${check.status}`)}
              </li>
            ))}
          </ul>
          <ul className="ai-metrics" aria-label={t("aiCenter.metrics.label")}>
            {tiles.map((tile) => (
              <li key={tile.key} className="ai-metric" data-testid={`ai-metric-${tile.key}`}>
                <span className="ai-metric-label">
                  <Icon name={tile.icon} size={16} />
                  {tile.label}
                </span>
                <span className="ai-metric-row">
                  <strong className="mono">{tile.value}</strong>
                  {tile.spark && <Sparkline values={tile.spark} width={72} height={28} />}
                </span>
                <span className="ai-metric-note">{tile.note}</span>
              </li>
            ))}
          </ul>
          <AiPipeline status={data} />
          <div className="ai-bottom">
            <AiRuntimeCard status={data} />
            <ThroughputChart buckets={data.throughput} />
            <AiLog entries={data.log} />
          </div>
          <p className="principle-inline">{t("aiCenter.principle")}</p>
        </>
      )}
    </div>
  );
}
