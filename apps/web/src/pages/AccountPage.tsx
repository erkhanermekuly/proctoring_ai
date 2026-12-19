import { useTranslation } from "react-i18next";

import { api, type User } from "../api";
import { Alert } from "../components/Alert";
import { PageHeader } from "../components/PageHeader";
import { DeviceEnrollment } from "../components/account/DeviceEnrollment";
import { MfaManagement } from "../components/account/MfaManagement";
import { PasswordChangeForm } from "../components/account/PasswordChangeForm";
import { ProfileCard } from "../components/account/ProfileCard";
import { useAsyncData } from "../hooks/useAsyncData";
import { describeError } from "../lib/errors";
import { can } from "../lib/permissions";
import { timeoutSignal } from "../lib/time";
import "../styles/accounts.css";

/** Own account: profile, password change (ends other sessions), two-factor authentication, appearance. */
export function AccountPage() {
  const { t } = useTranslation();
  const me = useAsyncData((signal) => api<User>("/auth/me", { signal: timeoutSignal(undefined, signal) }), []);
  return (
    <>
      <PageHeader eyebrow={t("account.eyebrow")} title={t("account.title")} intro={t("account.intro")} />
      {me.error !== null && <Alert tone="error">{describeError(me.error, t)}</Alert>}
      {me.loading && !me.data && (
        <p className="muted" role="status">
          {t("common.loading")}
        </p>
      )}
      {me.data && (
        <div className="account-grid">
          <div>
            <ProfileCard user={me.data} />
            <section className="content-card">
              <h3>{t("account.password.title")}</h3>
              <p className="muted">{t("account.password.intro")}</p>
              <PasswordChangeForm relaxed={me.data.relaxed_dev_password} onChanged={me.reload} />
            </section>
          </div>
          <div>
            <MfaManagement email={me.data.email} />
            {/* LOCAL_ONLY: студент регистрирует устройство, сотрудник подтверждает его очно. */}
            {can(me.data, "sessions.self") && me.data.processing_profile === "LOCAL_ONLY" && <DeviceEnrollment owner={me.data.id} />}
          </div>
        </div>
      )}
    </>
  );
}
