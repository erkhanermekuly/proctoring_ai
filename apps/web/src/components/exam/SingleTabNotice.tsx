import { useTranslation } from "react-i18next";

interface SingleTabNoticeProps {
  title: string;
  onExit: () => void;
}

/** Neutral notice for a second tab of the same attempt (no accusation, no action needed). */
export function SingleTabNotice({ title, onExit }: SingleTabNoticeProps) {
  const { t } = useTranslation();
  return (
    <section className="content-card step-card single-tab" role="status">
      <h3>{t("delivery.tab.busyTitle")}</h3>
      <p>{t("delivery.tab.busyText", { title })}</p>
      <p className="muted">{t("delivery.tab.autoResume")}</p>
      <div className="step-actions">
        <button type="button" className="secondary" onClick={onExit}>
          {t("exam.backToList")}
        </button>
      </div>
    </section>
  );
}
