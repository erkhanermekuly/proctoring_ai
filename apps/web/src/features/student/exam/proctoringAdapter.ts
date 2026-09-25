/**
 * Адаптер между приложением и пакетом @proctoring/client-ai (ТЗ §13, §16, §23; логика ИИ — OpenProctorAI, ADR-022).
 * Приложение отвечает за транспорт: батчи событий → POST /sessions/{id}/events,
 * evidence → presign → PUT/stream → complete. Движок работает локально в браузере.
 */
import type { ClientProctoringEvent, SensorStatus } from '@proctoring/contracts';
import { studentApi, type SessionOut } from '../api';
import { ApiError, getClockOffsetMs } from '@/shared/api/client';

export interface EngineHandle {
  stop: () => Promise<void> | void;
  requestEvidence?: (reason: string) => void;
  attachScreen?: (stream: MediaStream) => void;
  detachScreen?: () => void;
  runIdentityCheck?: (kind: 'face_verify' | 'liveness_passive' | 'liveness_active', opts?: Record<string, unknown>) => Promise<Record<string, unknown>>;
  reportNetwork?: (lost: boolean) => void;
  getStatus?: () => Record<string, unknown>;
  ackEvents?: (seq: number) => void;
  /** Мониторинг нарушений — только на экране экзамена (до IN_PROGRESS сервер события не принимает). */
  setMonitoring?: (active: boolean) => void;
  /** Эталон лица для сверки во время экзамена (после перезагрузки страницы на экзамене). */
  setIdentityReference?: (image: Blob) => Promise<boolean>;
  hasIdentityReference?: () => boolean;
}

/** Предупреждение студенту от локального ИИ (плашка статуса OpenProctorAI). */
export interface AiWarning {
  active: boolean;
  code: string | null;
  message: string | null;
  hints: string[];
}

export interface EngineCallbacks {
  onSensor: (s: Partial<SensorStatus>) => void;
  onEvent?: (e: ClientProctoringEvent) => void;
  onWarning?: (w: AiWarning) => void;
  onError?: (e: unknown) => void;
  onUploadQueue?: (n: number) => void;
}

export interface EvidenceClipLike {
  blob: Blob;
  mimeType: string;
  codec: string;
  durationMs: number;
  startedAt: string;
  endedAt: string;
  triggerAt: string;
  preSeconds: number;
  postSeconds: number;
  sha256: string;
  clientEventIds: string[];
  kind?: 'evidence_video' | 'evidence_audio' | 'screen_clip';
  incidentId?: string | null;
}

/** Очередь событий с seq и повтором (используется, если движок отдаёт события по одному). */
/**
 * Отправка событий прокторинга батчами (ТЗ §23: при потере сети события копятся и досылаются).
 *
 * Ошибки делятся на временные и окончательные. Сеть, 5xx и 429 — временные: повтор с нарастающей
 * паузой до минуты. 409 (сессия уже завершена или прервана), 403 и 404 — окончательные: сервер эти
 * события не примет никогда, и повторять их бесконечно — значит нагружать сервер и держать вкладку
 * студента занятой после экзамена. 422 — битый батч: он отбрасывается, остальное досылается.
 */
export class EventSender {
  private buffer: ClientProctoringEvent[] = [];
  private seq = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private inflight = false;
  private backoffMs = 2000;
  private closed = false;
  ackedSeq = 0;
  constructor(private sessionId: string, private onAck?: (seq: number) => void) {}
  setOnAck(cb: (seq: number) => void): void {
    this.onAck = cb;
  }
  push(e: ClientProctoringEvent): void {
    if (this.closed) return;
    this.seq = Math.max(this.seq + 1, e.seq || 0);
    this.buffer.push({ ...e, seq: e.seq || this.seq });
    if (this.buffer.length >= 20) void this.flush();
    else if (!this.timer) this.timer = setTimeout(() => void this.flush(), 2000);
  }
  async flush(): Promise<void> {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.closed || this.inflight || this.buffer.length === 0) return;
    this.inflight = true;
    const batch = this.buffer.slice(0, 200);
    try {
      const res = await studentApi.events(this.sessionId, batch);
      this.buffer = this.buffer.filter((b) => !batch.includes(b));
      this.ackedSeq = res.acked_event_seq;
      this.backoffMs = 2000;
      this.onAck?.(res.acked_event_seq);
      if (this.buffer.length) this.timer = setTimeout(() => void this.flush(), 0);
    } catch (e) {
      const status = e instanceof ApiError ? e.status : 0;
      if (status === 409 || status === 403 || status === 404) {
        // сессия завершена/прервана или недоступна — эти события сервер не примет никогда
        this.close();
      } else if (status === 422) {
        this.buffer = this.buffer.filter((b) => !batch.includes(b));
        if (this.buffer.length) this.timer = setTimeout(() => void this.flush(), 0);
      } else {
        this.timer = setTimeout(() => void this.flush(), this.backoffMs);
        this.backoffMs = Math.min(60_000, this.backoffMs * 2);
      }
    } finally {
      this.inflight = false;
    }
  }
  /** Больше ничего не отправлять: снять таймер повтора и очистить буфер. */
  close(): void {
    this.closed = true;
    this.buffer = [];
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }
  get pending(): number {
    return this.buffer.length;
  }
  get isClosed(): boolean {
    return this.closed;
  }
}

