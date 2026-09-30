/**
 * Request helpers for authoring, grading and reports: every call gets a timeout and follows
 * the caller's AbortSignal (unmount). A timeout surfaces as a network error (`ApiError(0)`),
 * a caller abort as `AbortError` (ignored by `useAsyncData`).
 */
import { API_BASE, ApiError, api, apiFetch, isAbortError, toApiError } from "../../api";
import type { Problem } from "../types/exams";
import { digestHex } from "./digest";

export const REQUEST_TIMEOUT_MS = 20_000;
export const UPLOAD_TIMEOUT_MS = 120_000;

/** AbortSignal that fires after `ms` or when `parent` aborts (no `AbortSignal.any` needed). */
export function requestSignal(parent?: AbortSignal | null, ms: number = REQUEST_TIMEOUT_MS): AbortSignal {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new DOMException("Request timed out", "TimeoutError")), ms);
  const onParentAbort = () => controller.abort(parent?.reason ?? new DOMException("Aborted", "AbortError"));
  if (parent) {
    if (parent.aborted) onParentAbort();
    else parent.addEventListener("abort", onParentAbort, { once: true });
  }
  controller.signal.addEventListener(
    "abort",
    () => {
      clearTimeout(timer);
      parent?.removeEventListener("abort", onParentAbort);
    },
    { once: true },
  );
  return controller.signal;
}

/** JSON request with a timeout. */
export function request<T>(path: string, init: RequestInit = {}, ms?: number): Promise<T> {
  return api<T>(path, { ...init, signal: requestSignal(init.signal, ms) });
}

export function sendJson<T>(path: string, method: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  return request<T>(path, {
    method,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal,
  });
}

/** Raw response (headers, blobs) with the same timeout and error mapping as `api`. */
export async function requestRaw(path: string, init: RequestInit = {}, ms?: number): Promise<Response> {
  let response: Response;
  try {
    response = await apiFetch(`${API_BASE}${path}`, { ...init, signal: requestSignal(init.signal, ms) });
  } catch (cause) {
    if (cause instanceof ApiError || isAbortError(cause)) throw cause;
    throw new ApiError(0, cause instanceof Error ? cause.message : "Network error", { code: "NETWORK", detail: cause });
  }
  if (!response.ok) throw await toApiError(response);
  return response;
}

/** Raw-body upload (`POST /questions/{id}/attachments`): X-Filename and X-Content-Sha256. */
export async function uploadBody<T>(path: string, file: File, signal?: AbortSignal): Promise<T> {
  const response = await requestRaw(
    path,
    {
      method: "POST",
      body: file,
      signal,
      headers: {
        "Content-Type": file.type,
        Accept: "application/json",
        "X-Filename": encodeURIComponent(file.name),
        "X-Content-Sha256": await digestHex(file),
      },
    },
    UPLOAD_TIMEOUT_MS,
  );
  return (await response.json()) as T;
}

/** Saves a Blob as a file through a temporary object URL. */
export function saveBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

/** Validation problems carried by `QUESTION_INVALID` / `EXAM_INVALID` / `EXAM_NOT_READY`. */
export function problemsOf(error: unknown): Problem[] {
  if (!(error instanceof ApiError) || !error.detail || typeof error.detail !== "object") return [];
  const errors = (error.detail as { errors?: unknown }).errors;
  return Array.isArray(errors)
    ? errors.filter((item): item is Problem => Boolean(item) && typeof (item as Problem).code === "string")
    : [];
}
