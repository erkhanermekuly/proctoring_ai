import { useId } from "react";
import { useTranslation } from "react-i18next";

import type { ExamSummary } from "../../lib/types";

interface ExamPickerProps {
  exams: ExamSummary[];
  value: string;
  onChange: (examId: string) => void;
  disabled?: boolean;
  /** Компактный вариант для заголовка монитора: подпись остаётся доступной, но скрыта визуально. */
  compact?: boolean;
}

export function ExamPicker({ exams, value, onChange, disabled, compact = false }: ExamPickerProps) {
  const { t } = useTranslation();
  const id = useId();
  return (
    <div className={compact ? "exam-picker compact" : "field inline"}>
      <label htmlFor={id} className={compact ? "sr-only" : undefined}>
        {t("monitoring.examPicker")}
      </label>
      <select id={id} value={value} onChange={(event) => onChange(event.target.value)} disabled={disabled}>
        <option value="">{t("monitoring.examPlaceholder")}</option>
        {exams.map((exam) => (
          <option key={exam.id} value={exam.id}>
            {exam.title} · {t(`examStatus.${exam.status}`, { defaultValue: exam.status })}
          </option>
        ))}
      </select>
    </div>
  );
}
