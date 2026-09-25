import { useRef, useState, type FormEvent } from 'react';
import { useNavigate, useLocation, Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { useAuth, homeFor } from './store';
import { ApiError, API_BASE } from '@/shared/api/client';
import { Button } from '@/shared/ui/Button';
import { Field } from '@/shared/ui/Field';
import { Alert } from '@/shared/ui/Alert';
import { LanguageSwitcher } from '@/shared/ui/LanguageSwitcher';
import { ThemeSwitcher } from '@/shared/ui/ThemeSwitcher';
import { KazRosette, OrnamentFrieze } from '@/shared/ui/Ornament';
import { BrandMark } from '@/shared/ui/BrandMark';
import { Icon } from '@/shared/ui/Icon';

/**
 * Быстрый вход для демонстрационного стенда. Включается только явно:
 * VITE_DEMO_LOGIN=true и VITE_DEMO_PASSWORD=<пароль демо-учёток>. Пароли в коде не хранятся.
 *
 * Административная учётная запись живёт под отдельной парой переменных
 * (VITE_DEMO_ADMIN_EMAIL / VITE_DEMO_ADMIN_PASSWORD) и подключается только если они заданы:
 * пароль у неё другой, а вход всё равно упирается в настройку MFA — обойти её нельзя (ТЗ §22).
 */
const demoEnabled = import.meta.env.VITE_DEMO_LOGIN === 'true';
const demoPassword = import.meta.env.VITE_DEMO_PASSWORD ?? '';
const demoAdminEmail = import.meta.env.VITE_DEMO_ADMIN_EMAIL ?? '';
const demoAdminPassword = import.meta.env.VITE_DEMO_ADMIN_PASSWORD ?? '';

type DemoAccount = { role: string; email: string; password: string };

const demoAccounts: DemoAccount[] =
  demoEnabled && demoPassword
    ? [
        ...(['student', 'teacher', 'proctor', 'committee'] as const).map((role) => ({
          role,
          email: `${role}@example.edu`,
          password: demoPassword,
        })),
        ...(demoAdminEmail && demoAdminPassword
          ? [{ role: 'admin', email: demoAdminEmail, password: demoAdminPassword }]
          : []),
      ]
    : [];

export function LoginPage() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  // reason — причина возврата на вход: 'idle' ставит автовыход по бездействию (useIdleLogout)
  const location = useLocation() as { state?: { from?: string; reason?: string } };
  const login = useAuth((s) => s.login);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [organization, setOrganization] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [invalidField, setInvalidField] = useState<'email' | 'password' | null>(null);
  const [busy, setBusy] = useState(false);
  const emailRef = useRef<HTMLInputElement>(null);
  const passwordRef = useRef<HTMLInputElement>(null);

  /**
   * Проверка заполненности выполняется до запроса: иначе сервер отвечает 422
   * и пользователь видит техническое «Ошибка валидации запроса» вместо подсказки.
   * Форма с `noValidate`, поэтому подсветка и фокус проставляются вручную (ТЗ §27).
   */
  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    const trimmedEmail = email.trim();
    if (!trimmedEmail) {
      setInvalidField('email');
      setError(t('auth.emailRequired'));
      emailRef.current?.focus();
      return;
    }
    if (!password) {
      setInvalidField('password');
      setError(t('auth.passwordRequired'));
      passwordRef.current?.focus();
      return;
    }
    setInvalidField(null);
    await signIn(trimmedEmail, password, organization.trim());
  }

  async function signIn(loginEmail: string, loginPassword: string, loginOrganization: string, demo = false) {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const pair = await login(loginEmail, loginPassword, loginOrganization);
      if (pair.mfa_required) {
        navigate('/login/mfa', { replace: true });
        return;
      }
      const me = useAuth.getState().me;
      const target = !demo && location.state?.from && location.state.from !== '/login' ? location.state.from : homeFor(me?.roles ?? []);
      navigate(pair.mfa_setup_required ? '/profile/mfa' : target, { replace: true });
    } catch (err) {
      if (err instanceof ApiError) {
        setError(
          err.code === 'account_locked'
            ? t('auth.accountLocked')
            : err.code === 'invalid_credentials'
              ? t('auth.invalidCredentials')
              : err.code === 'validation_failed'
                ? t('auth.fillRequired')
                : err.message,
        );
      } else setError(t('errors.network'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="auth-split" id="main">
      {/* Орнаментальная панель бренда */}
      <aside className="auth-aside orn-carpet" aria-hidden="true">
        <OrnamentFrieze height={62} className="auth-aside__frieze" />
        <div className="auth-aside__inner">
          <KazRosette size={124} rays={8} className="auth-aside__mark" />
          <h2 className="auth-aside__title">{t('app.title')}</h2>
          <p className="auth-aside__lead">{t('app.tagline')}</p>
          <OrnamentFrieze height={38} className="auth-aside__rule" />
          <ul className="auth-aside__points">
            <li>
              <Icon name="shield" size={18} />
              <span>{t('footer.principle')}</span>
            </li>
            <li>
              <Icon name="eye" size={18} />
              <span>{t('risk.disclaimer')}</span>
            </li>
          </ul>
        </div>
        <OrnamentFrieze height={62} flip className="auth-aside__frieze" />
      </aside>

      {/* Форма входа */}
      <div className="auth-main">
        <OrnamentFrieze height={40} className="auth-main__frieze" />
        <div className="auth-card">
          <div className="auth-card__head">
            <span className="brand">
              <BrandMark size={34} className="brand__mark" />
              <span className="brand__text">
                <span>{t('app.short')}</span>
                <span className="brand__sub">{t('auth.login')}</span>
              </span>
            </span>
            <p className="muted small" style={{ marginTop: 8 }}>{t('app.tagline')}</p>
            <OrnamentFrieze height={26} className="auth-card__rule" />
          </div>

          {demoAccounts.length > 0 && (
            <section className="demo-login stack" aria-labelledby="demo-login-title" aria-busy={busy}>
              <h2 id="demo-login-title">{t('auth.quickLogin')}</h2>
              <p className="muted small">{t('auth.quickLoginHint')}</p>
              <div className="demo-login__buttons">
                {demoAccounts.map((account) => (
                  <Button key={account.role} type="button" disabled={busy}
                    onClick={() => void signIn(account.email, account.password, 'university', true)}>
                    {t(`roles.${account.role}`)}
                  </Button>
                ))}
              </div>
              <OrnamentFrieze height={22} className="auth-card__rule" />
            </section>
          )}

          {location.state?.reason === 'idle' && <Alert kind="info" title={t('auth.sessionIdle')} />}

          <form onSubmit={onSubmit} className="stack" noValidate>
            <Field label={t('auth.email')} htmlFor="login-email" required>
              <input
                id="login-email"
                name="email"
                type="text"
                autoComplete="username"
                required
                ref={emailRef}
                aria-invalid={invalidField === 'email' || undefined}
                value={email}
                onChange={(e) => {
                  setEmail(e.target.value);
                  if (invalidField === 'email') {
                    setInvalidField(null);
                    setError(null);
                  }
                }}
                autoFocus
              />
            </Field>

            <Field label={t('auth.password')} htmlFor="login-password" required>
              <div className="input-affix">
                <input
                  id="login-password"
                  name="password"
                  type={showPassword ? 'text' : 'password'}
                  autoComplete="current-password"
                  required
                  ref={passwordRef}
                  aria-invalid={invalidField === 'password' || undefined}
                  value={password}
                  onChange={(e) => {
                    setPassword(e.target.value);
                    if (invalidField === 'password') {
                      setInvalidField(null);
                      setError(null);
                    }
                  }}
                />
                <button
                  type="button"
                  className="icon-btn input-affix__btn"
                  onClick={() => setShowPassword((v) => !v)}
                  aria-label={showPassword ? t('auth.hidePassword') : t('auth.showPassword')}
                  aria-pressed={showPassword}
                  title={showPassword ? t('auth.hidePassword') : t('auth.showPassword')}
                >
                  <Icon name="eye" size={17} />
                </button>
              </div>
            </Field>

            <details>
              <summary className="muted small">{t('auth.organization')}</summary>
              <Field label={t('auth.organization')} htmlFor="login-org">
                <input id="login-org" name="organization" type="text" value={organization} onChange={(e) => setOrganization(e.target.value)} placeholder="university" />
              </Field>
            </details>

            {error && <Alert kind="error" title={error} />}

            <Button type="submit" disabled={busy} loading={busy} variant="primary" size="lg" block icon="logout">
              {busy ? t('auth.signingIn') : t('auth.signIn')}
            </Button>

            <OrnamentFrieze height={22} className="auth-card__rule" />

            <div className="auth-alt">
              <a className="btn btn--secondary btn--block" href={`${API_BASE}/integrations/sso/oidc/start`}>
                <Icon name="external" size={17} className="btn__icon" />
                {t('auth.sso')}
              </a>
              <Link className="btn btn--secondary btn--block" to="/login/ldap">
                <Icon name="shield" size={17} className="btn__icon" />
                {t('auth.ldap')}
              </Link>
            </div>
          </form>

          <div className="auth-card__foot">
            <LanguageSwitcher />
            <ThemeSwitcher compact />
          </div>
        </div>
        <p className="auth-legal muted small">{t('footer.privacy')}</p>
      </div>
    </main>
  );
}
