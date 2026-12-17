import { useTranslation } from "react-i18next";

import { formatDateTime, formatNumber } from "../../lib/format";
import type { GradingQueueItem } from "../../lib/types/exams";
import { StatusBadge } from "../StatusBadge";

interface GradingQueueProps {
  items: GradingQueueItem[];
  onOpen: (sessionId: string) => void;
}

/** Finished attempts waiting for manual grading (oldest first). */
export function GradingQueue({ items, onOpen }: GradingQueueProps) {
  const { t, i18n } = useTranslation();
  return (
    <div className="table-scroll">
      <table>
        <caption className="sr-only">{t("gradingPage.queue")}</caption>
        <thead>
          <tr>
            <th scope="col">{t("gradingPage.student")}</th>
            <th scope="col">{t("gradingPage.exam")}</th>
            <th scope="col">{t("gradingPage.submittedAt")}</th>
            <th scope="col">{t("gradingPage.pending")}</th>
            <th scope="col">{t("gradingPage.score")}</th>
            <th scope="col">{t("common.actions")}</th>
          </tr>
        </thead>
        <tbody>
          {items.map((item) => (
            <tr key={item.session_id}>
              <td>
                <b>{item.student_name}</b>
                <small>{t("gradingPage.attempt", { number: item.attempt_number })}</small>
              </td>
              <td>
                {item.exam_title}
                <small>
                  <StatusBadge kind="session" value={item.status} />
                </small>
              </td>
              <td>{formatDateTime(item.submitted_at, i18n.language)}</td>
              <td>
                {item.pending_count > 0 ? (
                  <span className="badge warning">▲ {t("gradingPage.pendingCount", { count: item.pending_count })}</span>
                ) : (
                  <span className="badge success">✓ {t("grading.GRADED")}</span>
                )}
              </td>
              <td>
                {item.score_earned === null || item.score_possible === null
                  ? t("common.empty")
                  : t("gradingPage.pointsOf", {
                      points: formatNumber(item.score_earned, i18n.language),
                      max: formatNumber(item.score_possible, i18n.language),
                    })}
              </td>
              <td>
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  onClick={() => onOpen(item.session_id)}
                  aria-label={t("gradingPage.openNamed", { name: item.student_name, exam: item.exam_title })}
                >
                  {item.pending_count > 0 ? t("gradingPage.grade") : t("gradingPage.review")}
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
