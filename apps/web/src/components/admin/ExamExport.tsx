import { useId, useState } from "react";
import { useTranslation } from "react-i18next";

import { requestRaw, saveBlob } from "../../lib/exams/http";
import { describeError } from "../../lib/errors";
import type { ExamSummary } from "../../lib/types";
import { Alert } from "../Alert";
import { useMounted } from "../authoring/useMounted";

interface ExamExportProps {
  exams: ExamSummary[];
  /** Exam chosen elsewhere on the page (the card keeps its own selector). */
  examId?: string;
  onExamChange?: (examId: string) => void;
}

/** CSV of all attempts of an exam (names, e-mails, scores, risk, incidents). */
export function ExamExport({ exams, examId, onExamChange }: ExamExportProps) {
  const { t } = useTranslation();
  const selectId = useId();
  const mounted = useMounted();
  const [ownId, setOwnId] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const value = examId ?? ownId;

  const download = async () => {
    setBusy(true);
    setError(null);
    try {
      const response = await requestRaw(`/reports/exams/${value}/export.csv`, { headers: { Accept: "text/csv" } });
      const blob = await response.blob();
      if (mounted.current) saveBlob(blob, `exam-${value}.csv`);
    } catch (cause) {
      if (mounted.current) setError(cause);
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  return (
    <section className="content-card">
      <h3>{t("reports.exportTitle")}</h3>
      <p className="muted">{t("reports.exportHint")}</p>
      <div className="field inline">
        <label htmlFor={selectId}>{t("reports.exam")}</label>
        <select
          id={selectId}
          value={value}
          onChange={(event) => {
            setOwnId(event.target.value);
            onExamChange?.(event.target.value);
          }}
        >
          <option value="">{t("reports.chooseExam")}</option>
          {exams.map((exam) => (
            <option key={exam.id} value={exam.id}>
              {exam.title} · {t(`examStatus.${exam.status}`, { defaultValue: exam.status })}
            </option>
          ))}
        </select>
      </div>
      {error !== null && <Alert tone="error">{describeError(error, t)}</Alert>}
      <button type="button" className="btn btn-primary" onClick={() => void download()} disabled={!value || busy}>
        {busy ? t("reports.exporting") : t("reports.export")}
      </button>
    </section>
  );
}
