import { useTranslation } from "react-i18next";

import { Icon, type IconName } from "../Icon";

export type ExamStep = "consent" | "systemCheck" | "identity" | "ready" | "inProgress" | "result";

interface StepIndicatorProps {
  steps: ExamStep[];
  current: ExamStep;
  /** Real per-step details (e.g. the system check results); a neutral text otherwise. */
  details?: Partial<Record<ExamStep, string | null>>;
}

const ICONS: Record<ExamStep, IconName> = {
  consent: "shieldCheck",
  systemCheck: "cpu",
  identity: "face",
  ready: "rules",
  inProgress: "exams",
  result: "results",
};

/**
 * Stepper card of the pre-exam flow: «Step N of M», a mint→indigo progress bar and the steps
 * as rows with icon tiles (done / current / to do). `ol.steps li[aria-current=step]` marks the
 * current step (also used by the e2e tests). State is given by the icon and by text, not only
 * by colour.
 */
export function StepIndicator({ steps, current, details = {} }: StepIndicatorProps) {
  const { t } = useTranslation();
  const currentIndex = Math.max(0, steps.indexOf(current));
  const percent = steps.length > 1 ? Math.round((currentIndex / (steps.length - 1)) * 100) : 100;
  return (
    <aside className="student-stepper" aria-label={t("student.stepper.label")}>
      <div className="student-stepper-progress">
        <div className="student-stepper-count">
          <span>{t("student.stepper.stepOf", { current: currentIndex + 1, total: steps.length })}</span>
        </div>
        <div className="progress mint" aria-hidden="true">
          <span style={{ width: `${Math.max(6, percent)}%` }} />
        </div>
      </div>
      <ol className="steps student-steps">
        {steps.map((step, index) => {
          const state = index < currentIndex ? "done" : index === currentIndex ? "current" : "todo";
          const detail = details[step] ?? t(`student.stepper.hint.${step}.${state}`);
          return (
            <li key={step} className={`student-step ${state}`} aria-current={state === "current" ? "step" : undefined}>
              <span className="student-step-icon" aria-hidden="true">
                <Icon name={state === "done" ? "check" : ICONS[step]} size={18} strokeWidth={2} />
              </span>
              <span className="student-step-text">
                <b>{t(`exam.steps.${step}`)}</b>
                <small>
                  <span className="sr-only">{t(`student.stepper.state.${state}`)}: </span>
                  {detail}
                </small>
              </span>
            </li>
          );
        })}
      </ol>
      <p className="student-stepper-note">{t("student.stepper.note")}</p>
    </aside>
  );
}
