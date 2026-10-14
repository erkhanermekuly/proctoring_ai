import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";

import { formatDate } from "../../lib/format";

export interface AccessCard {
  full_name: string;
  email: string;
  password: string;
}

const ORGANIZATION_KEY = "proctoring.organization";

/** Organization code the teacher signed in with (students enter the same one). */
function organizationCode(): string {
  try {
    return localStorage.getItem(ORGANIZATION_KEY)?.trim() ?? "";
  } catch {
    return "";
  }
}

interface PrintAccessCardsProps {
  cards: AccessCard[];
  /** Until when the one-time passwords are valid (null — no limit). */
  expiresAt?: string | null;
  className?: string;
}

/**
 * «Print access cards»: one cut-out card per student with the sign-in address, organization
 * code, e-mail and one-time password. The sheet exists only while printing; everything else
 * on the page is hidden from the printout.
 */
export function PrintAccessCards({ cards, expiresAt = null, className = "secondary" }: PrintAccessCardsProps) {
  const { t } = useTranslation();
  const [printing, setPrinting] = useState(false);

  useEffect(() => {
    if (!printing) return;
    const body = document.body;
    const finish = () => {
      body.classList.remove("printing-access-cards");
      setPrinting(false);
    };
    body.classList.add("printing-access-cards");
    window.addEventListener("afterprint", finish, { once: true });
    // Карточки уже в DOM: печать — на следующем кадре, после отрисовки.
    const frame = requestAnimationFrame(() => window.print());
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("afterprint", finish);
      body.classList.remove("printing-access-cards");
    };
  }, [printing]);

  if (cards.length === 0) return null;
  const address = window.location.origin;
  const organization = organizationCode();
  return (
    <>
      <button type="button" className={className} onClick={() => setPrinting(true)} disabled={printing}>
        {t("accessCards.print", { count: cards.length })}
      </button>
      {printing &&
        createPortal(
          <div className="access-cards-sheet">
            {cards.map((card) => (
              <article className="access-card" key={card.email}>
                <h3>{t("accessCards.title")}</h3>
                <p className="access-card-name">{card.full_name}</p>
                <dl>
                  <dt>{t("accessCards.address")}</dt>
                  <dd>{address}</dd>
                  {organization && (
                    <>
                      <dt>{t("accessCards.organization")}</dt>
                      <dd>{organization}</dd>
                    </>
                  )}
                  <dt>{t("accessCards.email")}</dt>
                  <dd>{card.email}</dd>
                  <dt>{t("accessCards.password")}</dt>
                  <dd>
                    <code>{card.password}</code>
                  </dd>
                </dl>
                {expiresAt && <p className="access-card-note">{t("accessCards.validUntil", { date: formatDate(expiresAt) })}</p>}
                <p className="access-card-note">{t("accessCards.note")}</p>
              </article>
            ))}
          </div>,
          document.body,
        )}
    </>
  );
}
