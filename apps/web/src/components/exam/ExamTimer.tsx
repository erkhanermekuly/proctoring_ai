import { useTranslation } from "react-i18next";

import { formatDuration } from "../../lib/time";
import { Icon } from "../Icon";

interface ExamTimerProps {
  remainingMs: number;
  /** Threshold crossed (300000, 60000, 0) or null; announced once per threshold. */
  warning: number | null;
}

/**
 * Server-driven countdown. The timer element carries the remaining time in its accessible
 * name (not only a static label), is not live (no announcement every second), and the
 * 5-minute / 1-minute / deadline thresholds are announced once through a polite region.
 */
export function ExamTimer({ remainingMs, warning }: ExamTimerProps) {
  const { t } = useTranslation();
  const unknown = !Number.isFinite(remainingMs);
  const critical = !unknown && remainingMs <= 60_000;
  const warn = !unknown && remainingMs <= 5 * 60_000;
  const shown = unknown ? t("exam.timer.unknown") : formatDuration(remainingMs);
  const announcement =
    warning === 0
      ? t("exam.timer.deadline")
      : warning === 60_000
        ? t("exam.timer.warning1")
        : warning === 300_000
          ? t("exam.timer.warning5")
          : "";
  const note = critical ? t("exam.timer.warning1") : warn ? t("exam.timer.warning5") : null;
  return (
    <div className={`exam-timer${critical ? " critical" : warn ? " warning" : ""}`} title={note ?? undefined}>
      <Icon name={warn && !unknown ? "warning" : "clock"} size={18} strokeWidth={2} />
      <strong role="timer" aria-live="off" aria-label={t("delivery.timer.remaining", { time: shown })}>
        {shown}
      </strong>
      {!unknown && <span className="timer-suffix">{t("student.runner.remaining")}</span>}
      <div className="sr-only" aria-live="polite" aria-atomic="true">
        {announcement}
      </div>
    </div>
  );
}
