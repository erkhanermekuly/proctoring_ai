import { useTranslation } from "react-i18next";

import { api } from "../../api";
import { useAsyncData } from "../../hooks/useAsyncData";
import { describeError } from "../../lib/errors";
import { formatDateTime, formatPercent } from "../../lib/format";
import type { FaceMatchDetails, IdentityCheck } from "../../lib/types";
import { requestSignal } from "../../proctoring/net";
import { Alert } from "../Alert";
import { EmptyState } from "../EmptyState";
import { StatusBadge } from "../StatusBadge";
import { EvidencePlayer } from "./EvidencePlayer";
import { IdentityReviewForm } from "./IdentityReviewForm";
import { requestIdentityUrl, requestReferenceUrl } from "./monitoringApi";

interface IdentityChecksProps {
  sessionId: string;
  allowed: boolean;
  /** Меняется при WS identity.captured / identity.reviewed — список перечитывается. */
  version?: number;
  onChanged?: () => void;
}

const TONES: Record<string, "success" | "danger" | "warning"> = { VERIFIED: "success", REJECTED: "danger", CAPTURED: "warning" };
const FACE_TONES: Record<string, "success" | "danger" | "warning"> = { MATCH: "success", MISMATCH: "danger", MANUAL_REVIEW: "warning" };

function liveness(check: IdentityCheck): { passed?: boolean; reason?: string } | null {
  const value = check.details?.liveness;
  return value && typeof value === "object" ? (value as { passed?: boolean; reason?: string }) : null;
}

function faceMatch(check: IdentityCheck): FaceMatchDetails | null {
  const value = check.details?.face_match;
  return value && typeof value === "object" ? (value as FaceMatchDetails) : null;
}

/** Подтверждено сравнением с эталоном (не человеком): решение можно пересмотреть. */
function aiVerified(check: IdentityCheck): boolean {
  return check.status === "VERIFIED" && !check.reviewed_by && faceMatch(check)?.decision === "MATCH";
}

/**
 * Снимки проверки личности (identity.review): эталон лица, результат сравнения с ним,
 * liveness/качество и решение. Совпадение подтверждается автоматически, но проверяющий
 * может пересмотреть такое решение; несовпадение ждёт решения человека.
 */
export function IdentityChecks({ sessionId, allowed, version = 0, onChanged }: IdentityChecksProps) {
  const { t, i18n } = useTranslation();
  const checks = useAsyncData(
    (signal) => api<IdentityCheck[]>(`/sessions/${sessionId}/identity-checks`, { signal: requestSignal(undefined, signal) }),
    [sessionId, version],
    allowed,
  );

  const reviewed = () => {
    checks.reload();
    onChanged?.();
  };

  return (
    <section className="content-card">
      <div className="card-heading">
        <div>
          <h3>{t("monitoring.identity.title")}</h3>
          <p>{t("evidence.hint")}</p>
        </div>
      </div>
      {!allowed && <p className="muted">{t("monitoring.identityReview.noPermission")}</p>}
      {allowed && (
        <div className="identity-reference">
          <EvidencePlayer kind="image" label={t("monitoring.identityReview.reference")} request={() => requestReferenceUrl(sessionId)} />
        </div>
      )}
      {allowed && checks.error !== null && <Alert tone="error">{describeError(checks.error, t)}</Alert>}
      {allowed && !checks.loading && checks.error === null && (checks.data?.length ?? 0) === 0 && (
        <EmptyState compact text={t("monitoring.identity.none")} />
      )}
      {allowed && (checks.data?.length ?? 0) > 0 && (
        <ul className="evidence-list">
          {checks.data?.map((check) => {
            const label = t("monitoring.identity.capturedAt", { time: formatDateTime(check.created_at, i18n.language) });
            const live = liveness(check);
            const quality = typeof check.details?.quality === "number" ? check.details.quality : null;
            const status = check.status ?? "CAPTURED";
            const match = faceMatch(check);
            return (
              <li key={check.id} className="evidence-row identity-row">
                <div className="grow">
                  <b>{label}</b>{" "}
                  <StatusBadge kind="plain" tone={TONES[status] ?? "neutral"} value={t(`monitoring.identityCheckStatus.${status}`, { defaultValue: status })} />
                  <p>
                    {live
                      ? live.passed
                        ? t("monitoring.identityReview.livenessPassed")
                        : t("monitoring.identityReview.livenessFailed", {
                            reason: t(`monitoring.identityReview.livenessReason.${live.reason ?? "UNKNOWN"}`, { defaultValue: live.reason ?? "" }),
                          })
                      : t("monitoring.identityReview.livenessMissing")}
                    {quality !== null && ` · ${t("monitoring.identityReview.quality", { value: formatPercent(quality, i18n.language) })}`}
                  </p>
                  {match && (
                    <p>
                      <StatusBadge kind="plain" tone={FACE_TONES[match.decision] ?? "neutral"} value={t(`monitoring.identityReview.faceDecision.${match.decision}`)} />{" "}
                      {match.decision === "MANUAL_REVIEW"
                        ? t(`monitoring.identityReview.faceManual.${match.reason ?? "UNKNOWN"}`, {
                            defaultValue: t("monitoring.identityReview.faceManual.UNKNOWN"),
                          })
                        : t(`monitoring.identityReview.face.${match.decision}`, {
                            similarity: formatPercent(Math.max(0, match.similarity ?? 0), i18n.language),
                            threshold: formatPercent(match.threshold ?? 0, i18n.language),
                          })}
                    </p>
                  )}
                  {aiVerified(check) && <p className="muted">{t("monitoring.identityReview.autoVerified")}</p>}
                  {check.review_rationale && <p>{t("monitoring.identityReview.rationaleShown", { text: check.review_rationale })}</p>}
                  {check.deleted_at ? (
                    <p className="muted">{t("monitoring.identityReview.deleted")}</p>
                  ) : (
                    <EvidencePlayer kind="image" label={label} request={() => requestIdentityUrl(sessionId, check.id)} />
                  )}
                  {(status === "CAPTURED" || aiVerified(check)) && !check.deleted_at && (
                    <IdentityReviewForm sessionId={sessionId} checkId={check.id} onReviewed={reviewed} />
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
