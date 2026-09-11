/**
 * AI: модели и версии (ТЗ §10, §32, §37). Логика нарушений — OpenProctorAI (ADR-022): face-api.js + COCO-SSD;
 * чувствительность настраивается в политике (слайдеры), профили весов R(t) больше не применяются.
 */
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { adminApi, type AIModel, type AIModelVersion } from './api';
import { useApi } from '@/shared/hooks/useApi';
import { Confirm, CopyValue } from './ui';
import { Card, PageHeader, EmptyState } from '@/shared/ui/Card';
import { Button } from '@/shared/ui/Button';
import { Badge } from '@/shared/ui/Badge';
import { Field } from '@/shared/ui/Field';
import { Alert } from '@/shared/ui/Alert';
import { CardsSkeleton } from '@/shared/ui/Skeleton';
import { useToast } from '@/shared/ui/Toast';
import { fmtDateTime } from '@/shared/utils/format';
import { ApiError } from '@/shared/api/client';

export function AiPage() {
  const { t } = useTranslation(['admin', 'common']);
  return (
    <div className="page">
      <PageHeader title={t('ai.title')} subtitle={t('ai.subtitle')} />
      <Models />
    </div>
  );
}

// ─────────────────────────────────────────────────────────────── модели

const METRIC_KEYS = ['precision', 'recall', 'f1', 'fpr', 'fnr', 'accuracy', 'latency_ms', 'fps'];

function Models() {
  const { t } = useTranslation(['admin', 'common']);
  const toast = useToast();
  const { data, loading, reload } = useApi(() => adminApi.models(), []);
  const [activating, setActivating] = useState<{ model: AIModel; version: AIModelVersion } | null>(null);
  const [form, setForm] = useState<Record<string, { version: string; artifact_url: string; notes: string }>>({});

  async function activate() {
    if (!activating) return;
    try {
      await adminApi.activateVersion(activating.model.id, activating.version.id);
      await reload();
      toast.success(t('ai.versionActivated', { version: activating.version.version }));
    } catch (e) {
      toast.error(t('common:errors.generic'), e instanceof ApiError ? e.message : undefined);
    } finally {
      setActivating(null);
    }
  }

  async function addVersion(m: AIModel) {
    const f = form[m.id];
    if (!f?.version) return;
    try {
      await adminApi.addVersion(m.id, { version: f.version, artifact_url: f.artifact_url || null, notes: f.notes || null });
      setForm({ ...form, [m.id]: { version: '', artifact_url: '', notes: '' } });
      await reload();
      toast.success(t('ai.versionAdded', { version: f.version }));
    } catch (e) {
      toast.error(t('common:errors.generic'), e instanceof ApiError ? e.message : undefined);
    }
  }

  if (loading && !data) return <CardsSkeleton count={3} />;
  const models = data?.items ?? [];
  if (models.length === 0) return <EmptyState title={t('ai.noModels')}>{t('ai.noModelsBody')}</EmptyState>;

  return (
    <div className="stack">
      <Alert kind="info" title={t('ai.versionFrozen')} />
      <div className="grid grid--2">
        {models.map((m) => (
          <Card
            key={m.id}
            title={m.name}
            icon="ai"
            actions={
              <span className="row gap-sm wrap">
                <Badge tone="info">{t(`ai.tasks.${m.task}`, { defaultValue: m.task })}</Badge>
                {m.runtime && <Badge tone="neutral">{m.runtime}</Badge>}
              </span>
            }
          >
            <div className="stack">
              <p className="muted small" style={{ margin: 0 }}>
                <code>{m.code}</code>
                {m.vendor ? ` · ${m.vendor}` : ''}
              </p>
              {m.limitations && <Alert kind="warning" title={t('ai.limitations')}>{m.limitations}</Alert>}

              <div className="stack stack--tight">
                {m.versions.map((v) => (
                  <div key={v.id} className="card card--flat" style={{ padding: 'var(--s-3)' }}>
                    <div className="row between gap-sm wrap">
                      <span className="row gap-sm">
                        <code>{v.version}</code>
                        {v.is_active && <Badge tone="success" dot>{t('ai.active')}</Badge>}
                      </span>
                      <span className="row gap-sm">
                        <span className="muted small nowrap">{fmtDateTime(v.released_at)}</span>
                        {!v.is_active && (
                          <Button size="sm" onClick={() => setActivating({ model: m, version: v })}>
                            {t('ai.activate')}
                          </Button>
                        )}
                      </span>
                    </div>
                    {v.metrics && Object.keys(v.metrics).length > 0 && (
                      <div className="row gap-sm wrap" style={{ marginTop: 'var(--s-2)' }}>
                        {METRIC_KEYS.filter((k) => v.metrics?.[k] !== undefined).map((k) => (
                          <span key={k} className="chip">
                            {t(`ai.metrics.${k}`, { defaultValue: k })} <strong>{String(v.metrics?.[k])}</strong>
                          </span>
                        ))}
                      </div>
                    )}
                    {v.artifact_url && (
                      <p className="small muted" style={{ marginBottom: 0 }}>
                        <CopyValue value={v.artifact_url} label={t('ai.copyArtifact')} />
                      </p>
                    )}
                  </div>
                ))}
                {m.versions.length === 0 && <p className="muted small">{t('ai.noVersions')}</p>}
              </div>

              <details>
                <summary className="small">{t('ai.newVersion')}</summary>
                <div className="stack" style={{ marginTop: 'var(--s-3)' }}>
                  <Field label={t('ai.versionLabel')} htmlFor={`v-${m.id}`} required>
                    <input id={`v-${m.id}`} value={form[m.id]?.version ?? ''} onChange={(e) => setForm({ ...form, [m.id]: { version: e.target.value, artifact_url: form[m.id]?.artifact_url ?? '', notes: form[m.id]?.notes ?? '' } })} />
                  </Field>
                  <Field label={t('ai.artifact')} htmlFor={`a-${m.id}`} hint={t('ai.artifactHint')}>
                    <input id={`a-${m.id}`} value={form[m.id]?.artifact_url ?? ''} onChange={(e) => setForm({ ...form, [m.id]: { version: form[m.id]?.version ?? '', artifact_url: e.target.value, notes: form[m.id]?.notes ?? '' } })} />
                  </Field>
                  <Field label={t('ai.notes')} htmlFor={`n-${m.id}`}>
                    <input id={`n-${m.id}`} value={form[m.id]?.notes ?? ''} onChange={(e) => setForm({ ...form, [m.id]: { version: form[m.id]?.version ?? '', artifact_url: form[m.id]?.artifact_url ?? '', notes: e.target.value } })} />
                  </Field>
                  <Button icon="plus" disabled={!form[m.id]?.version} onClick={() => void addVersion(m)}>
                    {t('common:common.add')}
                  </Button>
                </div>
              </details>
            </div>
          </Card>
        ))}
      </div>

      <Confirm
        open={Boolean(activating)}
        title={t('ai.confirmActivateTitle')}
        description={t('ai.confirmActivateBody', { version: activating?.version.version ?? '', model: activating?.model.name ?? '' })}
        confirmLabel={t('ai.activate')}
        tone="primary"
        onClose={() => setActivating(null)}
        onConfirm={() => void activate()}
      />
    </div>
  );
}
