import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { studentApi, type SessionOut, type IdentityResult } from '../../api';
import { ApiError } from '@/shared/api/client';
import type { EngineHandle } from '../proctoringAdapter';
import { Card } from '@/shared/ui/Card';
import { Button } from '@/shared/ui/Button';
import { Alert } from '@/shared/ui/Alert';
import { Icon } from '@/shared/ui/Icon';
import { ProgressBar } from '@/shared/ui/ProgressRing';

type Kind = 'face_verify' | 'liveness_passive' | 'liveness_active';
type Liveness = 'none' | 'passive' | 'active';

/** Пауза после готовности камеры и моделей перед автоматическим снимком: кадр успевает стабилизироваться. */
const AUTO_START_MS = 1200;

/**
 * Идентификация (ТЗ §12) одним снимком, без действий студента (ADR-024): как только камера и модели готовы,
 * проверка запускается сама. За один прогон выполняются подряд все нужные проверки — сверка с эталонным фото
 * (face-api.js, расстояние дескрипторов < 0.6) и подтверждение присутствия (живое лицо в кадре) — второго нажатия
 * не требуется. Задание «моргните» показывается только при liveness = active в политике.
 * Итоговое решение принимает сервер по настроенному порогу; кадр без лица — просьба повторить, не попытка.
 *
 * Эталон берётся с сервера только в рамках своей сессии и сравнивается локально (дескриптор живёт в памяти вкладки
 * и дальше используется для сверки во время экзамена). Если эталона нет или сверка отключена политикой,
 * остаётся только подтверждение присутствия.
 */
