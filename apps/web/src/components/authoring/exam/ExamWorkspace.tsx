import { useId, useMemo, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";

import { useAsyncData } from "../../../hooks/useAsyncData";
import { useCan } from "../../../lib/currentUser";
import { emptyExamForm, examFormFromExam, examFormProblems, examFormToPayload, type ExamFormState } from "../../../lib/exams/examForm";
import { problemsOf, request, sendJson } from "../../../lib/exams/http";
import { describeError } from "../../../lib/errors";
import { PERMISSIONS } from "../../../lib/permissions";
import type { AssignmentRow, Page, Problem, StaffExam } from "../../../lib/types/exams";
import { Alert } from "../../Alert";
import { Icon } from "../../Icon";
import { StatusBadge } from "../../StatusBadge";
import { useMounted } from "../useMounted";
import { ExamActions } from "./ExamActions";
import { ExamForm, type ExamSaveState } from "./ExamForm";
import { ExamOverview } from "./ExamOverview";
import { ExamParticipants } from "./ExamParticipants";
import { useExamPolicy } from "./useExamPolicy";
import { ExamRulesFields } from "./ExamRulesFields";
import { ExamStepBar } from "./ExamStepBar";
import { EXAM_STEPS, type ExamStep, type StepState } from "./examSteps";

interface ExamWorkspaceProps {
  /** null — a new exam (nothing is saved until «Create draft»). */
  examId: string | null;
  onBack: () => void;
  onChanged: () => void;
  onCreated?: (exam: StaffExam) => void;
}

/** Fields of the step «Основное»; the other fields belong to «Правила прокторинга». */
const BASICS_FIELDS = new Set(["title", "description", "starts_at", "ends_at", "duration_minutes", "max_attempts", "question_ids", "questions_per_attempt"]);

function stepOf(problem: Problem | undefined): ExamStep {
  return problem?.field && !BASICS_FIELDS.has(problem.field) ? "rules" : "basics";
}

function Crumbs({ title, onBack }: { title: string; onBack: () => void }) {
  const { t } = useTranslation();
  return (
    <nav className="ap-crumbs" aria-label={t("adminUi.exam.breadcrumb")}>
      <button type="button" className="ap-crumb-link" onClick={onBack}>
        {t("adminUi.exam.crumbExams")}
      </button>
      <span aria-hidden="true">/</span>
      <span aria-current="page">{title}</span>
    </nav>
  );
}

/**
 * One exam as four steps «Правила прокторинга → Основное → Участники → Публикация». The steps are
 * tabs over the existing sections; the form state of the first two steps is shared and saved
 * together («Сохранить черновик»).
 */
export type ExamDefaults = Pick<ExamFormState, "requiresCamera" | "requiresMicrophone" | "requiresScreenShare" | "requiresIdentityCheck" | "randomizeQuestions" | "randomizeOptions" | "allowedMaterials" | "resultsVisibility"> & { duration: number; maxAttempts: number };

export function ExamWorkspace({ examId, onBack, onChanged, onCreated }: ExamWorkspaceProps) {
  const { t } = useTranslation();
  const exam = useAsyncData((signal) => request<StaffExam>(`/exams/${examId ?? ""}`, { signal }), [examId], examId !== null);
  const useDefaults = examId === null && (import.meta.env.VITE_DEV_INSTANCE === "true" || import.meta.env.VITE_ADMIN_CONTROLS === "true");
  const defaults = useAsyncData((signal) => request<ExamDefaults>("/exam-defaults", { signal }), [], useDefaults);
  if (useDefaults && defaults.error) return <Alert tone="error">{describeError(defaults.error, t)} <button onClick={defaults.reload}>{t("common.retry")}</button></Alert>;
  if (useDefaults && !defaults.data) return <p role="status">{t("common.loading")}</p>;
  if (examId !== null && exam.error !== null) {
    return (
      <section className="exam-workspace">
        <Crumbs title={t("adminUi.exam.crumbExam")} onBack={onBack} />
        <Alert tone="error">{describeError(exam.error, t)}</Alert>
      </section>
    );
  }
  if (examId !== null && !exam.data) {
    return (
      <p className="muted" role="status">
        {t("common.loading")}
      </p>
    );
  }
  return (
    <ExamEditor
      key={exam.data?.id ?? "new"}
      exam={exam.data}
      defaults={defaults.data}
      onBack={onBack}
      onCreated={onCreated}
      onUpdated={(next) => {
        exam.setData(next);
        onChanged();
      }}
    />
  );
}

interface ExamEditorProps {
  defaults: ExamDefaults | null;
  exam: StaffExam | null;
  onBack: () => void;
  onUpdated: (exam: StaffExam) => void;
  onCreated?: (exam: StaffExam) => void;
}

/** A new exam opens on the proctoring rules; a draft — on what is left to finish. */
function initialStep(exam: StaffExam | null, basicsDone: boolean): ExamStep {
  if (!exam) return "rules";
  if (exam.status !== "DRAFT") return "participants";
  return basicsDone ? "participants" : "basics";
}

function ExamEditor({ exam, defaults, onBack, onUpdated, onCreated }: ExamEditorProps) {
  const { t } = useTranslation();
  const prefix = useId();
  const formId = `${prefix}-form`;
  const mounted = useMounted();
  // Надзор (комиссия) читает назначения всех экзаменов, но не меняет их (сервер: 403).
  const oversee = useCan(PERMISSIONS.examsOversee);
  const canManage = exam ? Boolean(exam.can_manage) : true;
  const editable = exam === null || (canManage && exam.status === "DRAFT");
  const [form, setForm] = useState<ExamFormState>(() => {
    if (exam) return examFormFromExam(exam);
    const base = emptyExamForm();
    if (!defaults) return base;
    return { ...base, ...defaults, duration: String(defaults.duration), maxAttempts: String(defaults.maxAttempts) };
  });
  const [save, setSave] = useState<ExamSaveState>({ busy: false, errors: [], error: null, saved: false, dirty: false });
  const savedForm = useMemo(() => (exam ? examFormFromExam(exam) : null), [exam]);
  const policy = useExamPolicy(exam?.id ?? null, editable ? form.policyId : exam?.policy_id ?? "");
  const canSeeAssignments = exam !== null && (canManage || oversee);
  const assignments = useAsyncData(
    (signal) => request<Page<AssignmentRow>>(`/exams/${exam?.id ?? ""}/assignments?limit=1&offset=0`, { signal }),
    [exam?.id],
    canSeeAssignments,
  );
  const assigned = canSeeAssignments ? assignments.data?.total ?? null : null;
  const basicsDone = Boolean(exam && savedForm && exam.questions.length > 0 && examFormProblems(savedForm).errors.length === 0);
  const [step, setStep] = useState<ExamStep>(() => initialStep(exam, basicsDone));
  // A new exam: the rules count as done once the author has moved past them (nothing is saved yet).
  const [rulesSeen, setRulesSeen] = useState(false);
  const goTo = (next: ExamStep) => {
    if (step === "rules") setRulesSeen(true);
    setStep(next);
  };
  const states: Record<ExamStep, StepState> = {
    rules: exam || rulesSeen ? "done" : "todo",
    basics: basicsDone ? "done" : "todo",
    participants: (assigned ?? 0) > 0 ? "done" : "todo",
    publication: exam && exam.status !== "DRAFT" ? "done" : "todo",
  };
  const locked = exam === null ? { participants: true, publication: true } : {};
  const { warnings } = examFormProblems(form);

  const change = (patch: Partial<ExamFormState>) => {
    setForm((current) => ({ ...current, ...patch }));
    setSave((current) => ({ ...current, saved: false, dirty: true }));
  };

  const submit = async (event?: FormEvent<HTMLFormElement>) => {
    event?.preventDefault();
    if (save.busy) return;
    const check = examFormProblems(form);
    if (check.errors.length) {
      setSave((current) => ({ ...current, errors: check.errors, error: null, saved: false }));
      setStep(stepOf(check.errors[0]));
      return;
    }
    setSave((current) => ({ ...current, busy: true, errors: [], error: null, saved: false }));
    try {
      const payload = examFormToPayload(form);
      const result = exam
        ? await sendJson<StaffExam>(`/exams/${exam.id}`, "PATCH", payload)
        : await sendJson<StaffExam>("/exams", "POST", payload);
      if (!mounted.current) return;
      setSave({ busy: false, errors: [], error: null, saved: true, dirty: false });
      if (exam) onUpdated(result);
      else onCreated?.(result);
    } catch (cause) {
      if (!mounted.current) return;
      const fromServer = problemsOf(cause);
      setSave((current) => ({ ...current, busy: false, errors: fromServer, error: fromServer.length ? null : cause }));
      if (fromServer.length) setStep(stepOf(fromServer[0]));
    }
  };

  const index = EXAM_STEPS.indexOf(step);
  const next = EXAM_STEPS[index + 1] as ExamStep | undefined;
  const nextAllowed = next !== undefined && !(locked as Partial<Record<ExamStep, boolean>>)[next];
  const title = exam ? exam.title : t("authoring.exams.newTitle");
  const header = (
    <header className="ap-page-head">
      <div className="ap-head-text">
        <Crumbs title={exam ? exam.title : t("adminUi.exam.crumbNew")} onBack={onBack} />
        <div className="workspace-title">
          <h1>{title}</h1>
          {exam && <StatusBadge kind="exam" value={exam.status} />}
          {exam && !canManage && <span className="badge neutral">○ {t("authoring.exams.readOnly")}</span>}
          {editable && save.dirty && <span className="badge warning">{t("adminUi.exam.unsaved")}</span>}
        </div>
      </div>
      <div className="page-actions">
        {!exam && (
          <>
            <button type="button" className="secondary" onClick={onBack} disabled={save.busy}>
              {t("common.cancel")}
            </button>
            <button type="submit" className={step === "basics" ? "btn btn-primary" : "secondary"} disabled={save.busy}>
              {save.busy ? t("common.loading") : t("authoring.exams.createDraft")}
            </button>
          </>
        )}
        {exam && editable && (step === "basics" || step === "rules") && (
          <button type="submit" form={formId} className="secondary" disabled={save.busy}>
            {save.busy ? t("common.loading") : t("authoring.exams.save")}
          </button>
        )}
        {nextAllowed && next && (
          <button type="button" className="btn btn-primary" onClick={() => goTo(next)}>
            {t("adminUi.exam.next", { step: t(`adminUi.exam.steps.${next}`) })}
            <Icon name="chevronRight" size={18} />
          </button>
        )}
      </div>
    </header>
  );

  let panel = null;
  if (step === "basics" || step === "rules") {
    if (editable) {
      panel = (
        <ExamForm
          exam={exam}
          form={form}
          onChange={change}
          step={step}
          save={save}
          warnings={warnings}
          policy={policy}
          embedded={exam === null}
          id={formId}
          onSubmit={(event) => void submit(event)}
        />
      );
    } else if (exam && savedForm) {
      panel = step === "basics" ? <ExamOverview exam={exam} /> : <ExamRulesFields form={savedForm} policy={policy} />;
    }
  } else if (step === "participants" && exam) {
    panel = <ExamParticipants exam={exam} canSeeAssignments={canSeeAssignments} canManage={canManage} onAssignmentsChanged={assignments.reload} />;
  } else if (step === "publication" && exam) {
    panel = <ExamActions exam={exam} onChanged={onUpdated} assigned={assigned} dirty={save.dirty} canManage={canManage} />;
  }

  const body = (
    <>
      {header}
      <ExamStepBar value={step} onChange={goTo} states={states} disabled={locked} idPrefix={prefix} />
      <div role="tabpanel" id={`${prefix}-panel-${step}`} aria-labelledby={`${prefix}-tab-${step}`} className="ap-step-panel">
        {panel}
      </div>
    </>
  );
  return (
    <section className="exam-workspace ap-exam">
      {exam ? (
        body
      ) : (
        <form className="exam-form" id={formId} onSubmit={(event) => void submit(event)} noValidate>
          {body}
        </form>
      )}
    </section>
  );
}
