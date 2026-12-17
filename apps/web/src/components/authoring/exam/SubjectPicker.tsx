import { useId } from "react";
import { useTranslation } from "react-i18next";

import { useAsyncData } from "../../../hooks/useAsyncData";
import { SUBJECT_ATTEMPT_PRESETS, type ExamFormState } from "../../../lib/exams/examForm";
import { request, requestRaw } from "../../../lib/exams/http";
import { describeError } from "../../../lib/errors";
import type { QuestionBank } from "../../../lib/types/exams";
import { Alert } from "../../Alert";
import { ExamAiGeneration } from "./ExamAiGeneration";

interface SubjectPickerProps {
  form: ExamFormState;
  onChange: (patch: Partial<ExamFormState>) => void;
}

/** Число активных вопросов банка (X-Total-Count списка вопросов). */
async function bankQuestionCount(bankId: string, signal: AbortSignal): Promise<number> {
  const response = await requestRaw(`/question-banks/${bankId}/questions?limit=1&offset=0`, { signal, headers: { Accept: "application/json" } });
  const total = Number(response.headers.get("X-Total-Count"));
  return Number.isFinite(total) ? total : ((await response.json()) as unknown[]).length;
}

/**
 * Экзамен «по предмету»: преподаватель выбирает банк вопросов и число вопросов на студента —
 * все активные вопросы банка входят в экзамен автоматически (и новые тоже), каждый студент
 * получает случайные N из них. Без предмета вопросы подбираются вручную (QuestionPicker).
 */
export function SubjectPicker({ form, onChange }: SubjectPickerProps) {
  const { t } = useTranslation();
  const ids = { bank: useId(), hint: useId() };
  const banks = useAsyncData((signal) => request<QuestionBank[]>("/question-banks", { signal }), []);
  const count = useAsyncData((signal) => bankQuestionCount(form.bankId, signal), [form.bankId], form.bankId !== "");
  const perAttempt = Number(form.questionsPerAttempt) || null;
  const bankName = banks.data?.find((bank) => bank.id === form.bankId)?.name ?? "";

  const choose = (bankId: string) => {
    // Предмет выбран впервые — сразу 20 вопросов на студента (можно поменять).
    onChange(bankId && !form.questionsPerAttempt ? { bankId, questionsPerAttempt: String(SUBJECT_ATTEMPT_PRESETS[0]) } : { bankId });
  };

  return (
    <fieldset className="ap-card ap-fieldset subject-picker">
      <legend className="ap-card-title">{t("authoring.subject.title")}</legend>
      <div className="field">
        <label htmlFor={ids.bank}>{t("authoring.subject.bank")}</label>
        <select id={ids.bank} value={form.bankId} onChange={(event) => choose(event.target.value)} aria-describedby={ids.hint} disabled={banks.loading && !banks.data}>
          <option value="">{t("authoring.subject.manual")}</option>
          {(banks.data ?? []).map((bank) => (
            <option key={bank.id} value={bank.id}>
              {bank.name}
            </option>
          ))}
        </select>
        <small id={ids.hint} className="muted">
          {form.bankId ? t("authoring.subject.hint") : t("authoring.subject.manualHint")}
        </small>
      </div>
      {banks.error !== null && <Alert tone="error">{describeError(banks.error, t)}</Alert>}
      {form.bankId && (
        <>
          <p className="subject-count">
            {count.data === null || count.data === undefined
              ? t("common.loading")
              : t("authoring.subject.count", { count: count.data })}
          </p>
          <div className="subject-presets" role="group" aria-label={t("authoring.subject.perStudent")}>
            <span>{t("authoring.subject.perStudent")}</span>
            {SUBJECT_ATTEMPT_PRESETS.map((preset) => (
              <button
                key={preset}
                type="button"
                className={`btn btn-outline-primary btn-sm${perAttempt === preset ? " active" : ""}`}
                aria-pressed={perAttempt === preset}
                onClick={() => onChange({ questionsPerAttempt: String(preset) })}
              >
                {preset}
              </button>
            ))}
          </div>
          {typeof count.data === "number" && perAttempt !== null && perAttempt > count.data && (
            <Alert tone="warning">{t("authoring.subject.tooFew", { count: count.data, needed: perAttempt })}</Alert>
          )}
          <ExamAiGeneration bankId={form.bankId} topic={bankName || form.title} onBankChanged={count.reload} stacked />
        </>
      )}
    </fieldset>
  );
}
