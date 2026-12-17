import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

interface SyncAnnouncerProps {
  pending: number;
  conflicts: number;
  rejected: number;
  online: boolean;
}

type Summary = "saved" | "pending" | "offline" | "conflict" | "rejected";
const SETTLE_MS = 2_000;

/**
 * One polite live region for the whole exam: announces only stable, meaningful changes of
 * the save state (offline, conflict, rejected, "all saved again") — never every keystroke.
 */
export function SyncAnnouncer({ pending, conflicts, rejected, online }: SyncAnnouncerProps) {
  const { t } = useTranslation();
  const [message, setMessage] = useState("");
  const last = useRef<Summary>("saved");
  const summary: Summary = !online ? "offline" : conflicts > 0 ? "conflict" : rejected > 0 ? "rejected" : pending > 0 ? "pending" : "saved";

  useEffect(() => {
    if (summary === "pending") return;
    const timer = setTimeout(() => {
      if (summary === last.current) return;
      last.current = summary;
      setMessage(t(`delivery.announce.${summary}`, { count: summary === "rejected" ? rejected : conflicts }));
    }, SETTLE_MS);
    return () => clearTimeout(timer);
  }, [summary, rejected, conflicts, t]);

  return (
    <div className="sr-only" role="status" aria-live="polite" aria-atomic="true">
      {message}
    </div>
  );
}
