/**
 * AI: профили чувствительности Risk Engine и модели (ТЗ §10, §15, §32, §37).
 * Системные профили только для чтения; Custom создаётся копией. Живой предпросмотр
 * показывает вклад сигналов, единичный сигнал не является доказанным нарушением.
 */
import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { adminApi, type AIModel, type AIModelVersion, type AIProfile, type PreviewEvent, type RiskPreviewResult } from './api';
import { JsonEditor } from './JsonEditor';
import { useApi } from '@/shared/hooks/useApi';
import { useUnsavedGuard, useUrlState } from './hooks';
import { Bars, Confirm, CopyValue, DirtyHint, NumField } from './ui';
import { Card, PageHeader, EmptyState } from '@/shared/ui/Card';
import { Tabs } from '@/shared/ui/Tabs';
import { Table } from '@/shared/ui/Table';
import { Button } from '@/shared/ui/Button';
import { Badge } from '@/shared/ui/Badge';
import { Field } from '@/shared/ui/Field';
import { Alert } from '@/shared/ui/Alert';
import { RiskMeter } from '@/shared/ui/RiskMeter';
import { signalLabel } from '@/shared/ui/RiskExplanation';
import { CardsSkeleton } from '@/shared/ui/Skeleton';
import { useToast } from '@/shared/ui/Toast';
import { fmtDateTime } from '@/shared/utils/format';
import { ApiError } from '@/shared/api/client';

export function AiPage() {
  const { t } = useTranslation(['admin', 'common']);
  const { get, set } = useUrlState({ tab: 'profiles' });
  const tab = get('tab') === 'models' ? 'models' : 'profiles';
  return (
    <div className="page">
      <PageHeader title={t('ai.title')} subtitle={t('ai.subtitle')} />
      <Tabs value={tab} onChange={(v) => set({ tab: v })} tabs={[{ key: 'profiles', label: t('ai.profiles') }, { key: 'models', label: t('ai.models') }]} />
      {tab === 'profiles' ? <Profiles /> : <Models />}
    </div>
  );
}

// ─────────────────────────────────────────────────────────────── профили

const NUMERIC_FIELDS: { key: string; min: number; max: number; step: number; unit: 'seconds' | 'score' | 'count' | 'multiplier' }[] = [
  { key: 'window_seconds', min: 10, max: 3600, step: 10, unit: 'seconds' },
  { key: 'decay_tau_seconds', min: 1, max: 3600, step: 1, unit: 'seconds' },
  { key: 'smoothing_alpha', min: 0, max: 1, step: 0.05, unit: 'score' },
  { key: 'min_quality', min: 0, max: 1, step: 0.05, unit: 'score' },
  { key: 'confirmation_multiplier', min: 0.1, max: 10, step: 0.1, unit: 'multiplier' },
  { key: 'evidence_trigger', min: 0, max: 1, step: 0.05, unit: 'score' },
  { key: 'incident_merge_gap_seconds', min: 0, max: 600, step: 1, unit: 'seconds' },
  { key: 'severity_escalation_min_families', min: 1, max: 10, step: 1, unit: 'count' },
  { key: 'evidence_pre_seconds', min: 5, max: 10, step: 1, unit: 'seconds' },
  { key: 'evidence_post_seconds', min: 5, max: 10, step: 1, unit: 'seconds' },
];

interface Preset { key: string; events: PreviewEvent[] }
const PRESETS: Preset[] = [
  { key: 'phone', events: [{ id: 'e1', event_type: 'PHONE_DETECTED', started_at: 100, ended_at: 103, confidence: 0.9, quality: 0.9 }] },
  {
    key: 'phoneHead',
    events: [
      { id: 'e1', event_type: 'PHONE_DETECTED', started_at: 100, ended_at: 103, confidence: 0.9, quality: 0.9 },
      { id: 'e2', event_type: 'HEAD_AWAY', started_at: 95, ended_at: 110, confidence: 1, quality: 1 },
    ],
  },
  { key: 'cameraLost', events: [{ id: 'e1', event_type: 'CAMERA_LOST', started_at: 100, ended_at: 160, confidence: 1, quality: 1 }] },
];

const numCfg = (cfg: Record<string, unknown>, key: string): number | undefined => (typeof cfg[key] === 'number' ? (cfg[key] as number) : undefined);

