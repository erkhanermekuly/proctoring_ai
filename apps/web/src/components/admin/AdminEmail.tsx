import { useState } from "react";
import { useTranslation } from "react-i18next";
import { api, auth, ApiError } from "../../api";
import { useAsyncData } from "../../hooks/useAsyncData";
import { describeError } from "../../lib/errors";
import { Alert } from "../Alert";

const url = "/organization-settings/email";
export function AdminEmail({ dirty }: { dirty: boolean }) {
  const { t } = useTranslation();
  const status = useAsyncData(
    (signal) =>
      api<{ email: string; demo: boolean; configured: boolean }>(url, {
        signal,
      }),
    [],
  );
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [sent, confirm] = useState(false);
  const [busy, lock] = useState(false);
  const [error, fail] = useState("");
  if (status.error)
    return <Alert tone="error">{describeError(status.error, t)}</Alert>;
  const data = status.data;
  if (!data) return null;
  return (
    <section>
      <h2>{t("individual.account")}</h2>
      <p style={{ overflowWrap: "anywhere" }}>{data.email}</p>
      {data.demo ? (
        <p>{t("individual.demo")}</p>
      ) : (
        <details>
          <summary>{t("individual.change")}</summary>
          <p>{t("individual.instructions")}</p>
          {!data.configured && <p role="status">{t("individual.mail")}</p>}
          {dirty && <p>{t("adminUi.exam.unsaved")}</p>}
          <form
            onSubmit={async (e) => {
              e.preventDefault();
              if (busy || dirty || !data.configured) return;
              lock(true);
              fail("");
              try {
                await api(url + (sent ? "/confirm" : "/request"), {
                  method: "POST",
                  body: JSON.stringify(
                    sent ? { email, code } : { email, password },
                  ),
                });
                if (sent) {
                  await auth.logout();
                  window.location.reload();
                } else {
                  setPassword("");
                  confirm(true);
                }
              } catch (err) {
                fail(
                  err instanceof ApiError && err.code === "MFA_CODE_INVALID"
                    ? t("emailLogin.wrong")
                    : describeError(err, t),
                );
              } finally {
                lock(false);
              }
            }}
          >
            <fieldset disabled={busy || dirty || !data.configured}>
              <div className="org-grid">
                <label>
                  {t("individual.new")}
                  <input
                    type="email"
                    autoComplete="email"
                    required
                    maxLength={254}
                    readOnly={sent}
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                  />
                </label>
                {sent ? (
                  <label>
                    {t("emailLogin.code")}
                    <input
                      required
                      autoComplete="one-time-code"
                      pattern="[0-9]{6}"
                      inputMode="numeric"
                      maxLength={6}
                      value={code}
                      onChange={(e) => setCode(e.target.value)}
                    />
                  </label>
                ) : (
                  <label>
                    {t("individual.password")}
                    <input
                      type="password"
                      required
                      autoComplete="current-password"
                      maxLength={128}
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                    />
                  </label>
                )}
              </div>
              {sent && <p role="status">{t("individual.sent")}</p>}
              {error && <Alert tone="error">{error}</Alert>}
              <div className="org-buttons">
                <button type="submit">
                  {t(sent ? "individual.change" : "emailLogin.send")}
                </button>
                {sent && (
                  <button
                    type="button"
                    className="link"
                    onClick={() => {
                      confirm(false);
                      setCode("");
                      fail("");
                    }}
                  >
                    {t("controls.undo")}
                  </button>
                )}
              </div>
            </fieldset>
          </form>
        </details>
      )}
    </section>
  );
}
