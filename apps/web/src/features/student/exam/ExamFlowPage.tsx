/** Экзаменационный поток (ТЗ §7, §35): CREATED → SYSTEM_CHECK → IDENTITY_CHECK → READY → IN_PROGRESS/TEMP_OFFLINE → SUBMITTING → COMPLETED/TERMINATED. */
import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import type { SensorStatus, WsEnvelope } from '@proctoring/contracts';
import { studentApi, type SessionOut } from '../api';
import { SystemCheckStep } from './steps/SystemCheckStep';
import { ConsentStep } from './steps/ConsentStep';
import { IdentityStep } from './steps/IdentityStep';
import { StartStep } from './steps/StartStep';
import { ExamPlayer } from './ExamPlayer';
import { startEngine, type AiWarning, type EngineHandle } from './proctoringAdapter';
import { answersStore } from './answersStore';
import { mergeStatus } from './statusOrder';
import { WsClient } from '@/shared/api/ws';
import { LiveBroadcaster, type ActiveViewer } from '@/shared/live/broadcaster';
import { iceServers } from '@/shared/live/ice';
import { LiveSelfView } from './LiveSelfView';
import { applyServerTime, syncServerTime, ApiError } from '@/shared/api/client';
import { Spinner } from '@/shared/ui/Spinner';
import { Alert } from '@/shared/ui/Alert';
import { Card, Stat } from '@/shared/ui/Card';
import { Button } from '@/shared/ui/Button';
import { Icon } from '@/shared/ui/Icon';
import { Stepper, type Step } from './Stepper';
import { OrnamentSeal } from '@/shared/ui/Ornament';

type FlowStep = 'system' | 'consent' | 'identity' | 'start' | 'exam' | 'done';

function stepFor(s: SessionOut): FlowStep {
  if (s.status === 'COMPLETED' || s.status === 'TERMINATED' || s.status === 'SUBMITTING') return 'done';
  if (s.status === 'IN_PROGRESS' || s.status === 'TEMP_OFFLINE') return 'exam';
  if (s.status === 'CREATED' || s.status === 'SYSTEM_CHECK') return 'system';
  if (!s.consent_accepted_at) return 'consent';
  if (s.status === 'IDENTITY_CHECK') return 'identity';
  return 'start';
}