/** Загрузка evidence: presign → PUT (или backend streaming) → complete; retry с backoff. */
export class EvidenceUploader {
  private queue: EvidenceClipLike[] = [];
  private busy = false;
  constructor(private sessionId: string, private onQueue?: (n: number) => void) {}
  enqueue(clip: EvidenceClipLike): void {
    this.queue.push(clip);
    this.onQueue?.(this.queue.length);
    void this.run();
  }
  private async run(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    let backoff = 1000;
    while (this.queue.length) {
      const clip = this.queue[0]!;
      try {
        const ext = clip.mimeType.includes('mp4') ? 'mp4' : clip.mimeType.includes('webm') ? 'webm' : 'bin';
        const pres = await studentApi.presign({
          session_id: this.sessionId, media_kind: clip.kind ?? 'evidence_video', content_type: clip.mimeType, ext, incident_id: clip.incidentId ?? null, client_event_ids: clip.clientEventIds,
          started_at: clip.startedAt, ended_at: clip.endedAt, trigger_at: clip.triggerAt, pre_seconds: clip.preSeconds, post_seconds: clip.postSeconds, size_bytes: clip.blob.size, sha256: clip.sha256, codec: clip.codec, duration_ms: clip.durationMs,
        });
        if (pres.upload_mode === 'presigned' && pres.upload.url) {
          try {
            const r = await fetch(pres.upload.url, { method: 'PUT', headers: pres.upload.headers, body: clip.blob });
            if (!r.ok) throw new Error(`put ${r.status}`);
            await studentApi.complete(pres.media_id, { sha256: clip.sha256, size_bytes: clip.blob.size, duration_ms: clip.durationMs, codec: clip.codec, etag: r.headers.get('etag') ?? undefined, client_event_ids: clip.clientEventIds });
          } catch {
            // хранилище недоступно браузеру напрямую (смешанное содержимое https→http, firewall, CORS):
            // отдаём клип через backend streaming (ADR-017), иначе доказательство не доедет вообще
            await studentApi.streamUpload(pres.stream_upload_path, clip.blob, `${pres.media_id}.${ext}`, clip.clientEventIds);
          }
        } else {
          await studentApi.streamUpload(pres.stream_upload_path, clip.blob, `${pres.media_id}.${ext}`, clip.clientEventIds);
        }
        this.queue.shift();
        this.onQueue?.(this.queue.length);
        backoff = 1000;
      } catch {
        await new Promise((r) => setTimeout(r, backoff + Math.random() * 500));
        backoff = Math.min(60000, backoff * 2);
      }
    }
    this.busy = false;
  }
  get pending(): number {
    return this.queue.length;
  }
}

function toRecordMs(iso: string | undefined | null): string {
  return iso ?? new Date(Date.now() + getClockOffsetMs()).toISOString();
}

/**
 * Диагностика движка Client AI. Ошибки локального ИИ (модель не загрузилась, backend недоступен)
 * не показываются студенту — они не его вина и не должны мешать экзамену. Но полностью терять их
 * нельзя: без записи в консоль отладка на стенде невозможна. Пишем scope и сообщение,
 * без кадров и персональных данных (ТЗ §22).
 */
function logEngineError(e: unknown): void {
  const err = e as { scope?: string; message?: string; fatal?: boolean } | null;
  const scope = err?.scope ?? 'engine';
  const message = err?.message ?? String(e);
  console.warn(`[client-ai] ${scope}: ${message}${err?.fatal ? ' (fatal)' : ''}`);
}

/**
 * Запуск движка Client AI. Импортируется динамически: при отсутствии пакета/моделей приложение
 * продолжает работу с browser-guard'ом (fallback), а статус AI = off.
 */
