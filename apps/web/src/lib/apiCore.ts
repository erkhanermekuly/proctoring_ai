/**
 * Errors and timeouts of the HTTP layer (re-exported by api.ts; import from "../api").
 */

export const DEFAULT_TIMEOUT_MS = 15_000;
/** Pessimistic upload throughput used to extend the timeout of large request bodies. */
const UPLOAD_BYTES_PER_SECOND = 64 * 1024;
const MAX_TIMEOUT_MS = 30 * 60_000;
const UNKNOWN_BODY_TIMEOUT_MS = 5 * 60_000;

interface ApiErrorOptions {
  code?: string;
  detail?: unknown;
  retryAfter?: number;
}

export class ApiError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly detail: unknown;
  readonly retryAfter?: number;

  constructor(status: number, message: string, options: ApiErrorOptions = {}) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = options.code;
    this.detail = options.detail;
    this.retryAfter = options.retryAfter;
  }

  /** `true` when the request never reached the server (offline, DNS, timeout, CORS). */
  get isNetwork(): boolean {
    return this.status === 0;
  }
}

export function isAbortError(error: unknown): boolean {
  return error instanceof DOMException
    ? error.name === "AbortError"
    : error instanceof Error && error.name === "AbortError";
}

export function isTimeoutError(error: unknown): boolean {
  return error instanceof DOMException
    ? error.name === "TimeoutError"
    : error instanceof Error && error.name === "TimeoutError";
}

export interface ErrorBody {
  detail?: unknown;
}

export function messageFromDetail(detail: unknown, status: number): { message: string; code?: string } {
  if (typeof detail === "string") return { message: detail };
  if (Array.isArray(detail)) {
    const messages = detail
      .map((item) => (item && typeof item === "object" && "msg" in item ? String(item.msg) : ""))
      .filter(Boolean);
    return { message: messages.join("; ") || `HTTP ${status}` };
  }
  if (detail && typeof detail === "object") {
    const record = detail as Record<string, unknown>;
    const code = typeof record.code === "string" ? record.code : undefined;
    const message =
      typeof record.message === "string" ? record.message : (code ?? `HTTP ${status}`);
    return { message, code };
  }
  return { message: `HTTP ${status}` };
}

export async function toApiError(response: Response): Promise<ApiError> {
  let body: ErrorBody | null = null;
  try {
    body = (await response.json()) as ErrorBody;
  } catch {
    body = null;
  }
  const { message, code } = messageFromDetail(body?.detail, response.status);
  const retryHeader = response.headers.get("Retry-After");
  const retryAfter = retryHeader ? Number(retryHeader) : undefined;
  return new ApiError(response.status, message, {
    code,
    detail: body?.detail,
    retryAfter: Number.isFinite(retryAfter) ? retryAfter : undefined,
  });
}

export function networkError(cause: unknown): ApiError {
  return new ApiError(0, cause instanceof Error ? cause.message : "Network error", {
    code: isTimeoutError(cause) ? "TIMEOUT" : "NETWORK",
    detail: cause,
  });
}

// ---------------------------------------------------------------------------
// Timeouts
// ---------------------------------------------------------------------------

function bodySize(body: BodyInit | null | undefined): number | null {
  if (body === null || body === undefined) return 0;
  if (typeof body === "string") return body.length;
  if (typeof Blob !== "undefined" && body instanceof Blob) return body.size;
  if (body instanceof ArrayBuffer) return body.byteLength;
  if (ArrayBuffer.isView(body)) return body.byteLength;
  if (typeof URLSearchParams !== "undefined" && body instanceof URLSearchParams) {
    return body.toString().length;
  }
  return null;
}

/** Default timeout: 15 s plus the time to send the body at ~64 KB/s (≤ 30 min). */
export function requestTimeoutMs(init?: RequestInit): number {
  const size = bodySize(init?.body);
  if (size === null) return UNKNOWN_BODY_TIMEOUT_MS;
  return Math.min(MAX_TIMEOUT_MS, DEFAULT_TIMEOUT_MS + Math.ceil((size / UPLOAD_BYTES_PER_SECOND) * 1000));
}

export function timeoutSignal(ms: number): AbortSignal | undefined {
  if (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function") {
    return AbortSignal.timeout(ms);
  }
  if (typeof AbortController === "undefined") return undefined;
  const controller = new AbortController();
  setTimeout(() => controller.abort(), ms);
  return controller.signal;
}

/** Caller signal wins (its owner controls the lifetime); otherwise a default timeout. */
export function withTimeout(init: RequestInit | undefined): RequestInit {
  if (init?.signal) return init;
  return { ...init, signal: timeoutSignal(requestTimeoutMs(init)) };
}
