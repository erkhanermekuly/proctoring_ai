/**
 * Очередь клиентских событий (ТЗ §23): sequence number, персистентность в IndexedDB,
 * дедупликация по client_event_id, drain(limit) для батчей и ack(seq) по подтверждению сервера.
 */
import type { ClientProctoringEvent } from '@proctoring/contracts';
import { indexedDbAvailable, openClientAiDb, type ClientAiDb } from '../storage/db';

export interface EventQueueOptions {
  sessionId: string;
  /** Персистентность в IndexedDB (по умолчанию — если доступна). */
  persist?: boolean;
  dbName?: string;
  /** Начальный seq (last_event_seq сессии с сервера), если очередь пуста. */
  initialSeq?: number;
  maxSize?: number;
}

export type QueuedEvent = ClientProctoringEvent;

export class EventQueue {
  readonly sessionId: string;
  private seq: number;
  private readonly items: QueuedEvent[] = [];
  private readonly ids = new Set<string>();
  private acked = 0;
  private db: ClientAiDb | null = null;
  private readonly persist: boolean;
  private readonly dbName: string | undefined;
  private readonly maxSize: number;
  private ready: Promise<void> | null = null;

  constructor(options: EventQueueOptions) {
    this.sessionId = options.sessionId;
    this.seq = Math.max(0, options.initialSeq ?? 0);
    this.acked = this.seq;
    this.persist = options.persist ?? indexedDbAvailable();
    this.dbName = options.dbName;
    this.maxSize = options.maxSize ?? 5000;
  }

  /** Загружает неотправленные события прошлой загрузки страницы (той же сессии). */
  init(): Promise<void> {
    if (this.ready) return this.ready;
    this.ready = (async () => {
      if (!this.persist || !indexedDbAvailable()) return;
      try {
        this.db = await openClientAiDb(this.dbName);
        const rows = await this.db.getAllFromIndex('events', 'by_session', this.sessionId);
        rows.sort((a, b) => a.seq - b.seq);
        for (const row of rows) {
          const ev = row.event as QueuedEvent;
          if (this.ids.has(ev.client_event_id)) continue;
          this.items.push(ev);
          this.ids.add(ev.client_event_id);
          if (ev.seq > this.seq) this.seq = ev.seq;
        }
      } catch {
        this.db = null;
      }
    })();
    return this.ready;
  }

  get lastSeq(): number {
    return this.seq;
  }

  get ackedSeq(): number {
    return this.acked;
  }

  get size(): number {
    return this.items.length;
  }

  nextSeq(): number {
    return ++this.seq;
  }

  /** Добавляет событие (seq назначается, если 0/отсутствует). Дубликат по client_event_id игнорируется. */
  push(event: Omit<QueuedEvent, 'seq'> & { seq?: number }): QueuedEvent | null {
    if (this.ids.has(event.client_event_id)) return null;
    const seq = event.seq && event.seq > 0 ? event.seq : this.nextSeq();
    if (seq > this.seq) this.seq = seq;
    const stored: QueuedEvent = { ...event, seq };
    this.items.push(stored);
    this.ids.add(stored.client_event_id);
    if (this.items.length > this.maxSize) {
      const dropped = this.items.splice(0, this.items.length - this.maxSize);
      for (const d of dropped) this.ids.delete(d.client_event_id);
      void this.deleteRows(dropped.map((d) => d.seq));
    }
    if (this.db) {
      void this.db
        .put('events', { key: this.rowKey(seq), sessionId: this.sessionId, seq, clientEventId: stored.client_event_id, event: stored })
        .catch(() => undefined);
    }
    return stored;
  }

  /** До `limit` неподтверждённых событий по возрастанию seq (идемпотентно до ack). */
  drain(limit = 200): QueuedEvent[] {
    return this.items.slice(0, Math.max(0, limit));
  }

  /** Сервер подтвердил seq ≤ ackedSeq: удаляем из памяти и IndexedDB. */
  ack(ackedSeq: number): number {
    if (ackedSeq <= this.acked) return 0;
    this.acked = ackedSeq;
    const removed: number[] = [];
    while (this.items.length > 0 && this.items[0].seq <= ackedSeq) {
      const ev = this.items.shift()!;
      this.ids.delete(ev.client_event_id);
      removed.push(ev.seq);
    }
    void this.deleteRows(removed);
    return removed.length;
  }

  has(clientEventId: string): boolean {
    return this.ids.has(clientEventId);
  }

  async clear(): Promise<void> {
    const seqs = this.items.map((e) => e.seq);
    this.items.length = 0;
    this.ids.clear();
    await this.deleteRows(seqs);
  }

  private rowKey(seq: number): string {
    return `${this.sessionId}:${seq}`;
  }

  private async deleteRows(seqs: number[]): Promise<void> {
    if (!this.db || seqs.length === 0) return;
    try {
      const tx = this.db.transaction('events', 'readwrite');
      await Promise.all([...seqs.map((s) => tx.store.delete(this.rowKey(s))), tx.done]);
    } catch {
      /* ignore */
    }
  }
}
