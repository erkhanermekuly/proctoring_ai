import { useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { useAuth } from '@/app/auth/store';
import { api, ApiError } from '@/shared/api/client';
import { Card, PageHeader, Stat } from '@/shared/ui/Card';
import { Field } from '@/shared/ui/Field';
import { Button } from '@/shared/ui/Button';
import { Alert } from '@/shared/ui/Alert';
import { Badge } from '@/shared/ui/Badge';
import { Icon } from '@/shared/ui/Icon';
import { ThemeSwitcher } from '@/shared/ui/ThemeSwitcher';
import { LanguageSwitcher } from '@/shared/ui/LanguageSwitcher';
import { useToast } from '@/shared/ui/Toast';
import { OrnamentBand } from '@/shared/ui/Ornament';

function initials(name: string): string {
  return name.split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0]?.toUpperCase() ?? '').join('');
}

export function ProfilePage() {
  const { t } = useTranslation();
  const me = useAuth((s) => s.me);
  const toast = useToast();
  const [cur, setCur] = useState('');
  const [next, setNext] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  if (!me) return null;

  async function change(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api.post('/auth/password', { current_password: cur, new_password: next });
      toast.success(t('auth.passwordChanged'));
      setCur('');
      setNext('');
    } catch (err) {
      setError(err instanceof ApiError ? err.message : t('errors.generic'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="page narrow">
      <PageHeader title={t('nav.profile')} />

      <Card className="profile-card orn-surface">
        <OrnamentBand motif="botagoz" height={16} fade />
        <div className="row gap" style={{ marginTop: 'var(--s-3)' }}>
          <span className="avatar avatar--lg" aria-hidden="true">{initials(me.user.full_name)}</span>
          <div className="flex-1">
            <h2 style={{ marginBottom: 2 }}>{me.user.full_name}</h2>
            <p className="muted small" style={{ margin: 0 }}>{me.user.email}</p>
            <div className="row gap-sm wrap" style={{ marginTop: 8 }}>
              {me.roles.map((r) => (
                <Badge key={r} tone="info">{t(`roles.${r}`)}</Badge>
              ))}
            </div>
          </div>
        </div>

        <div className="grid grid--stats" style={{ marginTop: 'var(--s-4)' }}>
          <Stat label="MFA" value={me.user.mfa_enabled ? t('common.enabled') : t('common.disabled')} icon="shield" tone={me.user.mfa_enabled ? 'success' : 'warning'} />
          <Stat label={t('auth.email')} value={me.user.auth_provider} icon="key" />
          <Stat label={t('nav.settings')} value={me.organization.name} icon="admin" />
        </div>

        {!me.user.mfa_enabled && (
          <Alert kind="warning" title={t('auth.mfaSetupRequired')}>
            <Link className="btn btn--sm btn--primary" to="/profile/mfa">
              <Icon name="shield" size={15} className="btn__icon" />
              {t('auth.mfaSetup')}
            </Link>
          </Alert>
        )}
      </Card>

      <Card title={t('nav.settings')} icon="settings">
        <div className="row between gap wrap">
          <span className="small">{t('common.language')}</span>
          <LanguageSwitcher />
        </div>
        <div className="row between gap wrap" style={{ marginTop: 'var(--s-3)' }}>
          <span className="small">{t('common.theme')}</span>
          <ThemeSwitcher />
        </div>
      </Card>

      {me.user.auth_provider === 'local' && (
        <Card title={t('auth.changePassword')} icon="key">
          <form className="stack" onSubmit={change} noValidate>
            <Field label={t('auth.currentPassword')} htmlFor="cur" required>
              <input id="cur" type="password" autoComplete="current-password" value={cur} onChange={(e) => setCur(e.target.value)} />
            </Field>
            <Field label={t('auth.newPassword')} htmlFor="next" required hint={t('auth.passwordHint')}>
              <input id="next" type="password" autoComplete="new-password" minLength={10} value={next} onChange={(e) => setNext(e.target.value)} />
            </Field>
            {error && <Alert kind="error" title={error} />}
            <Button type="submit" variant="primary" icon="save" loading={busy} disabled={next.length < 10 || !cur}>
              {t('common.save')}
            </Button>
          </form>
        </Card>
      )}
    </div>
  );
}
