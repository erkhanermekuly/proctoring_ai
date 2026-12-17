import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";

import { useAsyncData } from "../../hooks/useAsyncData";
import { describeError } from "../../lib/errors";
import { generationErrorCode } from "../../lib/exams/aiGeneration";
import { request, requestSignal, sendJson } from "../../lib/exams/http";
import { Alert } from "../Alert";
import { usePolling } from "../monitoring/usePolling";
import { useMounted } from "./useMounted";

interface GenerationJob {
  id: string;
  topic: string;
  language: string;
  requested: number;
  created_count: number;
  status: "PENDING" | "RUNNING" | "DONE" | "FAILED" | string;
  error: string | null;
}

interface GenerationState {
  enabled: boolean;
  max_per_job: number;
  jobs: GenerationJob[];
}

const LANGUAGES = ["ru", "kk", "en"] as const;
const POLL_MS = 4000;
const DEFAULT_COUNT = 40;

interface AiGenerationPanelProps {
  bankId: string;
  /** Название банка (предмета) — тема по умолчанию. */
  bankName: string;
  /** Появились новые вопросы: перечитать список банка. */
  onProgress: () => void;
}

/**
 * ИИ-генерация вопросов банка: тема → N вопросов с одним правильным ответом из четырёх.
 * Задание выполняется в фоне (сервер, локальная модель); вопросы появляются в банке по мере
 * готовности и сразу попадают в экзамены этого предмета. Их стоит просмотреть перед экзаменом.
 */
export function AiGenerationPanel({ bankId, bankName, onProgress }: AiGenerationPanelProps) {
  const { t, i18n } = useTranslation();
  const mounted = useMounted();
  const ids = { topic: useId(), count: useId(), language: useId() };
  const state = useAsyncData((signal) => request<GenerationState>(`/question-banks/${bankId}/generation`, { signal: requestSignal(signal) }), [bankId]);
  const [topic, setTopic] = useState(bankName);
  const [count, setCount] = useState(DEFAULT_COUNT);
  const [language, setLanguage] = useState<string>(() => (LANGUAGES as readonly string[]).includes(i18n.language) ? i18n.language : "ru");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const lastCount = useRef<number | null>(null);

  const job = state.data?.jobs[0] ?? null;
  const active = job !== null && (job.status === "PENDING" || job.status === "RUNNING");
  usePolling(state.reload, POLL_MS, active);

  // Новые вопросы в банке — список вопросов перечитывается (и в конце задания тоже).
  useEffect(() => {
    if (!job) return;
    if (lastCount.current !== null && job.created_count !== lastCount.current) onProgress();
    lastCount.current = job.created_count;
  }, [job, onProgress]);

  const start = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await sendJson(`/question-banks/${bankId}/generation`, "POST", { topic: topic.trim(), count, language });
      if (mounted.current) state.reload();
    } catch (cause) {
      if (mounted.current) setError(cause);
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  if (state.loading && !state.data) return <p className="muted">{t("common.loading")}</p>;
  if (state.error !== null) return <Alert tone="error">{describeError(state.error, t)}</Alert>;
  if (!state.data?.enabled) return <Alert tone="info">{t("authoring.ai.disabled")}</Alert>;

  const max = state.data.max_per_job;
  const percent = job && job.requested > 0 ? Math.round((job.created_count / job.requested) * 100) : 0;
  return (
    <div className="ai-generation">
      <p className="muted">{t("authoring.ai.intro")}</p>
      <form className="ai-generation-form" onSubmit={(event) => void start(event)}>
        <div className="field ai-topic">
          <label htmlFor={ids.topic}>{t("authoring.ai.topic")}</label>
          <input id={ids.topic} value={topic} minLength={3} maxLength={500} required placeholder={t("authoring.ai.topicPlaceholder")} onChange={(event) => setTopic(event.target.value)} />
        </div>
        <div className="field">
          <label htmlFor={ids.count}>{t("authoring.ai.count")}</label>
          <input id={ids.count} type="number" min={1} max={max} value={count} required onChange={(event) => setCount(Math.max(1, Math.min(max, Number(event.target.value) || 1)))} />
        </div>
        <div className="field">
          <label htmlFor={ids.language}>{t("authoring.ai.language")}</label>
          <select id={ids.language} value={language} onChange={(event) => setLanguage(event.target.value)}>
            {LANGUAGES.map((code) => (
              <option key={code} value={code}>
                {t(`languages.${code}`)}
              </option>
            ))}
          </select>
        </div>
        <button type="submit" className="btn btn-primary" disabled={busy || active || topic.trim().length < 3} aria-busy={active || busy || undefined}>
          {active || busy ? (
            <>
              <span className="ai-spinner" aria-hidden="true" />
              {t("authoring.ai.status.RUNNING")}
            </>
          ) : (
            t("authoring.ai.generate")
          )}
        </button>
      </form>
      {error !== null && <Alert tone="error">{describeError(error, t)}</Alert>}
      {job && (
        <div className="ai-job" role="status" aria-live="polite">
          <div className="ai-job-line">
            {active && <span className="ai-spinner" aria-hidden="true" />}
            <b>{t(`authoring.ai.status.${job.status}`, { defaultValue: job.status })}</b>
            <span className="muted">
              {t("authoring.ai.progress", { created: job.created_count, requested: job.requested })} · «{job.topic}»
            </span>
          </div>
          {active && (
            <>
              <div className="progress progress--live" aria-hidden="true">
                <span style={{ width: `${Math.max(percent, 4)}%` }} />
              </div>
              <small className="muted">{t("authoring.ai.wait")}</small>
            </>
          )}
          {job.status === "DONE" && <small className="muted">{t("authoring.ai.review")}</small>}
          {job.status === "FAILED" && (
            <small className="form-error">
              {t(generationErrorCode(job.error) ? `authoring.ai.errors.${generationErrorCode(job.error)}` : "authoring.ai.failed")}
            </small>
          )}
        </div>
      )}
    </div>
  );
}
