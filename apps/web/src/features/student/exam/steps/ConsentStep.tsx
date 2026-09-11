import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { studentApi, type SessionOut } from '../../api';
import { useApi } from '@/shared/hooks/useApi';
import { Card } from '@/shared/ui/Card';
import { Button } from '@/shared/ui/Button';
import { Icon, type IconName } from '@/shared/ui/Icon';
import { OrnamentDivider } from '@/shared/ui/Ornament';

const SCOPE_ICONS: Record<string, IconName> = { camera: 'camera', mic: 'mic', screen: 'screen', biometric: 'user', live_view: 'eye' };

export function ConsentStep({ session, onDone }: { session: SessionOut; onDone: (s: SessionOut) => void }) {
  const { t, i18n } = useTranslation(['student', 'common']);
  const { data: notice } = useApi(() => studentApi.consentNotice(), []);
  const version = notice?.version ?? session.requirements.consent_notice_version ?? '2026-09';
  const text = notice?.text?.[i18n.language] ?? notice?.text?.ru ?? t('consent.text');
  const req = session.requirements;
  // Live-наблюдение проктора (ADR-021) — отдельный пункт: студент должен знать о нём до экзамена (ТЗ §3).
  // Умолчание совпадает с сервером (ws/live.py): в режимах Manual и Hybrid разрешено, если политика не запретила.
  const privacy = (req.privacy ?? {}) as { live_video_allowed?: boolean; screen_monitoring?: boolean };
  const humanMode = req.proctoring_mode === 'MANUAL' || req.proctoring_mode === 'HYBRID';
  const liveAllowed = (privacy.live_video_allowed ?? humanMode) && Boolean(req.require_camera);
  const liveScreen = liveAllowed && (privacy.screen_monitoring ?? humanMode) && Boolean(req.require_screen_share);
  const scopes = [
    { key: 'camera', on: req.require_camera },
    { key: 'mic', on: req.require_mic },
    { key: 'screen', on: req.require_screen_share },
    { key: 'biometric', on: req.require_identity },
    { key: 'live_view', on: liveAllowed },
  ].filter((s) => s.on);
  const [checked, setChecked] = useState<Record<string, boolean>>({});
  const all = scopes.every((s) => checked[s.key]);
  const [busy, setBusy] = useState(false);

  async function accept() {
    setBusy(true);
    try {
      onDone(await studentApi.consent(session.id, version, scopes.map((s) => s.key)));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card title={t('consent.title')} icon="shield" ornament>
      <div className="consent-notice">
        <p style={{ whiteSpace: 'pre-line', margin: 0 }}>{text}</p>
      </div>
      <p className="muted xs">{t('consent.version', { v: version })}</p>

      <OrnamentDivider />

      <p><strong>{t('consent.scopes')}</strong></p>
      <div className="stack stack--tight">
        {scopes.map((s) => (
          <label key={s.key} className="check">
            <input type="checkbox" checked={Boolean(checked[s.key])} onChange={(e) => setChecked({ ...checked, [s.key]: e.target.checked })} />
            <span className="row gap-sm">
              <Icon name={SCOPE_ICONS[s.key] ?? 'info'} size={17} />
              <span>{s.key === 'live_view' ? t(liveScreen ? 'consent.live_view_screen' : 'consent.live_view') : t(`consent.${s.key}`)}</span>
            </span>
          </label>
        ))}
      </div>

      <div className="row gap wrap" style={{ marginTop: 'var(--s-4)' }}>
        <Button variant="primary" size="lg" icon="check" disabled={!all} loading={busy} onClick={accept}>
          {t('consent.accept')}
        </Button>
        <a className="link small" href="/docs/privacy" target="_blank" rel="noreferrer">
          {t('consent.policyLink')}
        </a>
      </div>
    </Card>
  );
}
