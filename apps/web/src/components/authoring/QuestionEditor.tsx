import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";

import { problemsOf, request, sendJson } from "../../lib/exams/http";
import {
  DIFFICULTIES,
  changeType,
  draftFromQuestion,
  draftProblems,
  draftToPayload,
  emptyDraft,
  type QuestionDraft,
} from "../../lib/exams/questionDraft";
import { describeError } from "../../lib/errors";
import { QUESTION_TYPES, type QuestionType } from "../../lib/types";
import type { AuthoringQuestion, Problem } from "../../lib/types/exams";
import { Alert } from "../Alert";
import { AttachmentsPanel } from "./AttachmentsPanel";
import { AnswerEditor } from "./editors/AnswerEditor";
import { ProblemList } from "./ProblemList";
import { useMounted } from "./useMounted";

interface QuestionEditorProps {
  bankId: string;
  question: AuthoringQuestion | null;
  onSaved: (question: AuthoringQuestion) => void;
  onOpen: (question: AuthoringQuestion) => void;
  onClose: () => void;
}

/** Create or edit a question of any type; locked questions are shown read-only. */
export function QuestionEditor({ bankId, question, onSaved, onOpen, onClose }: QuestionEditorProps) {
  const { t } = useTranslation();
  const ids = { heading: useId(), type: useId(), prompt: useId(), points: useId(), difficulty: useId(), tags: useId(), tagsHint: useId() };
  const mounted = useMounted();
  const heading = useRef<HTMLHeadingElement>(null);
  const summary = useRef<HTMLDivElement>(null);
  const [current, setCurrent] = useState<AuthoringQuestion | null>(question);
  const [draft, setDraft] = useState<QuestionDraft>(() => (question ? draftFromQuestion(question) : emptyDraft()));
  const [problems, setProblems] = useState<Problem[]>([]);
  const [error, setError] = useState<unknown>(null);
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);
  const locked = Boolean(current && (current.in_use || !current.is_active));

  useEffect(() => {
    heading.current?.focus();
  }, []);
  useEffect(() => {
    if (problems.length) summary.current?.focus();
  }, [problems]);

  const update = (next: QuestionDraft) => {
    setDraft(next);
    setSaved(false);
  };

  const save = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const found = draftProblems(draft);
    setProblems(found);
    setError(null);
    setSaved(false);
    if (found.length) return;
    setBusy(true);
    try {
      const payload = draftToPayload(draft);
      const result = current
        ? await sendJson<AuthoringQuestion>(`/questions/${current.id}`, "PUT", payload)
        : await sendJson<AuthoringQuestion>("/questions", "POST", { ...payload, bank_id: bankId });
      if (!mounted.current) return;
      setCurrent(result);
      setDraft(draftFromQuestion(result));
      setSaved(true);
      onSaved(result);
    } catch (cause) {
      if (!mounted.current) return;
      const fromServer = problemsOf(cause);
      if (fromServer.length) setProblems(fromServer);
      else setError(cause);
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  const duplicate = async () => {
    if (!current) return;
    setBusy(true);
    setError(null);
    try {
      const copy = await sendJson<AuthoringQuestion>(`/questions/${current.id}/duplicate`, "POST");
      if (mounted.current) onOpen(copy);
    } catch (cause) {
      if (mounted.current) setError(cause);
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  const refresh = async () => {
    if (!current) return;
    try {
      const fresh = await request<AuthoringQuestion>(`/questions/${current.id}`);
      if (mounted.current) setCurrent(fresh);
    } catch (cause) {
      if (mounted.current) setError(cause);
    }
  };

  return (
    <section className="content-card question-editor" aria-labelledby={ids.heading}>
      <div className="card-heading">
        <h2 id={ids.heading} ref={heading} tabIndex={-1}>
          {current ? t("authoring.editor.editTitle") : t("authoring.editor.newTitle")}
        </h2>
        <button type="button" className="secondary small" onClick={onClose}>
          {t("authoring.editor.close")}
        </button>
      </div>
      {locked && current && (
        <Alert tone="info">
          <p>{current.in_use ? t("authoring.editor.lockedInUse") : t("authoring.editor.lockedDeleted")}</p>
          {current.in_use && (
            <button type="button" className="secondary small" onClick={() => void duplicate()} disabled={busy}>
              {t("authoring.questions.duplicate")}
            </button>
          )}
        </Alert>
      )}
      <form onSubmit={(event) => void save(event)} noValidate>
        <div className="field-grid three">
          <div className="field">
            <label htmlFor={ids.type}>{t("authoring.editor.type")}</label>
            <select id={ids.type} value={draft.type} disabled={locked} onChange={(event) => update(changeType(draft, event.target.value as QuestionType))}>
              {QUESTION_TYPES.map((type) => (
                <option key={type} value={type}>
                  {t(`questions.types.${type}`)}
                </option>
              ))}
            </select>
          </div>
          <div className="field">
            <label htmlFor={ids.points}>{t("authoring.editor.points")}</label>
            <input id={ids.points} inputMode="decimal" value={draft.points} disabled={locked} onChange={(event) => update({ ...draft, points: event.target.value })} />
          </div>
          <div className="field">
            <label htmlFor={ids.difficulty}>{t("authoring.editor.difficulty")}</label>
            <select id={ids.difficulty} value={draft.difficulty} disabled={locked} onChange={(event) => update({ ...draft, difficulty: event.target.value })}>
              <option value="">{t("authoring.difficulty.none")}</option>
              {DIFFICULTIES.map((level) => (
                <option key={level} value={level}>
                  {t(`authoring.difficulty.${level}`)}
                </option>
              ))}
              {draft.difficulty && !(DIFFICULTIES as readonly string[]).includes(draft.difficulty) && (
                <option value={draft.difficulty}>{draft.difficulty}</option>
              )}
            </select>
          </div>
        </div>
        <div className="field">
          <label htmlFor={ids.prompt}>{t("authoring.editor.prompt")}</label>
          <textarea id={ids.prompt} value={draft.prompt} rows={4} maxLength={20000} disabled={locked} required onChange={(event) => update({ ...draft, prompt: event.target.value })} />
        </div>
        <div className="field">
          <label htmlFor={ids.tags}>{t("authoring.editor.tags")}</label>
          <input id={ids.tags} value={draft.tags} disabled={locked} aria-describedby={ids.tagsHint} onChange={(event) => update({ ...draft, tags: event.target.value })} />
          <small id={ids.tagsHint}>{t("authoring.editor.tagsHint")}</small>
        </div>
        <AnswerEditor draft={draft} onChange={update} disabled={locked} />
        {problems.length > 0 && (
          <div className="alert error" role="alert" tabIndex={-1} ref={summary}>
            <div className="alert-body">
              <b>{t("authoring.editor.fixProblems")}</b>
              <ProblemList problems={problems} />
            </div>
          </div>
        )}
        {error !== null && <Alert tone="error">{describeError(error, t)}</Alert>}
        {saved && <Alert tone="success">{t("authoring.editor.saved")}</Alert>}
        {!locked && (
          <div className="form-actions">
            <button type="submit" className="btn btn-primary" disabled={busy}>
              {busy ? t("common.loading") : current ? t("authoring.editor.save") : t("authoring.editor.create")}
            </button>
          </div>
        )}
      </form>
      {current ? (
        <AttachmentsPanel question={current} onChanged={() => void refresh()} disabled={locked} />
      ) : (
        <p className="muted small-text">{t("authoring.attachments.saveFirst")}</p>
      )}
    </section>
  );
}
