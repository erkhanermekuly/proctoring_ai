/**
 * Политики прокторинга (ТЗ §10, §14, §16): понятная форма вместо «сырого» JSON,
 * продвинутая вкладка JSON, история версий из audit log, версия фиксируется на старте сессии (ТЗ §22).
 */
import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { adminApi, type Policy } from './api';
import { JsonEditor } from './JsonEditor';
import { useApi } from '@/shared/hooks/useApi';
import { useUnsavedGuard, useUrlState } from './hooks';
import { Confirm, CopyValue, DirtyHint, NumField, Toggle } from './ui';
import {
  ACCOMMODATION_SENSITIVE,
  BACKENDS,
  DETECTORS,
  LIVENESS,
  LOCKDOWN,
  MODES,
  OFFLINE_POLICIES,
  SECTIONS,
  emptyPolicyDraft,
  hasErrors,
  toBody,
  toDraft,
  validatePolicyDraft,
  type FieldError,
  type PolicyDraft,
  type Section,
} from './policyForm';
import { Card, PageHeader, EmptyState } from '@/shared/ui/Card';
import { Table } from '@/shared/ui/Table';
import { Tabs } from '@/shared/ui/Tabs';
import { Button } from '@/shared/ui/Button';
import { Badge } from '@/shared/ui/Badge';
import { Field } from '@/shared/ui/Field';
import { Alert } from '@/shared/ui/Alert';
import { TableSkeleton } from '@/shared/ui/Skeleton';
import { useToast } from '@/shared/ui/Toast';
import { fmtDateTime } from '@/shared/utils/format';
import { ApiError } from '@/shared/api/client';

const numOf = (s: Record<string, unknown>, k: string): number | undefined => (typeof s[k] === 'number' ? (s[k] as number) : undefined);
const boolOf = (s: Record<string, unknown>, k: string, fallback = false): boolean => (typeof s[k] === 'boolean' ? (s[k] as boolean) : fallback);
const strOf = (s: Record<string, unknown>, k: string, fallback = ''): string => (typeof s[k] === 'string' ? (s[k] as string) : fallback);

