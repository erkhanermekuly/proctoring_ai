/**
 * Настройки организации (ТЗ §10, §22): системные параметры, retention с пояснением
 * что удаляется и что сохраняется, текст уведомления о прокторинге с превью для ru/kk/en.
 */
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { adminApi, type ConsentNotice, type RetentionRule, type Setting } from './api';
import { useApi } from '@/shared/hooks/useApi';
import { useUnsavedGuard, useUrlState } from './hooks';
import { Confirm, DirtyHint, NumField } from './ui';
import { Card, PageHeader } from '@/shared/ui/Card';
import { Tabs } from '@/shared/ui/Tabs';
import { Button, Segmented } from '@/shared/ui/Button';
import { Badge } from '@/shared/ui/Badge';
import { Field } from '@/shared/ui/Field';
import { Alert } from '@/shared/ui/Alert';
import { CardsSkeleton } from '@/shared/ui/Skeleton';
import { useToast } from '@/shared/ui/Toast';
import { fmtDateTime } from '@/shared/utils/format';
import { ApiError } from '@/shared/api/client';

const LANGS = ['ru', 'kk', 'en'] as const;
const RETENTION_TARGETS = ['evidence', 'identity_capture', 'exports', 'audit', 'events', 'notifications'];

export function SettingsPage() {
  const { t } = useTranslation(['admin', 'common']);
  const { get, set } = useUrlState({ tab: 'system' });
  const tab = get('tab');
  const value = ['system', 'retention', 'consent'].includes(tab) ? tab : 'system';
  return (
    <div className="page">
      <PageHeader title={t('settings.title')} subtitle={t('settings.subtitle')} />
      <Tabs
        value={value}
        onChange={(v) => set({ tab: v })}
        tabs={[
          { key: 'system', label: t('settings.system') },
          { key: 'retention', label: t('settings.retention') },
          { key: 'consent', label: t('settings.consent') },
        ]}
      />
      {value === 'system' && <SystemSettings />}
      {value === 'retention' && <RetentionSettings />}
      {value === 'consent' && <ConsentSettings />}
    </div>
  );
}

function SystemSettings() {
  const { t } = useTranslation(['admin', 'common']);
  const toast = useToast();
  const { data, loading, reload } = useApi(() => adminApi.settings(), []);
  const [rows, setRows] = useState<Setting[]>([]);
  const [baseline, setBaseline] = useState('');
  const [busy, setBusy] = useState(false);
  const [newKey, setNewKey] = useState('');

  useEffect(() => {
    if (data) {
      setRows(data);
      setBaseline(JSON.stringify(data));
    }
  }, [data]);

  const dirty = JSON.stringify(rows) !== baseline;
  useUnsavedGuard(dirty);

  const asText = (v: unknown) => (typeof v === 'string' ? v : JSON.stringify(v ?? ''));
  const parse = (s: string): unknown => {
    try {
      return JSON.parse(s);
    } catch {
      return s;
    }
  };

  async function save() {
    setBusy(true);
    try {
      await adminApi.putSettings(rows.filter((r) => !r.is_secret).map((r) => ({ key: r.key, value: r.value, is_secret: r.is_secret })));
      await reload();
      toast.success(t('settings.saved'));
    } catch (e) {
      toast.error(t('common:errors.generic'), e instanceof ApiError ? e.message : undefined);
    } finally {
      setBusy(false);
    }
  }

  if (loading && !data) return <CardsSkeleton count={2} />;

  return (
    <Card
      title={t('settings.system')}
      icon="settings"
      actions={
        <Button variant="primary" icon="check" loading={busy} disabled={!dirty} onClick={() => void save()}>
          {t('common:common.save')}
        </Button>
      }
    >
      <div className="stack">
        <DirtyHint dirty={dirty} />
        <p className="muted small" style={{ margin: 0 }}>{t('settings.systemHint')}</p>
        <div className="table-wrap">
          <table className="table small">
            <caption className="sr-only">{t('settings.system')}</caption>
            <thead>
              <tr>
                <th scope="col">{t('settings.key')}</th>
                <th scope="col">{t('settings.value')}</th>
                <th scope="col">{t('settings.updated')}</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r, i) => (
                <tr key={r.key}>
                  <td className="mono">{r.key}</td>
                  <td>
                    {r.is_secret ? (
                      <Badge tone="neutral">{t('settings.secretHidden')}</Badge>
                    ) : (
                      <input
                        aria-label={r.key}
                        value={asText(r.value)}
                        onChange={(e) => setRows(rows.map((x, j) => (j === i ? { ...x, value: parse(e.target.value) } : x)))}
                      />
                    )}
                  </td>
                  <td className="small muted nowrap">{fmtDateTime(r.updated_at)}</td>
                </tr>
              ))}
              {rows.length === 0 && (
                <tr>
                  <td colSpan={3} className="muted center">
                    {t('common:common.empty')}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
        <div className="row gap wrap">
          <Field label={t('settings.newKey')} htmlFor="s-key" hint={t('settings.newKeyHint')}>
            <input id="s-key" value={newKey} onChange={(e) => setNewKey(e.target.value)} placeholder="proctoring.default_mode" />
          </Field>
          <Button
            icon="plus"
            disabled={!newKey || rows.some((r) => r.key === newKey)}
            onClick={() => {
              setRows([...rows, { key: newKey, value: '', is_secret: false }]);
              setNewKey('');
            }}
          >
            {t('common:common.add')}
          </Button>
        </div>
      </div>
    </Card>
  );
}

