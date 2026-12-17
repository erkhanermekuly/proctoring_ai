import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";

import { SESSION_MESSAGE_EVENT } from "../../hooks/useExamSession";
import { applyPresence, prunePresence, type PresenceMap } from "../../lib/proctorPresence";
import type { SocketMessage } from "../../lib/sessionSocket";
import { Icon } from "../Icon";

const PRUNE_MS = 10_000;

/**
 * «Проктор наблюдает за вашей попыткой»: проверяющий открыл экран этой попытки (WS
 * `proctor.watching` с heartbeat). Наблюдение никогда не скрывается от студента; живой просмотр
 * камеры показывается отдельно (`LiveViewResponder`).
 */
export function ProctorPresenceNotice({ sessionId }: { sessionId: string }) {
  const { t } = useTranslation();
  const [watchers, setWatchers] = useState<PresenceMap>(() => new Map());

  useEffect(() => {
    const onMessage = (event: Event) => {
      const detail = (event as CustomEvent<{ sessionId: string; message: SocketMessage }>).detail;
      if (detail?.sessionId !== sessionId || detail.message.type !== "proctor.watching") return;
      setWatchers((current) => applyPresence(current, detail.message.payload, Date.now()));
    };
    window.addEventListener(SESSION_MESSAGE_EVENT, onMessage);
    const timer = setInterval(() => setWatchers((current) => prunePresence(current, Date.now())), PRUNE_MS);
    return () => {
      window.removeEventListener(SESSION_MESSAGE_EVENT, onMessage);
      clearInterval(timer);
    };
  }, [sessionId]);

  const names = [...watchers.values()].map((item) => item.name || t("student.watching.proctor"));
  if (names.length === 0) return null;
  return (
    <div className="live-watch-notice" role="status">
      <span className="live-watch-icon" aria-hidden="true">
        <Icon name="eye" size={20} />
      </span>
      <div>
        <b>{t("student.watching.title")}</b>
        <p>{t("student.watching.text", { names: names.join(", ") })}</p>
      </div>
    </div>
  );
}
