/**
 * Upload of IMAGE_FILE answers: `PUT /sessions/{id}/answers/{question_id}/file` with the raw
 * file as the body (docs/api/contracts.md, «Сдача экзамена (F2b)»). XMLHttpRequest is used for
 * upload progress; the access token is refreshed once on 401, like `apiFetch`.
 */
import { API_BASE, ApiError, auth, refreshAccessToken } from "../api";
import { sha256Hex } from "./sha256";
import { uuid } from "./uuid";
import { ANSWER_FILE_MAX_BYTES, ANSWER_FILE_TYPES, type AnswerFileValue } from "./types/delivery";

export interface UploadOptions {
  onProgress?: (fraction: number) => void;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export type FileProblem = "type" | "size" | null;

const DEFAULT_TIMEOUT_MS = 120_000;

/**
 * Client-side pre-check mirroring the server rules: type whitelist and the size limit the
 * server reported (`exam.limits.answer_file_max_bytes`, 10 MB by default).
 */
export function fileProblem(file: Pick<File, "type" | "size">, maxBytes: number = ANSWER_FILE_MAX_BYTES): FileProblem {
  if (!(ANSWER_FILE_TYPES as readonly string[]).includes(file.type)) return "type";
  if (file.size <= 0 || file.size > maxBytes) return "size";
  return null;
}

interface RawResult {
  status: number;
  body: unknown;
}

function send(url: string, file: File, headers: Record<string, string>, options: UploadOptions): Promise<RawResult> {
  return new Promise((resolve, reject) => {
    if (options.signal?.aborted) {
      reject(new DOMException("Upload aborted", "AbortError"));
      return;
    }
    const xhr = new XMLHttpRequest();
    const abort = () => xhr.abort();
    options.signal?.addEventListener("abort", abort, { once: true });
    const done = () => options.signal?.removeEventListener("abort", abort);
    xhr.open("PUT", url);
    for (const [name, value] of Object.entries(headers)) xhr.setRequestHeader(name, value);
    xhr.timeout = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable && event.total > 0) options.onProgress?.(event.loaded / event.total);
    };
    xhr.onload = () => {
      done();
      let body: unknown = null;
      try {
        body = xhr.responseText ? JSON.parse(xhr.responseText) : null;
      } catch {
        body = null;
      }
      resolve({ status: xhr.status, body });
    };
    xhr.onerror = () => {
      done();
      reject(new ApiError(0, "Network error", { code: "NETWORK" }));
    };
    xhr.ontimeout = () => {
      done();
      reject(new ApiError(0, "Upload timed out", { code: "NETWORK" }));
    };
    xhr.onabort = () => {
      done();
      reject(new DOMException("Upload aborted", "AbortError"));
    };
    xhr.send(file);
  });
}

function toError(result: RawResult): ApiError {
  const detail = (result.body as { detail?: unknown } | null)?.detail;
  if (detail && typeof detail === "object" && !Array.isArray(detail)) {
    const record = detail as Record<string, unknown>;
    const code = typeof record.code === "string" ? record.code : undefined;
    const message = typeof record.message === "string" ? record.message : code ?? `HTTP ${result.status}`;
    return new ApiError(result.status, message, { code, detail });
  }
  return new ApiError(result.status, typeof detail === "string" ? detail : `HTTP ${result.status}`, { detail });
}

export async function uploadAnswerFile(
  sessionId: string,
  questionId: string,
  file: File,
  options: UploadOptions = {},
): Promise<AnswerFileValue> {
  let sha256: string | null = null;
  try {
    sha256 = await sha256Hex(file);
  } catch {
    sha256 = null; // Web Crypto is unavailable outside a secure context; the server hashes anyway
  }
  const url = `${API_BASE}/sessions/${encodeURIComponent(sessionId)}/answers/${encodeURIComponent(questionId)}/file`;
  const headers = (): Record<string, string> => {
    const token = auth.getAccessToken();
    return {
      "Content-Type": file.type,
      Accept: "application/json",
      "X-Filename": encodeURIComponent(file.name),
      "X-Correlation-Id": uuid(),
      ...(sha256 ? { "X-Content-Sha256": sha256 } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    };
  };
  let result = await send(url, file, headers(), options);
  if (result.status === 401 && (await refreshAccessToken())) result = await send(url, file, headers(), options);
  if (result.status >= 200 && result.status < 300) return result.body as AnswerFileValue;
  throw toError(result);
}
