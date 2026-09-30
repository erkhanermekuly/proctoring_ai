import { useId } from "react";
import { useTranslation } from "react-i18next";

import { formatNumber } from "../../lib/format";
import { Icon, type IconName } from "../Icon";
import { MODELS, modelEventCounts, type ModelId } from "./registry";
import type { AiStatus } from "./types";

/** Curves between two columns; y positions are fractions of the column height (space-around). */
function Connector({ edges, left, right, className }: { edges: [number, number][]; left: number; right: number; className: string }) {
  const y = (index: number, count: number) => ((index + 0.5) / count) * 100;
  return (
    <svg className={`ai-connector ${className}`} viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true" focusable="false">
      {edges.map(([from, to]) => {
        const a = y(from, left);
        const b = y(to, right);
        return <path key={`${from}-${to}`} d={`M0 ${a} C50 ${a} 50 ${b} 100 ${b}`} vectorEffect="non-scaling-stroke" />;
      })}
    </svg>
  );
}

const SOURCE_ICONS: Record<string, IconName> = { camera: "camera", microphone: "mic", screen: "screen", browser: "browser" };
const MODEL_ICONS: Record<ModelId, IconName> = {
  face: "face",
  headPose: "eye",
  objects: "phone",
  voice: "voice",
  browser: "tab",
  serverFace: "shieldCheck",
};

/**
 * «Источники → Модели → Движок риска → Проктор» with the real components: sensor counts of
 * active attempts, the client model registry with event counts, the server face comparison and
 * the risk-rule version. Decorative connectors; the structure is also a list for screen readers.
 */
export function AiPipeline({ status }: { status: AiStatus }) {
  const { t, i18n } = useTranslation();
  const headingId = useId();
  const number = (value: number) => formatNumber(value, i18n.language);
  const { counts, unversioned } = modelEventCounts(status);
  const sensors = status.sensors;
  const sources = [
    { id: "camera", meta: t("aiCenter.pipeline.streams", { count: sensors.camera }) },
    { id: "microphone", meta: t("aiCenter.pipeline.streams", { count: sensors.microphone }) },
    { id: "screen", meta: t("aiCenter.pipeline.streams", { count: sensors.screen }) },
    { id: "browser", meta: t("aiCenter.pipeline.inFocus", { count: sensors.visible, total: sensors.reported }) },
  ];
  const face = status.face_engine;

  return (
    <section className="content-card ai-pipeline" aria-labelledby={headingId}>
      <div className="ai-card-head">
        <h2 id={headingId}>
          <Icon name="sparkle" size={18} />
          {t("aiCenter.pipeline.title")}
        </h2>
        <p className="mono ai-pipeline-steps" aria-hidden="true">
          {t("aiCenter.pipeline.steps")}
        </p>
      </div>
      <div className="ai-pipeline-body">
        <h3 className="ai-column-title c1">{t("aiCenter.pipeline.sources")}</h3>
        <h3 className="ai-column-title c3">{t("aiCenter.pipeline.models")}</h3>
        <h3 className="ai-column-title c5">{t("aiCenter.pipeline.engine")}</h3>
        <h3 className="ai-column-title c7">{t("aiCenter.pipeline.outputs")}</h3>
        <ul className="ai-nodes c1" aria-label={t("aiCenter.pipeline.sources")}>
          {sources.map((source) => (
            <li key={source.id} className="ai-node source">
              <span className="ai-node-icon">
                <Icon name={SOURCE_ICONS[source.id]} size={17} />
              </span>
              <span className="ai-node-text">
                <b>{t(`aiCenter.sources.${source.id}`)}</b>
                <span className="mono">{source.meta}</span>
              </span>
            </li>
          ))}
        </ul>
        <Connector className="c2" left={4} right={6} edges={[[0, 0], [0, 1], [0, 2], [0, 5], [1, 3], [2, 4], [3, 4]]} />
        <ul className="ai-nodes c3" aria-label={t("aiCenter.pipeline.models")}>
          {MODELS.map((model) => {
            const server = model.where === "server";
            const version = server ? face.model_version ?? t("aiCenter.pipeline.notLoaded") : model.version || t("aiCenter.pipeline.noModel");
            return (
              <li key={model.id} className={`ai-node model${server ? " server" : ""}`}>
                <span className={`ai-node-icon${server ? " server" : ""}`}>
                  <Icon name={MODEL_ICONS[model.id]} size={16} />
                </span>
                <span className="ai-node-text">
                  <b>{t(`aiCenter.models.${model.id}`)}</b>
                  <span className="mono ai-version" title={version}>
                    {version}
                  </span>
                </span>
                <span className="ai-node-meta">
                  {server ? (
                    <span className={`badge ${face.available ? "success" : "danger"}`}>
                      <span className="dot" />
                      {face.available ? t("aiCenter.pipeline.loaded") : t("aiCenter.pipeline.notLoaded")}
                    </span>
                  ) : model.id === "browser" ? (
                    <span className="mono">{t("aiCenter.pipeline.rules")}</span>
                  ) : (
                    <span className="mono">{t("aiCenter.pipeline.events24h", { value: number(counts[model.id]) })}</span>
                  )}
                  <span className="ai-where">{t(`aiCenter.where.${model.where}`)}</span>
                </span>
              </li>
            );
          })}
        </ul>
        <Connector className="c4" left={6} right={2} edges={[[0, 0], [1, 0], [2, 0], [3, 0], [4, 0], [5, 1]]} />
        <ul className="ai-nodes c5" aria-label={t("aiCenter.pipeline.engine")}>
          <li className="ai-engine">
            <b>
              <Icon name="sparkle" size={18} />
              {t("aiCenter.engine.title")}
            </b>
            <span>{t("aiCenter.engine.text")}</span>
            <span className="ai-engine-foot">
              <span className="mono ai-engine-value">
                {number(status.events_last_hour)}
                <small> {t("aiCenter.engine.perHour")}</small>
              </span>
              <span className="mono ai-engine-version" title={status.risk_rules.changes}>
                {status.risk_rules.version}
              </span>
            </span>
          </li>
          <li className="ai-identity">
            <b>
              <Icon name="face" size={17} />
              {t("aiCenter.engine.identity")}
            </b>
            <span>{t("aiCenter.engine.identityText")}</span>
            <span className="mono">{t("aiCenter.engine.threshold", { value: formatNumber(face.match_threshold, i18n.language) })}</span>
            <span className="ai-identity-counts">
              {t("aiCenter.engine.identity24h", {
                match: status.identity_last_24h.match,
                mismatch: status.identity_last_24h.mismatch,
                manual: status.identity_last_24h.manual_review,
              })}
            </span>
          </li>
        </ul>
        <Connector className="c6" left={2} right={2} edges={[[0, 0], [0, 1], [1, 0]]} />
        <ul className="ai-nodes c7" aria-label={t("aiCenter.pipeline.outputs")}>
          <li className="ai-node output">
            <b>{t("aiCenter.outputs.feed")}</b>
            <span className="mono">{t("aiCenter.outputs.open", { count: status.open_incidents })}</span>
          </li>
          <li className="ai-node output">
            <b>{t("aiCenter.outputs.reports")}</b>
            <span className="mono">{t("aiCenter.outputs.reportsMeta")}</span>
          </li>
        </ul>
      </div>
      {unversioned > 0 && <p className="ai-note">{t("aiCenter.pipeline.unversioned", { count: unversioned })}</p>}
      <p className="ai-note">{t("aiCenter.pipeline.rulesNote", { date: status.risk_rules.date })}</p>
    </section>
  );
}
