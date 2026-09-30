import { useTranslation } from "react-i18next";

import { formatDateTime, formatNumber } from "../../lib/format";
import type { Evidence } from "../../lib/types";
import { EmptyState } from "../EmptyState";
import { EvidencePlayer } from "./EvidencePlayer";
import { requestEvidenceUrl } from "./monitoringApi";

interface EvidenceListProps {
  sessionId: string;
  items: Evidence[];
}

export function EvidenceList({ sessionId, items }: EvidenceListProps) {
  const { t, i18n } = useTranslation();
  return (
    <section className="content-card">
      <div className="card-heading">
        <div>
          <h3>{t("evidence.title")}</h3>
          <p>{t("evidence.hint")}</p>
        </div>
        <span className="count">{items.length}</span>
      </div>
      {items.length === 0 ? (
        <EmptyState compact text={t("evidence.none")} />
      ) : (
        <ul className="evidence-list">
          {items.map((item) => {
            const label = t("monitoring.evidence.clipLabel", { time: formatDateTime(item.started_at, i18n.language) });
            return (
              <li key={item.id} className="evidence-row">
                <span className="media-thumb" aria-hidden="true">
                  ▶
                </span>
                <div className="grow">
                  <b>
                    {label} · {t("evidence.duration", { seconds: formatNumber(item.duration_ms / 1000, i18n.language) })}
                  </b>
                  <p>
                    {t("monitoring.evidence.codec", { codec: item.codec })} ·{" "}
                    {t("evidence.size", { mb: formatNumber(item.size_bytes / 1048576, i18n.language) })} ·{" "}
                    {t(`monitoring.evidence.status.${item.status}`, { defaultValue: item.status })}
                  </p>
                  {item.status === "AVAILABLE" ? (
                    <EvidencePlayer kind="video" label={label} request={() => requestEvidenceUrl(sessionId, item.id)} />
                  ) : (
                    <p className="muted">{t("monitoring.evidence.notUploaded")}</p>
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
