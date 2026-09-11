/**
 * Мелкие переиспользуемые элементы разделов «Проктор» и «Комиссия»:
 * чип-фильтр, инициалы студента, индикатор live-соединения, окно просмотра evidence.
 */
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import './proctor.css';
import { proctorApi, type MediaFull, type Participant } from './api';
import { useAuth } from '@/app/auth/store';
import { Badge, statusTone } from '@/shared/ui/Badge';
import { Button } from '@/shared/ui/Button';
import { Alert } from '@/shared/ui/Alert';
import { Modal } from '@/shared/ui/Modal';
import { Spinner } from '@/shared/ui/Spinner';
import { Icon, type IconName } from '@/shared/ui/Icon';
import { fmtDateTime, fmtDuration } from '@/shared/utils/format';
import { ApiError } from '@/shared/api/client';

/** Чип-фильтр: обычная кнопка с состоянием aria-pressed (доступно с клавиатуры). */
export function ChipToggle({ label, active, onClick, count, icon, title }: { label: string; active: boolean; onClick: () => void; count?: number; icon?: IconName; title?: string }) {
  return (
    <button type="button" className={`chip chip-btn ${active ? 'chip--active' : ''}`} aria-pressed={active} onClick={onClick} title={title}>
      {icon && <Icon name={icon} size={13} />}
      {label}
      {count !== undefined && <span className="chip__count">{count}</span>}
    </button>
  );
}

/** Инициалы студента вместо аватара (персональные фото в списке не показываются). */
export function Initials({ name }: { name: string }) {
  const letters = name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0]?.toUpperCase() ?? '')
    .join('');
  return (
    <span className="avatar" aria-hidden="true">
      {letters || '—'}
    </span>
  );
}

export type ConnState = 'connecting' | 'online' | 'offline';

/** Состояние WebSocket-канала наблюдения. */
export function ConnBadge({ state, label }: { state: ConnState; label: string }) {
  return (
    <span className={`pr-conn pr-conn--${state}`} role="status">
      {label}
    </span>
  );
}

/** Участник требует внимания: высокий риск, открытые инциденты или потеря связи. */
export function needsAttention(p: Participant): boolean {
  const open = (p.incident_counts.NEEDS_REVIEW ?? 0) + (p.incident_counts.NEW ?? 0) + (p.incident_counts.AUTO_GROUPED ?? 0);
  return p.risk.level === 'high' || open > 0 || p.offline;
}

/** Открытые инциденты участника (для сортировки и фильтра «требуют внимания»). */
export function openIncidents(p: Participant): number {
  return (p.incident_counts.NEEDS_REVIEW ?? 0) + (p.incident_counts.NEW ?? 0) + (p.incident_counts.AUTO_GROUPED ?? 0);
}

const fmtBytes = (n: number | null | undefined): string => {
  if (!n) return '—';
  const units = ['B', 'KB', 'MB', 'GB'];
  let v = n;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i += 1;
  }
  return `${v.toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
};

/**
 * Просмотр evidence (ТЗ §16): проигрывание фрагмента с pre/post контекстом, метаданные файла
 * (SHA-256, длительность, кодек, статус проверки целостности) и предупреждение об аудите доступа.
 */
export function EvidenceModal({ mediaId, onClose }: { mediaId: string | null; onClose: () => void }) {
  const { t } = useTranslation(['proctor', 'common']);
  const has = useAuth((s) => s.has);
  const [meta, setMeta] = useState<MediaFull | null>(null);
  const [url, setUrl] = useState<string | null>(null);
  const [contentType, setContentType] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!mediaId) return;
    let alive = true;
    setMeta(null);
    setUrl(null);
    setError(null);
    void (async () => {
      try {
        const [m, d] = await Promise.all([proctorApi.media(mediaId), proctorApi.download(mediaId, 'view')]);
        if (!alive) return;
        setMeta(m);
        setUrl(d.url);
        setContentType(d.content_type ?? m.content_type);
      } catch (e) {
        if (alive) setError(e instanceof ApiError ? e.message : t('common:errors.generic'));
      }
    })();
    return () => {
      alive = false;
    };
  }, [mediaId, t]);

  async function download() {
    if (!mediaId) return;
    try {
      const d = await proctorApi.download(mediaId, 'download');
      window.open(d.url, '_blank', 'noopener');
    } catch (e) {
      setError(e instanceof ApiError ? e.message : t('common:errors.generic'));
    }
  }

  const isAudio = (contentType ?? '').startsWith('audio/');
  return (
    <Modal
      open={!!mediaId}
      title={t('evidence.title')}
      size="lg"
      onClose={onClose}
      footer={
        <>
          {has('evidence:download') && (
            <Button icon="download" onClick={() => void download()}>
              {t('card.download')}
            </Button>
          )}
          <Button variant="primary" onClick={onClose}>
            {t('common:common.close')}
          </Button>
        </>
      }
    >
      <div className="stack">
        <Alert kind="warning" title={t('evidence.auditTitle')}>
          {t('evidence.auditText')}
        </Alert>
        {error && <Alert kind="error" title={error} />}
        {!error && !url && <Spinner />}
        {url &&
          (isAudio ? (
            <audio controls src={url} className="pr-evidence__player" aria-label={t('evidence.title')} />
          ) : (
            <video controls src={url} className="pr-evidence__player" aria-label={t('evidence.title')}>
              <track kind="captions" />
            </video>
          ))}
        {meta && (
          <dl className="pr-evidence__meta">
            <dt>{t('evidence.kind')}</dt>
            <dd>{meta.media_kind}</dd>
            <dt>{t('common:common.status')}</dt>
            <dd>
              <Badge tone={statusTone(meta.status)}>{t(`common:status.${meta.status}`, { defaultValue: meta.status })}</Badge>
            </dd>
            <dt>{t('evidence.duration')}</dt>
            <dd>{fmtDuration((meta.duration_ms ?? 0) / 1000)}</dd>
            <dt>{t('evidence.context')}</dt>
            <dd>
              −{Math.round(meta.pre_seconds ?? 0)} / +{Math.round(meta.post_seconds ?? 0)} {t('common:common.seconds')}
            </dd>
            <dt>{t('evidence.codec')}</dt>
            <dd>{meta.codec ?? contentType ?? '—'}</dd>
            <dt>{t('evidence.size')}</dt>
            <dd>{fmtBytes(meta.size_bytes)}</dd>
            <dt>{t('evidence.period')}</dt>
            <dd>
              {fmtDateTime(meta.started_at)} — {fmtDateTime(meta.ended_at)}
            </dd>
            <dt>{t('card.sha')}</dt>
            <dd>{meta.sha256 ?? '—'}</dd>
            <dt>{t('evidence.integrity')}</dt>
            <dd>
              <Badge tone={meta.sha256_verified ? 'success' : 'warning'}>{meta.sha256_verified ? t('card.verified') : t('card.unverified')}</Badge>
            </dd>
            <dt>{t('evidence.encryption')}</dt>
            <dd>{meta.encrypted_client_side ? t('evidence.encrypted') : t('evidence.serverSide')}</dd>
            <dt>{t('evidence.retention')}</dt>
            <dd>
              {fmtDateTime(meta.retention_until)}
              {meta.legal_hold ? ` · ${t('evidence.legalHold')}` : ''}
            </dd>
          </dl>
        )}
      </div>
    </Modal>
  );
}
