import { useEffect, useId, useState } from "react";
import { useTranslation } from "react-i18next";

import { useAsyncData } from "../../../hooks/useAsyncData";
import type { SelectedQuestion } from "../../../lib/exams/examForm";
import { requestRaw, request } from "../../../lib/exams/http";
import { TEST_TYPES, moveItem } from "../../../lib/exams/questionDraft";
import { describeError } from "../../../lib/errors";
import { formatNumber } from "../../../lib/format";
import { useCurrentUser } from "../../../lib/currentUser";
import { hasRole } from "../../../lib/permissions";
import type { AuthoringQuestion, QuestionBank } from "../../../lib/types/exams";
import { Alert } from "../../Alert";
import { ItemRowControls } from "../ItemRowControls";
import { ExamAiGeneration } from "./ExamAiGeneration";
import { InlineQuestionEditor } from "./InlineQuestionEditor";

interface QuestionPickerProps {
  selected: SelectedQuestion[];
  onChange: (questions: SelectedQuestion[]) => void;
  /** Topic of the AI generation by default — the exam title. */
  topic: string;
}

const PAGE_SIZE = 200;

function short(text: string, length = 110): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > length ? `${flat.slice(0, length)}…` : flat;
}

/**
 * Вопросы экзамена: создаются прямо здесь (текст, варианты, правильный ответ, баллы),
 * генерируются ИИ по теме или берутся из ранее созданных. Преподаватель видит только
 * тестовые типы — раздела ручной проверки работ у него нет.
 */
