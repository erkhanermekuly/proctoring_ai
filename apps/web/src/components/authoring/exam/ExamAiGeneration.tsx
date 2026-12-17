import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { useTranslation } from "react-i18next";

import { useAsyncData } from "../../../hooks/useAsyncData";
import { useCurrentUser } from "../../../lib/currentUser";
import { describeError } from "../../../lib/errors";
import {
  EXAM_GENERATION_COUNT,
  GENERATION_LANGUAGES,
  generationErrorCode,
  needsAdministrator,
  isGenerationActive,
  questionsToAdd,
  remainingCount,
  type GenerationJob,
  type GenerationState,
} from "../../../lib/exams/aiGeneration";
import type { SelectedQuestion } from "../../../lib/exams/examForm";
import { request, requestSignal, sendJson } from "../../../lib/exams/http";
import { ensurePersonalBank, findPersonalBank } from "../../../lib/exams/personalBank";
import type { QuestionBank } from "../../../lib/types/exams";
import { Alert } from "../../Alert";
import { Icon } from "../../Icon";
import { usePolling } from "../../monitoring/usePolling";
import { useMounted } from "../useMounted";

const POLL_MS = 4000;

interface ExamAiGenerationProps {
  /** Topic by default — the exam title (or the subject bank's name). */
  topic: string;
  /** Exam by subject: generate into this bank (the exam follows it); omitted — the author's personal bank. */
  bankId?: string;
  /** Manual exam: the questions already in it and how to add the generated ones. */
  selected?: SelectedQuestion[];
  onAdd?: (questions: SelectedQuestion[]) => void;
  /** Exam by subject: the bank got new questions (refresh the counters). */
  onBankChanged?: () => void;
  /** Narrow column (the subject card): stack the fields. */
  stacked?: boolean;
}

/**
 * «ИИ-генерация вопросов» inside the exam: a topic → N single-answer questions with four
 * options from the organisation's local language model (app.question_generation). The job
 * runs on the server; the questions are added to the exam as they appear (manual exam) or
 * reach it through the subject bank. The author checks the answers before publication.
 */
