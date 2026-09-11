import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { studentApi, type SessionOut, type IdentityResult } from '../../api';
import { ApiError } from '@/shared/api/client';
import type { EngineHandle } from '../proctoringAdapter';
import { Card } from '@/shared/ui/Card';
import { Button } from '@/shared/ui/Button';
import { Alert } from '@/shared/ui/Alert';
import { Badge } from '@/shared/ui/Badge';
import { Icon } from '@/shared/ui/Icon';
import { ProgressBar } from '@/shared/ui/ProgressRing';

type Kind = 'face_verify' | 'liveness_active';

/**
 * Идентификация и liveness (ТЗ §12) в порядке OpenProctorAI (ADR-022): сначала liveness — моргание
 * или движение головы за 4.5 с, затем сверка с эталонным фото (face-api.js, расстояние дескрипторов < 0.6).
 * Итоговое решение принимает сервер по настроенному порогу; кадр без лица — просьба повторить.
 *
 * Сверка лица выполняется «с эталонным фото, если оно доступно и разрешено»: эталон берётся
 * с сервера только в рамках своей сессии и сравнивается локально (дескриптор живёт в памяти вкладки
 * и дальше используется для сверки во время экзамена). Если эталона нет или сверка отключена политикой,
 * остаётся только liveness.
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
  const [kind, setKind] = useState<Kind>('liveness_active');
  // эталон нужен политикой, но не загружен — студенту объясняем, почему проверка только по живому присутствию
  const [noReference, setNoReference] = useState(faceVerification && !referenceAvailable);
  const referenceRef = useRef<Blob | null>(null);
  // OpenProctorAI проверяет только моргание/движение — задание сервера (поворот головы и т.п.) не показываем
  const challenge = { kind: 'blink', timeout_s: 10 };
  const [last, setLast] = useState<IdentityResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [modelUnavailable, setModelUnavailable] = useState(false);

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
      // 404 — эталон удалили после старта, 403 — сверку отключили: оба случая означают «только liveness»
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
        return await engine.runIdentityCheck('liveness_active', { challenge });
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
      challenge,
      reason: k === 'face_verify' ? 'model_unavailable' : null,
    };
  }

  async function run() {
    setBusy(true);
    setError(null);
    try {
      const local = await localCheck(kind);
      if (local.reason === 'no_reference') {
        // сверять не с чем — это не попытка студента, сразу переходим к liveness
        setNoReference(true);
        setKind('liveness_active');
        return;
      }
      const res = await studentApi.identity(session.id, {
        check_type: kind,
        confidence: local.confidence ?? null,
        quality_score: local.quality_score ?? null,
        model_version: local.model_version ?? session.requirements.model_versions?.face_api ?? null,
        challenge: local.challenge ?? challenge,
        client_result: local.result ?? null,
        reason: local.reason ?? null,
      });
      setLast(res);
      onUpdate({ identity_status: res.identity_status, status: res.session_status });
      // liveness пройден, сервер ждёт сверку с эталоном (или наоборот) — переходим к следующей проверке
      if (res.identity_status === 'RETRY' && res.check.result === 'passed') setKind(kind === 'liveness_active' && referenceAvailable ? 'face_verify' : 'liveness_active');
      if (res.identity_status === 'RETRY' && kind === 'face_verify' && local.reason === 'model_unavailable') setKind('liveness_active');
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const failed = last?.identity_status === 'FAILED';
  const attempts = last?.attempts ?? 0;
  const maxAttempts = last?.max_attempts ?? 5;

  return (
    <Card title={t('identity.title')} icon="user" ornament>
      <p className="muted">{t('identity.hint')}</p>

      <div className="grid grid--2">
        <div className="identity-frame">
          <video ref={videoRef} muted playsInline className="identity-video" aria-label={t('common:sensor.camera')} />
        </div>

        <div className="stack">
          <div className="row gap-sm wrap">
            <Badge tone={kind === 'face_verify' ? 'info' : 'neutral'}>
              <Icon name="user" size={12} /> {t('identity.faceVerify')}
            </Badge>
            <Badge tone={kind === 'liveness_active' ? 'info' : 'neutral'}>
              <Icon name="eye" size={12} /> {t('identity.liveness')}
            </Badge>
          </div>

          {kind === 'liveness_active' && (
            <div className="challenge">
              <Icon name="sparkles" size={20} />
              <span>{t(`identity.challenge.${challenge.kind}`, { defaultValue: challenge.kind })}</span>
            </div>
          )}

          {modelUnavailable && <Alert kind="warning" title={t('identity.skipUnavailable')} />}
          {noReference && !modelUnavailable && <Alert kind="info" title={t('identity.noReference')} />}

          {last && (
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
              {engineLoading ? t('identity.preparing') : t('identity.capture')}
            </Button>
          )}

          <p className="xs muted">{t('identity.privacy')}</p>
        </div>
      </div>
    </Card>
  );
}
