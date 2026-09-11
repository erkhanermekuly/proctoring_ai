/**
 * HTTP-клиент API (/api/v1): bearer access token в памяти, refresh по 401 (cookie + X-Requested-With),
 * единый формат ошибок {error:{code,message,details}, correlation_id}.
 */
export const API_BASE = import.meta.env.VITE_API_BASE_URL ?? '/api/v1';

export interface ApiErrorBody {
  error: { code: string; message: string; details?: unknown };
  correlation_id?: string | null;
}

export class ApiError extends Error {
  status: number;
  code: string;
  details?: unknown;
  correlationId?: string | null;
  constructor(status: number, body: Partial<ApiErrorBody> | null, fallback: string) {
    super(body?.error?.message ?? fallback);
    this.status = status;
    this.code = body?.error?.code ?? `http_${status}`;
    this.details = body?.error?.details;
    this.correlationId = body?.correlation_id ?? null;
  }
}

type TokenListener = (token: string | null) => void;

class TokenStore {
  private access: string | null = null;
  private refreshToken: string | null = null;
  private listeners = new Set<TokenListener>();
  get accessToken(): string | null {
    return this.access;
  }
  get refresh(): string | null {
    return this.refreshToken;
  }
  set(access: string | null, refresh?: string | null): void {
    this.access = access;
    if (refresh !== undefined) this.refreshToken = refresh;
    try {
      if (refresh !== undefined) {
        if (refresh) sessionStorage.setItem('proctoring.refresh', refresh);
        else sessionStorage.removeItem('proctoring.refresh');
      }
    } catch {
      /* private mode */
    }
    this.listeners.forEach((l) => l(access));
  }
  restore(): void {
    try {
      this.refreshToken = sessionStorage.getItem('proctoring.refresh');
    } catch {
      this.refreshToken = null;
    }
  }
  subscribe(l: TokenListener): () => void {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  }
}

export const tokens = new TokenStore();
tokens.restore();

let refreshing: Promise<boolean> | null = null;

export async function refreshTokens(): Promise<boolean> {
  if (refreshing) return refreshing;
  // Пока идёт запрос, пользователь мог войти заново (медленный 401 на старте страницы и быстрый вход):
  // ответ относится к старой паре токенов и не должен ни стирать, ни подменять новую.
  const sentAccess = tokens.accessToken;
  const sentRefresh = tokens.refresh;
  const superseded = () => tokens.accessToken !== sentAccess || tokens.refresh !== sentRefresh;
  refreshing = (async () => {
    try {
      const res = await fetch(`${API_BASE}/auth/refresh`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'proctoring-web' },
        body: JSON.stringify({ refresh_token: sentRefresh }),
      });
      if (!res.ok) {
        if (superseded()) return tokens.accessToken !== null;
        tokens.set(null, null);
        return false;
      }
      const data = (await res.json()) as { access_token: string; refresh_token?: string | null };
      if (superseded()) return tokens.accessToken !== null;
      tokens.set(data.access_token, data.refresh_token ?? null);
      return true;
    } catch {
      return false;
    } finally {
      refreshing = null;
    }
  })();
  return refreshing;
}

export interface RequestOptions extends Omit<RequestInit, 'body'> {
  body?: unknown;
  query?: Record<string, string | number | boolean | undefined | null>;
  raw?: boolean;
  retryOn401?: boolean;
  idempotencyKey?: string;
}

function buildUrl(path: string, query?: RequestOptions['query']): string {
  const url = path.startsWith('http') ? path : `${API_BASE}${path.startsWith('/') ? '' : '/'}${path}`;
  if (!query) return url;
  const qs = new URLSearchParams();
  Object.entries(query).forEach(([k, v]) => {
    if (v !== undefined && v !== null && v !== '') qs.set(k, String(v));
  });
  const s = qs.toString();
  return s ? `${url}${url.includes('?') ? '&' : '?'}${s}` : url;
}

export async function request<T>(path: string, opts: RequestOptions = {}): Promise<T> {
  const { body, query, raw, retryOn401 = true, idempotencyKey, headers, ...rest } = opts;
  const h = new Headers(headers ?? {});
  if (!(body instanceof FormData) && body !== undefined) h.set('Content-Type', 'application/json');
  if (tokens.accessToken) h.set('Authorization', `Bearer ${tokens.accessToken}`);
  if (idempotencyKey) h.set('Idempotency-Key', idempotencyKey);
  h.set('X-Requested-With', 'proctoring-web');
  const res = await fetch(buildUrl(path, query), {
    ...rest,
    headers: h,
    credentials: 'include',
    body: body === undefined ? undefined : body instanceof FormData ? body : JSON.stringify(body),
  });
  if (res.status === 401 && retryOn401 && !path.includes('/auth/login') && !path.includes('/auth/refresh')) {
    const ok = await refreshTokens();
    if (ok) return request<T>(path, { ...opts, retryOn401: false });
  }
  if (!res.ok) {
    let parsed: Partial<ApiErrorBody> | null = null;
    try {
      parsed = (await res.json()) as ApiErrorBody;
    } catch {
      parsed = null;
    }
    throw new ApiError(res.status, parsed, res.statusText || 'Ошибка запроса');
  }
  if (raw) return res as unknown as T;
  if (res.status === 204) return undefined as T;
  const ct = res.headers.get('content-type') ?? '';
  if (ct.includes('application/json')) return (await res.json()) as T;
  return (await res.blob()) as unknown as T;
}

export const api = {
  get: <T>(path: string, opts?: RequestOptions) => request<T>(path, { ...opts, method: 'GET' }),
  post: <T>(path: string, body?: unknown, opts?: RequestOptions) => request<T>(path, { ...opts, method: 'POST', body }),
  put: <T>(path: string, body?: unknown, opts?: RequestOptions) => request<T>(path, { ...opts, method: 'PUT', body }),
  patch: <T>(path: string, body?: unknown, opts?: RequestOptions) => request<T>(path, { ...opts, method: 'PATCH', body }),
  delete: <T>(path: string, opts?: RequestOptions) => request<T>(path, { ...opts, method: 'DELETE' }),
};

/** Разница часов клиента и сервера (server - client), мс. Сервер — источник истины (ТЗ §11, §23). */
let clockOffsetMs = 0;
export function getClockOffsetMs(): number {
  return clockOffsetMs;
}
export function applyServerTime(serverTimeIso: string, requestStartedAt = Date.now()): number {
  const rtt = Date.now() - requestStartedAt;
  const server = Date.parse(serverTimeIso) + rtt / 2;
  clockOffsetMs = server - Date.now();
  return clockOffsetMs;
}
export async function syncServerTime(): Promise<number> {
  const started = Date.now();
  const data = await api.get<{ server_time: string }>('/time');
  return applyServerTime(data.server_time, started);
}
export function serverNow(): Date {
  return new Date(Date.now() + clockOffsetMs);
}
