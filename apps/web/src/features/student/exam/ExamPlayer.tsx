/**
 * Экран прохождения экзамена (ТЗ §7, §11, §23).
 *
 * Таймер отсчитывается по серверному дедлайну, ответы сохраняются автоматически (сначала локально,
 * затем на сервер), состояние датчиков и предупреждения формулируются нейтрально (ТЗ §27).
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { SensorStatus } from '@proctoring/contracts';
import type { SessionOut } from '../api';
import { QuestionView } from './QuestionView';
import { SensorBar } from './SensorBar';
import { useAutosave } from './useAutosave';
import { answersStore } from './answersStore';
import { Button } from '@/shared/ui/Button';
import { Modal } from '@/shared/ui/Modal';
import { Alert } from '@/shared/ui/Alert';
import { Icon } from '@/shared/ui/Icon';
import { ProgressRing, ProgressBar } from '@/shared/ui/ProgressRing';
import { Badge } from '@/shared/ui/Badge';
import { serverNow } from '@/shared/api/client';
import { fmtDuration } from '@/shared/utils/format';

export interface PlayerProps {
  session: SessionOut;
  deadlineAt: string | null;
  sensor: Partial<SensorStatus>;
  online: boolean;
  proctorMessages: { id: string; kind: string; text: string }[];
  onDismissMessage: (id: string) => void;
  onSubmit: () => Promise<void>;
  onRequestFullscreen: () => Promise<void>;
  onResumeScreen: () => Promise<void>;
  onOnlineChange: (online: boolean) => void;
  pendingEvidence: number;
}

function isAnswered(a: Record<string, unknown> | null | undefined): boolean {
  if (!a) return false;
  return Object.values(a).some((v) => {
    if (v === null || v === undefined || v === '') return false;
    if (Array.isArray(v)) return v.length > 0;
    if (typeof v === 'object') return Object.keys(v as object).length > 0;
    return true;
  });
}

export function ExamPlayer(p: PlayerProps) {
  const { t } = useTranslation(['student', 'common']);
  const { session } = p;
  const req = session.requirements;
  const questions = session.questions;
  const [idx, setIdx] = useState(0);
  const [answers, setAnswers] = useState<Record<string, Record<string, unknown> | null>>(() =>
    Object.fromEntries(session.answers.map((a) => [a.question_id, a.answer])),
  );
  const [flags, setFlags] = useState<Set<string>>(new Set());
  const [finishOpen, setFinishOpen] = useState(false);
  const [locked, setLocked] = useState(false);
  const [remaining, setRemaining] = useState<number | null>(session.remaining_seconds);
  const questionRef = useRef<HTMLDivElement>(null);
  const autosave = useAutosave(session.id, { onLocked: () => setLocked(true), onDeadline: () => void p.onSubmit(), onOnlineChange: p.onOnlineChange });

  const totalSeconds = useMemo(() => (session.duration_minutes + (session.extra_time_minutes || 0)) * 60, [session.duration_minutes, session.extra_time_minutes]);

  useEffect(() => {
    void answersStore
      .seed(session.id, session.answers)
      .then(() => answersStore.local(session.id))
      .then((local) => {
        setAnswers((prev) => {
          const next = { ...prev };
          for (const l of local) next[l.question_id] = l.answer;
          return next;
        });
      });
  }, [session.id, session.answers]);

  useEffect(() => {
    const tick = () => {
      if (!p.deadlineAt) return;
      const rem = Math.max(0, Math.floor((Date.parse(p.deadlineAt) - serverNow().getTime()) / 1000));
      setRemaining(rem);
      if (rem === 0 && !locked) {
        setLocked(true);
        void autosave.flush().finally(() => p.onSubmit());
      }
    };
    tick();
    const id = setInterval(tick, 1000);
    return () => clearInterval(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [p.deadlineAt, locked]);

  const current = questions[idx];
  const answeredSet = useMemo(() => new Set(Object.entries(answers).filter(([, a]) => isAnswered(a)).map(([k]) => k)), [answers]);
  const unanswered = questions.filter((q) => !answeredSet.has(q.question_id));
  const progress = questions.length ? answeredSet.size / questions.length : 0;
  const timeRatio = remaining !== null && totalSeconds > 0 ? remaining / totalSeconds : 1;
  const timeTone = remaining === null ? 'default' : remaining < 60 ? 'danger' : remaining < 300 ? 'warning' : 'default';
  const fullscreenLost = req.require_fullscreen && p.sensor.fullscreen === 'off';

  const change = useCallback(
    (questionId: string, a: Record<string, unknown> | null) => {
      if (locked) return;
      setAnswers((prev) => ({ ...prev, [questionId]: a }));
      void autosave.save(questionId, a);
    },
    [locked, autosave],
  );

  const go = useCallback(
    (next: number) => {
      setIdx(Math.max(0, Math.min(questions.length - 1, next)));
      questionRef.current?.focus({ preventScroll: true });
      questionRef.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    },
    [questions.length],
  );

  // Горячие клавиши навигации (не мешают вводу текста)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement | null;
      if (el && ['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName)) return;
      if (e.key === 'ArrowRight') go(idx + 1);
      else if (e.key === 'ArrowLeft') go(idx - 1);
      else if (e.key.toLowerCase() === 'f' && current) {
        setFlags((f) => {
          const n = new Set(f);
          if (n.has(current.question_id)) n.delete(current.question_id);
          else n.add(current.question_id);
          return n;
        });
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [idx, go, current]);

  useEffect(() => {
    if (!req.block_copy_paste) return;
    const block = (e: Event) => e.preventDefault();
    document.addEventListener('contextmenu', block);
    return () => document.removeEventListener('contextmenu', block);
  }, [req.block_copy_paste]);

  async function finish() {
    setFinishOpen(false);
    setLocked(true);
    await autosave.flush();
    await p.onSubmit();
  }

  const saveState =
    autosave.state === 'saving'
      ? { text: t('player.saving'), icon: 'refresh' as const, tone: 'neutral' as const }
      : autosave.state === 'pending' || autosave.state === 'offline'
        ? { text: t('player.pending', { n: autosave.pendingCount }), icon: 'upload' as const, tone: 'warning' as const }
        : { text: t('player.saved'), icon: 'check' as const, tone: 'success' as const };

  return (
    <div className="player" onCopy={req.block_copy_paste ? (e) => e.preventDefault() : undefined}>
      {/* Панель состояния */}
      <div className="player__top">
        <div className="row between gap wrap">
          <div className="row gap wrap">
            <ProgressRing
              value={timeRatio}
              tone={timeTone}
              size={54}
              ariaLabel={t('player.timeLeft')}
              label={remaining !== null ? fmtDuration(remaining) : '—'}
            />
            <div>
              <div className="small muted">{t('player.timeLeft')}</div>
              <strong>{session.exam_title}</strong>
              <div className="row gap-sm" style={{ marginTop: 4 }}>
                <Badge tone={saveState.tone} dot>
                  {saveState.text}
                </Badge>
                {p.pendingEvidence > 0 && (
                  <Badge tone="neutral" title={t('player.evidenceUploading', { n: p.pendingEvidence })}>
                    <Icon name="upload" size={12} /> {p.pendingEvidence}
                  </Badge>
                )}
              </div>
            </div>
          </div>

          <div className="stack stack--tight" style={{ minWidth: 220 }}>
            <SensorBar
              status={{ ...p.sensor, network: p.online ? (p.sensor.network ?? 'ok') : 'lost' }}
              show={{ camera: req.require_camera, mic: req.require_mic, screen: req.require_screen_share, fullscreen: req.require_fullscreen }}
            />
            <div className="row gap-sm">
              <ProgressBar value={progress} ariaLabel={t('player.answered')} />
              <span className="small muted mono nowrap">
                {answeredSet.size}/{questions.length}
              </span>
            </div>
          </div>
        </div>
      </div>

      {/* Технические предупреждения — нейтральные формулировки (ТЗ §27) */}
      {!p.online && <Alert kind="warning" title={t('player.offline')} />}
      {fullscreenLost && (
        <Alert kind="warning" title={t('player.fullscreenLost')}>
          <Button size="sm" icon="monitor" onClick={() => void p.onRequestFullscreen()}>
            {t('player.returnFullscreen')}
          </Button>
        </Alert>
      )}
      {req.require_camera && p.sensor.camera === 'lost' && <Alert kind="warning" title={t('player.cameraLost')} />}
      {req.require_mic && p.sensor.mic === 'lost' && <Alert kind="warning" title={t('player.micLost')} />}
      {req.require_screen_share && (p.sensor.screen_share === 'lost' || p.sensor.screen_share === 'off') && (
        <Alert kind="warning" title={t('player.screenLost')}>
          <Button size="sm" icon="screen" onClick={() => void p.onResumeScreen()}>
            {t('player.resumeScreen')}
          </Button>
        </Alert>
      )}
      {p.proctorMessages.map((m) => (
        <Alert key={m.id} kind={m.kind === 'warning' ? 'warning' : 'info'} title={t('player.proctorMessage')} onClose={() => p.onDismissMessage(m.id)}>
          {m.text}
        </Alert>
      ))}
      {locked && <Alert kind="info" title={t('player.deadlinePassed')} />}

      <div className="player__body">
        {/* Вопрос */}
        <div className="card" ref={questionRef} tabIndex={-1}>
          <div className="card__head">
            <h2 className="card__title">
              {current ? t('player.question', { n: idx + 1, total: questions.length }) : ''}
              {current && <span className="chip">{t('player.points', { p: current.points })}</span>}
            </h2>
            {current && (
              <Button
                size="sm"
                variant={flags.has(current.question_id) ? 'primary' : 'ghost'}
                icon="flag"
                onClick={() =>
                  setFlags((f) => {
                    const n = new Set(f);
                    if (n.has(current.question_id)) n.delete(current.question_id);
                    else n.add(current.question_id);
                    return n;
                  })
                }
              >
                {t('player.flag')}
              </Button>
            )}
          </div>
          <div className="card__body">
            {current && (
              <>
                <p className="question-text">{current.text}</p>
                {current.media_url && <img src={current.media_url} alt="" className="question-media" />}
                <QuestionView
                  q={current}
                  answer={answers[current.question_id] ?? null}
                  onChange={(a) => change(current.question_id, a)}
                  blockPaste={req.block_copy_paste}
                  readOnly={locked}
                  sessionId={session.id}
                />
              </>
            )}
          </div>
          <div className="card__foot row between gap wrap">
            <Button onClick={() => go(idx - 1)} disabled={idx === 0} icon="chevron-left">
              {t('player.prev')}
            </Button>
            <span className="small muted">
              <span className="kbd">←</span> <span className="kbd">→</span> {t('player.hotkeys')}
            </span>
            {idx < questions.length - 1 ? (
              <Button variant="primary" onClick={() => go(idx + 1)} iconRight="chevron-right">
                {t('player.next')}
              </Button>
            ) : (
              <Button variant="success" icon="check" onClick={() => setFinishOpen(true)} disabled={locked}>
                {t('player.finish')}
              </Button>
            )}
          </div>
        </div>

        {/* Карта вопросов */}
        <aside className="card" aria-label={t('player.navigation')}>
          <div className="card__head">
            <h2 className="card__title">{t('player.navigation')}</h2>
          </div>
          <div className="card__body stack">
            <div className="player__nav-grid">
              {questions.map((q, i) => (
                <button
                  key={q.question_id}
                  type="button"
                  className={`qbtn ${i === idx ? 'qbtn--current' : answeredSet.has(q.question_id) ? 'qbtn--answered' : ''} ${flags.has(q.question_id) ? 'qbtn--flagged' : ''}`}
                  onClick={() => go(i)}
                  aria-current={i === idx ? 'true' : undefined}
                  aria-label={`${t('player.question', { n: i + 1, total: questions.length })} — ${answeredSet.has(q.question_id) ? t('player.answered') : t('player.unanswered')}`}
                >
                  {i + 1}
                </button>
              ))}
            </div>

            <dl className="legend">
              <div>
                <dt><span className="legend__swatch legend__swatch--answered" /></dt>
                <dd>{t('player.answered')}: {answeredSet.size}</dd>
              </div>
              <div>
                <dt><span className="legend__swatch" /></dt>
                <dd>{t('player.unanswered')}: {unanswered.length}</dd>
              </div>
              <div>
                <dt><span className="legend__swatch legend__swatch--flag" /></dt>
                <dd>{t('player.flagged')}: {flags.size}</dd>
              </div>
            </dl>

            <Button variant="danger" icon="check" block onClick={() => setFinishOpen(true)} disabled={locked}>
              {t('player.finish')}
            </Button>

            {req.block_copy_paste && <p className="muted xs">{t('player.copyBlocked')}</p>}
            {p.sensor.ai_backend && (
              <p className="muted xs">
                {p.sensor.ai_backend === 'off'
                  ? t('player.aiOff')
                  : t('player.aiStatus', { backend: p.sensor.ai_backend, fallback: p.sensor.ai_fallback ? ` (${t('common:sensor.fallback')})` : '' })}
              </p>
            )}
          </div>
        </aside>
      </div>

      <Modal
        open={finishOpen}
        title={t('player.finishTitle')}
        onClose={() => setFinishOpen(false)}
        footer={
          <>
            <Button onClick={() => setFinishOpen(false)}>{t('common:common.cancel')}</Button>
            <Button variant="danger" icon="check" onClick={() => void finish()}>
              {t('player.finish')}
            </Button>
          </>
        }
      >
        <p>{t('player.finishText', { n: unanswered.length })}</p>
        {unanswered.length > 0 && (
          <div className="stack stack--tight">
            <p className="small muted">{t('player.unansweredList')}</p>
            <div className="row gap-sm wrap">
              {unanswered.map((q) => (
                <button
                  key={q.question_id}
                  type="button"
                  className="qbtn"
                  onClick={() => {
                    setFinishOpen(false);
                    go(questions.findIndex((x) => x.question_id === q.question_id));
                  }}
                >
                  {q.position}
                </button>
              ))}
            </div>
          </div>
        )}
      </Modal>
    </div>
  );
}
