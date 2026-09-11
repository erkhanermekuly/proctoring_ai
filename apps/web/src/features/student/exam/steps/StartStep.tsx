import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { SessionOut } from '../../api';
import { Card } from '@/shared/ui/Card';
import { Button } from '@/shared/ui/Button';
import { Alert } from '@/shared/ui/Alert';
import { Icon, type IconName } from '@/shared/ui/Icon';
import { OrnamentDivider } from '@/shared/ui/Ornament';

export function StartStep({ session, onStart }: { session: SessionOut; onStart: () => Promise<void> }) {
  const { t } = useTranslation(['student', 'common']);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const req = session.requirements;

  const steps = ([
    { icon: 'monitor', text: t('start.willFullscreen'), on: req.require_fullscreen },
    { icon: 'screen', text: t('start.willScreen'), on: req.require_screen_share },
    { icon: 'camera', text: t('start.willCamera'), on: req.require_camera },
    { icon: 'clock', text: t('start.willTimer'), on: true },
  ] satisfies { icon: IconName; text: string; on: boolean }[]).filter((s) => s.on);

  async function begin() {
    setBusy(true);
    setError(null);
    try {
      await onStart();
    } catch (e) {
      setError(t('start.permissionsFailed', { msg: (e as Error).message }));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card title={t('start.title')} icon="play" ornament>
      <p>{t('start.hint')}</p>

      <div className="row gap wrap" style={{ margin: 'var(--s-4) 0' }}>
        <span className="chip chip--active">
          <Icon name="clock" size={14} />
          {t('start.duration', { m: session.duration_minutes })}
        </span>
        {session.extra_time_minutes > 0 && (
          <span className="chip">
            <Icon name="plus" size={14} />
            {t('start.extra', { m: session.extra_time_minutes })}
          </span>
        )}
        <span className="chip">
          <Icon name="question" size={14} />
          {session.questions.length || t('list.questions')}
        </span>
      </div>

      <ul className="check-list">
        {steps.map((s) => (
          <li key={s.text} className="check-list__item">
            <span className="check-list__icon">
              <Icon name={s.icon} size={18} />
            </span>
            <span className="check-list__body">
              <span className="check-list__name">{s.text}</span>
            </span>
          </li>
        ))}
      </ul>

      {session.exam_rules_text && (
        <>
          <OrnamentDivider />
          <details open>
            <summary>{t('start.rules')}</summary>
            <p style={{ whiteSpace: 'pre-line' }}>{session.exam_rules_text}</p>
            {session.exam_instructions && <p className="small muted" style={{ whiteSpace: 'pre-line' }}>{session.exam_instructions}</p>}
            {session.allowed_materials && session.allowed_materials.length > 0 && (
              <p className="small">
                <strong>{t('list.materials')}:</strong> {session.allowed_materials.join(', ')}
              </p>
            )}
          </details>
        </>
      )}

      {req.require_screen_share && <Alert kind="info" title={t('start.screenRequired')} />}
      {error && <Alert kind="error" title={error} />}

      <Button variant="primary" size="lg" icon="play" onClick={begin} loading={busy}>
        {t('start.begin')}
      </Button>
    </Card>
  );
}
