import { useCallback, useEffect, useId, useRef, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";

import { ApiError, api, auth, type LoginResult, type User } from "../api";
import { Alert } from "../components/Alert";
import { Icon } from "../components/Icon";
import { LanguageSwitcher } from "../components/LanguageSwitcher";
import { AccountSetupFlow } from "../components/account/AccountSetupFlow";
import { EmailChallenge } from "../components/account/EmailChallenge";
import { MfaChallengeForm } from "../components/account/MfaChallengeForm";
import { useMountedRef } from "../components/account/useMountedRef";
import { DEMO_ACCOUNTS, DEMO_ORGANIZATION, type DemoAccount } from "../lib/demoLogin";
import { describeError } from "../lib/errors";
import { FIXED_ORGANIZATION } from "../lib/organization";
import { timeoutSignal } from "../lib/time";
import "../styles/accounts.css";
import { BrandMark } from "../components/BrandLogo";
import "../styles/login-split.css";

const ORGANIZATION_KEY = "proctoring.organization";

function storedOrganization(): string {
  try {
    return localStorage.getItem(ORGANIZATION_KEY) ?? "";
  } catch {
    return "";
  }
}

interface LoginPageProps {
  notice?: string | null;
  onSuccess: (user: User) => void;
}

type Step = { kind: "credentials" } | { kind: "mfa"; token: string } | { kind: "email"; token: string; initialEmail: string } | { kind: "admin"; email: string } | { kind: "setup"; user: User };

/**
 * Sign-in in the university MOOC look (dark campus panel + white form column): password → (MFA code)
 * → mandatory account setup (temporary password change, MFA enrollment, reference face photo) →
 * app. A session restored from the cookie with unfinished setup starts at the setup step. On a
 * demo stand «Быстрый вход» signs in to the demo accounts (lib/demoLogin.ts; off by default).
 */
export function LoginPage({ notice, onSuccess }: LoginPageProps) {
  const { t } = useTranslation();
  const ids = { organization: useId(), email: useId(), password: useId(), title: useId(), quick: useId() };
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>("");
  // Организация задана при сборке (lib/organization.ts) — поля нет; иначе её вводят на форме.
  const [organization, setOrganization] = useState(() => FIXED_ORGANIZATION || storedOrganization() || (DEMO_ACCOUNTS.length > 0 ? DEMO_ORGANIZATION : ""));
  // The organisation block is folded like before, but stays open until an organisation is known.
  const [organizationOpen, setOrganizationOpen] = useState(() => organization === "");
  const [showPassword, setShowPassword] = useState(false);
  const [step, setStep] = useState<Step>({ kind: "credentials" });
  const [leaving, setLeaving] = useState(false);
  const mounted = useMountedRef();
  const onSuccessRef = useRef(onSuccess);
  onSuccessRef.current = onSuccess;
  const restoreChecked = useRef(false);

  const finish = useCallback(async () => {
    const me = await api<User>("/auth/me", { signal: timeoutSignal() });
    if (!mounted.current) return;
    if (auth.pendingSetup()) setStep({ kind: "setup", user: me });
    else {
      // Форма гаснет (styles/login-split.css: .ds-auth.leaving), затем поднимается каркас приложения.
      setLeaving(true);
      await new Promise((resolve) => setTimeout(resolve, 420));
      if (mounted.current) onSuccessRef.current(me);
    }
  }, [mounted]);

  // Restored session (cookie) with unfinished setup → continue with the setup steps (once).
  useEffect(() => {
    if (restoreChecked.current || !auth.isAuthenticated() || !auth.pendingSetup()) return;
    restoreChecked.current = true;
    finish().catch((cause: unknown) => {
      if (mounted.current) setError(describeError(cause, t));
    });
  }, [finish, mounted, t]);

  // Session lost while on the setup steps (logout in another tab, revoked refresh).
  useEffect(
    () =>
      auth.onChange((authenticated) => {
        if (!authenticated && mounted.current) setStep({ kind: "credentials" });
      }),
    [mounted],
  );

  const handleResult = async (result: LoginResult, initialEmail = "") => {
    if (result.status === "mfa_required") {
      setStep(result.emailChallenge ? { kind: "email", token: result.mfaToken, initialEmail } : { kind: "mfa", token: result.mfaToken });
      return;
    }
    await finish();
  };

  const run = async (action: () => Promise<void>, onError?: (cause: unknown) => void) => {
    setBusy(true);
    setError("");
    try {
      await action();
    } catch (cause) {
      if (!mounted.current) return;
      if (onError) onError(cause);
      else setError(describeError(cause, t));
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  const signIn = (organizationSlug: string, email: string, password: string, devAdmin = false) =>
    run(
      async () => {
        const result = await auth.login(organizationSlug, email, password, devAdmin);
        try {
          localStorage.setItem(ORGANIZATION_KEY, organizationSlug.trim());
        } catch {
          /* optional convenience */
        }
        await handleResult(result, devAdmin ? email : "");
      },
      (cause) => {
        // 401 без кода — неверная пара логин/пароль; с кодом (истёкший пароль, блокировка в AD,
        // истёкший временный пароль) — понятное сообщение по коду.
        if (cause instanceof ApiError && cause.status === 401 && !cause.code) setError(t("auth.invalidCredentials"));
        else setError(describeError(cause, t));
      },
    );

  const submitCredentials = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    if (!organization.trim()) setOrganizationOpen(true);
    void signIn(organization, String(data.get("email") ?? ""), String(data.get("password") ?? ""));
  };

  const devRoles = import.meta.env.VITE_DEV_INSTANCE === "true"
    ? ["STUDENT", "TEACHER", "PROCTOR", "ADMINISTRATOR"]
    : [];
  const quickSignIn = (account: DemoAccount) => {
    setOrganization(DEMO_ORGANIZATION);
    void signIn(DEMO_ORGANIZATION, account.email, account.password);
  };

  const submitCode = (token: string, code: string) =>
    void run(
      async () => handleResult(await auth.verifyMfa(token, code)),
      (cause) => {
        if (cause instanceof ApiError && cause.code === "MFA_TOKEN_INVALID") {
          setStep({ kind: "credentials" });
          setError(t("auth.mfa.expired"));
        } else setError(describeError(cause, t));
      },
    );

  const signOut = () => {
    void auth.logout().finally(() => {
      if (mounted.current) setStep({ kind: "credentials" });
    });
  };

  return (
    <main className={`ds-auth${leaving ? " leaving" : ""}`}>
      {/* Раскладка как у входа в MOOC: слева тёмная панель с описанием, справа белая колонка с формой */}
      <aside className="ds-auth__panel">
        <div className="ds-auth__brand">
          <BrandMark size={64} className="ds-auth__logo" />
          <span className="ds-auth__brand-text">
            <b>{t("app.brand")}</b>
            <span>{t("brand.caption")}</span>
          </span>
        </div>
        <div className="ds-auth__intro">
          <p className="ds-auth__kicker">{t("brand.loginKicker")}</p>
          <p className="ds-auth__title">{t("brand.loginTitle")}</p>
          <p className="ds-auth__lead">{t("brand.loginLead")}</p>
        </div>
        <ul className="ds-auth__notes">
          <li>
            <Icon name="shield" size={20} />
            <span>
              <b>{t("brand.noteAiTitle")}</b>
              {t("auth.pointAi")}
            </span>
          </li>
          <li>
            <Icon name="eye" size={20} />
            <span>
              <b>{t("brand.noteRiskTitle")}</b>
              {t("auth.pointRisk")}
            </span>
          </li>
        </ul>
      </aside>

      <div className="ds-auth__main">
        <div className="ds-auth__bar">
          <span className="ds-auth__bar-brand">
            <BrandMark size={36} />
            <b>{t("app.brand")}</b>
          </span>
          <LanguageSwitcher compact />
        </div>
        <section className="ds-auth__form" aria-labelledby={ids.title}>
          {step.kind === "setup" ? (
            <div id={ids.title}>
              <AccountSetupFlow user={step.user} onComplete={onSuccess} onSignOut={signOut} />
              {error && <Alert tone="error">{error}</Alert>}
            </div>
          ) : step.kind === "admin" ? (
            <>
              <h1 id={ids.title} className="ds-auth__heading">{t("emailLogin.admin")}</h1>
              <p className="ds-auth__muted">{t(step.email ? "emailLogin.password" : "emailLogin.intro")}</p>
              <form className="auth-form" onSubmit={(e) => {
                e.preventDefault();
                const data = new FormData(e.currentTarget);
                if (!step.email) {
                  setStep({ kind: "admin", email: String(data.get("email")).trim() });
                  return;
                }
                void signIn("university", step.email, String(data.get("password")), true);
              }}>
                <div className="field">
                  <label htmlFor={ids.email}>{t("auth.email")}</label>
                  <input id={ids.email} type="email" name="email" autoComplete="username"
                    autoFocus required maxLength={254} readOnly={!!step.email} />
                </div>
                {step.email && <div className="field">
                  <label htmlFor={ids.password}>{t("auth.password")}</label>
                  <input id={ids.password} type="password" name="password" autoFocus
                    autoComplete="current-password" required maxLength={128} />
                </div>}
                {error && <Alert tone="error">{error}</Alert>}
                <button type="submit" className="auth-btn auth-btn--primary" disabled={busy}>
                  {t(busy ? "auth.submitting" : step.email ? "auth.signIn" : "common.next")}
                </button>
                <button type="button" className="link" disabled={busy}
                  onClick={() => { setError(""); setStep({kind:"credentials"}); }}>
                  {t("auth.mfa.back")}
                </button>
              </form>
            </>
          ) : step.kind === "email" ? (
            <EmailChallenge titleId={ids.title} token={step.token} initialEmail={step.initialEmail}
              onSuccess={finish} onBack={() => {setError(""); setStep({kind: "credentials"});}} />
          ) : step.kind === "mfa" ? (
            <>
              <h1 id={ids.title} className="ds-auth__heading">
                {t("auth.mfa.title")}
              </h1>
              <p className="ds-auth__muted">{t("auth.mfa.intro")}</p>
              <MfaChallengeForm
                busy={busy}
                error={error}
                onSubmit={(code) => submitCode(step.token, code)}
                onBack={() => {
                  setError("");
                  setStep({ kind: "credentials" });
                }}
              />
            </>
          ) : (
            <>
              <h1 id={ids.title} className="ds-auth__heading">
                {t("brand.welcome")}
              </h1>
              <p className="ds-auth__muted">{t("brand.welcomeIntro")}</p>
              {notice && <Alert tone="info">{notice}</Alert>}
              {devRoles.length > 0 && <p className="ds-auth__muted">{t("directory.labLogin")}</p>}
              <form className="auth-form" onSubmit={submitCredentials}>
                {!FIXED_ORGANIZATION && (
                  <details className="auth-org" open={organizationOpen} onToggle={(event) => setOrganizationOpen(event.currentTarget.open)}>
                    <summary>
                      {organization.trim() && !organizationOpen ? t("auth.organizationSummary", { name: organization.trim() }) : t("auth.organization")}
                    </summary>
                    <div className="field">
                      {/* The summary above is the visible caption; the label names the field. */}
                      <label htmlFor={ids.organization} className="sr-only">
                        {t("auth.organization")}
                      </label>
                      <input
                        id={ids.organization}
                        name="organization"
                        value={organization}
                        onChange={(event) => setOrganization(event.target.value)}
                        placeholder={t("auth.organizationPlaceholder")}
                        autoComplete="organization"
                        required
                        minLength={2}
                      />
                    </div>
                  </details>
                )}
                <div className="field">
                  <label htmlFor={ids.email}>
                    {t("auth.login")} <span className="auth-required" aria-hidden="true">*</span>
                  </label>
                  {/* Логин университета (Active Directory) или e-mail локальной учётной записи */}
                  <input
                    id={ids.email}
                    name="email"
                    type="text"
                    autoComplete="username"
                    autoCapitalize="none"
                    spellCheck={false}
                    maxLength={320}
                    placeholder={t("auth.loginPlaceholder")}
                    required
                  />
                </div>
                <div className="field">
                  <label htmlFor={ids.password}>
                    {t("auth.password")} <span className="auth-required" aria-hidden="true">*</span>
                  </label>
                  <div className="input-affix">
                    <input id={ids.password} name="password" type={showPassword ? "text" : "password"} autoComplete="current-password" required />
                    <button
                      type="button"
                      className="input-affix__btn"
                      onClick={() => setShowPassword((value) => !value)}
                      aria-label={showPassword ? t("auth.hidePassword") : t("auth.showPassword")}
                      aria-pressed={showPassword}
                      title={showPassword ? t("auth.hidePassword") : t("auth.showPassword")}
                    >
                      <Icon name="eye" size={17} />
                    </button>
                  </div>
                </div>
                {error && <Alert tone="error">{error}</Alert>}
                <button type="submit" className="auth-btn auth-btn--primary" disabled={busy}>
                  {busy ? t("auth.submitting") : t("auth.signIn")}
                  <Icon name="arrowRight" size={16} />
                </button>
              </form>
              {(devRoles.length > 0 || DEMO_ACCOUNTS.length > 0) && (
                <section className="demo-login" aria-labelledby={ids.quick} aria-busy={busy}>
                  <h2 id={ids.quick}>{t("auth.quickLogin")}{devRoles.length > 0 && " · DEV"}</h2>
                  <p className="ds-auth__muted">{t(devRoles.length ? "emailLogin.roles" : "auth.quickLoginHint")}</p>
                  <div className="demo-login__buttons">
                    {devRoles.map((role) => (
                      <button key={role} type="button" className="auth-btn" disabled={busy}
                        onClick={() => {
                          if (role === "ADMINISTRATOR") {
                            setError("");
                            setStep({kind:"admin", email:""});
                          } else void run(async () => handleResult(await auth.devLogin(role)));
                        }}>
                        {t(`roles.${role}`, { defaultValue: role })}
                      </button>
                    ))}
                    {devRoles.length === 0 && DEMO_ACCOUNTS.map((account) => (
                      <button key={`${account.role}-${account.email}`} type="button" className="auth-btn" disabled={busy} onClick={() => quickSignIn(account)}>
                        {t(`roles.${account.role}`, { defaultValue: account.role })}
                      </button>
                    ))}
                  </div>
                </section>
              )}
            </>
          )}

          <p className="ds-auth__note">
            <Icon name="shield" size={17} />
            <span>
              {t("brand.access")} {t("auth.help")}
            </span>
          </p>
        </section>
      </div>
    </main>
  );
}
