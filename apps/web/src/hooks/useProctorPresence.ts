import { useEffect } from "react";

import { sendJson } from "../lib/exams/http";
import { uuid } from "../lib/uuid";

const HEARTBEAT_MS = 15_000;

/**
 * Присутствие проверяющего на экране попытки (`POST /sessions/{id}/watch`): студент видит
 * «проктор наблюдает», пока экран открыт — heartbeat каждые 15 с, `active: false` при закрытии;
 * у студента уведомление гаснет через 45 с без heartbeat. Сбой запроса разбору не мешает.
 */
export function useProctorPresence(sessionId: string | null, enabled: boolean): void {
  useEffect(() => {
    if (!sessionId || !enabled) return;
    const viewerId = uuid();
    const send = (active: boolean) =>
      sendJson(`/sessions/${sessionId}/watch`, "POST", { viewer_id: viewerId, active }).catch(() => undefined);
    void send(true);
    const timer = setInterval(() => void send(true), HEARTBEAT_MS);
    return () => {
      clearInterval(timer);
      void send(false);
    };
  }, [sessionId, enabled]);
}