function Profiles() {
  const { t } = useTranslation(['admin', 'common']);
  const toast = useToast();
  const { get, set } = useUrlState({});
  const selectedId = get('profile');
  const { data, loading, reload } = useApi(() => adminApi.profiles(), []);
  const { data: catalog } = useApi(() => adminApi.catalog().catch(() => null), []);
  const profiles = useMemo(() => data?.items ?? [], [data]);
  const selected = profiles.find((p) => p.id === selectedId) ?? null;

  const [name, setName] = useState('');
  const [note, setNote] = useState('');
  const [config, setConfig] = useState<Record<string, unknown>>({});
  const [baseline, setBaseline] = useState('');
  const [busy, setBusy] = useState(false);
  const [confirmDefault, setConfirmDefault] = useState<AIProfile | null>(null);

  useEffect(() => {
    if (!selected) {
      setConfig({});
      setBaseline('');
      setName('');
      return;
    }
    setConfig(selected.config ?? {});
    setBaseline(JSON.stringify(selected.config ?? {}));
    setName(selected.name);
    setNote('');
  }, [selected]);

  const isSystem = Boolean(selected && (selected.is_system || ['low', 'balanced', 'strict'].includes(selected.kind)));
  const dirty = Boolean(selected) && (JSON.stringify(config) !== baseline || (!isSystem && name !== selected?.name));
  useUnsavedGuard(dirty && !isSystem);

  const academic = useMemo(
    () => Object.entries(catalog?.signals ?? {}).filter(([, s]) => s.category !== 'technical').map(([n]) => n),
    [catalog],
  );
  const technical = useMemo(
    () => Object.entries(catalog?.signals ?? {}).filter(([, s]) => s.category === 'technical').map(([n]) => n),
    [catalog],
  );

  const weights = (config.weights as Record<string, number> | undefined) ?? {};
  const techWeights = (config.technical_weights as Record<string, number> | undefined) ?? {};
  const levels = (config.levels as { medium?: number; high?: number } | undefined) ?? {};

  const setWeight = (field: 'weights' | 'technical_weights', signal: string, value: number) =>
    setConfig((c) => ({ ...c, [field]: { ...((c[field] as Record<string, number>) ?? {}), [signal]: value } }));

  async function save(asCustom: boolean) {
    if (!selected) return;
    setBusy(true);
    try {
      const saved =
        asCustom || isSystem
          ? await adminApi.createProfile({ name: name || t('ai.customOf', { name: selected.name }), base: isSystem ? selected.kind : selected.id, config, change_note: note || undefined })
          : await adminApi.updateProfile(selected.id, { name, config, change_note: note || undefined });
      await reload();
      set({ profile: saved.id });
      toast.success(t('ai.profileSaved'), `${saved.name} · ${saved.version}`);
    } catch (e) {
      toast.error(t('common:errors.generic'), e instanceof ApiError ? e.message : undefined);
    } finally {
      setBusy(false);
    }
  }

  async function makeDefault(p: AIProfile) {
    try {
      await adminApi.setDefaultProfile(p.id);
      await reload();
      toast.success(t('ai.defaultSet', { name: p.name }));
    } catch (e) {
      toast.error(t('common:errors.generic'), e instanceof ApiError ? e.message : undefined);
    } finally {
      setConfirmDefault(null);
    }
  }

  return (
    <div className="grid grid--2">
      <Card title={t('ai.profiles')} icon="ai" actions={<Badge tone="neutral">{profiles.length}</Badge>}>
        {loading && !data ? (
          <CardsSkeleton count={2} />
        ) : (
          <Table
            rows={profiles}
            caption={t('ai.profiles')}
            onRowClick={(p) => set({ profile: p.id })}
            columns={[
              {
                key: 'name',
                title: t('common:common.name'),
                render: (p) => (
                  <span className="row gap-sm wrap">
                    <strong>{p.name}</strong>
                    {p.is_default && <Badge tone="success">{t('policies.default')}</Badge>}
                    {(p.is_system || ['low', 'balanced', 'strict'].includes(p.kind)) && <Badge tone="neutral">{t('ai.system')}</Badge>}
                  </span>
                ),
              },
              { key: 'kind', title: t('ai.kind'), render: (p) => t(`ai.kinds.${p.kind}`, { defaultValue: p.kind }) },
              { key: 'version', title: t('common:common.version'), render: (p) => <code className="small">{p.version}</code> },
              {
                key: 'x',
                title: t('common:common.actions'),
                align: 'right',
                render: (p) =>
                  p.is_default ? (
                    <span className="muted small">—</span>
                  ) : (
                    <Button
                      size="sm"
                      onClick={(e) => {
                        e.stopPropagation();
                        setConfirmDefault(p);
                      }}
                    >
                      {t('ai.setDefault')}
                    </Button>
                  ),
              },
            ]}
          />
        )}
      </Card>

      {selected ? (
        <Card
          title={`${selected.name} · ${selected.version}`}
          icon="sparkles"
          ornament
          actions={<CopyValue value={selected.id} label={t('ai.copyId')} short />}
        >
          <div className="stack">
            {isSystem && <Alert kind="info" title={t('ai.systemReadonly')}>{t('ai.systemReadonlyHint')}</Alert>}
            <DirtyHint dirty={dirty && !isSystem} />
            <p className="muted small" style={{ margin: 0 }}>
              {t('ai.ruleVersion')}: <code>{selected.rule_version ?? '—'}</code> · {t('ai.author')}: {selected.created_by ?? 'system'} · {fmtDateTime(selected.created_at)}
            </p>

            <Field label={t('common:common.name')} htmlFor="pr-name">
              <input id="pr-name" value={name} onChange={(e) => setName(e.target.value)} disabled={isSystem} />
            </Field>

            <fieldset className="stack stack--tight">
              <legend className="field__label">{t('ai.levels')}</legend>
              <p className="muted small" style={{ margin: 0 }}>{t('ai.levelsHint')}</p>
              <div className="grid grid--2">
                <NumField id="lvl-med" label={t('common:risk.medium')} min={0} max={1} step={0.05} unit={t('policies.unitScore')} disabled={isSystem} value={levels.medium} onChange={(v) => setConfig((c) => ({ ...c, levels: { ...levels, medium: v ?? 0 } }))} />
                <NumField id="lvl-high" label={t('common:risk.high')} min={0} max={1} step={0.05} unit={t('policies.unitScore')} disabled={isSystem} value={levels.high} onChange={(v) => setConfig((c) => ({ ...c, levels: { ...levels, high: v ?? 0 } }))} />
              </div>
            </fieldset>

            <fieldset className="stack stack--tight">
              <legend className="field__label">{t('ai.weights')}</legend>
              <p className="muted small" style={{ margin: 0 }}>{t('ai.weightsHint')}</p>
              {academic.map((s) => (
                <WeightSlider key={s} id={`w-${s}`} label={signalLabel(t, s)} value={weights[s] ?? 0} disabled={isSystem} onChange={(v) => setWeight('weights', s, v)} />
              ))}
            </fieldset>

            <fieldset className="stack stack--tight">
              <legend className="field__label">{t('ai.technicalWeights')}</legend>
              <p className="muted small" style={{ margin: 0 }}>{t('ai.technicalHint')}</p>
              {technical.map((s) => (
                <WeightSlider key={s} id={`tw-${s}`} label={signalLabel(t, s)} value={techWeights[s] ?? 0} disabled={isSystem} onChange={(v) => setWeight('technical_weights', s, v)} />
              ))}
            </fieldset>

            <fieldset className="stack stack--tight">
              <legend className="field__label">{t('ai.window')}</legend>
              <div className="grid grid--2">
                {NUMERIC_FIELDS.map((f) => (
                  <NumField
                    key={f.key}
                    id={`cfg-${f.key}`}
                    label={t(`ai.cfg.${f.key}`)}
                    hint={t(`ai.cfgHint.${f.key}`)}
                    unit={t(`ai.unit.${f.unit}`)}
                    min={f.min}
                    max={f.max}
                    step={f.step}
                    disabled={isSystem}
                    value={numCfg(config, f.key)}
                    onChange={(v) => setConfig((c) => ({ ...c, [f.key]: v }))}
                  />
                ))}
              </div>
            </fieldset>

            <details>
              <summary className="small">{t('ai.advanced')}</summary>
              <div className="stack" style={{ marginTop: 'var(--s-3)' }}>
                <JsonEditor id="pr-gammas" label={t('ai.gammas')} rows={6} value={config.gammas ?? []} onChange={(v) => setConfig((c) => ({ ...c, gammas: v }))} />
                <JsonEditor id="pr-disabled" label={t('ai.disabled')} rows={3} value={config.disabled_signals ?? selected.disabled_signals ?? []} onChange={(v) => setConfig((c) => ({ ...c, disabled_signals: v }))} />
              </div>
            </details>

            <Field label={t('ai.changeNote')} htmlFor="pr-note" hint={t('ai.changeNoteHint')}>
              <input id="pr-note" value={note} onChange={(e) => setNote(e.target.value)} />
            </Field>

            <div className="row gap wrap">
              {isSystem ? (
                <Button variant="primary" icon="plus" loading={busy} onClick={() => void save(true)}>
                  {t('ai.newCustom')}
                </Button>
              ) : (
                <>
                  <Button variant="primary" icon="check" loading={busy} disabled={!dirty} onClick={() => void save(false)}>
                    {t('common:common.save')}
                  </Button>
                  <Button icon="plus" onClick={() => void save(true)}>
                    {t('ai.saveAsCopy')}
                  </Button>
                </>
              )}
            </div>

            <PreviewPanel profile={selected} dirty={dirty} />
          </div>
        </Card>
      ) : (
        <Card title={t('ai.profile')} icon="ai">
          <EmptyState title={t('ai.pickProfile')}>{t('ai.pickProfileBody')}</EmptyState>
        </Card>
      )}

      <Confirm
        open={Boolean(confirmDefault)}
        title={t('ai.confirmDefaultTitle')}
        description={t('ai.confirmDefaultBody', { name: confirmDefault?.name ?? '' })}
        confirmLabel={t('ai.setDefault')}
        tone="primary"
        onClose={() => setConfirmDefault(null)}
        onConfirm={() => confirmDefault && void makeDefault(confirmDefault)}
      />
    </div>
  );
}

