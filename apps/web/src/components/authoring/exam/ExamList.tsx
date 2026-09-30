import { useTranslation } from "react-i18next";

import { formatDateTime } from "../../../lib/format";
import type { ExamSummary } from "../../../lib/types";
import { Icon } from "../../Icon";
import { StatusBadge } from "../../StatusBadge";

interface ExamListProps {
  exams: ExamSummary[];
  selectedId: string | null;
  onSelect: (examId: string) => void;
}

/** Exams in scope: window, status, questions and whether the viewer may manage them. */
export function ExamList({ exams, selectedId, onSelect }: ExamListProps) {
  const { t, i18n } = useTranslation();
  return (
    <div className="table-scroll">
      <table className="exam-table ap-table">
        <caption className="sr-only">{t("authoring.exams.list")}</caption>
        <thead>
          <tr>
            <th scope="col">{t("authoring.exams.titleField")}</th>
            <th scope="col">{t("authoring.exams.window")}</th>
            <th scope="col">{t("authoring.exams.questions")}</th>
            <th scope="col">{t("common.status")}</th>
            <th scope="col">
              <span className="sr-only">{t("common.actions")}</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {exams.map((exam) => {
            const selected = exam.id === selectedId;
            return (
              <tr key={exam.id} className={selected ? "selected" : undefined} aria-current={selected ? "true" : undefined}>
                <td>
                  <div className="ap-exam-cell">
                    <span className="ap-exam-icon" aria-hidden="true">
                      <Icon name="exams" size={20} />
                    </span>
                    <span>
                      <b>{exam.title}</b>
                      <small>
                        {t("common.minutes", { count: exam.duration_minutes })}
                        {exam.can_manage === false && <> · {t("authoring.exams.readOnly")}</>}
                      </small>
                    </span>
                  </div>
                </td>
                <td>
                  {formatDateTime(exam.starts_at, i18n.language)} — {formatDateTime(exam.ends_at, i18n.language)}
                </td>
                <td className="mono">{exam.question_count ?? t("common.empty")}</td>
                <td>
                  <StatusBadge kind="exam" value={exam.status} />
                </td>
                <td className="ap-cell-action">
                  <button
                    type="button"
                    className="secondary small"
                    aria-pressed={selected}
                    aria-label={t("authoring.exams.openNamed", { name: exam.title })}
                    onClick={() => onSelect(exam.id)}
                  >
                    {t("common.open")}
                    <Icon name="chevronRight" size={16} />
                  </button>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
