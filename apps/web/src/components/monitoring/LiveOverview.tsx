import { useEffect } from "react";
import { useTranslation } from "react-i18next";

import { api } from "../../api";
import { useAsyncData } from "../../hooks/useAsyncData";
import { describeError } from "../../lib/errors";
import { requestSignal } from "../../proctoring/net";
import { Alert } from "../Alert";
import { usePolling } from "./usePolling";

const LIVE_REFRESH_MS = 15_000;

interface LiveExam {
  exam_id: string;
  title: string;
  starts_at: string;
  ends_at: string;
  active_sessions: number;
  offline_sessions: number;
  waiting_sessions: number;
  open_incidents: number;
  escalated_incidents: number;
  max_risk: number | null;
}

interface ProctorLive {
  server_time: string;
  exams: LiveExam[];
  truncated: boolean;
}

interface LiveOverviewProps {
  selectedExamId: string;
  onOpenExam: (examId: string) => void;
  /** Экзамен ещё не выбран: открыть первый идущий, когда список загрузится. */
  autoOpen?: boolean;
}

/**
 * «Идут сейчас» (GET /proctor/live): компактный переключатель экзаменов с незавершёнными
 * попытками — сколько онлайн, без связи и инцидентов ждут решения. Риск — сигнал для проверки,
 * а не решение; действия выполняются в мониторинге выбранного экзамена.
 */
export function LiveOverview({ selectedExamId, onOpenExam, autoOpen = false }: LiveOverviewProps) {
  const { t } = useTranslation();
  const live = useAsyncData((signal) => api<ProctorLive>("/proctor/live?limit=1", { signal: requestSignal(undefined, signal) }), []);
  usePolling(live.reload, LIVE_REFRESH_MS);
  const exams = live.data?.exams ?? [];
  const first = exams[0]?.exam_id;

  useEffect(() => {
    if (autoOpen && !selectedExamId && first) onOpenExam(first);
  }, [autoOpen, selectedExamId, first, onOpenExam]);

  return (
    <section className="live-overview" aria-labelledby="live-overview-title">
      <h2 id="live-overview-title">
        <span className="pulse-dot red" aria-hidden="true" />
        {t("live.switcher.title")}
      </h2>
      {live.error !== null && <Alert tone="error">{describeError(live.error, t)}</Alert>}
      {live.loading && !live.data && <span className="skeleton live-overview-skeleton" aria-hidden="true" />}
      {live.data && exams.length === 0 && <p className="muted small-text">{t("live.switcher.empty")}</p>}
      {exams.length > 0 && (
        <ul className="live-overview-list">
          {exams.map((exam) => {
            const selected = exam.exam_id === selectedExamId;
            return (
              <li key={exam.exam_id}>
                <button
                  type="button"
                  className={`live-exam-chip${selected ? " selected" : ""}`}
                  aria-current={selected ? "true" : undefined}
                  onClick={() => onOpenExam(exam.exam_id)}
                >
                  <b>{exam.title}</b>
                  <span>{t("live.switcher.online", { count: exam.active_sessions })}</span>
                  {exam.offline_sessions > 0 && <span className="live-offline">{t("live.switcher.offline", { count: exam.offline_sessions })}</span>}
                  {exam.open_incidents > 0 && <span>{t("live.switcher.incidents", { count: exam.open_incidents })}</span>}
                  {selected && <span className="sr-only">{t("live.switcher.current")}</span>}
                </button>
              </li>
            );
          })}
        </ul>
      )}
      {live.data?.truncated && <p className="muted small-text">{t("live.switcher.truncated")}</p>}
    </section>
  );
}
