/**
 * Превью своей камеры и индикатор live-наблюдения (ТЗ §3: без скрытого наблюдения; §27: прозрачность).
 * Студент видит, что попадает в кадр, и всегда видит, когда проктор смотрит трансляцию и что
 * именно (камера, экран) — даже если превью свёрнуто.
 *
 * На экзамене здесь же — плашка локального ИИ, как в OpenProctorAI (ADR-022): зелёная «AI-мониторинг»
 * или красная с предупреждением (телефон, несколько лиц, взгляд, шум…) и подсказки детектора предметов.
 */
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { ActiveViewer } from '@/shared/live/broadcaster';
import type { AiWarning } from './proctoringAdapter';
import { Icon } from '@/shared/ui/Icon';

const STORAGE_KEY = 'proctoring.selfview.collapsed';

export function LiveSelfView({ stream, viewers, showVideo, ai = null }: { stream: MediaStream | null; viewers: ActiveViewer[]; showVideo: boolean; ai?: AiWarning | null }) {
  const { t } = useTranslation('student');
  const ref = useRef<HTMLVideoElement>(null);
  const [collapsed, setCollapsed] = useState(() => {
    try {
      return localStorage.getItem(STORAGE_KEY) === '1';
    } catch {
      return false;
    }
  });

  useEffect(() => {
    if (!ref.current) return;
    ref.current.srcObject = stream;
    if (stream) void ref.current.play().catch(() => undefined);
  }, [stream, collapsed, showVideo]);

  function toggle() {
    setCollapsed((c) => {
      try {
        localStorage.setItem(STORAGE_KEY, c ? '0' : '1');
      } catch {
        /* приватный режим */
      }
      return !c;
    });
  }

  const watched = viewers.length > 0;
  if (!showVideo && !watched) return null;
  const names = [...new Set(viewers.map((v) => v.name).filter(Boolean))].join(', ');
  const screen = viewers.some((v) => v.screen);

  return (
    <aside className={`self-view ${collapsed ? 'self-view--collapsed' : ''} ${watched ? 'self-view--watched' : ''}`} aria-label={t('selfView.title')}>
      {watched && (
        <div className="self-view__live" role="status" aria-live="polite">
          <span className="self-view__dot" aria-hidden="true" />
          <span>
            <strong>{names ? t('selfView.watchedBy', { names }) : t('selfView.watched')}</strong>
            <span className="self-view__what">{screen ? t('selfView.cameraAndScreen') : t('selfView.cameraOnly')} · {t('selfView.notRecorded')}</span>
          </span>
        </div>
      )}
      {ai && (
        <div className={`self-view__ai ${ai.active ? 'self-view__ai--alert' : ''}`} role="status" aria-live={ai.active ? 'assertive' : 'polite'}>
          <span className="self-view__ai-dot" aria-hidden="true" />
          <span>{ai.active ? t(`aiWarning.${ai.code ?? 'unknown_object'}`, { defaultValue: ai.message ?? t('aiWarning.look_at_camera') }) : t('aiWarning.monitoring')}</span>
        </div>
      )}
      {showVideo && (
        <>
          {!collapsed && ai && ai.hints.length > 0 && <div className="self-view__hints xs mono">{ai.hints.join(' | ')}</div>}
          {!collapsed &&
            (stream ? (
              <video ref={ref} className="self-view__video" muted playsInline autoPlay aria-label={t('selfView.title')} />
            ) : (
              <div className="self-view__empty small">
                <Icon name="camera" size={18} /> {t('selfView.noCamera')}
              </div>
            ))}
          <button type="button" className="self-view__toggle" onClick={toggle} aria-expanded={!collapsed}>
            <Icon name={collapsed ? 'camera' : 'close'} size={14} />
            {collapsed ? t('selfView.show') : t('selfView.hide')}
          </button>
        </>
      )}
    </aside>
  );
}