function WeightSlider({ id, label, value, onChange, disabled }: { id: string; label: string; value: number; onChange: (v: number) => void; disabled?: boolean }) {
  return (
    <div className="row gap wrap">
      <label htmlFor={id} className="small flex-1" style={{ minWidth: 160 }}>
        {label}
      </label>
      <input id={id} type="range" min={0} max={1} step={0.05} value={value} disabled={disabled} onChange={(e) => onChange(Number(e.target.value))} style={{ width: 160 }} />
      <input
        type="number"
        aria-label={`${label} — ${value.toFixed(2)}`}
        min={0}
        max={1}
        step={0.05}
        value={value}
        disabled={disabled}
        onChange={(e) => onChange(Number(e.target.value))}
        style={{ width: 90 }}
      />
    </div>
  );
}

/** Живой предпросмотр риска по набору событий (ТЗ §15). */
function PreviewPanel({ profile, dirty }: { profile: AIProfile; dirty: boolean }) {
  const { t } = useTranslation(['admin', 'common']);
  const [preset, setPreset] = useState('phoneHead');
  const [result, setResult] = useState<RiskPreviewResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const events = PRESETS.find((p) => p.key === preset)?.events ?? [];

  async function run() {
    setBusy(true);
    setErr(null);
    try {
      const r = await adminApi.previewProfile(profile.id, events);
      setResult(r.result);
    } catch (e) {
      setErr(e instanceof ApiError ? e.message : t('common:errors.generic'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="card card--flat" style={{ padding: 'var(--s-4)' }}>
      <div className="stack">
        <strong>{t('ai.preview')}</strong>
        <p className="muted small" style={{ margin: 0 }}>{t('ai.previewHint')}</p>
        {dirty && <Alert kind="warning" title={t('ai.previewDirty')} />}
        <Field label={t('ai.scenario')} htmlFor="pv-preset">
          <select id="pv-preset" value={preset} onChange={(e) => setPreset(e.target.value)}>
            {PRESETS.map((p) => (
              <option key={p.key} value={p.key}>
                {t(`ai.presets.${p.key}`)}
              </option>
            ))}
          </select>
        </Field>
        <ul className="stack stack--tight small" style={{ listStyle: 'none', margin: 0, padding: 0 }}>
          {events.map((e) => (
            <li key={e.id ?? e.event_type} className="row gap-sm">
              <Badge tone="neutral">{t(`common:events.${e.event_type}`, { defaultValue: e.event_type })}</Badge>
              <span className="muted">
                {(e.ended_at ?? e.started_at) - e.started_at} {t('ai.unit.seconds')} · q={e.quality ?? 1}
              </span>
            </li>
          ))}
        </ul>
        <Button icon="sparkles" loading={busy} onClick={() => void run()}>
          {t('ai.run')}
        </Button>
        {err && <Alert kind="error" title={err} />}
        {result && (
          <div className="stack">
            <RiskMeter score={result.score} level={result.level} technical={result.technical_score} />
            <Alert kind="info" title={t('ai.notProof')} />
            <div>
              <span className="field__label">{t('ai.contributions')}</span>
              <Bars ariaLabel={t('ai.contributions')} items={result.contributions.map((c) => ({ label: signalLabel(t, c.signal), value: c.contribution }))} />
            </div>
            {result.technical.length > 0 && (
              <div>
                <span className="field__label">{t('ai.technicalSignals')}</span>
                <Bars ariaLabel={t('ai.technicalSignals')} items={result.technical.map((c) => ({ label: signalLabel(t, c.signal), value: c.contribution, tone: 'technical' as const }))} />
              </div>
            )}
            {result.interactions.length > 0 && (
              <div>
                <span className="field__label">{t('ai.interactions')}</span>
                <Bars ariaLabel={t('ai.interactions')} items={result.interactions.map((i) => ({ label: i.signals.map((s) => signalLabel(t, s)).join(' + '), value: i.contribution, tone: 'warning' as const }))} />
              </div>
            )}
            <div className="row gap-sm wrap">
              <Badge tone={result.evidence_trigger ? 'warning' : 'neutral'}>{result.evidence_trigger ? t('ai.evidenceYes') : t('ai.evidenceNo')}</Badge>
              <Badge tone="neutral">{t('ai.ruleVersion')}: {result.rule_version ?? '—'}</Badge>
            </div>
          </div>
        )}
      </div>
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