export function IdentityStep({
  session,
  engine,
  engineLoading = false,
  stream,
  onUpdate,
}: {
  session: SessionOut;
  engine: EngineHandle | null;
  /** Модели локального ИИ ещё загружаются: запуск проверки без них дал бы пустую попытку. */
  engineLoading?: boolean;
  stream: MediaStream | null;
  onUpdate: (s: Partial<SessionOut>) => void;
}) {
  const { t } = useTranslation(['student', 'common']);
  const videoRef = useRef<HTMLVideoElement>(null);
  const identityPolicy = session.requirements.identity ?? {};
  const faceVerification = identityPolicy.face_verification !== false;
  const referenceAvailable = faceVerification && identityPolicy.reference_available === true;
  const livenessRaw = String(identityPolicy.liveness ?? 'passive');
  const liveness: Liveness = livenessRaw === 'none' || livenessRaw === 'active' ? livenessRaw : 'passive';
  // эталон нужен политикой, но не загружен — студенту объясняем, почему проверка только по присутствию
  const [noReference, setNoReference] = useState(faceVerification && !referenceAvailable);
  const referenceRef = useRef<Blob | null>(null);
  const challenge = { kind: 'blink', timeout_s: 10 };
  const [last, setLast] = useState<IdentityResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [stage, setStage] = useState<Kind | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [modelUnavailable, setModelUnavailable] = useState(false);
  /** Проверка уже запускалась (вручную или сама) — автозапуск больше не нужен. */
  const started = useRef(false);
  const ready = !!engine && !engineLoading;

  useEffect(() => {
    if (videoRef.current && stream) {
      videoRef.current.srcObject = stream;
      void videoRef.current.play().catch(() => undefined);
    }
  }, [stream]);

  async function loadReference(): Promise<Blob | null> {
    if (referenceRef.current) return referenceRef.current;
    try {
      referenceRef.current = await studentApi.identityReference(session.id);
      return referenceRef.current;
    } catch (e) {
      // 404 — эталон удалили после старта, 403 — сверку отключили: оба случая означают «только присутствие»
      if (e instanceof ApiError && (e.status === 404 || e.status === 403)) return null;
      throw e;
    }
  }

  async function localCheck(k: Kind): Promise<Record<string, unknown>> {
    if (engine?.runIdentityCheck) {
      try {
        if (k === 'face_verify') {
          const reference = await loadReference();
          if (!reference) return { result: 'retry', confidence: null, quality_score: null, model_version: null, challenge: null, reason: 'no_reference' };
          return await engine.runIdentityCheck('face_verify', { referenceImage: reference });
        }
        return await engine.runIdentityCheck(k, k === 'liveness_active' ? { challenge } : {});
      } catch (e) {
        if (String((e as Error)?.message ?? e).includes('unavailable')) setModelUnavailable(true);
        throw e;
      }
    }
    return {
      result: k === 'face_verify' ? 'retry' : 'passed',
      confidence: k === 'face_verify' ? null : 0.9,
      quality_score: 0.8,
      model_version: null,
      challenge: k === 'liveness_active' ? challenge : null,
      reason: k === 'face_verify' ? 'model_unavailable' : null,
    };
  }

  /** Что выполнить за один прогон: сверка с эталоном (если он есть), затем присутствие по политике. */
  function plan(skipReference: boolean): Kind[] {
    const steps: Kind[] = [];
    if (referenceAvailable && !skipReference) steps.push('face_verify');
    if (liveness === 'active') steps.push('liveness_active');
    else if (liveness === 'passive' || steps.length === 0) steps.push('liveness_passive');
    return steps;
  }

  async function run() {
    if (busy) return;
    started.current = true;
    setBusy(true);
    setError(null);
    try {
      let skipReference = noReference;
      for (const k of plan(skipReference)) {
        setStage(k);
        const local = await localCheck(k);
        if (local.reason === 'no_reference') {
          // сверять не с чем — это не попытка студента, сразу идём к присутствию
          setNoReference(true);
          skipReference = true;
          continue;
        }
        const res = await studentApi.identity(session.id, {
          check_type: k,
          confidence: local.confidence ?? null,
          quality_score: local.quality_score ?? null,
          model_version: local.model_version ?? session.requirements.model_versions?.face_api ?? null,
          challenge: local.challenge ?? (k === 'liveness_active' ? challenge : null),
          client_result: local.result ?? null,
          reason: local.reason ?? null,
        });
        setLast(res);
        onUpdate({ identity_status: res.identity_status, status: res.session_status });
        // не пройдено — попытка окончена, следующая проверка без этой не имеет смысла; подтверждено — всё сделано
        if (res.check.result !== 'passed' || res.identity_status === 'VERIFIED') break;
      }
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
      setStage(null);
    }
  }

  // камера и модели готовы — снимок делается сам, студенту ничего нажимать не нужно
  useEffect(() => {
    if (!ready || started.current) return;
    const id = setTimeout(() => {
      if (!started.current) void run();
    }, AUTO_START_MS);
    return () => clearTimeout(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready]);

  const failed = last?.identity_status === 'FAILED';
  const attempts = last?.attempts ?? 0;
  const maxAttempts = last?.max_attempts ?? 5;
  const stageLabel = stage === 'face_verify' ? t('identity.faceVerify') : stage ? t('identity.liveness') : null;

  return (
    <Card title={t('identity.title')} icon="user">
      <p className="muted">{t('identity.hint')}</p>

      <div className="grid grid--2">
        <div className="identity-frame">
          <video ref={videoRef} muted playsInline className="identity-video" aria-label={t('common:sensor.camera')} />
        </div>

        <div className="stack">
          {liveness === 'active' && (
            <div className="challenge">
              <Icon name="sparkles" size={20} />
              <span>{t('identity.challenge.blink')}</span>
            </div>
          )}

          {busy && <Alert kind="info" title={t('identity.running')}>{stageLabel}</Alert>}
          {!busy && !last && ready && <p className="small muted">{t('identity.auto')}</p>}

          {modelUnavailable && <Alert kind="warning" title={t('identity.skipUnavailable')} />}
          {noReference && !modelUnavailable && <Alert kind="info" title={t('identity.noReference')} />}

          {last && !busy && (
            <Alert kind={last.check.result === 'passed' ? 'success' : last.check.result === 'retry' ? 'warning' : 'error'} title={last.message}>
              <div className="stack stack--tight">
                <span>{t('identity.attempt', { n: attempts, max: maxAttempts })}</span>
                <ProgressBar value={attempts / maxAttempts} ariaLabel={t('identity.attempt', { n: attempts, max: maxAttempts })} />
                {last.check.quality_score !== null && (
                  <span className="xs muted">
                    {t('identity.quality')}: {Math.round((last.check.quality_score ?? 0) * 100)}%
                    {last.check.confidence !== null && ` · ${t('identity.confidence')}: ${Math.round((last.check.confidence ?? 0) * 100)}%`}
                  </span>
                )}
              </div>
            </Alert>
          )}

          {error && <Alert kind="error" title={error} />}

          {failed ? (
            <Alert kind="warning" title={t('identity.manual')}>
              {t('identity.waiting')}
            </Alert>
          ) : (
            <Button variant="primary" size="lg" icon="camera" onClick={run} loading={busy || engineLoading} disabled={engineLoading}>
              {engineLoading ? t('identity.preparing') : last ? t('identity.retry') : t('identity.capture')}
            </Button>
          )}

          <p className="xs muted">{t('identity.privacy')}</p>
        </div>
      </div>
    </Card>
  );
}
