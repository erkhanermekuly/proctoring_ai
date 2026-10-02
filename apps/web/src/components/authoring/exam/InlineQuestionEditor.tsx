import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { useTranslation } from "react-i18next";

import type { SelectedQuestion } from "../../../lib/exams/examForm";
import { problemsOf, request, sendJson } from "../../../lib/exams/http";
import {
  TEST_TYPES,
  changeType,
  draftFromQuestion,
  draftProblems,
  draftToPayload,
  emptyDraft,
  newItem,
  type QuestionDraft,
} from "../../../lib/exams/questionDraft";
import { describeError } from "../../../lib/errors";
import { useCurrentUser } from "../../../lib/currentUser";
import type { QuestionType } from "../../../lib/types";
import type { AuthoringQuestion, Problem, QuestionBank } from "../../../lib/types/exams";
import { Alert } from "../../Alert";
import { AnswerEditor } from "../editors/AnswerEditor";
import { ProblemList } from "../ProblemList";
import { useMounted } from "../useMounted";

interface InlineQuestionEditorProps {
  /** Вопрос экзамена для правки; null — новый вопрос. */
  questionId: string | null;
  onSaved: (question: SelectedQuestion) => void;
  onClose: () => void;
}

/**
 * Вопрос прямо в экзамене, как в тесте: текст, варианты, отметка правильного, баллы.
 * Вопросы хранятся в личном банке автора «Вопросы экзаменов» (создаётся при первом сохранении),
 * поэтому отдельный раздел «Банк вопросов» преподавателю не нужен. Встроен в форму экзамена,
 * поэтому сам не является <form>: Enter в поле сохраняет вопрос, а не экзамен.
 */
export function InlineQuestionEditor({ questionId, onSaved, onClose }: InlineQuestionEditorProps) {
  const { t } = useTranslation();
  const user = useCurrentUser();
  const ids = { heading: useId(), type: useId(), prompt: useId(), points: useId() };
  const mounted = useMounted();
  const promptRef = useRef<HTMLTextAreaElement>(null);
  const summary = useRef<HTMLDivElement>(null);
  const [current, setCurrent] = useState<AuthoringQuestion | null>(null);
  // Новый вопрос теста — сразу четыре пустых варианта ответа.
  const [draft, setDraft] = useState<QuestionDraft>(() => ({ ...emptyDraft("SINGLE_CHOICE"), options: [newItem(), newItem(), newItem(), newItem()] }));
  const [loading, setLoading] = useState(questionId !== null);
  const [problems, setProblems] = useState<Problem[]>([]);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const locked = Boolean(current && (current.in_use || !current.is_active));

  useEffect(() => {
    if (!questionId) {
      promptRef.current?.focus();
      return;
    }
    const controller = new AbortController();
    request<AuthoringQuestion>(`/questions/${questionId}`, { signal: controller.signal })
      .then((question) => {
        if (!mounted.current) return;
        setCurrent(question);
        setDraft(draftFromQuestion(question));
        setLoading(false);
        promptRef.current?.focus();
      })
      .catch((cause) => {
        if (!mounted.current || controller.signal.aborted) return;
        setError(cause);
        setLoading(false);
      });
    return () => controller.abort();
  }, [questionId, mounted]);

  useEffect(() => {
    if (problems.length) summary.current?.focus();
  }, [problems]);

  const bankId = async (): Promise<string> => {
    const name = t("authoring.inline.bankName");
    const banks = await request<QuestionBank[]>("/question-banks");
    const own = banks.find((bank) => bank.name === name && (!bank.created_by || bank.created_by === user?.id));
    if (own) return own.id;
    const created = await sendJson<QuestionBank>("/question-banks", "POST", { name, description: t("authoring.inline.bankDescription") });
    return created.id;
  };

  const save = async () => {
    if (locked || busy) return;
    const found = draftProblems(draft);
    setProblems(found);
    setError(null);
    if (found.length) return;
    setBusy(true);
    try {
      const payload = draftToPayload(draft);
      const result = current
        ? await sendJson<AuthoringQuestion>(`/questions/${current.id}`, "PUT", payload)
        : await sendJson<AuthoringQuestion>("/questions", "POST", { ...payload, bank_id: await bankId() });
      if (!mounted.current) return;
      onSaved({ id: result.id, prompt: result.prompt, question_type: result.question_type, points: result.points });
    } catch (cause) {
      if (!mounted.current) return;
      const fromServer = problemsOf(cause);
      if (fromServer.length) setProblems(fromServer);
      else setError(cause);
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  // Enter в однострочном поле внутри формы экзамена отправил бы весь экзамен.
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "Enter" || !(event.target instanceof HTMLInputElement)) return;
    if (event.target.type === "checkbox" || event.target.type === "radio") return;
    event.preventDefault();
    void save();
  };

  const types = current && !TEST_TYPES.includes(current.question_type) ? [...TEST_TYPES, current.question_type] : TEST_TYPES;
  return (
    <div className="inline-question" role="group" aria-labelledby={ids.heading} onKeyDown={onKeyDown}>
      <div className="inline-question__head">
        <h3 id={ids.heading}>{questionId ? t("authoring.inline.editTitle") : t("authoring.inline.newTitle")}</h3>
        <button type="button" className="secondary small" onClick={onClose} disabled={busy}>
          {t("common.cancel")}
        </button>
      </div>
      {loading ? (
        <p className="muted" role="status">
          {t("common.loading")}
        </p>
      ) : (
        <>
          {locked && <Alert tone="info">{t("authoring.inline.locked")}</Alert>}
          <div className="field">
            <label htmlFor={ids.prompt}>{t("authoring.inline.prompt")}</label>
            <textarea
              ref={promptRef}
              id={ids.prompt}
              value={draft.prompt}
              rows={3}
              maxLength={20000}
              disabled={locked}
              placeholder={t("authoring.inline.promptPlaceholder")}
              onChange={(event) => setDraft({ ...draft, prompt: event.target.value })}
            />
          </div>
          <div className="field-grid two">
            <div className="field">
              <label htmlFor={ids.type}>{t("authoring.inline.type")}</label>
              <select id={ids.type} value={draft.type} disabled={locked} onChange={(event) => setDraft(changeType(draft, event.target.value as QuestionType))}>
                {types.map((type) => (
                  <option key={type} value={type}>
                    {t(`questions.types.${type}`)}
                  </option>
                ))}
              </select>
            </div>
            <div className="field">
              <label htmlFor={ids.points}>{t("authoring.inline.points")}</label>
              <input id={ids.points} inputMode="decimal" value={draft.points} disabled={locked} onChange={(event) => setDraft({ ...draft, points: event.target.value })} />
            </div>
          </div>
          <AnswerEditor draft={draft} onChange={setDraft} disabled={locked} />
          {problems.length > 0 && (
            <div className="alert error" role="alert" tabIndex={-1} ref={summary}>
              <div className="alert-body">
                <b>{t("authoring.editor.fixProblems")}</b>
                <ProblemList problems={problems} />
              </div>
            </div>
          )}
          {error !== null && <Alert tone="error">{describeError(error, t)}</Alert>}
          {!locked && (
            <div className="form-actions">
              <button type="button" className="btn btn-primary" onClick={() => void save()} disabled={busy}>
                {busy ? t("common.loading") : questionId ? t("authoring.inline.save") : t("authoring.inline.add")}
              </button>
            </div>
          )}
        </>
      )}
    </div>
  );
}
