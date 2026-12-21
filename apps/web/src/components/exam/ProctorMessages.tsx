import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { api, isAbortError } from "../../api";
import { SESSION_MESSAGE_EVENT } from "../../hooks/useExamSession";
import { formatTime } from "../../lib/format";
import type { SocketMessage } from "../../lib/sessionSocket";
import type { StudentIdentityStatus, StudentMessage } from "../../lib/types/proctoring";
import { requestSignal } from "../../proctoring/net";
import { isLocalAttempt } from "../../proctoring/sessionPolicy";
import { Alert } from "../Alert";
import { IdentityCheckStep } from "./IdentityCheckStep";

interface SessionMessageDetail {
  sessionId: string;
  message: SocketMessage;
}

/**
 * Сообщения проктора студенту (WS `proctor.message`, ретранслируется useExamSession событием
 * окна SESSION_MESSAGE_EVENT) и повторная съёмка для проверки личности, если её попросил
 * проверяющий (`session.notice IDENTITY_RECAPTURE_REQUIRED`). После перезагрузки страницы
 * всё догружается запросами. Формулировки нейтральные.
 */
interface ProctorMessagesProps {
  sessionId: string;
  /** Size limit of the identity photo (`exam.limits.identity_check_max_bytes`). */
  identityMaxBytes?: number;
}

export function ProctorMessages({ sessionId, identityMaxBytes }: ProctorMessagesProps) {
  const { t, i18n } = useTranslation();
  const [messages, setMessages] = useState<StudentMessage[]>([]);
  const [recapture, setRecapture] = useState(false);
  const [recaptured, setRecaptured] = useState(false);
  const mounted = useRef(true);

  const load = useCallback(
    async (signal?: AbortSignal) => {
      try {
        const [list, identity] = await Promise.all([
          api<StudentMessage[]>(`/me/sessions/${sessionId}/messages`, { signal: requestSignal(undefined, signal) }),
          api<StudentIdentityStatus>(`/me/sessions/${sessionId}/identity-status`, { signal: requestSignal(undefined, signal) }),
        ]);
        if (!mounted.current) return;
        setMessages(list);
        // LOCAL_ONLY: снимок на сервер не отправляется никогда — повторная съёмка не предлагается.
        setRecapture(identity.recapture_required && !isLocalAttempt(sessionId));
      } catch (cause) {
        if (!isAbortError(cause)) {
          /* сообщения — вспомогательная функция: экзамен продолжается без них */
        }
      }
    },
    [sessionId],
  );

  useEffect(() => {
    mounted.current = true;
    const controller = new AbortController();
    void load(controller.signal);
    return () => {
      mounted.current = false;
      controller.abort();
    };
  }, [load]);

  useEffect(() => {
    const onMessage = (event: Event) => {
      const detail = (event as CustomEvent<SessionMessageDetail>).detail;
      if (!detail || detail.sessionId !== sessionId) return;
      const { message } = detail;
      const payload = message.payload ?? {};
      if (message.type === "proctor.message" && typeof payload.id === "string" && typeof payload.body === "string") {
        const incoming: StudentMessage = {
          id: payload.id,
          body: payload.body,
          created_at: typeof payload.created_at === "string" ? payload.created_at : new Date().toISOString(),
          acknowledged_at: null,
        };
        setMessages((current) => (current.some((item) => item.id === incoming.id) ? current : [...current, incoming]));
      } else if (message.type === "socket.reconnected") {
        void load();
      } else if (message.type === "session.notice" && payload.code === "IDENTITY_RECAPTURE_REQUIRED") {
        setRecapture(true);
        setRecaptured(false);
      }
    };
    window.addEventListener(SESSION_MESSAGE_EVENT, onMessage);
    return () => window.removeEventListener(SESSION_MESSAGE_EVENT, onMessage);
  }, [sessionId, load]);

  const acknowledge = async (messageId: string) => {
    try {
      const updated = await api<StudentMessage>(`/me/sessions/${sessionId}/messages/${messageId}/ack`, {
        method: "POST",
        signal: requestSignal(),
      });
      if (mounted.current) setMessages((current) => current.map((item) => (item.id === messageId ? updated : item)));
    } catch {
      // Отметка о прочтении не критична: скрываем локально, сервер увидит её при следующей попытке.
      if (mounted.current) {
        setMessages((current) => current.map((item) => (item.id === messageId ? { ...item, acknowledged_at: new Date().toISOString() } : item)));
      }
    }
  };

  const unread = messages.filter((item) => !item.acknowledged_at);
  const read = messages.filter((item) => item.acknowledged_at);
  return (
    <div className="proctor-messages">
      {unread.map((message) => (
        <Alert key={message.id} tone="info" live="alert">
          <b>{t("proctoring.messages.fromProctor", { time: formatTime(message.created_at, i18n.language) })}</b>
          <p className="message-body">{message.body}</p>
          <button type="button" className="secondary small" onClick={() => void acknowledge(message.id)}>
            {t("proctoring.messages.ack")}
          </button>
        </Alert>
      ))}
      {read.length > 0 && (
        <details className="message-archive">
          <summary>{t("proctoring.messages.archive", { count: read.length })}</summary>
          <ul>
            {read.map((message) => (
              <li key={message.id}>
                <small className="muted">{formatTime(message.created_at, i18n.language)}</small> {message.body}
              </li>
            ))}
          </ul>
        </details>
      )}
      {recapture && (
        <IdentityCheckStep
          sessionId={sessionId}
          mode="recapture"
          maxBytes={identityMaxBytes}
          onDone={() => {
            setRecapture(false);
            setRecaptured(true);
          }}
        />
      )}
      {recaptured && <Alert tone="success">{t("proctoring.recapture.done")}</Alert>}
    </div>
  );
}
