import { useId } from "react";
import { useTranslation } from "react-i18next";

import { formatNumber } from "../../lib/format";
import { Icon } from "../Icon";
import type { AiStatus } from "./types";

/**
 * Where AI runs: in the student's browser (MediaPipe WASM with a GPU delegate when WebGL2 is
 * available; engines as reported by the heartbeats of active attempts) and on the server
 * (CPU face comparison, OpenCV). No hardware metrics are invented.
 */
export function AiRuntimeCard({ status }: { status: AiStatus }) {
  const { t, i18n } = useTranslation();
  const headingId = useId();
  const engines = Object.entries(status.sensors.ai_engines);
  const reported = engines.reduce((sum, [, count]) => sum + count, 0);
  const face = status.face_engine;
  const number = (value: number) => formatNumber(value, i18n.language);
  return (
    <section className="content-card ai-card ai-runtime" aria-labelledby={headingId}>
      <div className="ai-card-head">
        <h2 id={headingId}>{t("aiCenter.runtime.title")}</h2>
      </div>
      <div className="ai-runtime-block">
        <h3>
          <Icon name="browser" size={17} />
          {t("aiCenter.runtime.browser")}
        </h3>
        <p>{t("aiCenter.runtime.browserText")}</p>
        {engines.length === 0 ? (
          <p className="muted">{t("aiCenter.runtime.noEngines")}</p>
        ) : (
          <ul className="ai-engine-bars" aria-label={t("aiCenter.runtime.enginesLabel")}>
            {engines.map(([engine, count]) => (
              <li key={engine}>
                <span className="mono">{t(`aiCenter.runtime.engine.${engine}`, { defaultValue: engine })}</span>
                <span className="progress" aria-hidden="true">
                  <span style={{ width: `${(count / reported) * 100}%` }} />
                </span>
                <b>{t("aiCenter.runtime.attempts", { count })}</b>
              </li>
            ))}
          </ul>
        )}
      </div>
      <div className="ai-runtime-block">
        <h3>
          <Icon name="cpu" size={17} />
          {t("aiCenter.runtime.server")}
          <span className={`badge ${face.available ? "success" : "danger"}`}>
            <span className="dot" />
            {face.available ? t("aiCenter.pipeline.loaded") : t("aiCenter.pipeline.notLoaded")}
          </span>
        </h3>
        <p>{t("aiCenter.runtime.serverText")}</p>
        <dl className="ai-facts">
          <dt className="full">{t("aiCenter.runtime.model")}</dt>
          <dd className="mono full">{face.model_version ?? t("aiCenter.pipeline.notLoaded")}</dd>
          <dt>{t("aiCenter.runtime.matchThreshold")}</dt>
          <dd className="mono">{number(face.match_threshold)}</dd>
          <dt>{t("aiCenter.runtime.detectionThreshold")}</dt>
          <dd className="mono">{number(face.detection_threshold)}</dd>
          <dt>{t("aiCenter.runtime.concurrency")}</dt>
          <dd className="mono">{number(face.concurrency)}</dd>
          <dt>{t("aiCenter.runtime.minFace")}</dt>
          <dd className="mono">{t("aiCenter.runtime.pixels", { value: number(face.min_face_px) })}</dd>
        </dl>
      </div>
    </section>
  );
}
