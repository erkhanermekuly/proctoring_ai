import { useId, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";

import { api } from "../../api";
import { useMountedRef } from "../account/useMountedRef";
import { describeError } from "../../lib/errors";
import { timeoutSignal } from "../../lib/time";
import { Alert } from "../Alert";

const PROVIDERS = ["PLATONUS", "MOODLE", "LDAP", "OIDC", "SAML2"];

export function IntegrationForm({ onCreated }: { onCreated: () => void }) {
  const { t } = useTranslation();
  const ids = {
    provider: useId(),
    name: useId(),
    endpoint: useId(),
    endpointHint: useId(),
    secret: useId(),
    hint: useId(),
    title: useId(),
  };
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [message, setMessage] = useState("");
  const mounted = useMountedRef();

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    setBusy(true);
    setError(null);
    setMessage("");
    try {
      await api("/integrations", {
        method: "POST",
        body: JSON.stringify({
          provider: data.get("provider"),
          name: data.get("name"),
          endpoint: data.get("endpoint"),
          secret: data.get("secret") || null,
          config: {},
        }),
        signal: timeoutSignal(),
      });
      if (!mounted.current) return;
      form.reset();
      setMessage(t("integrations.saved"));
      onCreated();
    } catch (cause) {
      if (mounted.current) setError(cause);
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  return (
    <section className="ap-card" aria-labelledby={ids.title}>
      <h2 className="ap-card-title" id={ids.title}>
        {t("integrations.submit")}
      </h2>
      <form className="ap-stack ap-integration-form" onSubmit={(event) => void submit(event)}>
        <div className="field">
          <label htmlFor={ids.provider}>{t("integrations.provider")}</label>
          <select id={ids.provider} name="provider" defaultValue="PLATONUS">
            {PROVIDERS.map((provider) => (
              <option key={provider} value={provider}>
                {t(`integrations.providers.${provider}`, { defaultValue: provider })}
              </option>
            ))}
          </select>
        </div>
        <div className="field">
          <label htmlFor={ids.name}>{t("integrations.name")}</label>
          <input id={ids.name} name="name" required minLength={2} />
        </div>
        <div className="field">
          <label htmlFor={ids.endpoint}>{t("integrations.endpoint")}</label>
          <input
            id={ids.endpoint}
            name="endpoint"
            required
            maxLength={1000}
            placeholder={t("integrations.endpointPlaceholder")}
            aria-describedby={ids.endpointHint}
          />
          <small id={ids.endpointHint}>{t("integrations.endpointHint")}</small>
        </div>
        <div className="field">
          <label htmlFor={ids.secret}>{t("integrations.secret")}</label>
          <input id={ids.secret} name="secret" type="password" minLength={8} aria-describedby={ids.hint} autoComplete="off" />
          <small id={ids.hint}>{t("integrations.secretHint")}</small>
        </div>
        <div className="button-row">
          <button type="submit" className="btn btn-primary" disabled={busy}>
            {busy ? t("common.loading") : t("integrations.submit")}
          </button>
        </div>
      </form>
      {message && <Alert tone="success">{message}</Alert>}
      {error !== null && <Alert tone="error">{describeError(error, t)}</Alert>}
    </section>
  );
}
