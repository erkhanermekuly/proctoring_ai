import { useEffect, useState, type FormEvent } from 'react';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { useAuth, homeFor } from './store';
import { ApiError, api } from '@/shared/api/client';
import { Button } from '@/shared/ui/Button';
import { Field } from '@/shared/ui/Field';
import { Alert } from '@/shared/ui/Alert';
import { Card, PageHeader } from '@/shared/ui/Card';
import { Icon } from '@/shared/ui/Icon';
import { OrnamentDivider } from '@/shared/ui/Ornament';
import { BrandMark } from '@/shared/ui/BrandMark';
import { useToast } from '@/shared/ui/Toast';
import { Spinner } from '@/shared/ui/Spinner';

/** Подтверждение входа кодом MFA (обязательно для административных ролей, ТЗ §22). */
export function MfaVerifyPage() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const verifyMfa = useAuth((s) => s.verifyMfa);
  const mfaToken = useAuth((s) => s.mfaToken);
  const [code, setCode] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!mfaToken) navigate('/login', { replace: true });
  }, [mfaToken, navigate]);
  if (!mfaToken) return null;

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await verifyMfa(code);
      navigate(homeFor(useAuth.getState().me?.roles ?? []), { replace: true });
    } catch (err) {
      setError(err instanceof ApiError ? err.message : t('errors.generic'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="auth-layout" id="main">
      <form className="auth-card stack" onSubmit={onSubmit} noValidate>
        <div className="auth-card__head">
          <BrandMark size={46} gradient style={{ color: 'var(--primary)' }} />
          <h1 style={{ marginTop: 'var(--s-3)' }}>{t('auth.mfaTitle')}</h1>
          <p className="muted small">{t('auth.mfaHint')}</p>
        </div>
        <Field label={t('auth.mfaCode')} htmlFor="mfa-code" required>
          <input
            id="mfa-code"
            className="code-input"
            inputMode="numeric"
            autoComplete="one-time-code"
            autoFocus
            maxLength={16}
            value={code}
            onChange={(e) => setCode(e.target.value.replace(/\s/g, ''))}
          />
        </Field>
        {error && <Alert kind="error" title={error} />}
        <Button type="submit" variant="primary" size="lg" block icon="shield" loading={busy} disabled={code.length < 6}>
          {t('auth.mfaVerify')}
        </Button>
      </form>
    </main>
  );
}

/** Настройка MFA: секрет, подтверждение кодом и коды восстановления. */
export function MfaSetupPage() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const toast = useToast();
  const loadMe = useAuth((s) => s.loadMe);
  const [secret, setSecret] = useState<{ secret: string; otpauth_uri: string } | null>(null);
  const [code, setCode] = useState('');
  const [recovery, setRecovery] = useState<string[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function start() {
    setError(null);
    setBusy(true);
    try {
      setSecret(await api.post('/auth/mfa/setup'));
    } catch (err) {
      setError(err instanceof ApiError ? err.message : t('errors.generic'));
    } finally {
      setBusy(false);
    }
  }

  async function enable(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const res = await api.post<{ enabled: boolean; recovery_codes: string[] }>('/auth/mfa/enable', { code });
      setRecovery(res.recovery_codes);
      toast.success(t('auth.mfaEnabled'));
      await loadMe();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : t('errors.generic'));
    } finally {
      setBusy(false);
    }
  }

  function copy(text: string) {
    void navigator.clipboard?.writeText(text).then(() => toast.success(t('common.copied')));
  }

  return (
    <div className="page narrow">
      <PageHeader title={t('auth.mfaSetup')} subtitle={t('auth.mfaSetupRequired')} />

      <Card ornament icon="shield">
        {!secret && !recovery && (
          <div className="stack">
            <p>{t('auth.mfaWhy')}</p>
            <Button variant="primary" size="lg" icon="shield" onClick={start} loading={busy}>
              {t('auth.mfaSetup')}
            </Button>
          </div>
        )}

        {secret && !recovery && (
          <form className="stack" onSubmit={enable} noValidate>
            <ol className="mfa-steps">
              <li>{t('auth.mfaStep1')}</li>
              <li>
                {t('auth.mfaStep2')}
                <div className="row gap-sm" style={{ marginTop: 8 }}>
                  <code className="code-block flex-1" aria-label={t('auth.mfaSecret')}>{secret.secret}</code>
                  <Button type="button" icon="copy" aria-label={t('common.copied')} onClick={() => copy(secret.secret)} />
                </div>
                <details style={{ marginTop: 8 }}>
                  <summary className="small">otpauth URI</summary>
                  <code className="code-block xs">{secret.otpauth_uri}</code>
                </details>
              </li>
              <li>{t('auth.mfaStep3')}</li>
            </ol>

            <Field label={t('auth.mfaCode')} htmlFor="mfa-enable-code" required>
              <input id="mfa-enable-code" className="code-input" inputMode="numeric" maxLength={8} value={code} onChange={(e) => setCode(e.target.value.replace(/\s/g, ''))} autoFocus />
            </Field>
            {error && <Alert kind="error" title={error} />}
            <Button type="submit" variant="primary" size="lg" icon="check" loading={busy} disabled={code.length < 6}>
              {t('auth.mfaVerify')}
            </Button>
          </form>
        )}

        {recovery && (
          <div className="stack">
            <Alert kind="success" title={t('auth.mfaRecovery')} />
            <ul className="recovery-codes">
              {recovery.map((c) => (
                <li key={c}>
                  <code>{c}</code>
                </li>
              ))}
            </ul>
            <div className="row gap wrap">
              <Button icon="copy" onClick={() => copy(recovery.join('\n'))}>
                {t('common.copied')}
              </Button>
              <Button variant="primary" icon="check" onClick={() => navigate('/', { replace: true })}>
                {t('common.finish')}
              </Button>
            </div>
          </div>
        )}
      </Card>
    </div>
  );
}

