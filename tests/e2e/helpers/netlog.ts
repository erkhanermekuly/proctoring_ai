import type { Page, Request } from "@playwright/test";

export interface NetEntry {
  method: string;
  url: string;
  path: string;
  requestBody?: string;
  requestHeaders: Record<string, string>;
  status?: number;
  responseBody?: string;
  failed?: string;
  startedAt: number;
  endedAt?: number;
}

export interface WsEntry {
  at: number;
  url: string;
  kind: "open" | "close" | "sent" | "received" | "error";
  data?: string;
}

export interface SentEvent {
  sequence_number: number;
  event_type: string;
  source: string;
  started_at: string;
  ended_at?: string | null;
  confidence?: number;
  quality_score?: number;
  model_version?: string;
  payload?: Record<string, unknown>;
  status?: number;
  sentAt: number;
}

const CAPTURE_RESPONSE = /\/(events|evidence|submit|start|sessions|identity-check|content|refresh|heartbeat|answers)(\/|$|\?)/;

/** Records every /api/v1 request of a page (bodies of JSON requests, statuses) and WebSocket frames. */
export class NetLog {
  readonly entries: NetEntry[] = [];
  readonly ws: WsEntry[] = [];
  private readonly byRequest = new WeakMap<Request, NetEntry>();

  constructor(page: Page) {
    this.attach(page);
  }

  attach(page: Page): void {
    page.on("request", (request) => {
      const url = request.url();
      if (!url.includes("/api/v1/")) return;
      const headers = request.headers();
      const contentType = headers["content-type"] ?? "";
      const entry: NetEntry = {
        method: request.method(),
        url,
        path: new URL(url).pathname.replace(/^\/api\/v1/, ""),
        requestHeaders: headers,
        startedAt: Date.now(),
      };
      if (contentType.includes("json")) entry.requestBody = request.postData() ?? undefined;
      this.byRequest.set(request, entry);
      this.entries.push(entry);
    });
    page.on("response", async (response) => {
      const entry = this.byRequest.get(response.request());
      if (!entry) return;
      entry.status = response.status();
      entry.endedAt = Date.now();
      if (CAPTURE_RESPONSE.test(entry.path)) {
        try {
          entry.responseBody = (await response.text()).slice(0, 4000);
        } catch {
          /* body not available */
        }
      }
    });
    page.on("requestfailed", (request) => {
      const entry = this.byRequest.get(request);
      if (!entry) return;
      entry.failed = request.failure()?.errorText ?? "failed";
      entry.endedAt = Date.now();
    });
    page.on("websocket", (socket) => {
      const url = socket.url();
      this.ws.push({ at: Date.now(), url, kind: "open" });
      socket.on("framesent", (frame) => this.ws.push({ at: Date.now(), url, kind: "sent", data: String(frame.payload).replace(/"access_token":"[^"]+"/, '"access_token":"***"') }));
      socket.on("framereceived", (frame) => this.ws.push({ at: Date.now(), url, kind: "received", data: String(frame.payload).slice(0, 500) }));
      socket.on("close", () => this.ws.push({ at: Date.now(), url, kind: "close" }));
      socket.on("socketerror", (error) => this.ws.push({ at: Date.now(), url, kind: "error", data: String(error) }));
    });
  }

  find(method: string, path: RegExp, since = 0): NetEntry[] {
    return this.entries.filter((entry) => entry.method === method && path.test(entry.path) && entry.startedAt >= since);
  }

  /** Every proctoring event the page tried to send, with the HTTP status of its batch. */
  sentEvents(since = 0): SentEvent[] {
    const out: SentEvent[] = [];
    for (const entry of this.find("POST", /^\/sessions\/[^/]+\/events$/, since)) {
      if (!entry.requestBody) continue;
      try {
        const body = JSON.parse(entry.requestBody) as { events: SentEvent[] };
        for (const event of body.events) out.push({ ...event, status: entry.status, sentAt: entry.startedAt });
      } catch {
        /* not JSON */
      }
    }
    return out;
  }

  summary(since = 0): Record<string, number> {
    const counts: Record<string, number> = {};
    for (const entry of this.entries) {
      if (entry.startedAt < since) continue;
      const key = `${entry.method} ${entry.path.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, "{id}")} → ${entry.status ?? entry.failed ?? "pending"}`;
      counts[key] = (counts[key] ?? 0) + 1;
    }
    return counts;
  }
}
