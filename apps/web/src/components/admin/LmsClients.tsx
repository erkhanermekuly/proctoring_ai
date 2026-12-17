import { useId, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";

import { api } from "../../api";
import { useAsyncData } from "../../hooks/useAsyncData";
import { describeError } from "../../lib/errors";
import { formatDateTime } from "../../lib/format";
import { timeoutSignal } from "../../lib/time";
import { useMountedRef } from "../account/useMountedRef";
import { Alert } from "../Alert";
import { EmptyState } from "../EmptyState";

/** Ключ API LMS (MOOC): сервер — app/lms_api.py, секрет в списке не отдаётся. */
interface LmsClient {
  id: string;
  name: string;
  client_key: string;
  callback_url: string | null;
  return_origins: string[];
  is_active: boolean;
  created_at: string;
  last_used_at: string | null;
}

interface LmsClientSecret {
  client: LmsClient;
  secret: string;
}

/** Ключ и секрет показываются один раз (при выдаче и смене секрета) — их вводят в настройках LMS. */
function SecretBox({ issued, onClose }: { issued: LmsClientSecret; onClose: () => void }) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState<string | null>(null);
  const copy = async (label: string, value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(label);
    } catch {
      /* clipboard unavailable: the value stays visible */
    }
  };
  return (
    <div className="ap-card ap-lms-secret" role="status">
      <h3 className="ap-card-title">{t("lms.clients.secretTitle", { name: issued.client.name })}</h3>
      <dl className="ap-int-facts">
        <div className="ap-fact">
          <dt>{t("lms.clients.key")}</dt>
          <dd className="secret-row">
            <code>{issued.client.client_key}</code>
            <button type="button" className="secondary small" onClick={() => void copy("key", issued.client.client_key)}>
              {copied === "key" ? t("lms.clients.copied") : t("lms.clients.copy")}
            </button>
          </dd>
        </div>
        <div className="ap-fact">
          <dt>{t("lms.clients.secret")}</dt>
          <dd className="secret-row">
            <code className="temporary-password">{issued.secret}</code>
            <button type="button" className="secondary small" onClick={() => void copy("secret", issued.secret)}>
              {copied === "secret" ? t("lms.clients.copied") : t("lms.clients.copy")}
            </button>
          </dd>
        </div>
      </dl>
      <p className="muted">{t("lms.clients.secretOnce")}</p>
      <div className="button-row">
        <button type="button" className="btn btn-primary" onClick={onClose}>
          {t("lms.clients.secretDone")}
        </button>
      </div>
    </div>
  );
}

/**
 * Ключи API для LMS (MOOC): выдать, отключить/включить, сменить секрет. Отключённый ключ сразу
 * закрывает доступ — LMS получает ошибку LMS_CLIENT_DISABLED и показывает её у себя.
 */
