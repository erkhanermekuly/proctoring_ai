import { useId, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";

import { useAsyncData } from "../../hooks/useAsyncData";
import { describeError } from "../../lib/errors";
import { formatDateTime } from "../../lib/format";
import { Alert } from "../Alert";
import { fetchMessages, sendMessage } from "./monitoringApi";

interface MessagePanelProps {
  sessionId: string;
  canSend: boolean;
  active: boolean;
  /** Меняется при WS proctor.message / acknowledged — история перечитывается. */
  version: number;
}

/** Нейтральные сообщения студенту (ТЗ §9) и история с отметкой о прочтении. */
export function MessagePanel({ sessionId, canSend, active, version }: MessagePanelProps) {
  const { t, i18n } = useTranslation();
  const history = useAsyncData((signal) => fetchMessages(sessionId, signal), [sessionId, version]);
  const [body, setBody] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [sent, setSent] = useState(false);
  const bodyId = useId();
  const hintId = useId();

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!body.trim()) return;
    setBusy(true);
    setError(null);
    setSent(false);
    try {
      await sendMessage(sessionId, body.trim());
      setBody("");
      setSent(true);
      history.reload();
    } catch (cause) {
      setError(cause);
    } finally {
      setBusy(false);
    }
  };

  const messages = history.data ?? [];
  return (
    <section className="content-card" data-live-section="message">
      <div className="card-heading">
        <div>
          <h3>{t("monitoring.control.messagesTitle")}</h3>
          <p>{t("monitoring.control.messagesHint")}</p>
        </div>
        <span className="count">{messages.length}</span>
      </div>
      {messages.length > 0 && (
        <ul className="message-history">
          {messages.map((message) => (
            <li key={message.id}>
              <p>{message.body}</p>
              <small className="muted">
                {formatDateTime(message.created_at, i18n.language)}
                {message.sender_name ? ` · ${message.sender_name}` : ""} ·{" "}
                {message.acknowledged_at
                  ? t("monitoring.control.acknowledged", { time: formatDateTime(message.acknowledged_at, i18n.language) })
                  : t("monitoring.control.notAcknowledged")}
              </small>
            </li>
          ))}
        </ul>
      )}
      {canSend && active && (
        <form className="inline-form" onSubmit={(event) => void submit(event)}>
          <div className="field">
            <label htmlFor={bodyId}>{t("monitoring.control.messageLabel")}</label>
            <textarea
              id={bodyId}
              data-live-focus="message"
              value={body}
              onChange={(event) => setBody(event.target.value)}
              rows={2}
              maxLength={1000}
              aria-describedby={hintId}
              required
            />
            <small id={hintId}>{t("monitoring.control.messageHint")}</small>
          </div>
          {error !== null && <Alert tone="error">{describeError(error, t)}</Alert>}
          {sent && <Alert tone="success">{t("monitoring.control.messageSent")}</Alert>}
          <button type="submit" className="secondary" disabled={busy || !body.trim()}>
            {busy ? t("common.loading") : t("monitoring.control.send")}
          </button>
        </form>
      )}
      {history.error !== null && <Alert tone="error">{describeError(history.error, t)}</Alert>}
    </section>
  );
}