export function ExamFlowPage() {
  const { t } = useTranslation(['student', 'common']);
  const { sessionId = '' } = useParams();
  const navigate = useNavigate();
  const [session, setSession] = useState<SessionOut | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [sensor, setSensor] = useState<Partial<SensorStatus>>({ network: 'ok', fullscreen: 'unknown' });
  const [online, setOnline] = useState(true);
  const [deadlineAt, setDeadlineAt] = useState<string | null>(null);
  const [messages, setMessages] = useState<{ id: string; kind: string; text: string }[]>([]);
  const [pendingEvidence, setPendingEvidence] = useState(0);
  const [aiWarning, setAiWarning] = useState<AiWarning | null>(null);
  const streams = useRef<{ video: MediaStream | null; audio: MediaStream | null; screen: MediaStream | null }>({ video: null, audio: null, screen: null });
  const engine = useRef<EngineHandle | null>(null);
  // ref нужен императивным вызовам (сеть, экран), но сам не вызывает перерисовку: шаг идентификации
  // получал бы движок только при случайном следующем рендере. Поэтому готовый движок дублируется в state.
  const [engineHandle, setEngineHandle] = useState<EngineHandle | null>(null);
  const [engineLoading, setEngineLoading] = useState(false);
  const engineStarting = useRef(false);
  const acquired = useRef<Set<MediaStreamTrack>>(new Set());
  const mediaRequest = useRef<Promise<void> | null>(null);
  // экзамен завершён или страница закрыта: новые потоки не открываем, пришедшие — гасим
  const released = useRef(false);
  const mounted = useRef(true);
  const ws = useRef<WsClient | null>(null);
  // кто сейчас наблюдает за студентом (live-трансляция, ADR-021) — показывается студенту всегда
  const [liveViewers, setLiveViewers] = useState<ActiveViewer[]>([]);
  const live = useRef<LiveBroadcaster | null>(null);
  const seq = useRef(0);

  const update = useCallback((patch: Partial<SessionOut>) => setSession((s) => (s ? { ...s, ...patch } : s)), []);

  // загрузка сессии + серверное время
  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        await syncServerTime();
        const s = await studentApi.session(sessionId);
        if (!alive) return;
        setSession(s);
        setDeadlineAt(s.deadline_at);
        applyServerTime(s.server_time);
      } catch (e) {
        setError(e instanceof ApiError ? e.message : t('common:errors.network'));
      }
    })();
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId]);

  // WebSocket сессии (ТЗ §18)
  useEffect(() => {
    if (!session) return;
    const client = new WsClient({ path: `/sessions/${session.id}` });
    client.on('exam.time_sync', (m: WsEnvelope) => {
      const d = m.data as { server_time: string; deadline_at: string | null };
      applyServerTime(d.server_time);
      if (d.deadline_at) setDeadlineAt(d.deadline_at);
    });
    client.on('session.status', (m: WsEnvelope) => {
      const d = m.data as { status: string; deadline_at?: string | null };
      // сообщения могут приходить не по порядку (pub/sub): не откатываем более поздний статус
      setSession((s) => (s ? { ...s, status: mergeStatus(s.status, d.status) } : s));
      if (d.deadline_at) setDeadlineAt(d.deadline_at);
    });
    client.on('proctor.message', (m: WsEnvelope) => {
      const d = m.data as { message_id: string; kind: string; text: string };
      setMessages((prev) => [...prev, { id: d.message_id, kind: d.kind, text: d.text }]);
    });
    client.on('session.terminated', (m: WsEnvelope) => {
      const d = m.data as { reason: string };
      update({ status: 'TERMINATED', termination_reason: d.reason });
    });
    // live-наблюдение: по запросу проктора камера и экран идут ему напрямую (WebRTC P2P)
    let broadcaster: LiveBroadcaster | null = null;
    let disposed = false;
    void iceServers().then((servers) => {
      if (disposed) return;
      broadcaster = new LiveBroadcaster(client, () => ({ camera: streams.current.video, screen: streams.current.screen }), setLiveViewers, { iceServers: servers });
      broadcaster.attach();
      live.current = broadcaster;
    });
    client.connect();
    ws.current = client;
    return () => {
      disposed = true;
      broadcaster?.detach();
      live.current = null;
      client.close();
      ws.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session?.id]);

  // heartbeat (ТЗ §23: 5–15 с) во время экзамена
  useEffect(() => {
    if (!session || !['IN_PROGRESS', 'TEMP_OFFLINE'].includes(session.status)) return;
    const interval = (session.requirements.heartbeat_seconds || 10) * 1000;
    const beat = async () => {
      try {
        seq.current += 1;
        const res = await studentApi.heartbeat(session.id, seq.current, sensor as SensorStatus);
        applyServerTime(res.server_time);
        if (res.deadline_at) setDeadlineAt(res.deadline_at);
        if (!online) {
          setOnline(true);
          engine.current?.reportNetwork?.(false);
        }
        if (res.status !== session.status) setSession((s) => (s ? { ...s, status: mergeStatus(s.status, res.status) } : s));
      } catch (e) {
        if (e instanceof ApiError && e.status < 500 && e.status !== 429) return;
        setOnline(false);
        engine.current?.reportNetwork?.(true);
      }
    };
    void beat();
    const id = setInterval(() => void beat(), interval);
    return () => clearInterval(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session?.id, session?.status, online]);

  // датчики: fullscreen/visibility (для статус-бара; события создаёт движок/browser-guard)
  useEffect(() => {
    const onFs = () => setSensor((s) => ({ ...s, fullscreen: document.fullscreenElement ? 'ok' : 'off' }));
    document.addEventListener('fullscreenchange', onFs);
    onFs();
    return () => document.removeEventListener('fullscreenchange', onFs);
  }, []);

  /** Все треки, полученные от браузера (камера, микрофон, экран), — чтобы остановить их разом. */
  function register(s: MediaStream): MediaStream {
    s.getTracks().forEach((tr) => acquired.current.add(tr));
    // экзамен завершился, пока браузер ждал разрешения, — новый поток сразу гасим
    if (released.current) s.getTracks().forEach((tr) => tr.stop());
    return s;
  }

  /**
   * Выключить камеру, микрофон и демонстрацию экрана. Останавливается весь реестр, а не только
   * текущие потоки: иначе поток, открытый вторым параллельным запросом, оставался бы работать,
   * и индикатор камеры на вкладке горел после экзамена до перезагрузки страницы.
   */
  function releaseMedia(): void {
    released.current = true;
    acquired.current.forEach((tr) => tr.stop());
    acquired.current.clear();
    streams.current.video = null;
    streams.current.audio = null;
    streams.current.screen = null;
  }

  // медиапотоки для идентификации/экзамена
  async function ensureMedia(): Promise<void> {
    if (!session || released.current) return;
    const req = session.requirements;
    if (!(req.require_camera || req.require_identity) || streams.current.video) return;
    // Один запрос на всех: эффект запуска движка и кнопка «Начать» вызывают это почти одновременно,
    // а проверка «камеры ещё нет» стоит до await — без общего промиса камера открывалась дважды.
    mediaRequest.current ??= (async () => {
      try {
        const s = register(await navigator.mediaDevices.getUserMedia({ video: { width: { ideal: 640 }, height: { ideal: 480 }, frameRate: { ideal: 15 } }, audio: req.require_mic }));
        if (released.current) return;
        streams.current.video = new MediaStream(s.getVideoTracks());
        streams.current.audio = req.require_mic ? new MediaStream(s.getAudioTracks()) : null;
        setSensor((x) => ({ ...x, camera: 'ok', mic: req.require_mic ? 'ok' : 'off' }));
        s.getVideoTracks().forEach((tr) => (tr.onended = () => setSensor((x) => ({ ...x, camera: 'lost' }))));
        s.getAudioTracks().forEach((tr) => (tr.onended = () => setSensor((x) => ({ ...x, mic: 'lost' }))));
      } finally {
        mediaRequest.current = null;
      }
    })();
    return mediaRequest.current;
  }

  async function requestScreen(): Promise<void> {
    if (!session?.requirements.require_screen_share) return;
    const s = register(await navigator.mediaDevices.getDisplayMedia({ video: { displaySurface: 'monitor' } as MediaTrackConstraints, audio: false }));
    if (released.current) return;
    const track = s.getVideoTracks()[0];
    const surface = (track?.getSettings() as { displaySurface?: string }).displaySurface;
    if (surface && surface !== 'monitor') {
      s.getTracks().forEach((tr) => tr.stop());
      throw new Error(t('start.screenRequired'));
    }
    // повторная демонстрация («вернуться к демонстрации экрана») — прежний поток не должен остаться жить
    streams.current.screen?.getTracks().forEach((tr) => {
      tr.stop();
      acquired.current.delete(tr);
    });
    streams.current.screen = s;
    setSensor((x) => ({ ...x, screen_share: 'ok' }));
    if (track) track.onended = () => setSensor((x) => ({ ...x, screen_share: 'lost' }));
    engine.current?.attachScreen?.(s);
  }

  async function requestFullscreen(): Promise<void> {
    if (!session?.requirements.require_fullscreen) return;
    try {
      await document.documentElement.requestFullscreen({ navigationUI: 'hide' });
    } catch {
      /* пользователь может отказаться; статус покажет предупреждение */
    }
  }

  // Шаг зависит не только от статуса: при экзамене с идентификацией сессия уже в IDENTITY_CHECK
  // на шаге согласия, а само согласие меняет лишь consent_accepted_at. Подписка только на status
  // пропускала этот переход — движок на шаге идентификации не запускался вовсе.
  const flowStep = session ? stepFor(session) : null;

  // Экзамен завершён любым путём — кнопкой, по истечении времени или прерыванием проктора. Раньше ИИ
  // и камера останавливались только по кнопке или при уходе со страницы, и после автосдачи камера
  // продолжала работать, а движок бесконечно слал события в закрытую сессию. После экзамена
  // камере, микрофону, экрану и трансляции проктору работать незачем (ТЗ §3).
  useEffect(() => {
    if (flowStep !== 'done') return;
    void engine.current?.stop();
    engine.current = null;
    setEngineHandle(null);
    live.current?.detach();
    setLiveViewers([]);
    releaseMedia();
    if (document.fullscreenElement) void document.exitFullscreen().catch(() => undefined);
     
  }, [flowStep]);

  // старт движка Client AI при входе в идентификацию/экзамен
  useEffect(() => {
    if (!session) return;
    const step = stepFor(session);
    // смена статуса во время загрузки моделей не должна запускать второй движок
    if (!['identity', 'start', 'exam'].includes(step) || engine.current || engineStarting.current || released.current) return;
    // Флаг — до ожидания камеры: иначе смена шага (идентификация → старт) в это время запускала
    // второй движок. Сама смена шага запуск не отменяет — отменяют только уход со страницы и конец экзамена.
    engineStarting.current = true;
    (async () => {
      try {
        try {
          await ensureMedia();
        } catch {
          setSensor((x) => ({ ...x, camera: 'lost', mic: 'lost' }));
        }
        if (!mounted.current || released.current) return;
        const aiEnabled = session.proctoring_mode !== 'MANUAL' && Object.values(session.requirements.detectors ?? {}).some(Boolean);
        if (!aiEnabled) {
          setSensor((x) => ({ ...x, ai_backend: 'off' }));
          return;
        }
        setEngineLoading(true);
        const handle = await startEngine(
          session,
          streams.current,
          {
            onSensor: (s) => setSensor((x) => ({ ...x, ...s })),
            onUploadQueue: setPendingEvidence,
            onWarning: setAiWarning,
            onError: () => undefined,
          },
          // как в OpenProctorAI, нарушения отслеживаются только на экране экзамена
          { monitoring: step === 'exam' },
        );
        if (!mounted.current || released.current) {
          // страницу закрыли или экзамен завершился, пока грузились модели — движок не оставляем работать
          void handle?.stop();
          return;
        }
        engine.current = handle;
        setEngineHandle(handle);
      } finally {
        engineStarting.current = false;
        if (mounted.current) setEngineLoading(false);
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session?.id, flowStep]);

  // Мониторинг нарушений включается на экзамене и выключается на остальных шагах (ADR-022).
  // После перезагрузки страницы на экзамене эталон лица в памяти движка потерян — подгружаем его снова.
  useEffect(() => {
    if (!engineHandle) return;
    const inExam = flowStep === 'exam';
    engineHandle.setMonitoring?.(inExam);
    if (!inExam) {
      setAiWarning(null);
      return;
    }
    const identity = session?.requirements.identity ?? {};
    if (identity.face_verification !== false && identity.reference_available === true && engineHandle.hasIdentityReference && !engineHandle.hasIdentityReference()) {
      void studentApi
        .identityReference(session!.id)
        .then((blob) => engineHandle.setIdentityReference?.(blob))
        .catch(() => undefined); // без эталона монитор проверяет только наличие лица
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [engineHandle, flowStep]);

  // остановка всего при завершении/уходе
  useEffect(() => {
    mounted.current = true;
    released.current = false; // повторный монтаж (StrictMode в разработке) — страница снова может открыть камеру
    return () => {
      mounted.current = false;
      void engine.current?.stop();
      engine.current = null;
      releaseMedia();
      if (document.fullscreenElement) void document.exitFullscreen().catch(() => undefined);
    };
     
  }, []);

  async function onStart(): Promise<void> {
    if (!session) return;
    await ensureMedia();
    await requestFullscreen();
    await requestScreen();
    const s = await studentApi.start(session.id);
    applyServerTime(s.server_time);
    setSession(s);
    setDeadlineAt(s.deadline_at);
  }

  async function onSubmit(): Promise<void> {
    if (!session) return;
    try {
      const s = await studentApi.submit(session.id);
      setSession(s);
      await answersStore.clear(session.id);
      await engine.current?.stop();
      engine.current = null;
      setEngineHandle(null);
      if (document.fullscreenElement) await document.exitFullscreen().catch(() => undefined);
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) {
        const fresh = await studentApi.session(session.id);
        setSession(fresh);
      } else setError((e as Error).message);
    }
  }

  if (error)
    return (
      <div className="page narrow">
        <Alert kind="error" title={error} />
        <Link className="btn" to="/student">
          {t('flow.toList')}
        </Link>
      </div>
    );
  if (!session) return <Spinner fullscreen />;
  const step = stepFor(session);

  const steps: Step[] = [
    { key: 'system', label: t('flow.steps.system'), icon: 'monitor' },
    { key: 'consent', label: t('flow.steps.consent'), icon: 'shield' },
    { key: 'identity', label: t('flow.steps.identity'), icon: 'user' },
    { key: 'start', label: t('flow.steps.start'), icon: 'play' },
    { key: 'exam', label: t('flow.steps.exam'), icon: 'exam' },
  ];

  return (
    <div className={step === 'exam' ? 'page wide' : 'page narrow'}>
      {step !== 'exam' && step !== 'done' && <Stepper steps={steps} current={step} />}

      {step === 'system' && <SystemCheckStep session={session} onDone={(s) => setSession(s)} />}
      {step === 'consent' && <ConsentStep session={session} onDone={(s) => setSession(s)} />}
      {step === 'identity' && <IdentityStep session={session} engine={engineHandle} engineLoading={engineLoading} stream={streams.current.video} onUpdate={update} />}
      {step === 'start' && <StartStep session={session} onStart={onStart} />}

      {step === 'exam' && (
        <ExamPlayer
          session={session}
          deadlineAt={deadlineAt}
          sensor={sensor}
          online={online}
          proctorMessages={messages}
          onDismissMessage={(id) => {
            setMessages((m) => m.filter((x) => x.id !== id));
            void studentApi.readMessage(session.id, id).catch(() => undefined);
          }}
          onSubmit={onSubmit}
          onRequestFullscreen={requestFullscreen}
          onResumeScreen={requestScreen}
          onOnlineChange={(v) => {
            setOnline(v);
            engine.current?.reportNetwork?.(!v);
          }}
          pendingEvidence={pendingEvidence}
        />
      )}

      {(step === 'identity' || step === 'start' || step === 'exam') && (
        <>
          {/* на шаге идентификации камера и так крупно на экране — там остаётся только индикатор наблюдения */}
          <LiveSelfView stream={streams.current.video} viewers={liveViewers} showVideo={step !== 'identity'} ai={step === 'exam' && engineHandle ? (aiWarning ?? { active: false, code: null, message: null, hints: [] }) : null} />
          {step !== 'identity' && <div className="self-view-spacer" aria-hidden="true" />}
        </>
      )}

      {step === 'done' && (
        <Card
          title={session.status === 'TERMINATED' ? t('flow.terminated') : t('flow.completed')}
          icon={session.status === 'TERMINATED' ? 'warning' : 'success'}
          tone={session.status === 'TERMINATED' ? 'danger' : 'success'}
        >
          <div className="finish">
            <OrnamentSeal size={104} />
            {session.status === 'TERMINATED' ? (
              <p>{t('flow.terminatedReason', { reason: session.termination_reason ?? '—' })}</p>
            ) : (
              <>
                <p className="finish__lead">{t('flow.completedHint')}</p>
                <div className="grid grid--stats" style={{ width: '100%' }}>
                  <Stat label={t('flow.answersSaved')} value={session.answers.length} icon="check" tone="success" />
                  <Stat label={t('flow.submittedAt')} value={session.completed_at ? new Date(session.completed_at).toLocaleTimeString() : '—'} icon="clock" />
                  <Stat label={t('common:common.status')} value={t(`common:status.${session.grading_status}`)} icon="grading" />
                </div>
              </>
            )}
            <div className="row gap wrap center" style={{ justifyContent: 'center' }}>
              <Button variant="primary" icon="results" onClick={() => navigate(`/student/results/${session.id}`)}>
                {t('flow.toResults')}
              </Button>
              <Button icon="chevron-left" onClick={() => navigate('/student')}>
                {t('flow.toList')}
              </Button>
            </div>
            <p className="xs muted">
              <Icon name="shield" size={13} /> {t('common:footer.principle')}
            </p>
          </div>
        </Card>
      )}
    </div>
  );
}
