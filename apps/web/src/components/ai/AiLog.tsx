import { useId } from "react";
import { useTranslation } from "react-i18next";

import { intlLocale } from "../../i18n";
import { formatNumber } from "../../lib/format";
import { logModule } from "./registry";
import type { AiLogEntry } from "./types";

/** Latest client AI / browser events and identity decisions of the organization. */
export function AiLog({ entries }: { entries: AiLogEntry[] }) {
  const { t, i18n } = useTranslation();
  const headingId = useId();
  const time = new Intl.DateTimeFormat(intlLocale(i18n.language), { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  const date = new Intl.DateTimeFormat(intlLocale(i18n.language), { day: "numeric", month: "short" });
  const today = new Date().toDateString();

  const message = (entry: AiLogEntry) => {
    if (entry.kind === "identity") {
      const decision = t(`aiCenter.log.decision.${entry.decision ?? "UNKNOWN"}`);
      return entry.confidence === null ? decision : t("aiCenter.log.similarity", { decision, value: formatNumber(entry.confidence, i18n.language) });
    }
    const name = t(`proctoring.eventType.${entry.event_type}`, { defaultValue: entry.event_type ?? "" });
    return entry.confidence === null ? name : t("aiCenter.log.confidence", { name, value: formatNumber(entry.confidence, i18n.language) });
  };

  return (
    <section className="content-card ai-card ai-log" aria-labelledby={headingId}>
      <div className="ai-card-head">
        <h2 id={headingId}>{t("aiCenter.log.title")}</h2>
        <span className="mono ai-muted-mono">{t("aiCenter.log.latest", { count: entries.length })}</span>
      </div>
      {entries.length === 0 ? (
        <p className="empty">{t("aiCenter.log.none")}</p>
      ) : (
        <ol className="ai-log-list" tabIndex={0} aria-label={t("aiCenter.log.scroll")}>
          {entries.map((entry, index) => {
            const at = new Date(entry.at);
            const module = logModule(entry);
            const tone = entry.kind === "identity" && entry.decision === "MISMATCH" ? "risk" : module.toLowerCase();
            return (
              <li key={`${entry.at}-${entry.session_id}-${index}`}>
                <time dateTime={entry.at}>{at.toDateString() === today ? time.format(at) : `${date.format(at)} ${time.format(at)}`}</time>
                <span className={`ai-module tone-${tone}`}>{module}</span>
                <span className="ai-log-text">
                  {message(entry)}
                  {entry.student_name && <span className="ai-log-who"> · {entry.student_name}</span>}
                </span>
              </li>
            );
          })}
        </ol>
      )}
    </section>
  );
}
