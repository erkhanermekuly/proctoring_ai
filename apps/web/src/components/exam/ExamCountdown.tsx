import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";

import { formatDuration, type ServerClock } from "../../lib/time";

interface ExamCountdownProps {
  startsAt: string;
  clock: ServerClock;
  /** Called once when the server time reaches `startsAt`. */
  onReached: () => void;
}

/** Countdown to the exam start measured on the server clock, not the local one. */
export function ExamCountdown({ startsAt, clock, onReached }: ExamCountdownProps) {
  const { t } = useTranslation();
  const [remaining, setRemaining] = useState(() => clock.remainingTo(startsAt));

  useEffect(() => {
    let fired = false;
    const tick = () => {
      const left = clock.remainingTo(startsAt);
      setRemaining(left);
      if (left <= 0 && !fired) {
        fired = true;
        onReached();
      }
    };
    tick();
    const timer = setInterval(tick, 1_000);
    return () => clearInterval(timer);
  }, [startsAt, clock, onReached]);

  return (
    <p className="countdown" role="timer" aria-live="off" aria-label={t("delivery.rules.startsIn", { time: formatDuration(remaining) })}>
      {t("delivery.rules.startsIn", { time: formatDuration(remaining) })}
    </p>
  );
}
