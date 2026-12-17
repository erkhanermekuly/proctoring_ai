import { useTranslation } from "react-i18next";

import { LANGUAGES, changeLanguage } from "../i18n";

interface LanguageSwitcherProps {
  compact?: boolean;
}

export function LanguageSwitcher({ compact = false }: LanguageSwitcherProps) {
  const { t, i18n } = useTranslation();
  return (
    <div className={`language-switcher${compact ? " compact" : ""}`} role="group" aria-label={t("nav.language")}>
      {LANGUAGES.map((language) => {
        const active = i18n.resolvedLanguage === language || i18n.language === language;
        return (
          <button
            key={language}
            type="button"
            lang={language}
            aria-pressed={active}
            className={active ? "active" : ""}
            onClick={() => void changeLanguage(language)}
            title={t(`languages.${language}`)}
          >
            {compact ? language.toUpperCase() : t(`languages.${language}`)}
          </button>
        );
      })}
    </div>
  );
}
