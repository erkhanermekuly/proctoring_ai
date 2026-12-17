import { useTranslation } from "react-i18next";

import { formatNumber } from "../../lib/format";
import type { AuthoringQuestion } from "../../lib/types/exams";

interface QuestionTableProps {
  questions: AuthoringQuestion[];
  selectedId: string | null;
  busyId: string | null;
  onEdit: (question: AuthoringQuestion) => void;
  onDuplicate: (question: AuthoringQuestion) => void;
  onDelete: (question: AuthoringQuestion) => void;
  onRestore: (question: AuthoringQuestion) => void;
}

const PREVIEW_LENGTH = 140;

function preview(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > PREVIEW_LENGTH ? `${flat.slice(0, PREVIEW_LENGTH)}…` : flat;
}

/** Questions of a bank with status (used in exams / deleted) and actions. */
export function QuestionTable({ questions, selectedId, busyId, onEdit, onDuplicate, onDelete, onRestore }: QuestionTableProps) {
  const { t, i18n } = useTranslation();
  return (
    <div className="table-scroll">
      <table className="question-table">
        <caption className="sr-only">{t("authoring.questions.caption")}</caption>
        <thead>
          <tr>
            <th scope="col">{t("authoring.questions.prompt")}</th>
            <th scope="col">{t("authoring.questions.type")}</th>
            <th scope="col">{t("authoring.questions.points")}</th>
            <th scope="col">{t("authoring.questions.state")}</th>
            <th scope="col">{t("common.actions")}</th>
          </tr>
        </thead>
        <tbody>
          {questions.map((question) => {
            const title = preview(question.prompt);
            const selected = question.id === selectedId;
            return (
              <tr key={question.id} className={selected ? "selected" : undefined} aria-current={selected ? "true" : undefined}>
                <td>
                  <b className="prompt-preview">{title}</b>
                  {(question.tags_json ?? []).length > 0 && <small>{(question.tags_json ?? []).join(", ")}</small>}
                  {question.attachments.length > 0 && (
                    <small>{t("authoring.questions.attachments", { count: question.attachments.length })}</small>
                  )}
                </td>
                <td>{t(`questions.types.${question.question_type}`, { defaultValue: question.question_type })}</td>
                <td>{formatNumber(question.points, i18n.language)}</td>
                <td>
                  <span className="tags">
                    {!question.is_active && <span className="badge muted">◌ {t("authoring.questions.deleted")}</span>}
                    {question.in_use && <span className="badge info">◔ {t("authoring.questions.inUse")}</span>}
                    {question.is_active && !question.in_use && (
                      <span className="badge neutral">○ {t("authoring.questions.editable")}</span>
                    )}
                  </span>
                </td>
                <td>
                  <span className="button-row">
                    <button type="button" className="secondary small" onClick={() => onEdit(question)} aria-label={t("authoring.questions.openNamed", { name: title })}>
                      {question.in_use || !question.is_active ? t("authoring.questions.view") : t("authoring.questions.edit")}
                    </button>
                    <button
                      type="button"
                      className="secondary small"
                      onClick={() => onDuplicate(question)}
                      disabled={busyId === question.id}
                      aria-label={t("authoring.questions.duplicateNamed", { name: title })}
                    >
                      {t("authoring.questions.duplicate")}
                    </button>
                    {question.is_active ? (
                      <button
                        type="button"
                        className="secondary small"
                        onClick={() => onDelete(question)}
                        disabled={busyId === question.id}
                        aria-label={t("authoring.questions.deleteNamed", { name: title })}
                      >
                        {t("authoring.questions.delete")}
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="secondary small"
                        onClick={() => onRestore(question)}
                        disabled={busyId === question.id}
                        aria-label={t("authoring.questions.restoreNamed", { name: title })}
                      >
                        {t("authoring.questions.restore")}
                      </button>
                    )}
                  </span>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