export function ExamAiGeneration({ topic, bankId, selected = [], onAdd, onBankChanged, stacked = false }: ExamAiGenerationProps) {
  const { t, i18n } = useTranslation();
  const user = useCurrentUser();
  const mounted = useMounted();
  const ids = { title: useId(), topic: useId(), count: useId(), language: useId() };
  const bankName = t("authoring.inline.bankName");
  const bankDescription = t("authoring.inline.bankDescription");
  // The personal bank is only looked up until the first generation creates it.
  const [bank, setBank] = useState<string | null>(bankId ?? null);
  useEffect(() => {
    if (bankId) {
      setBank(bankId);
      return;
    }
    const controller = new AbortController();
    request<QuestionBank[]>("/question-banks", { signal: controller.signal })
      .then((banks) => {
        if (mounted.current) setBank(findPersonalBank(banks, bankName, user?.id)?.id ?? null);
      })
      .catch(() => undefined);
    return () => controller.abort();
  }, [bankId, bankName, user?.id, mounted]);

  const state = useAsyncData(
    (signal) => request<GenerationState>(`/question-banks/${bank ?? ""}/generation`, { signal: requestSignal(signal) }),
    [bank],
    bank !== null,
  );
  const [jobId, setJobId] = useState<string | null>(null);
  const [text, setText] = useState(topic);
  const [touched, setTouched] = useState(false);
  useEffect(() => {
    if (!touched) setText(topic);
  }, [topic, touched]);
  const [count, setCount] = useState(EXAM_GENERATION_COUNT);
  const [language, setLanguage] = useState<string>(() => ((GENERATION_LANGUAGES as readonly string[]).includes(i18n.language) ? i18n.language : "ru"));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const added = useRef(new Set<string>());
  const lastCount = useRef<number | null>(null);

  // Only the generation started here feeds this exam (an older job of the bank is not ours).
  const job: GenerationJob | null = state.data?.jobs.find((item) => item.id === jobId) ?? null;
  const active = isGenerationActive(job);
  usePolling(state.reload, POLL_MS, active);

  // Manual exam: the questions go into the exam's list as they appear …
  useEffect(() => {
    if (!job || !onAdd) return;
    const fresh = questionsToAdd(job, selected).filter((question) => !added.current.has(question.id));
    if (!fresh.length) return;
    fresh.forEach((question) => added.current.add(question.id));
    onAdd(fresh);
  }, [job, selected, onAdd]);
  // … exam by subject: they reach it through the bank, the counters are refreshed.
  useEffect(() => {
    if (!job || !onBankChanged) return;
    if (lastCount.current !== null && job.created_count !== lastCount.current) onBankChanged();
    lastCount.current = job.created_count;
  }, [job, onBankChanged]);

  /** `amount` — сколько вопросов просить (по умолчанию из поля; «Догенерировать» — остаток). */
  const start = async (amount: number = count) => {
    if (busy || active || text.trim().length < 3) return;
    setBusy(true);
    setError(null);
    try {
      const target = bank ?? (await ensurePersonalBank({ name: bankName, description: bankDescription }, user?.id));
      if (!mounted.current) return;
      const created = await sendJson<GenerationJob>(`/question-banks/${target}/generation`, "POST", { topic: text.trim(), count: amount, language });
      if (!mounted.current) return;
      setJobId(created.id);
      // A new bank reloads the state by itself (dependency); the same bank — by request.
      if (target === bank) state.reload();
      else setBank(target);
    } catch (cause) {
      if (mounted.current) setError(cause);
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  // Inside the exam form: Enter in the topic field starts the generation, not the exam save.
  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key !== "Enter" || !(event.target instanceof HTMLInputElement)) return;
    event.preventDefault();
    void start();
  };

  const max = state.data?.max_per_job ?? 60;
  const disabled = state.data ? !state.data.enabled : false;
  const percent = job && job.requested > 0 ? Math.round((job.created_count / job.requested) * 100) : 0;
  const failureCode = job?.status === "FAILED" ? generationErrorCode(job.error) : null;
  const remaining = remainingCount(job);
  return (
    <section className={`ai-generation exam-ai${stacked ? " ai-generation--stack" : ""}`} aria-labelledby={ids.title} onKeyDown={onKeyDown}>
      <h3 className="ap-subtitle" id={ids.title}>
        <span className="ap-ai-mark" aria-hidden="true">
          <Icon name="sparkle" size={16} strokeWidth={2} />
        </span>
        {t("authoring.examAi.title")}
      </h3>
      {disabled ? (
        <Alert tone="info">{t("authoring.ai.disabled")}</Alert>
      ) : (
        <>
          <p className="muted">{t(bankId ? "authoring.examAi.introSubject" : "authoring.examAi.intro")}</p>
          <div className="ai-generation-form">
            <div className="field ai-topic">
              <label htmlFor={ids.topic}>{t("authoring.ai.topic")}</label>
              <input
                id={ids.topic}
                value={text}
                minLength={3}
                maxLength={500}
                placeholder={t("authoring.ai.topicPlaceholder")}
                onChange={(event) => {
                  setTouched(true);
                  setText(event.target.value);
                }}
              />
            </div>
            <div className="field">
              <label htmlFor={ids.count}>{t("authoring.ai.count")}</label>
              <input id={ids.count} type="number" min={1} max={max} value={count} onChange={(event) => setCount(Math.max(1, Math.min(max, Number(event.target.value) || 1)))} />
            </div>
            <div className="field">
              <label htmlFor={ids.language}>{t("authoring.ai.language")}</label>
              <select id={ids.language} value={language} onChange={(event) => setLanguage(event.target.value)}>
                {GENERATION_LANGUAGES.map((code) => (
                  <option key={code} value={code}>
                    {t(`languages.${code}`)}
                  </option>
                ))}
              </select>
            </div>
            <button type="button" className="btn btn-primary" onClick={() => void start()} disabled={busy || active || text.trim().length < 3} aria-busy={active || busy || undefined}>
              {active || busy ? (
                <>
                  <span className="ai-spinner" aria-hidden="true" />
                  {t("authoring.ai.status.RUNNING")}
                </>
              ) : (
                t("authoring.examAi.start")
              )}
            </button>
          </div>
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
                  <small className="muted">{t("authoring.examAi.wait")}</small>
                </>
              )}
              {job.status === "DONE" && <small className="muted">{t(bankId ? "authoring.examAi.doneSubject" : "authoring.examAi.done", { count: job.created_count })}</small>}
              {job.status === "FAILED" && (
                <div className="ai-job-failed">
                  <small className="form-error">{t(failureCode ? `authoring.ai.errors.${failureCode}` : "authoring.ai.failed")}</small>
                  {remaining > 0 && !needsAdministrator(failureCode) && (
                    <button type="button" className="secondary small" onClick={() => void start(remaining)} disabled={busy}>
                      {t("authoring.examAi.retry", { count: remaining })}
                    </button>
                  )}
                </div>
              )}
            </div>
          )}
        </>
      )}
    </section>
  );
}