export function PoliciesPage() {
  const { t } = useTranslation(['admin', 'common']);
  const toast = useToast();
  const { get, set } = useUrlState({ tab: 'form' });
  const tab = get('tab') === 'json' ? 'json' : 'form';
  const selectedId = get('policy');

  const { data, loading, reload } = useApi(() => adminApi.policies(), []);
  const { data: profiles } = useApi(() => adminApi.profiles().catch(() => ({ items: [], total: 0 })), []);
  const policies = useMemo(() => data?.items ?? [], [data]);
  const selected = policies.find((p) => p.id === selectedId) ?? null;

  const [draft, setDraft] = useState<PolicyDraft | null>(null);
  const [baseline, setBaseline] = useState<string>('');
  const [busy, setBusy] = useState(false);
  const [confirmDefault, setConfirmDefault] = useState<Policy | null>(null);

  useEffect(() => {
    if (selectedId === 'new') {
      const d = emptyPolicyDraft();
      setDraft(d);
      setBaseline(JSON.stringify(d));
    } else if (selected) {
      const d = toDraft(selected);
      setDraft(d);
      setBaseline(JSON.stringify(d));
    } else {
      setDraft(null);
      setBaseline('');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedId, selected?.id, selected?.version]);

  const errors = draft ? validatePolicyDraft(draft) : {};
  const dirty = Boolean(draft) && JSON.stringify(draft) !== baseline;
  useUnsavedGuard(dirty);

  const errText = (e?: FieldError): string | null => {
    if (!e) return null;
    if (e.rule === 'required') return t('common:common.required');
    if (e.rule === 'range') return t('policies.errRange', { min: e.min, max: e.max });
    if (e.rule === 'order') return t('policies.errFpsOrder');
    if (e.rule === 'empty') return t('policies.errEmpty');
    return t('policies.errNumber');
  };

  const patch = (section: Section, key: string, value: unknown) =>
    setDraft((d) => (d ? { ...d, [section]: { ...d[section], [key]: value } } : d));

  async function save() {
    if (!draft || hasErrors(errors)) return;
    setBusy(true);
    try {
      const body = toBody(draft);
      const saved = draft.id ? await adminApi.updatePolicy(draft.id, body) : await adminApi.createPolicy(body);
      await reload();
      set({ policy: saved.id });
      const next = toDraft(saved);
      setDraft(next);
      setBaseline(JSON.stringify(next));
      toast.success(t('policies.saved'), `${saved.name} · ${saved.version}`);
    } catch (e) {
      toast.error(t('common:errors.generic'), e instanceof ApiError ? e.message : undefined);
    } finally {
      setBusy(false);
    }
  }

  async function makeDefault(p: Policy) {
    try {
      await adminApi.setDefaultPolicy(p.id);
      await reload();
      toast.success(t('policies.defaultSet', { name: p.name }));
    } catch (e) {
      toast.error(t('common:errors.generic'), e instanceof ApiError ? e.message : undefined);
    } finally {
      setConfirmDefault(null);
    }
  }

  return (
    <div className="page">
      <PageHeader
        title={t('policies.title')}
        subtitle={t('policies.subtitle')}
        actions={
          <Button variant="primary" icon="plus" onClick={() => set({ policy: 'new' })}>
            {t('policies.new')}
          </Button>
        }
      />

      <div className="grid grid--2">
        <Card title={t('policies.list')} icon="policy" actions={<Badge tone="neutral">{policies.length}</Badge>}>
          {loading && !data ? (
            <TableSkeleton rows={5} />
          ) : policies.length === 0 ? (
            <EmptyState title={t('policies.emptyTitle')} action={<Button variant="primary" icon="plus" onClick={() => set({ policy: 'new' })}>{t('policies.new')}</Button>}>
              {t('policies.emptyBody')}
            </EmptyState>
          ) : (
            <Table
              rows={policies}
              caption={t('policies.list')}
              onRowClick={(p) => set({ policy: p.id })}
              columns={[
                {
                  key: 'name',
                  title: t('policies.name'),
                  render: (p) => (
                    <span className="row gap-sm wrap">
                      <strong>{p.name}</strong>
                      {p.is_default && <Badge tone="success">{t('policies.default')}</Badge>}
                      {p.is_template && <Badge tone="neutral">{t('policies.template')}</Badge>}
                      {!p.is_active && <Badge tone="danger">{t('policies.inactive')}</Badge>}
                    </span>
                  ),
                },
                { key: 'mode', title: t('policies.mode'), render: (p) => t(`common:mode.${p.mode}`, { defaultValue: p.mode }) },
                { key: 'version', title: t('policies.version'), render: (p) => <code className="small">{p.version}</code> },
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
                        {t('policies.setDefault')}
                      </Button>
                    ),
                },
              ]}
            />
          )}
        </Card>

        {draft ? (
          <Card
            title={draft.id ? `${draft.name} · ${selected?.version ?? ''}` : t('policies.new')}
            icon="edit"
            ornament
            actions={
              <div className="row gap-sm">
                {draft.id && <CopyValue value={draft.id} label={t('policies.copyId')} short />}
                <Button variant="primary" icon="check" loading={busy} disabled={hasErrors(errors) || !dirty} onClick={() => void save()}>
                  {t('common:common.save')}
                </Button>
              </div>
            }
          >
            <div className="stack">
              <DirtyHint dirty={dirty} />
              <Alert kind="info" title={t('policies.versionFrozen')} />
              <Tabs value={tab} onChange={(v) => set({ tab: v })} tabs={[{ key: 'form', label: t('policies.tabForm') }, { key: 'json', label: t('policies.tabJson') }]} />

              {tab === 'form' ? (
                <div className="stack">
                  <Field label={t('policies.name')} htmlFor="p-name" required error={errText(errors.name)}>
                    <input id="p-name" value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} />
                  </Field>
                  <Field label={t('policies.mode')} htmlFor="p-mode" hint={t(`common:mode.hint.${draft.mode}`, { defaultValue: '' })}>
                    <select id="p-mode" value={draft.mode} onChange={(e) => setDraft({ ...draft, mode: e.target.value })}>
                      {MODES.map((m) => (
                        <option key={m} value={m}>
                          {t(`common:mode.${m}`)}
                        </option>
                      ))}
                    </select>
                  </Field>
                  <Field label={t('policies.aiProfile')} htmlFor="p-profile" hint={t('policies.aiProfileHint')}>
                    <select id="p-profile" value={draft.ai_profile_id ?? ''} onChange={(e) => setDraft({ ...draft, ai_profile_id: e.target.value || null })}>
                      <option value="">{t('policies.aiProfileDefault')}</option>
                      {(profiles?.items ?? []).map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.name} · {p.version}
                        </option>
                      ))}
                    </select>
                  </Field>
                  <Toggle
                    checked={draft.is_template}
                    onChange={(v) => setDraft({ ...draft, is_template: v })}
                    title={t('policies.template')}
                    description={t('policies.templateHint')}
                  />

                  <fieldset className="stack stack--tight">
                    <legend className="field__label">{t('policies.detectors')}</legend>
                    <p className="muted small" style={{ margin: 0 }}>{t('policies.detectorHint')}</p>
                    <div className="grid grid--2">
                      {DETECTORS.map((d) => (
                        <Toggle
                          key={d}
                          checked={Boolean(draft.detectors[d])}
                          onChange={(v) => setDraft({ ...draft, detectors: { ...draft.detectors, [d]: v } })}
                          title={t(`policies.detector.${d}`)}
                          description={
                            <>
                              {t(`policies.detectorDesc.${d}`)}
                              {ACCOMMODATION_SENSITIVE.has(d) && <> · {t('policies.accommodationNote')}</>}
                            </>
                          }
                        />
                      ))}
                    </div>
                  </fieldset>

                  <fieldset className="stack stack--tight">
                    <legend className="field__label">{t('policies.identity')}</legend>
                    <Toggle checked={boolOf(draft.identity, 'face_verification', true)} onChange={(v) => patch('identity', 'face_verification', v)} title={t('policies.identityVerify')} description={t('policies.identityVerifyHint')} />
                    <Field label={t('policies.liveness')} htmlFor="p-liveness" hint={t('policies.livenessHint')}>
                      <select id="p-liveness" value={strOf(draft.identity, 'liveness', 'active')} onChange={(e) => patch('identity', 'liveness', e.target.value)}>
                        {LIVENESS.map((l) => (
                          <option key={l} value={l}>
                            {t(`policies.livenessOpt.${l}`)}
                          </option>
                        ))}
                      </select>
                    </Field>
                    <div className="grid grid--2">
                      <NumField id="p-id-thr" label={t('policies.identityThreshold')} unit={t('policies.unitScore')} min={0} max={1} step={0.05} value={numOf(draft.identity, 'threshold')} onChange={(v) => patch('identity', 'threshold', v)} error={errText(errors['identity.threshold'])} hint={t('policies.identityThresholdHint')} />
                      <NumField id="p-id-per" label={t('policies.periodic')} unit={t('policies.unitMinutes')} min={0} max={1440} value={numOf(draft.identity, 'periodic_minutes')} onChange={(v) => patch('identity', 'periodic_minutes', v)} error={errText(errors['identity.periodic_minutes'])} hint={t('policies.periodicHint')} />
                    </div>
                    <Toggle checked={boolOf(draft.identity, 'store_biometric_template')} onChange={(v) => patch('identity', 'store_biometric_template', v)} title={t('policies.storeTemplate')} description={t('policies.storeTemplateHint')} />
                  </fieldset>

                  <fieldset className="stack stack--tight">
                    <legend className="field__label">{t('policies.evidence')}</legend>
                    <p className="muted small" style={{ margin: 0 }}>{t('policies.evidenceHint')}</p>
                    <div className="grid grid--3">
                      <NumField id="p-ev-pre" label={t('policies.pre')} unit={t('policies.unitSeconds')} min={5} max={10} value={numOf(draft.evidence, 'pre_seconds')} onChange={(v) => patch('evidence', 'pre_seconds', v)} error={errText(errors['evidence.pre_seconds'])} />
                      <NumField id="p-ev-post" label={t('policies.post')} unit={t('policies.unitSeconds')} min={5} max={10} value={numOf(draft.evidence, 'post_seconds')} onChange={(v) => patch('evidence', 'post_seconds', v)} error={errText(errors['evidence.post_seconds'])} />
                      <NumField id="p-ev-ret" label={t('policies.retentionDays')} unit={t('policies.unitDays')} min={1} max={3650} value={numOf(draft.evidence, 'retention_days')} onChange={(v) => patch('evidence', 'retention_days', v)} error={errText(errors['evidence.retention_days'])} />
                    </div>
                    <div className="grid grid--2">
                      <Toggle checked={boolOf(draft.evidence, 'screen_clips', true)} onChange={(v) => patch('evidence', 'screen_clips', v)} title={t('policies.screenClips')} description={t('policies.screenClipsHint')} />
                      <Toggle checked={boolOf(draft.evidence, 'audio', true)} onChange={(v) => patch('evidence', 'audio', v)} title={t('policies.audioClips')} description={t('policies.audioClipsHint')} />
                    </div>
                  </fieldset>

                  <fieldset className="stack stack--tight">
                    <legend className="field__label">{t('policies.offline')}</legend>
                    <p className="muted small" style={{ margin: 0 }}>{t('policies.offlineHint')}</p>
                    <Field label={t('policies.offlinePolicy')} htmlFor="p-off">
                      <select id="p-off" value={strOf(draft.offline, 'policy', 'continue')} onChange={(e) => patch('offline', 'policy', e.target.value)}>
                        {OFFLINE_POLICIES.map((o) => (
                          <option key={o} value={o}>
                            {t(`policies.offlineOpt.${o}`)}
                          </option>
                        ))}
                      </select>
                    </Field>
                    <div className="grid grid--2">
                      <NumField id="p-off-grace" label={t('policies.grace')} unit={t('policies.unitSeconds')} min={0} max={3600} value={numOf(draft.offline, 'grace_seconds')} onChange={(v) => patch('offline', 'grace_seconds', v)} error={errText(errors['offline.grace_seconds'])} />
                      <NumField id="p-off-hb" label={t('policies.heartbeat')} unit={t('policies.unitSeconds')} min={1} max={120} value={numOf(draft.offline, 'heartbeat_seconds')} onChange={(v) => patch('offline', 'heartbeat_seconds', v)} error={errText(errors['offline.heartbeat_seconds'])} hint={t('policies.heartbeatHint')} />
                    </div>
                  </fieldset>

                  <fieldset className="stack stack--tight">
                    <legend className="field__label">{t('policies.browser')}</legend>
                    <div className="grid grid--2">
                      <Toggle checked={boolOf(draft.browser, 'require_fullscreen', true)} onChange={(v) => patch('browser', 'require_fullscreen', v)} title={t('policies.fullscreen')} description={t('policies.fullscreenHint')} />
                      <Toggle checked={boolOf(draft.browser, 'require_screen_share', true)} onChange={(v) => patch('browser', 'require_screen_share', v)} title={t('policies.screenShare')} description={t('policies.screenShareHint')} />
                      <Toggle checked={boolOf(draft.browser, 'block_copy_paste', true)} onChange={(v) => patch('browser', 'block_copy_paste', v)} title={t('policies.copyPaste')} description={t('policies.copyPasteHint')} />
                    </div>
                    <Field label={t('policies.lockdown')} htmlFor="p-lock" hint={t('policies.lockdownHint')}>
                      <select id="p-lock" value={strOf(draft.browser, 'lockdown', 'web')} onChange={(e) => patch('browser', 'lockdown', e.target.value)}>
                        {LOCKDOWN.map((l) => (
                          <option key={l} value={l}>
                            {t(`policies.lockdownOpt.${l}`)}
                          </option>
                        ))}
                      </select>
                    </Field>
                  </fieldset>

                  <fieldset className="stack stack--tight">
                    <legend className="field__label">{t('policies.privacy')}</legend>
                    <div className="grid grid--2">
                      <Toggle checked={boolOf(draft.privacy, 'live_video_allowed', true)} onChange={(v) => patch('privacy', 'live_video_allowed', v)} title={t('policies.liveVideo')} description={t('policies.liveVideoHint')} />
                      <Toggle checked={boolOf(draft.privacy, 'screen_monitoring', true)} onChange={(v) => patch('privacy', 'screen_monitoring', v)} title={t('policies.screenMonitoring')} description={t('policies.screenMonitoringHint')} />
                    </div>
                    <Field label={t('policies.noticeVersion')} htmlFor="p-notice" hint={t('policies.noticeVersionHint')}>
                      <input id="p-notice" value={strOf(draft.privacy, 'notice_version')} onChange={(e) => patch('privacy', 'notice_version', e.target.value || undefined)} />
                    </Field>
                  </fieldset>

                  <fieldset className="stack stack--tight">
                    <legend className="field__label">{t('policies.inference')}</legend>
                    <p className="muted small" style={{ margin: 0 }}>{t('policies.inferenceHint')}</p>
                    <div className="grid grid--2">
                      <NumField id="p-fps-min" label={t('policies.minFps')} unit={t('policies.unitFps')} min={2} max={10} value={numOf(draft.inference, 'min_fps')} onChange={(v) => patch('inference', 'min_fps', v)} error={errText(errors['inference.min_fps'])} />
                      <NumField id="p-fps-max" label={t('policies.maxFps')} unit={t('policies.unitFps')} min={2} max={10} value={numOf(draft.inference, 'max_fps')} onChange={(v) => patch('inference', 'max_fps', v)} error={errText(errors['inference.max_fps'])} />
                    </div>
                    <fieldset className="stack stack--tight">
                      <legend className="field__hint">{t('policies.backends')}</legend>
                      <div className="row gap wrap">
                        {BACKENDS.map((b) => {
                          const current = Array.isArray(draft.inference.backend_preference) ? (draft.inference.backend_preference as string[]) : [];
                          const on = current.includes(b);
                          return (
                            <label key={b} className="check small">
                              <input
                                type="checkbox"
                                checked={on}
                                onChange={() => patch('inference', 'backend_preference', on ? current.filter((x) => x !== b) : [...current, b])}
                              />
                              {t(`common:sensor.${b}`, { defaultValue: b })}
                            </label>
                          );
                        })}
                      </div>
                      {errors['inference.backend_preference'] && <div className="field__error" role="alert">{errText(errors['inference.backend_preference'])}</div>}
                    </fieldset>
                  </fieldset>

                  <Field label={t('policies.changeNote')} htmlFor="p-note" hint={t('policies.changeNoteHint')}>
                    <input id="p-note" value={draft.change_note ?? ''} onChange={(e) => setDraft({ ...draft, change_note: e.target.value })} />
                  </Field>
                </div>
              ) : (
                <div className="stack">
                  <Alert kind="warning" title={t('policies.jsonWarn')} />
                  {SECTIONS.map((s) => (
                    <JsonEditor key={s} id={`p-${s}`} label={t(`policies.${s}`)} rows={5} value={draft[s]} onChange={(v) => setDraft({ ...draft, [s]: v as Record<string, unknown> })} />
                  ))}
                  <JsonEditor id="p-detectors" label={t('policies.detectors')} rows={6} value={draft.detectors} onChange={(v) => setDraft({ ...draft, detectors: v as Record<string, boolean> })} />
                </div>
              )}
            </div>
          </Card>
        ) : (
          <Card title={t('policies.editor')} icon="policy">
            <EmptyState title={t('policies.pick')}>{t('policies.pickBody')}</EmptyState>
          </Card>
        )}
      </div>

      {draft?.id && <PolicyHistory policyId={draft.id} />}

      <Confirm
        open={Boolean(confirmDefault)}
        title={t('policies.confirmDefaultTitle')}
        description={t('policies.confirmDefaultBody', { name: confirmDefault?.name ?? '' })}
        confirmLabel={t('policies.setDefault')}
        tone="primary"
        onClose={() => setConfirmDefault(null)}
        onConfirm={() => confirmDefault && void makeDefault(confirmDefault)}
      />
    </div>
  );
}

/** История изменений политики (записи audit log, ТЗ §22). */
function PolicyHistory({ policyId }: { policyId: string }) {
  const { t } = useTranslation(['admin', 'common']);
  const { data } = useApi(() => adminApi.policyHistory(policyId), [policyId]);
  const rows = data?.items ?? [];
  return (
    <div style={{ marginTop: 'var(--s-4)' }}>
      <Card title={t('policies.history')} icon="audit">
        {rows.length === 0 ? (
          <p className="muted small">{t('policies.historyEmpty')}</p>
        ) : (
          <ul className="timeline">
            {rows.map((r) => (
              <li key={r.seq}>
                <span className="small">
                  <strong>{t(`audit.actions.${r.action}`, { defaultValue: r.action })}</strong> · {fmtDateTime(r.created_at)}
                  {r.new_values?.version ? <> · <code>{String(r.new_values.version)}</code></> : null}
                  {r.actor_role ? <span className="muted"> · {t(`common:roles.${r.actor_role}`, { defaultValue: r.actor_role })}</span> : null}
                </span>
              </li>
            ))}
          </ul>
        )}
      </Card>
    </div>
  );
}