function RetentionSettings() {
  const { t } = useTranslation(['admin', 'common']);
  const toast = useToast();
  const { data, loading, reload } = useApi(() => adminApi.retention(), []);
  const [rules, setRules] = useState<RetentionRule[]>([]);
  const [baseline, setBaseline] = useState('');
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState(false);

  useEffect(() => {
    if (data) {
      const merged = RETENTION_TARGETS.map((target) => data.find((r) => r.target === target) ?? { target, days: 90, keep_confirmed_incidents: true });
      setRules(merged);
      setBaseline(JSON.stringify(merged));
    }
  }, [data]);

  const dirty = JSON.stringify(rules) !== baseline;
  useUnsavedGuard(dirty);

  async function save() {
    setBusy(true);
    try {
      await adminApi.putRetention(rules);
      await reload();
      toast.success(t('settings.retentionSaved'));
    } catch (e) {
      toast.error(t('common:errors.generic'), e instanceof ApiError ? e.message : undefined);
    } finally {
      setBusy(false);
      setConfirm(false);
    }
  }

  if (loading && !data) return <CardsSkeleton count={2} />;

  return (
    <Card
      title={t('settings.retention')}
      icon="clock"
      actions={
        <Button variant="primary" icon="check" loading={busy} disabled={!dirty} onClick={() => setConfirm(true)}>
          {t('common:common.save')}
        </Button>
      }
    >
      <div className="stack">
        <DirtyHint dirty={dirty} />
        <Alert kind="info" title={t('settings.retentionTitle')}>{t('settings.retentionHint')}</Alert>
        <div className="table-wrap">
          <table className="table small">
            <caption className="sr-only">{t('settings.retention')}</caption>
            <thead>
              <tr>
                <th scope="col">{t('settings.target')}</th>
                <th scope="col">{t('settings.whatDeleted')}</th>
                <th scope="col">{t('settings.days')}</th>
                <th scope="col">{t('settings.keepConfirmed')}</th>
              </tr>
            </thead>
            <tbody>
              {rules.map((r, i) => (
                <tr key={r.target}>
                  <td>
                    <strong>{t(`settings.targets.${r.target}`, { defaultValue: r.target })}</strong>
                  </td>
                  <td className="muted">{t(`settings.targetDesc.${r.target}`, { defaultValue: '' })}</td>
                  <td style={{ width: 160 }}>
                    <NumField
                      id={`ret-${r.target}`}
                      label={t('settings.days')}
                      unit={t('policies.unitDays')}
                      min={1}
                      max={3650}
                      value={r.days}
                      onChange={(v) => setRules(rules.map((x, j) => (j === i ? { ...x, days: v ?? 1 } : x)))}
                    />
                  </td>
                  <td>
                    {r.target === 'evidence' ? (
                      <label className="check small">
                        <input
                          type="checkbox"
                          checked={r.keep_confirmed_incidents ?? true}
                          onChange={(e) => setRules(rules.map((x, j) => (j === i ? { ...x, keep_confirmed_incidents: e.target.checked } : x)))}
                        />
                        {t('settings.keepConfirmedHint')}
                      </label>
                    ) : (
                      <span className="muted">—</span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
      <Confirm
        open={confirm}
        title={t('settings.confirmRetentionTitle')}
        description={t('settings.confirmRetentionBody')}
        confirmLabel={t('common:common.save')}
        busy={busy}
        onClose={() => setConfirm(false)}
        onConfirm={() => void save()}
      />
    </Card>
  );
}

function ConsentSettings() {
  const { t } = useTranslation(['admin', 'common']);
  const toast = useToast();
  const { data, loading, reload } = useApi(() => adminApi.consent().catch(() => ({ version: '', text: { ru: '', kk: '', en: '' } }) as ConsentNotice), []);
  const [draft, setDraft] = useState<ConsentNotice>({ version: '', text: {} });
  const [baseline, setBaseline] = useState('');
  const [lang, setLang] = useState<(typeof LANGS)[number]>('ru');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (data) {
      const next = { version: data.version, text: data.text ?? {}, scopes: data.scopes };
      setDraft(next);
      setBaseline(JSON.stringify(next));
    }
  }, [data]);

  const dirty = JSON.stringify(draft) !== baseline;
  useUnsavedGuard(dirty);
  const missing = LANGS.filter((l) => !(draft.text[l] ?? '').trim());

  async function save() {
    setBusy(true);
    try {
      await adminApi.putConsent(draft);
      await reload();
      toast.success(t('settings.consentSaved'));
    } catch (e) {
      toast.error(t('common:errors.generic'), e instanceof ApiError ? e.message : undefined);
    } finally {
      setBusy(false);
    }
  }

  if (loading && !data) return <CardsSkeleton count={2} />;

  return (
    <Card
      title={t('settings.consent')}
      icon="shield"
      actions={
        <Button variant="primary" icon="check" loading={busy} disabled={!dirty || !(draft.text.ru ?? '').trim() || !draft.version.trim()} onClick={() => void save()}>
          {t('common:common.save')}
        </Button>
      }
    >
      <div className="stack">
        <DirtyHint dirty={dirty} />
        <Alert kind="info" title={t('settings.consentTitle')}>{t('settings.consentHint')}</Alert>
        <Field label={t('settings.consentVersion')} htmlFor="cn-ver" required hint={t('settings.consentVersionHint')}>
          <input id="cn-ver" value={draft.version} onChange={(e) => setDraft({ ...draft, version: e.target.value })} placeholder="2026-09" />
        </Field>
        <Segmented
          ariaLabel={t('settings.consentLang')}
          value={lang}
          onChange={(v) => setLang(v)}
          options={LANGS.map((l) => ({ value: l, label: t(`users.lang.${l}`) }))}
        />
        {missing.length > 0 && <Alert kind="warning" title={t('settings.consentMissing', { langs: missing.join(', ') })} />}
        <div className="grid grid--2">
          <Field label={t('settings.consentText', { lang })} htmlFor={`cn-${lang}`} required={lang === 'ru'}>
            <textarea id={`cn-${lang}`} rows={12} value={draft.text[lang] ?? ''} onChange={(e) => setDraft({ ...draft, text: { ...draft.text, [lang]: e.target.value } })} />
          </Field>
          <div>
            <span className="field__label">{t('settings.preview')}</span>
            <div className="card card--flat" style={{ padding: 'var(--s-4)', minHeight: 200 }}>
              {(draft.text[lang] ?? '')
                .split('\n')
                .filter(Boolean)
                .map((line, i) => (
                  <p key={i} style={{ marginTop: 0 }}>
                    {line}
                  </p>
                ))}
              {!(draft.text[lang] ?? '').trim() && <p className="muted small">{t('settings.previewEmpty')}</p>}
            </div>
          </div>
        </div>
      </div>
    </Card>
  );
}
