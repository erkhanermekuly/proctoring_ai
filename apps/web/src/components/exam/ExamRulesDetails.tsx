import { useTranslation } from "react-i18next";

import { formatDateTime } from "../../lib/format";
import type { OfflineRule, StudentExam } from "../../lib/types/delivery";

interface ExamRulesDetailsProps {
  exam: StudentExam;
  extraMinutes: number;
  questionCount?: number;
  attempts?: { used: number; max: number };
  /** Long connection loss rule of the attempt's policy; known only once the attempt exists. */
  offline?: OfflineRule | null;
}

/** Rules of an exam for the student: window, time incl. extra time, devices, materials. */
export function ExamRulesDetails({ exam, extraMinutes, questionCount, attempts, offline }: ExamRulesDetailsProps) {
  const { t, i18n } = useTranslation();
  const devices = [
    { key: "camera", required: exam.requires_camera },
    { key: "microphone", required: exam.requires_microphone },
    { key: "screen", required: exam.requires_screen_share },
    { key: "identity", required: exam.requires_identity_check },
  ];
  const total = exam.duration_minutes + extraMinutes;
  const offlineText = !offline
    ? null
    : offline.action === "TERMINATE"
      ? offline.terminateMinutes
        ? t("delivery.rules.offlineRule.TERMINATE", { minutes: offline.terminateMinutes })
        : t("delivery.rules.offlineRule.TERMINATE_DEFAULT")
      : offline.action === "PAUSE"
        ? t("delivery.rules.offlineRule.PAUSE")
        : t("delivery.rules.offlineRule.CONTINUE");
  return (
    <dl className="summary-list rules-list">
      <dt>{t("delivery.rules.window")}</dt>
      <dd>
        {formatDateTime(exam.starts_at, i18n.language)} — {formatDateTime(exam.ends_at, i18n.language)}
      </dd>
      <dt>{t("delivery.rules.duration")}</dt>
      <dd>
        {extraMinutes > 0
          ? t("delivery.rules.durationExtra", { base: exam.duration_minutes, extra: extraMinutes, total })
          : t("delivery.rules.durationPlain", { minutes: exam.duration_minutes })}
      </dd>
      {questionCount !== undefined && (
        <>
          <dt>{t("delivery.rules.questions")}</dt>
          <dd>{questionCount}</dd>
        </>
      )}
      {attempts && (
        <>
          <dt>{t("delivery.rules.attempts")}</dt>
          <dd>{t("exam.attemptsUsed", { used: attempts.used, max: attempts.max })}</dd>
        </>
      )}
      <dt>{t("delivery.rules.devices")}</dt>
      <dd>
        <ul className="rules-devices">
          {devices.map((device) => (
            <li key={device.key}>
              <span aria-hidden="true">{device.required ? "●" : "○"}</span> {t(`delivery.rules.device.${device.key}`)}:{" "}
              {device.required ? t("delivery.rules.required") : t("delivery.rules.notRequired")}
            </li>
          ))}
        </ul>
      </dd>
      <dt>{t("delivery.rules.materials")}</dt>
      <dd className="rules-materials">{exam.allowed_materials?.trim() ? exam.allowed_materials : t("delivery.rules.materialsNone")}</dd>
      <dt>{t("delivery.rules.results")}</dt>
      <dd>{t(`delivery.rules.visibility.${exam.results_visibility}`, { defaultValue: t("delivery.rules.visibility.AFTER_GRADING") })}</dd>
      {offlineText && (
        <>
          <dt>{t("delivery.rules.offline")}</dt>
          <dd data-testid="rules-offline">{offlineText}</dd>
        </>
      )}
    </dl>
  );
}