export function SsoCallbackPage() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const completeSso = useAuth((s) => s.completeSso);
  const [error, setError] = useState<string | null>(null);
  const params = new URLSearchParams(location.search);
  const code = params.get('code');
  const examId = params.get('exam_id');

  useEffect(() => {
    if (!code) {
      setError(t('auth.ssoFailed'));
      return;
    }
    completeSso(code)
      .then(() => navigate(examId ? `/student/exams/${examId}` : homeFor(useAuth.getState().me?.roles ?? []), { replace: true }))
      .catch(() => setError(t('auth.ssoFailed')));
  }, [code, examId, completeSso, navigate, t]);

  return (
    <main className="auth-layout" id="main">
      <div className="auth-card center">
        {error ? (
          <>
            <Alert kind="error" title={error} />
            <Button icon="chevron-left" onClick={() => navigate('/login')}>
              {t('auth.login')}
            </Button>
          </>
        ) : (
          <Spinner fullscreen={false} label={t('auth.ssoCallback')} size={56} />
        )}
      </div>
    </main>
  );
}

export function LdapLoginPage() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const loadMe = useAuth((s) => s.loadMe);
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const pair = await api.post<{ access_token: string; refresh_token?: string | null }>('/integrations/ldap/login', { username, password }, { retryOn401: false });
      const { tokens } = await import('@/shared/api/client');
      tokens.set(pair.access_token, pair.refresh_token ?? null);
      await loadMe();
      navigate(homeFor(useAuth.getState().me?.roles ?? []), { replace: true });
    } catch (err) {
      setError(err instanceof ApiError ? err.message : t('errors.generic'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="auth-layout" id="main">
      <form className="auth-card stack" onSubmit={onSubmit} noValidate>
        <div className="auth-card__head">
          <BrandMark size={42} gradient style={{ color: 'var(--primary)' }} />
          <h1 style={{ marginTop: 'var(--s-3)' }}>{t('auth.ldap')}</h1>
        </div>
        <Field label={t('auth.email')} htmlFor="ldap-user" required>
          <input id="ldap-user" autoComplete="username" value={username} onChange={(e) => setUsername(e.target.value)} autoFocus />
        </Field>
        <Field label={t('auth.password')} htmlFor="ldap-pass" required>
          <input id="ldap-pass" type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} />
        </Field>
        {error && <Alert kind="error" title={error} />}
        <Button type="submit" variant="primary" size="lg" block loading={busy}>
          {t('auth.signIn')}
        </Button>
        <OrnamentDivider />
        <Button type="button" variant="ghost" icon="chevron-left" onClick={() => navigate('/login')}>
          {t('auth.login')}
        </Button>
        <p className="xs muted center">
          <Icon name="shield" size={13} /> LDAPS
        </p>
      </form>
    </main>
  );
}