export async function startEngine(
  session: SessionOut,
  streams: { video: MediaStream | null; audio: MediaStream | null; screen: MediaStream | null },
  cb: EngineCallbacks,
  opts: { monitoring?: boolean } = {},
): Promise<EngineHandle | null> {
  const req = session.requirements;
  const sender = new EventSender(session.id);
  const uploader = new EvidenceUploader(session.id, cb.onUploadQueue);
  // Окно evidence берётся из политики, зафиксированной на старте сессии (ADR-007, ADR-025):
  // администратор задаёт «сколько секунд до и после нарушения записывать», ТЗ §16 — 5–10 с.
  const ev = (req.evidence ?? {}) as { pre_seconds?: number; post_seconds?: number };
  // Частота проверок (1 с, предметы — 2 с) задана логикой OpenProctorAI в движке.
  const config = {
    modelsBaseUrl: import.meta.env.VITE_MODELS_BASE_URL ?? '/models',
    sessionId: session.id,
    detectors: req.detectors ?? {},
    sensitivity: req.sensitivity ?? {},
    evidence: { preSeconds: Number(ev.pre_seconds), postSeconds: Number(ev.post_seconds) },
    monitoring: opts.monitoring ?? true,
    clockOffsetMs: getClockOffsetMs(),
    modelVersions: req.model_versions ?? {},
    lockdown: req.lockdown_level,
    blockCopyPaste: req.block_copy_paste,
    locale: document.documentElement.lang,
    initialSeq: session.last_event_seq,
  };
  try {
    const mod = (await import('@proctoring/client-ai')) as unknown as { createProctoringEngine: (c: unknown) => ProctoringEngineLike };
    const engine = mod.createProctoringEngine(config);
    sender.setOnAck((seq) => engine.ackEvents?.(seq));
    engine.on('event', (e: ClientProctoringEvent) => {
      sender.push({ ...e, started_at: toRecordMs(e.started_at), ended_at: e.ended_at ? toRecordMs(e.ended_at) : null });
      cb.onEvent?.(e);
    });
    engine.on('sensor', (s: Partial<SensorStatus>) => cb.onSensor(s));
    engine.on('warning', (w: AiWarning) => cb.onWarning?.({ active: w.active, code: w.code, message: w.message, hints: w.hints }));
    engine.on('evidence', (clip: EvidenceClipLike) => uploader.enqueue(clip));
    engine.on('backend', (b: { backend: string; fallback: boolean }) => cb.onSensor({ ai_backend: b.backend as SensorStatus['ai_backend'], ai_fallback: b.fallback }));
    engine.on('error', (e: unknown) => {
      logEngineError(e);
      cb.onError?.(e);
    });
    await engine.start({ video: streams.video ?? undefined, audio: streams.audio ?? undefined, screen: streams.screen ?? undefined });
    return {
      stop: async () => {
        await engine.stop();
        await sender.flush(); // последняя попытка дослать накопленное
        sender.close(); // и никаких повторов после экзамена
      },
      requestEvidence: (reason) => engine.requestEvidence?.(reason),
      attachScreen: (s) => engine.attachScreen?.(s),
      detachScreen: () => engine.detachScreen?.(),
      runIdentityCheck: (kind, opts) => engine.runIdentityCheck(kind, opts),
      reportNetwork: (lost) => engine.reportNetwork?.(lost),
      getStatus: () => engine.getStatus?.() ?? {},
      setMonitoring: (active) => engine.setMonitoring?.(active),
      setIdentityReference: async (image) => (await engine.setIdentityReference?.(image)) ?? false,
      hasIdentityReference: () => Boolean((engine.getStatus?.() as { identityReference?: boolean } | undefined)?.identityReference),
    };
  } catch (e) {
    logEngineError(e);
    cb.onError?.(e);
    cb.onSensor({ ai_backend: 'off', ai_fallback: true });
    return null;
  }
}

interface ProctoringEngineLike {
  start: (s: { video?: MediaStream; audio?: MediaStream; screen?: MediaStream }) => Promise<void>;
  stop: () => Promise<void> | void;
  on: (event: string, handler: (payload: never) => void) => unknown;
  runIdentityCheck: (kind: 'face_verify' | 'liveness_passive' | 'liveness_active', opts?: Record<string, unknown>) => Promise<Record<string, unknown>>;
  requestEvidence?: (reason: string) => void;
  attachScreen?: (s: MediaStream) => void;
  detachScreen?: () => void;
  reportNetwork?: (lost: boolean) => void;
  getStatus?: () => Record<string, unknown>;
  ackEvents?: (seq: number) => void;
  setMonitoring?: (active: boolean) => void;
  setIdentityReference?: (image: Blob) => Promise<boolean>;
}
