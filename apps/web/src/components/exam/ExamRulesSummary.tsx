import { useTranslation } from "react-i18next";

import { offlineRule } from "../../exam/attemptRules";
import type { SessionDetail } from "../../lib/types";
import { ExamRulesDetails } from "./ExamRulesDetails";

/**
 * Reminder of the rules right before the start (timer starts on the server). The attempt
 * exists here, so the policy fixed for it is known: the long connection loss rule is shown.
 */
export function ExamRulesSummary({ detail, flat = false }: { detail: SessionDetail; flat?: boolean }) {
  const { t } = useTranslation();
  return (
    <section className={flat ? "student-subsection rules-summary" : "content-card step-card rules-summary"} aria-labelledby="rules-summary-title">
      <h3 id="rules-summary-title">{t("delivery.rules.title")}</h3>
      <ExamRulesDetails
        exam={detail.exam}
        extraMinutes={detail.extra_time_minutes ?? 0}
        questionCount={detail.exam.question_count}
        offline={offlineRule(detail.proctoring)}
      />
      <p className="muted">{t("delivery.rules.timerNote")}</p>
    </section>
  );
}
