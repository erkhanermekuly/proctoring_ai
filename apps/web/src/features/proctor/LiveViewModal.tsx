/**
 * Live-просмотр студента (ТЗ §9: «Live-видео только в режимах, где это разрешено»; ADR-021).
 * Камера и экран идут напрямую из браузера студента (WebRTC P2P); если прямое соединение
 * не установилось, показываются кадры раз в секунду через сокет сессии. Ничего не записывается,
 * а студент видит индикатор наблюдения.
 */
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { WsClient } from '@/shared/api/ws';
import { iceServers } from '@/shared/live/ice';
import { LiveView, type LiveViewState } from '@/shared/live/viewer';
import { Modal } from '@/shared/ui/Modal';
import { Badge } from '@/shared/ui/Badge';
import { Button } from '@/shared/ui/Button';
import { Icon } from '@/shared/ui/Icon';
import { Alert } from '@/shared/ui/Alert';

function StreamPane({ title, stream, frame, state, icon }: { title: string; stream: MediaStream | null; frame: string | null; state: LiveViewState; icon: 'camera' | 'screen' }) {
  const { t } = useTranslation('proctor');
  const ref = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    if (!ref.current) return;
    ref.current.srcObject = stream;
    if (stream) void ref.current.play().catch(() => undefined);
  }, [stream]);
  return (
    <figure className={`live-pane live-pane--${icon}`}>
      <figcaption className="live-pane__title">
        <Icon name={icon} size={15} /> {title}
      </figcaption>
      <div className="live-pane__media">
        {stream ? (
          <video ref={ref} muted playsInline autoPlay aria-label={title} />
        ) : frame ? (
          <img src={frame} alt={title} />
        ) : (
          <span className="live-pane__placeholder muted small">
            {state === 'connecting' ? t('liveView.waiting') : icon === 'screen' ? t('liveView.noScreen') : t('liveView.noSignal')}
          </span>
        )}
      </div>
    </figure>
  );
}

export function LiveViewModal({ sessionId, studentName, screenAllowed, onClose }: { sessionId: string; studentName: string; screenAllowed: boolean; onClose: () => void }) {
  const { t } = useTranslation('proctor');
  const [state, setState] = useState<LiveViewState>('connecting');
  const [reason, setReason] = useState<string | null>(null);
  const [camera, setCamera] = useState<MediaStream | null>(null);
  const [screen, setScreen] = useState<MediaStream | null>(null);
  const [frames, setFrames] = useState<{ camera: string | null; screen: string | null }>({ camera: null, screen: null });

  useEffect(() => {
    let view: LiveView | null = null;
    let closed = false;
    const client = new WsClient({
      path: `/sessions/${sessionId}`,
      onAuth: () => {
        if (view || closed) return; // переподключение сокета не должно заводить второй просмотр
        void iceServers().then((servers) => {
          if (closed) return;
          view = new LiveView(
            client,
            {
              onCamera: setCamera,
              onScreen: setScreen,
              onFrame: (kind, url) => setFrames((f) => ({ ...f, [kind]: url })),
              onState: (s, r) => {
                setState(s);
                setReason(r ?? null);
              },
            },
            { camera: true, screen: screenAllowed, iceServers: servers },
          );
          view.start();
        });
      },
    });
    client.connect();
    return () => {
      closed = true;
      view?.stop();
      client.close();
    };
  }, [sessionId, screenAllowed]);

  const tone = state === 'p2p' ? 'success' : state === 'frames' ? 'warning' : state === 'denied' ? 'danger' : 'neutral';

  return (
    <Modal
      open
      size="lg"
      title={t('liveView.title', { name: studentName })}
      onClose={onClose}
      footer={
        <div className="row gap between wrap">
          <span className="small muted">{t('liveView.transparency')}</span>
          <Button icon="close" onClick={onClose}>
            {t('liveView.stop')}
          </Button>
        </div>
      }
    >
      <div className="stack">
        <div className="row gap-sm wrap">
          <Badge tone={tone} dot>
            {t(`liveView.state.${state}`)}
          </Badge>
          {state === 'frames' && <span className="xs muted">{t('liveView.framesHint')}</span>}
        </div>
        {state === 'denied' && <Alert kind="warning" title={t(`liveView.denied.${reason ?? 'denied'}`, { defaultValue: t('liveView.denied.denied') })} />}
        <div className={`live-grid ${screenAllowed ? '' : 'live-grid--single'}`}>
          <StreamPane title={t('liveView.camera')} icon="camera" stream={camera} frame={frames.camera} state={state} />
          {screenAllowed && <StreamPane title={t('liveView.screen')} icon="screen" stream={screen} frame={frames.screen} state={state} />}
        </div>
        {!screenAllowed && <p className="xs muted">{t('liveView.screenDisabled')}</p>}
      </div>
    </Modal>
  );
}
