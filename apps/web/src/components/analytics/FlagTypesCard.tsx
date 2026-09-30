import { useId } from "react";
import { useTranslation } from "react-i18next";

import { formatNumber } from "../../lib/format";
import type { FlagTypeRow } from "./types";

/** Automatic flags (AI and browser detectors) of the period by primary event type. */
export function FlagTypesCard({ rows }: { rows: FlagTypeRow[] }) {
  const { t, i18n } = useTranslation();
  const headingId = useId();
  const total = rows.reduce((sum, row) => sum + row.count, 0);
  const max = Math.max(1, ...rows.map((row) => row.count));
  return (
    <section className="content-card analytics-card" aria-labelledby={headingId}>
      <div className="analytics-card-head">
        <h2 id={headingId}>{t("analytics.types.title")}</h2>
        <span className="muted">{t("analytics.types.total", { value: formatNumber(total, i18n.language) })}</span>
      </div>
      {rows.length === 0 ? (
        <p className="empty">{t("analytics.types.none")}</p>
      ) : (
        <ul className="analytics-bars">
          {rows.map((row) => {
            const name = t(`proctoring.eventType.${row.event_type}`, { defaultValue: row.event_type });
            return (
              <li key={row.event_type}>
                <div className="analytics-bar-label">
                  <span>{name}</span>
                  <b>{formatNumber(row.count, i18n.language)}</b>
                </div>
                <div className="analytics-bar-track" aria-hidden="true">
                  <span style={{ width: `${Math.max(2, (row.count / max) * 100)}%` }} />
                </div>
                {(row.confirmed > 0 || row.rejected > 0) && (
                  <small className="muted">
                    {t("analytics.types.split", {
                      confirmed: formatNumber(row.confirmed, i18n.language),
                      rejected: formatNumber(row.rejected, i18n.language),
                    })}
                  </small>
                )}
              </li>
            );
          })}
        </ul>
      )}
      <p className="analytics-footnote">{t("analytics.types.note")}</p>
    </section>
  );
}
