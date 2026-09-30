import "../styles/authoring.css";
import "../styles/grading.css";

import { useId, useState } from "react";
import { useTranslation } from "react-i18next";

import { Alert } from "../components/Alert";
import { EmptyState } from "../components/EmptyState";
import { PageHeader } from "../components/PageHeader";
import { GradingQueue } from "../components/grading/GradingQueue";
import { SessionGrading } from "../components/grading/SessionGrading";
import { useAsyncData } from "../hooks/useAsyncData";
import { request } from "../lib/exams/http";
import { describeError } from "../lib/errors";
import type { ExamSummary } from "../lib/types";
import type { GradingQueueItem } from "../lib/types/exams";

/** Manual grading (ТЗ §8, §11): queue by exam and the per-attempt grading screen. */
export function GradingPage() {
  const { t } = useTranslation();
  const examId = useId();
  const [exam, setExam] = useState("");
  const [includeGraded, setIncludeGraded] = useState(false);
  const [sessionId, setSessionId] = useState<string | null>(null);
  const exams = useAsyncData((signal) => request<ExamSummary[]>("/exams", { signal }), []);
  const queue = useAsyncData(
    (signal) => {
      const params = new URLSearchParams();
      if (exam) params.set("exam_id", exam);
      if (includeGraded) params.set("include_graded", "true");
      return request<GradingQueueItem[]>(`/grading/queue?${params.toString()}`, { signal });
    },
    [exam, includeGraded],
  );
  const manageable = (exams.data ?? []).filter((item) => item.can_manage !== false);

  return (
    <>
      <PageHeader eyebrow={t("gradingPage.eyebrow")} title={t("gradingPage.title")} intro={t("gradingPage.intro")} />
      {sessionId ? (
        <SessionGrading sessionId={sessionId} onBack={() => setSessionId(null)} onChanged={queue.reload} />
      ) : (
        <section className="content-card table-card">
          <div className="filters">
            <div className="field">
              <label htmlFor={examId}>{t("gradingPage.exam")}</label>
              <select id={examId} value={exam} onChange={(event) => setExam(event.target.value)}>
                <option value="">{t("gradingPage.allExams")}</option>
                {manageable.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.title}
                  </option>
                ))}
              </select>
            </div>
            <label className="choice compact">
              <input type="checkbox" checked={includeGraded} onChange={(event) => setIncludeGraded(event.target.checked)} />
              <span>{t("gradingPage.includeGraded")}</span>
            </label>
            <button type="button" className="secondary small" onClick={queue.reload} disabled={queue.loading}>
              {t("common.refresh")}
            </button>
          </div>
          {queue.error !== null && <Alert tone="error">{describeError(queue.error, t)}</Alert>}
          {queue.loading && (
            <p className="muted" role="status">
              {t("common.loading")}
            </p>
          )}
          {queue.data && queue.data.length === 0 && <EmptyState compact text={t("gradingPage.empty")} />}
          {queue.data && queue.data.length > 0 && <GradingQueue items={queue.data} onOpen={setSessionId} />}
        </section>
      )}
    </>
  );
}
