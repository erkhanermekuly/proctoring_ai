/**
 * Локализация организации (ТЗ §10, §27): переопределения строк интерфейса для ru/kk/en
 * с поиском, подсказкой формата ключа `namespace:path` и превью значения.
 */
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { adminApi } from './api';
import { useApi } from '@/shared/hooks/useApi';
import { useDebounced, useUrlState } from './hooks';
import { Confirm, CopyButton } from './ui';
import { Card, PageHeader, EmptyState } from '@/shared/ui/Card';
import { Table } from '@/shared/ui/Table';
import { Button, Segmented } from '@/shared/ui/Button';
import { Badge } from '@/shared/ui/Badge';
import { Field } from '@/shared/ui/Field';
import { Alert } from '@/shared/ui/Alert';
import { TableSkeleton } from '@/shared/ui/Skeleton';
import { useToast } from '@/shared/ui/Toast';
import { ApiError } from '@/shared/api/client';

const LOCALES = ['ru', 'kk', 'en'] as const;
const KEY_RE = /^[a-zA-Z0-9_-]+:[a-zA-Z0-9_.-]+$/;

export function LocalizationPage() {
  const { t } = useTranslation(['admin', 'common']);
  const toast = useToast();
  const { get, set } = useUrlState({ locale: 'ru' });
  const locale = (LOCALES as readonly string[]).includes(get('locale')) ? get('locale') : 'ru';
  const [searchInput, setSearchInput] = useState(() => get('q'));
  const search = useDebounced(searchInput).toLowerCase();

  const { data, loading, reload } = useApi(() => adminApi.localeStrings(locale), [locale]);
  const [key, setKey] = useState('');
  const [value, setValue] = useState('');
  const [busy, setBusy] = useState(false);
  const [removing, setRemoving] = useState<string | null>(null);

  const rows = useMemo(
    () =>
      Object.entries(data ?? {})
        .filter(([k, v]) => !search || k.toLowerCase().includes(search) || String(v).toLowerCase().includes(search))
        .map(([k, v]) => ({ id: k, key: k, value: String(v) }))
        .sort((a, b) => a.key.localeCompare(b.key)),
    [data, search],
  );

  const keyInvalid = Boolean(key) && !KEY_RE.test(key);

  async function add() {
    setBusy(true);
    try {
      await adminApi.putLocaleStrings(locale, { [key]: value });
      setKey('');
      setValue('');
      await reload();
      toast.success(t('localization.added'));
    } catch (e) {
      toast.error(t('common:errors.generic'), e instanceof ApiError ? e.message : undefined);
    } finally {
      setBusy(false);
    }
  }

  async function remove(k: string) {
    try {
      await adminApi.deleteLocaleString(locale, k);
      await reload();
      toast.success(t('localization.deleted'));
    } catch (e) {
      toast.error(t('common:errors.generic'), e instanceof ApiError ? e.message : undefined);
    } finally {
      setRemoving(null);
    }
  }

  return (
    <div className="page">
      <PageHeader title={t('localization.title')} subtitle={t('localization.subtitle')} />

      <Card
        title={t('localization.overrides')}
        icon="localization"
        actions={
          <span className="row gap-sm">
            <Badge tone="neutral">{rows.length}</Badge>
            <Segmented ariaLabel={t('localization.locale')} value={locale} onChange={(v) => set({ locale: v })} options={LOCALES.map((l) => ({ value: l, label: t(`users.lang.${l}`) }))} />
          </span>
        }
      >
        <div className="stack">
          <Alert kind="info" title={t('localization.hintTitle')}>{t('localization.hint')}</Alert>

          <div className="row gap wrap top">
            <Field label={t('localization.key')} htmlFor="l-key" hint={t('localization.keyHint')} error={keyInvalid ? t('localization.keyInvalid') : null}>
              <input id="l-key" value={key} onChange={(e) => setKey(e.target.value)} placeholder="admin:users.title" style={{ minWidth: 240 }} />
            </Field>
            <Field label={t('localization.value')} htmlFor="l-value">
              <input id="l-value" value={value} onChange={(e) => setValue(e.target.value)} style={{ minWidth: 260 }} />
            </Field>
            <div className="stack stack--tight">
              <span className="field__label">{t('localization.preview')}</span>
              <span className="chip">{value || t('localization.previewEmpty')}</span>
            </div>
            <Button variant="primary" icon="plus" disabled={!key || !value || keyInvalid} loading={busy} onClick={() => void add()}>
              {t('localization.add')}
            </Button>
          </div>

          <input
            type="search"
            value={searchInput}
            onChange={(e) => {
              setSearchInput(e.target.value);
              set({ q: e.target.value });
            }}
            placeholder={t('localization.search')}
            aria-label={t('localization.search')}
            style={{ maxWidth: 320 }}
          />

          {loading && !data ? (
            <TableSkeleton rows={6} />
          ) : rows.length === 0 ? (
            <EmptyState title={t('localization.emptyTitle')}>{t('localization.emptyBody')}</EmptyState>
          ) : (
            <Table
              rows={rows}
              caption={t('localization.overrides')}
              columns={[
                {
                  key: 'key',
                  title: t('localization.key'),
                  render: (r) => (
                    <span className="row gap-sm">
                      <code className="small">{r.key}</code>
                      <CopyButton value={r.key} label={t('localization.copyKey')} />
                    </span>
                  ),
                },
                { key: 'value', title: t('localization.value'), render: (r) => r.value },
                {
                  key: 'x',
                  title: t('common:common.actions'),
                  align: 'right',
                  render: (r) => <Button size="sm" variant="ghost" icon="trash" aria-label={t('localization.delete', { key: r.key })} onClick={() => setRemoving(r.key)} />,
                },
              ]}
            />
          )}
        </div>
      </Card>

      <Confirm
        open={Boolean(removing)}
        title={t('localization.confirmDeleteTitle')}
        description={t('localization.confirmDeleteBody', { key: removing ?? '' })}
        confirmLabel={t('common:common.delete')}
        onClose={() => setRemoving(null)}
        onConfirm={() => removing && void remove(removing)}
      />
    </div>
  );
}
