import { useTranslation } from "react-i18next";

import { describeValue } from "../../lib/exams/answerDisplay";
import { formatBytes } from "../../lib/format";
import type { GradingItem } from "../../lib/types/exams";

/** Что нужно для показа ответа: подходит и проверяющему (GradingItem), и студенту (разбор). */
export type AnswerViewItem = Pick<GradingItem, "answered" | "file" | "question_type" | "value" | "options" | "content_json">;

/** The student's answer as text; IMAGE_FILE answers show an image preview or a PDF link. */
export function AnswerView({ item }: { item: AnswerViewItem }) {
  const { t, i18n } = useTranslation();
  if (!item.answered) return <p className="muted">{t("gradingPage.noAnswer")}</p>;
  const file = item.file;
  if (item.question_type === "IMAGE_FILE" && file) {
    return (
      <div className="answer-file">
        {file.url && file.media_type.startsWith("image/") && (
          <a href={file.url} target="_blank" rel="noopener noreferrer">
            <img src={file.url} alt={t("gradingPage.fileAlt", { name: file.filename })} />
          </a>
        )}
        <p>
          <b>{file.filename}</b> · {formatBytes(file.size_bytes, i18n.language)}
        </p>
        {file.url && (
          <p className="button-row">
            <a className="secondary small" href={file.url} target="_blank" rel="noopener noreferrer">
              {t("gradingPage.openFile")}
            </a>
            <a className="secondary small" href={`${file.url}?download=1`}>
              {t("common.download")}
            </a>
          </p>
        )}
        <small className="muted">{t("gradingPage.fileSha", { sha: file.sha256.slice(0, 16) })}</small>
      </div>
    );
  }
  const lines = describeValue(item, item.value, t);
  if (!lines.length) return <p className="muted">{t("gradingPage.noAnswer")}</p>;
  if (lines.length === 1) return <p className="answer-text preserve-lines">{lines[0]}</p>;
  return (
    <ul className="answer-lines">
      {lines.map((line, index) => (
        <li key={`${index}-${line}`}>{line}</li>
      ))}
    </ul>
  );
}