export function QuestionPicker({ selected, onChange, topic }: QuestionPickerProps) {
  const { t, i18n } = useTranslation();
  const user = useCurrentUser();
  const testsOnly = hasRole(user, "TEACHER") && !hasRole(user, "ADMINISTRATOR");
  // null — редактор закрыт, "new" — новый вопрос, иначе id вопроса экзамена.
  const [editing, setEditing] = useState<string | null>(null);
  const bankId = useId();
  const searchId = useId();
  const [bank, setBank] = useState("");
  const [query, setQuery] = useState("");
  const [debounced, setDebounced] = useState("");
  useEffect(() => {
    const timer = setTimeout(() => setDebounced(query.trim()), 300);
    return () => clearTimeout(timer);
  }, [query]);

  const banks = useAsyncData((signal) => request<QuestionBank[]>("/question-banks", { signal }), []);
  const activeBank = bank || banks.data?.[0]?.id || "";
  const available = useAsyncData(
    async (signal) => {
      const params = new URLSearchParams({ limit: String(PAGE_SIZE), offset: "0" });
      if (debounced) params.set("q", debounced);
      const response = await requestRaw(`/question-banks/${activeBank}/questions?${params.toString()}`, {
        signal,
        headers: { Accept: "application/json" },
      });
      const items = (await response.json()) as AuthoringQuestion[];
      return { items, total: Number(response.headers.get("X-Total-Count") ?? items.length) };
    },
    [activeBank, debounced],
    Boolean(activeBank),
  );

  const chosen = new Set(selected.map((question) => question.id));
  const add = (questions: AuthoringQuestion[]) =>
    onChange([
      ...selected,
      ...questions
        .filter((question) => !chosen.has(question.id))
        .map((question) => ({ id: question.id, prompt: question.prompt, question_type: question.question_type, points: question.points })),
    ]);
  const candidates = (available.data?.items ?? []).filter((question) => !testsOnly || TEST_TYPES.includes(question.question_type));
  const saved = (question: SelectedQuestion) => {
    onChange(chosen.has(question.id) ? selected.map((item) => (item.id === question.id ? question : item)) : [...selected, question]);
    setEditing(null);
  };
  const points = selected.reduce((sum, question) => sum + question.points, 0);

  return (
    <fieldset className="form-section question-picker">
      <legend>{t("authoring.picker.title")}</legend>
      <p className="muted small-text">{t("authoring.picker.summary", { count: selected.length, points: formatNumber(points, i18n.language) })}</p>
      {selected.length > 0 && (
        <ol className="picked-list">
          {selected.map((question, index) => (
            <li key={question.id}>
              <span className="picked-text">
                <b>{short(question.prompt)}</b>
                <small>
                  {t(`questions.types.${question.question_type}`, { defaultValue: question.question_type })} ·{" "}
                  {t("authoring.picker.points", { points: formatNumber(question.points, i18n.language) })}
                </small>
              </span>
              <button
                type="button"
                className="secondary small"
                onClick={() => setEditing(question.id)}
                disabled={editing !== null}
                aria-label={t("authoring.inline.editNamed", { name: short(question.prompt, 40) })}
              >
                {t("authoring.inline.edit")}
              </button>
              <ItemRowControls
                label={short(question.prompt, 40)}
                index={index}
                count={selected.length}
                onMove={(from, to) => onChange(moveItem(selected, from, to))}
                onRemove={() => onChange(selected.filter((item) => item.id !== question.id))}
              />
            </li>
          ))}
        </ol>
      )}
      {selected.length === 0 && editing === null && <p className="muted">{t("authoring.inline.empty")}</p>}
      {editing !== null ? (
        <InlineQuestionEditor key={editing} questionId={editing === "new" ? null : editing} onSaved={saved} onClose={() => setEditing(null)} />
      ) : (
        <button type="button" className="btn btn-primary inline-question__add" onClick={() => setEditing("new")}>
          + {t("authoring.inline.addButton")}
        </button>
      )}
      <ExamAiGeneration topic={topic} selected={selected} onAdd={(questions) => onChange([...selected, ...questions])} />
      <details className="picker-source">
        <summary>{t("authoring.inline.fromBank")}</summary>
        {banks.error !== null && <Alert tone="error">{describeError(banks.error, t)}</Alert>}
        {banks.data && banks.data.length === 0 && <p className="muted">{t("authoring.picker.noBanks")}</p>}
        {banks.data && banks.data.length > 0 && (
          <div className="filters">
            <div className="field">
              <label htmlFor={bankId}>{t("authoring.picker.bank")}</label>
              <select id={bankId} value={activeBank} onChange={(event) => setBank(event.target.value)}>
                {banks.data.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.name}
                  </option>
                ))}
              </select>
            </div>
            <div className="field">
              <label htmlFor={searchId}>{t("authoring.picker.search")}</label>
              <input id={searchId} type="search" value={query} onChange={(event) => setQuery(event.target.value)} autoComplete="off" />
            </div>
          </div>
        )}
        {available.error !== null && <Alert tone="error">{describeError(available.error, t)}</Alert>}
        {available.loading && activeBank && (
          <p className="muted" role="status">
            {t("common.loading")}
          </p>
        )}
        {candidates.length > 0 && (
          <>
            <div className="button-row">
              <button type="button" className="secondary small" onClick={() => add(candidates)} disabled={candidates.every((item) => chosen.has(item.id))}>
                {t("authoring.picker.addAll", { count: candidates.filter((item) => !chosen.has(item.id)).length })}
              </button>
              {(available.data?.total ?? 0) > candidates.length && (
                <span className="muted small-text">{t("authoring.picker.limited", { shown: candidates.length, total: available.data?.total ?? 0 })}</span>
              )}
            </div>
            <ul className="candidate-list">
              {candidates.map((question) => {
                const already = chosen.has(question.id);
                const title = short(question.prompt);
                return (
                  <li key={question.id}>
                    <span className="picked-text">
                      <b>{title}</b>
                      <small>
                        {t(`questions.types.${question.question_type}`)} · {t("authoring.picker.points", { points: formatNumber(question.points, i18n.language) })}
                      </small>
                    </span>
                    <button
                      type="button"
                      className="secondary small"
                      onClick={() => add([question])}
                      disabled={already}
                      aria-label={already ? t("authoring.picker.addedNamed", { name: title }) : t("authoring.picker.addNamed", { name: title })}
                    >
                      {already ? `✓ ${t("authoring.picker.added")}` : t("authoring.picker.add")}
                    </button>
                  </li>
                );
              })}
            </ul>
          </>
        )}
        {!available.loading && activeBank && candidates.length === 0 && available.error === null && (
          <p className="muted">{t("authoring.picker.noQuestions")}</p>
        )}
      </details>
    </fieldset>
  );
}
