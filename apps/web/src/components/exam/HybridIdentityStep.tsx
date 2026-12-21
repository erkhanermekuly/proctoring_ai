import { useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";

import { api } from "../../api";
import type { StudentIdentityStatus } from "../../lib/types/proctoring";
import { requestSignal } from "../../proctoring/net";
import { Icon } from "../Icon";
import { FaceResult } from "./FaceResult";
import "../../styles/student.css";

interface HybridIdentityStepProps {
  sessionId: string;
  /** Сотрудник подтвердил личность: состояние попытки изменилось. */
  onVerified: () => void;
}

const STATUS_POLL_MS = 10_000;

/**
 * Шаг проверки личности попытки HYBRID_IDENTITY (ADR-013). Допуск выдаёт только сервер по своей
 * записи; здесь камера не открывается и ничего не отправляется. Сотрудник подтверждает личность
 * по документу, шаг узнаёт об этом опросом состояния (WebSocket до старта не открыт).
 */
export function HybridIdentityStep({ sessionId, onVerified }: HybridIdentityStepProps) {
  const { t } = useTranslation();
  const verifiedRef = useRef(onVerified);
  verifiedRef.current = onVerified;

  useEffect(() => {
    const controller = new AbortController();
    const poll = async () => {
      try {
        const state = await api<StudentIdentityStatus>(`/me/sessions/${sessionId}/identity-status`, {
          signal: requestSignal(undefined, controller.signal),
        });
        if (!controller.signal.aborted && state.session_status && state.session_status !== "IDENTITY_CHECK") verifiedRef.current();
      } catch {
        /* следующая попытка — по таймеру */
      }
    };
    const timer = setInterval(() => void poll(), STATUS_POLL_MS);
    return () => {
      controller.abort();
      clearInterval(timer);
    };
  }, [sessionId]);

  return (
    <section className="student-card step-card identity-step" aria-labelledby="identity-hybrid">
      <div className="student-card-head">
        <div>
          <h2 id="identity-hybrid">{t("exam.identity.title")}</h2>
          <p>{t("localIdentity.hybrid.intro")}</p>
        </div>
        <span className="badge ai">
          <Icon name="shieldCheck" size={14} strokeWidth={2} />
          {t("localIdentity.hybrid.badge")}
        </span>
      </div>
      <FaceResult tone="info" title={t("localIdentity.hybrid.staffTitle")} text={t("localIdentity.hybrid.staffText")} />
      <p className="muted small-text" role="status">
        {t("localIdentity.hybrid.waiting")}
      </p>
      <p className="muted small-text">{t("localIdentity.hybrid.note")}</p>
    </section>
  );
}