export function LmsClients() {
  const { t } = useTranslation();
  const ids = { title: useId(), name: useId(), callback: useId(), callbackHint: useId(), origin: useId() };
  const clients = useAsyncData(
    (signal) => api<LmsClient[]>("/integrations/lms/clients", { signal: timeoutSignal(undefined, signal) }),
    [],
  );
  const [issued, setIssued] = useState<LmsClientSecret | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [confirmRotate, setConfirmRotate] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);
  const mounted = useMountedRef();

  const run = async (key: string, action: () => Promise<void>) => {
    setBusy(key);
    setError(null);
    try {
      await action();
      clients.reload();
    } catch (cause) {
      if (mounted.current) setError(cause);
    } finally {
      if (mounted.current) setBusy(null);
    }
  };

  const create = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    const origin = String(data.get("origin") || "").trim();
    void run("create", async () => {
      const result = await api<LmsClientSecret>("/integrations/lms/clients", {
        method: "POST",
        body: JSON.stringify({
          name: data.get("name"),
          callback_url: String(data.get("callback") || "").trim() || null,
          return_origins: origin ? [origin] : [],
        }),
        signal: timeoutSignal(),
      });
      if (!mounted.current) return;
      form.reset();
      setIssued(result);
    });
  };

  const toggle = (item: LmsClient) =>
    run(item.id, async () => {
      await api(`/integrations/lms/clients/${item.id}`, {
        method: "PATCH",
        body: JSON.stringify({ is_active: !item.is_active }),
        signal: timeoutSignal(),
      });
    });

  const rotate = (item: LmsClient) =>
    run(item.id, async () => {
      const result = await api<LmsClientSecret>(`/integrations/lms/clients/${item.id}/rotate-secret`, {
        method: "POST",
        signal: timeoutSignal(),
      });
      if (!mounted.current) return;
      setConfirmRotate(null);
      setIssued(result);
    });

  const list = clients.data ?? [];
  return (
    <section className="ap-card" aria-labelledby={ids.title}>
      <div className="ap-card-head">
        <h2 className="ap-card-title" id={ids.title}>
          {t("lms.clients.title")} <span className="count">{list.length}</span>
        </h2>
      </div>
      <p className="ap-card-note">{t("lms.clients.intro")}</p>
      {issued && <SecretBox issued={issued} onClose={() => setIssued(null)} />}
      {clients.error !== null && <Alert tone="error">{describeError(clients.error, t)}</Alert>}
      {error !== null && <Alert tone="error">{describeError(error, t)}</Alert>}
      {clients.loading && !clients.data && (
        <p className="muted" role="status">
          {t("common.loading")}
        </p>
      )}
      {clients.data && list.length === 0 && <EmptyState compact text={t("lms.clients.none")} />}
      {list.length > 0 && (
        <ul className="ap-connections">
          {list.map((item) => (
            <li key={item.id} className="ap-int-card">
              <div className="ap-int-head">
                <span className="ap-int-logo moodle" aria-hidden="true">
                  M
                </span>
                <div className="ap-int-title">
                  <b>{item.name}</b>
                  <small>
                    <code>{item.client_key}</code>
                  </small>
                </div>
                <span className={`ap-int-status ${item.is_active ? "on" : "off"}`}>
                  <span className="ap-status-dot" aria-hidden="true" />
                  {item.is_active ? t("lms.clients.active") : t("lms.clients.disabled")}
                </span>
              </div>
              <dl className="ap-int-facts">
                <div className="ap-fact">
                  <dt>{t("lms.clients.callback")}</dt>
                  <dd>{item.callback_url ? <code className="ap-endpoint">{item.callback_url}</code> : t("lms.clients.pullOnly")}</dd>
                </div>
                <div className="ap-fact">
                  <dt>{t("lms.clients.origins")}</dt>
                  <dd>{item.return_origins.length ? item.return_origins.join(", ") : "—"}</dd>
                </div>
                <div className="ap-fact">
                  <dt>{t("lms.clients.lastUsed")}</dt>
                  <dd>{item.last_used_at ? formatDateTime(item.last_used_at) : t("lms.clients.never")}</dd>
                </div>
              </dl>
              {!item.is_active && <p className="ap-card-note">{t("lms.clients.disabledNote")}</p>}
              <div className="button-row">
                <button
                  type="button"
                  className={item.is_active ? "tonal" : "btn btn-primary"}
                  disabled={busy !== null}
                  onClick={() => void toggle(item)}
                >
                  {item.is_active ? t("lms.clients.deactivate") : t("lms.clients.activate")}
                </button>
                {confirmRotate === item.id ? (
                  <>
                    <span className="muted">{t("lms.clients.rotateConfirm")}</span>
                    <button type="button" className="btn btn-primary" disabled={busy !== null} onClick={() => void rotate(item)}>
                      {t("lms.clients.rotateYes")}
                    </button>
                    <button type="button" className="tonal" onClick={() => setConfirmRotate(null)}>
                      {t("lms.clients.cancel")}
                    </button>
                  </>
                ) : (
                  <button type="button" className="tonal" disabled={busy !== null} onClick={() => setConfirmRotate(item.id)}>
                    {t("lms.clients.rotate")}
                  </button>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}
      <form className="ap-stack ap-integration-form" onSubmit={create}>
        <h3 className="ap-card-title">{t("lms.clients.issue")}</h3>
        <div className="field">
          <label htmlFor={ids.name}>{t("lms.clients.name")}</label>
          <input id={ids.name} name="name" required minLength={2} maxLength={255} placeholder="MOOC" />
        </div>
        <div className="field">
          <label htmlFor={ids.callback}>{t("lms.clients.callback")}</label>
          <input
            id={ids.callback}
            name="callback"
            type="url"
            maxLength={1000}
            placeholder="https://lms.example.edu/api/integrations/proctoring/events"
            aria-describedby={ids.callbackHint}
          />
          <small id={ids.callbackHint}>{t("lms.clients.callbackHint")}</small>
        </div>
        <div className="field">
          <label htmlFor={ids.origin}>{t("lms.clients.origin")}</label>
          <input id={ids.origin} name="origin" type="url" placeholder="https://lms.example.edu" />
        </div>
        <div className="button-row">
          <button type="submit" className="btn btn-primary" disabled={busy !== null}>
            {busy === "create" ? t("common.loading") : t("lms.clients.issueButton")}
          </button>
        </div>
      </form>
    </section>
  );
}
