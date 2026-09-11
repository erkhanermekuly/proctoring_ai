/**
 * WebSocket-клиент (ТЗ §18, packages/contracts/ws-events.md): auth первым сообщением, ping/pong,
 * автопереподключение с backoff, подписка на типы событий.
 */
import type { WsEnvelope, WsServerEventType } from '@proctoring/contracts';
import { tokens, refreshTokens } from './client';

export const WS_BASE = import.meta.env.VITE_WS_BASE_URL ?? '/api/v1/ws';

type Handler = (msg: WsEnvelope) => void;

export interface WsClientOptions {
  path: string; // например `/sessions/${id}` или `/proctor?exam_id=...`
  onOpen?: () => void;
  onClose?: (code: number) => void;
  onAuth?: (data: unknown) => void;
  autoReconnect?: boolean;
}

function wsUrl(path: string): string {
  const base = WS_BASE.startsWith('ws') ? WS_BASE : `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}${WS_BASE}`;
  return `${base}${path}`;
}

export class WsClient {
  private ws: WebSocket | null = null;
  private handlers = new Map<string, Set<Handler>>();
  private closedByUser = false;
  private attempt = 0;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  authenticated = false;

  constructor(private opts: WsClientOptions) {}

  connect(): void {
    this.closedByUser = false;
    this.open();
  }

  private open(): void {
    const ws = new WebSocket(wsUrl(this.opts.path));
    this.ws = ws;
    ws.onopen = () => {
      this.attempt = 0;
      ws.send(JSON.stringify({ type: 'auth', token: tokens.accessToken }));
      this.opts.onOpen?.();
    };
    ws.onmessage = (ev) => {
      let msg: WsEnvelope;
      try {
        msg = JSON.parse(ev.data as string) as WsEnvelope;
      } catch {
        return;
      }
      if (msg.type === 'auth.ok') {
        this.authenticated = true;
        this.opts.onAuth?.(msg.data);
        this.startPing();
      }
      this.handlers.get(msg.type)?.forEach((h) => h(msg));
      this.handlers.get('*')?.forEach((h) => h(msg));
    };
    ws.onclose = async (ev) => {
      this.authenticated = false;
      this.stopPing();
      this.opts.onClose?.(ev.code);
      if (this.closedByUser || this.opts.autoReconnect === false) return;
      if (ev.code === 4401) {
        const ok = await refreshTokens();
        if (!ok) return;
      }
      const delay = Math.min(30000, 1000 * 2 ** this.attempt++) * (0.75 + Math.random() * 0.5);
      setTimeout(() => this.open(), delay);
    };
    ws.onerror = () => {
      /* onclose следует за onerror */
    };
  }

  private startPing(): void {
    this.stopPing();
    this.pingTimer = setInterval(() => this.send('ping', {}), 20000);
  }

  private stopPing(): void {
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.pingTimer = null;
  }

  send(type: string, data: unknown): boolean {
    if (this.ws?.readyState !== WebSocket.OPEN) return false;
    this.ws.send(JSON.stringify({ type, data }));
    return true;
  }

  on(type: WsServerEventType | '*', handler: Handler): () => void {
    if (!this.handlers.has(type)) this.handlers.set(type, new Set());
    this.handlers.get(type)!.add(handler);
    return () => this.handlers.get(type)?.delete(handler);
  }

  close(): void {
    this.closedByUser = true;
    this.stopPing();
    this.ws?.close(1000);
    this.ws = null;
  }

  get readyState(): number {
    return this.ws?.readyState ?? WebSocket.CLOSED;
  }
}
