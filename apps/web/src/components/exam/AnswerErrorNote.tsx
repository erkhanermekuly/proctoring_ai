import { useTranslation } from "react-i18next";

import type { AnswerError } from "../../hooks/useAutosave";
import { formatBytes } from "../../lib/format";

interface AnswerErrorNoteProps {
  error: AnswerError;
  /** Answer size limit of the attempt (`exam.limits.answer_value_max_bytes`). */
  maxBytes: number;
}

/** Why the server did not accept an answer and what the student can do (neutral wording). */
export function AnswerErrorNote({ error, maxBytes }: AnswerErrorNoteProps) {
  const { t, i18n } = useTranslation();
  const known = t(`delivery.answerErrors.${error.code}`, {
    defaultValue: "",
    max: formatBytes(maxBytes, i18n.language),
  });
  return (
    <p role="alert" className="form-error answer-error">
      {known || t("delivery.answerErrors.default", { code: error.code })}
    </p>
  );
}
