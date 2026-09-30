import type { TFunction } from "i18next";

import { ApiError } from "../api";

function detailRecord(error: ApiError): Record<string, unknown> {
  return error.detail && typeof error.detail === "object" && !Array.isArray(error.detail)
    ? (error.detail as Record<string, unknown>)
    : {};
}

/** Localized reasons of `PASSWORD_TOO_WEAK` (`detail.reasons`), joined into one sentence. */
export function passwordReasons(error: unknown, t: TFunction): string {
  if (!(error instanceof ApiError) || error.code !== "PASSWORD_TOO_WEAK") return "";
  const reasons = detailRecord(error).reasons;
  if (!Array.isArray(reasons)) return "";
  return reasons
    .map((reason) => t(`account.password.reasons.${String(reason)}`, { defaultValue: String(reason) }))
    .join(" ");
}

/** Human-readable, localized description of any error thrown by the API layer. */
export function describeError(error: unknown, t: TFunction): string {
  if (error instanceof ApiError) {
    const detail = detailRecord(error);
    const params = {
      seconds: error.retryAfter ?? (typeof detail.retry_after === "number" ? detail.retry_after : 60),
      minLength: typeof detail.min_length === "number" ? detail.min_length : 6,
      // INTERNAL_ERROR: код обращения для поиска в логах сервера (X-Correlation-Id).
      correlationId: typeof detail.correlation_id === "string" ? detail.correlation_id : "—",
    };
    if (error.code) {
      const translated = t(`errors.codes.${error.code}`, { defaultValue: "", ...params });
      if (translated) {
        const reasons = passwordReasons(error, t);
        return reasons ? `${translated} ${reasons}` : translated;
      }
    }
    if (error.isNetwork) return t("errors.network");
    switch (error.status) {
      case 401:
        return t("errors.unauthorized");
      case 403:
        return t("errors.forbidden");
      case 404:
        return t("errors.notFound");
      case 409:
        return t("errors.conflict", { message: error.message });
      case 422:
        return t("errors.validation", { message: error.message });
      case 429:
        return t("errors.rateLimited", { seconds: params.seconds });
      default:
        if (error.status >= 500) return t("errors.server");
        return t("errors.unknown", { message: error.message });
    }
  }
  if (error instanceof Error) return t("errors.unknown", { message: error.message });
  return t("errors.unknown", { message: String(error) });
}
