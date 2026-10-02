import { useEffect, useRef, type FormEvent } from "react";
import { useTranslation } from "react-i18next";

import type { ExamFormState } from "../../../lib/exams/examForm";
import { describeError } from "../../../lib/errors";
import type { Problem, StaffExam } from "../../../lib/types/exams";
import { Alert } from "../../Alert";
import { ProblemList } from "../ProblemList";
import { ExamOrderFields } from "./ExamOrderFields";
import type { ExamPolicyState } from "./useExamPolicy";
import { ExamRulesFields } from "./ExamRulesFields";
import { ExamScheduleFields } from "./ExamScheduleFields";
import { QuestionPicker } from "./QuestionPicker";
import { SubjectPicker } from "./SubjectPicker";

export interface ExamSaveState {
  busy: boolean;
  errors: Problem[];
  error: unknown;
  saved: boolean;
  dirty: boolean;
}

interface ExamFormProps {
  exam: StaffExam | null;
  form: ExamFormState;
  onChange: (patch: Partial<ExamFormState>) => void;
  step: "basics" | "rules";
  save: ExamSaveState;
  warnings: Problem[];
  policy: ExamPolicyState;
  onEditBasics: () => void;
  /** New exam: the whole editor is one form, the fields are rendered inside it by the caller. */
  embedded?: boolean;
  id?: string;
  onSubmit?: (event: FormEvent<HTMLFormElement>) => void;
}

/**
 * Steps «Основное» and «Правила прокторинга» of a draft: one form state for both steps (kept by
 * ExamWorkspace), saved with PATCH /exams/{id} (or POST /exams for a new draft).
 */
export function ExamForm({ exam, form, onChange, step, save, warnings, policy, onEditBasics, embedded = false, id, onSubmit }: ExamFormProps) {
  const { t } = useTranslation();
  const summary = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (save.errors.length) summary.current?.focus();
  }, [save.errors]);

  const content = (
    <>
      {step === "basics" ? (
        <div className="ap-rules-grid">
          <div className="ap-col">
            <ExamScheduleFields form={form} onChange={onChange} />
            {!form.bankId && <QuestionPicker selected={form.questions} onChange={(questions) => onChange({ questions })} />}
          </div>
          <div className="ap-col">
            <SubjectPicker form={form} onChange={onChange} />
            <ExamOrderFields form={form} onChange={onChange} />
            {warnings.length > 0 && (
              <Alert tone="warning">
                <b>{t("authoring.exams.publishWarnings")}</b>
                <ProblemList problems={warnings} />
              </Alert>
            )}
          </div>
        </div>
      ) : (
        <ExamRulesFields form={form} onChange={onChange} policy={policy} onEditBasics={onEditBasics} />
      )}
      {save.errors.length > 0 && (
        <div className="alert error" role="alert" tabIndex={-1} ref={summary}>
          <div className="alert-body">
            <b>{t("authoring.editor.fixProblems")}</b>
            <ProblemList problems={save.errors} />
          </div>
        </div>
      )}
      {save.error !== null && <Alert tone="error">{describeError(save.error, t)}</Alert>}
      {save.saved && !save.dirty && <Alert tone="success">{t("authoring.exams.saved")}</Alert>}
      {exam && (
        <div className="ap-save-bar">
          <span className="ap-save-state" role="status">
            {save.dirty ? t("adminUi.exam.unsaved") : t("adminUi.exam.allSaved")}
          </span>
          <button type="submit" className="btn btn-primary" disabled={save.busy}>
            {save.busy ? t("common.loading") : t("authoring.exams.save")}
          </button>
        </div>
      )}
    </>
  );
  if (embedded) return content;
  return (
    <form className="exam-form" id={id} onSubmit={onSubmit} noValidate aria-label={t("authoring.exams.editTitle")}>
      {content}
    </form>
  );
}
