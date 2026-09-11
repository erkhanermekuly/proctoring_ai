import { useTranslation } from 'react-i18next';
import type { SensorStatus } from '@proctoring/contracts';
import { Icon, type IconName } from '@/shared/ui/Icon';

const ICONS: Record<string, IconName> = { camera: 'camera', mic: 'mic', screen_share: 'screen', fullscreen: 'monitor', network: 'network' };

/** Состояние камеры, микрофона, экрана, сети и полноэкранного режима (ТЗ §7, §27). */
export function SensorBar({ status, show }: { status: Partial<SensorStatus>; show: { camera: boolean; mic: boolean; screen: boolean; fullscreen: boolean } }) {
  const { t } = useTranslation();
  const items: { key: keyof SensorStatus; label: string; visible: boolean }[] = [
    { key: 'camera', label: t('sensor.camera'), visible: show.camera },
    { key: 'mic', label: t('sensor.mic'), visible: show.mic },
    { key: 'screen_share', label: t('sensor.screen_share'), visible: show.screen },
    { key: 'fullscreen', label: t('sensor.fullscreen'), visible: show.fullscreen },
    { key: 'network', label: t('sensor.network'), visible: true },
  ];
  return (
    <div className="sensor-bar" aria-live="polite">
      {items
        .filter((i) => i.visible)
        .map((i) => {
          const v = (status[i.key] as string | undefined) ?? 'unknown';
          return (
            <span key={i.key} className={`sensor sensor--${v}`} title={`${i.label}: ${t(`sensor.${v}`)}`}>
              <Icon name={ICONS[i.key as string] ?? 'info'} size={13} />
              <span className="sr-only">{i.label}: </span>
              <span aria-hidden="true">{i.label}</span>
            </span>
          );
        })}
      {status.ai_backend && status.ai_backend !== 'off' && (
        <span className={`sensor ${status.ai_fallback ? 'sensor--degraded' : 'sensor--ok'}`} title={t('sensor.ai')}>
          <Icon name="ai" size={13} />
          {t(`sensor.${status.ai_backend}`, { defaultValue: status.ai_backend })}
          {status.ai_fps ? ` · ${status.ai_fps} fps` : ''}
        </span>
      )}
    </div>
  );
}
