import { useTranslation } from "react-i18next";

import type { FaceCheck } from "../../proctoring/useFaceCheck";
import type { ChallengeState } from "../../proctoring/liveness";
import { Icon } from "../Icon";

interface IdentityLivenessProps {
  faceCheck: FaceCheck;
  challenge: ChallengeState;
  progress: [number, number];
  attempts: number;
  skipped: boolean;
  canSkip: boolean;
  disabled: boolean;
  onStart: () => void;
  onSkip: () => void;
}

/**
 * Качество кадра и активная проверка движения. Подсказки нейтральные: плохой кадр — повод
 * поправить свет или положение, а не нарушение; при неудаче можно продолжить без проверки.
 */
export function IdentityLiveness({ faceCheck, challenge, progress, attempts, skipped, canSkip, disabled, onStart, onSkip }: IdentityLivenessProps) {
  const { t } = useTranslation();
  const issue = faceCheck.assessment?.issue ?? null;
  const qualityText =
    faceCheck.status === "unavailable"
      ? t("proctoring.identity.detectorUnavailable")
      : faceCheck.status !== "ready" || !faceCheck.assessment
        ? t("proctoring.identity.analyzing")
        : issue
          ? t(`proctoring.identity.issue.${issue}`)
          : t("proctoring.identity.qualityOk");
  const passed = challenge === "passed";
  const ok = Boolean(faceCheck.assessment?.ok);
  return (
    <div className="identity-liveness">
      <p className={`quality-line${ok ? " ok" : ""}`} role="status" aria-live="polite">
        <Icon name={ok ? "check" : "info"} size={18} strokeWidth={2} />
        <span>{qualityText}</span>
      </p>
      {faceCheck.status !== "unavailable" && !skipped && (
        <div className="liveness-box">
          <div className="liveness-text">
            <h4>{t("proctoring.identity.livenessTitle")}</h4>
            <p className="muted small-text">{t("proctoring.identity.livenessHint")}</p>
            {challenge === "running" && (
              <div className="liveness-progress" role="status" aria-live="polite">
                {[progress[0], progress[1]].map((value, index) => (
                  <span key={index} className="liveness-side">
                    <span>{t(index === 0 ? "proctoring.identity.turnOneSide" : "proctoring.identity.turnOtherSide", { value: Math.round(value * 100) })}</span>
                    <span className="progress mint" aria-hidden="true">
                      <span style={{ width: `${Math.round(value * 100)}%` }} />
                    </span>
                  </span>
                ))}
              </div>
            )}
            {passed && (
              <p className="quality-line ok">
                <Icon name="check" size={18} strokeWidth={2} />
                <span>{t("proctoring.identity.livenessPassed")}</span>
              </p>
            )}
            {challenge === "timeout" && (
              <p className="muted small-text" role="status">
                {t("proctoring.identity.livenessRetry", { count: attempts })}
              </p>
            )}
          </div>
          {!passed && (
            <button
              type="button"
              className="tonal"
              data-testid="identity-liveness-start"
              onClick={onStart}
              disabled={disabled || challenge === "running" || !faceCheck.assessment?.ok}
            >
              {challenge === "running" ? t("proctoring.identity.livenessRunning") : t("proctoring.identity.livenessStart")}
            </button>
          )}
        </div>
      )}
      {skipped && <p className="muted small-text">{t("proctoring.identity.skipped")}</p>}
      {!passed && !skipped && canSkip && (
        <p className="liveness-skip">
          <span className="muted small-text">{t("proctoring.identity.skipHint")}</span>{" "}
          <button type="button" className="link" data-testid="identity-liveness-skip" onClick={onSkip} disabled={disabled}>
            {t("proctoring.identity.skip")}
          </button>
        </p>
      )}
    </div>
  );
}
