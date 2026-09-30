import { useId } from "react";
import { useTranslation } from "react-i18next";

import { formatNumber, formatPercent } from "../../lib/format";
import { useCan } from "../../lib/currentUser";
import { useNavigation } from "../../lib/navigation";
import { PERMISSIONS } from "../../lib/permissions";
import { Icon } from "../Icon";
import { DECISION_ORDER, deriveInsight } from "./metrics";
import type { AnalyticsOverview } from "./types";

const SIZE = 140;
const STROKE = 20;
const RADIUS = (SIZE - STROKE) / 2;
const CIRCUMFERENCE = 2 * Math.PI * RADIUS;
/** 2 px surface gap between segments (only when there is more than one). */
const GAP = 2;

/** How people decided on the period's AI flags (donut + legend with counts) and a data hint. */
export function DecisionsCard({ data }: { data: AnalyticsOverview }) {
  const { t, i18n } = useTranslation();
  const headingId = useId();
  const { navigate } = useNavigation();
  const canReview = useCan(PERMISSIONS.proctoringReview);
  const total = DECISION_ORDER.reduce((sum, key) => sum + data.decisions[key], 0);
  const present = DECISION_ORDER.filter((key) => data.decisions[key] > 0);
  let offset = 0;
  const segments = present.map((key) => {
    const length = (data.decisions[key] / total) * CIRCUMFERENCE;
    const segment = { key, dash: Math.max(0.5, length - (present.length > 1 ? GAP : 0)), offset };
    offset += length;
    return segment;
  });
  const insight = deriveInsight(data);

  return (
    <section className="content-card analytics-card analytics-decisions" aria-labelledby={headingId}>
      <div className="analytics-card-head">
        <h2 id={headingId}>{t("analytics.decisions.title")}</h2>
      </div>
      {total === 0 ? (
        <p className="empty">{t("analytics.decisions.none")}</p>
      ) : (
        <div className="analytics-donut-row">
          <div className="analytics-donut">
            <svg width={SIZE} height={SIZE} viewBox={`0 0 ${SIZE} ${SIZE}`} aria-hidden="true" focusable="false">
              <circle className="donut-track" cx={SIZE / 2} cy={SIZE / 2} r={RADIUS} />
              {segments.map((segment) => (
                <circle
                  key={segment.key}
                  className={`donut-segment decision-${segment.key}`}
                  cx={SIZE / 2}
                  cy={SIZE / 2}
                  r={RADIUS}
                  strokeDasharray={`${segment.dash} ${CIRCUMFERENCE - segment.dash}`}
                  strokeDashoffset={-segment.offset}
                  transform={`rotate(-90 ${SIZE / 2} ${SIZE / 2})`}
                />
              ))}
            </svg>
            <div className="analytics-donut-center">
              <b>{formatNumber(total, i18n.language)}</b>
              <span>{t("analytics.decisions.flags", { count: total })}</span>
            </div>
          </div>
          <ul className="analytics-decision-legend">
            {DECISION_ORDER.map((key) => (
              <li key={key}>
                <span className={`legend-swatch decision-${key}`} aria-hidden="true" />
                <span className="grow">{t(`analytics.decisions.${key}`)}</span>
                <span className="muted">{formatNumber(data.decisions[key], i18n.language)}</span>
                <b>{formatPercent(data.decisions[key] / total, i18n.language)}</b>
              </li>
            ))}
          </ul>
        </div>
      )}
      {insight && (
        <div className="analytics-insight">
          <Icon name="sparkle" size={18} />
          <div>
            {insight.kind === "rejected" ? (
              <p>
                {t("analytics.insight.rejected", {
                  type: t(`proctoring.eventType.${insight.eventType}`, { defaultValue: insight.eventType }),
                  rejected: insight.rejected,
                  decided: insight.decided,
                  share: formatPercent(insight.rejected / insight.decided, i18n.language),
                })}
              </p>
            ) : (
              <p>{t("analytics.insight.pending", { count: insight.count })}</p>
            )}
            {insight.kind === "pending" && canReview && (
              <button type="button" className="text-button small" onClick={() => navigate("review")}>
                {t("analytics.insight.openReview")}
              </button>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
