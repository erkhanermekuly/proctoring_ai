import { useTranslation } from 'react-i18next';
import { SUPPORTED_LOCALES, setLocale, type Locale } from '@/shared/i18n';

const NAMES: Record<Locale, string> = { ru: 'Русский', kk: 'Қазақша', en: 'English' };

export function LanguageSwitcher() {
  const { t, i18n } = useTranslation();
  return (
    <label className="lang-switch">
      <span className="sr-only">{t('common.language')}</span>
      <select value={i18n.language} onChange={(e) => setLocale(e.target.value as Locale)} aria-label={t('common.language')}>
        {SUPPORTED_LOCALES.map((l) => (
          <option key={l} value={l}>
            {NAMES[l]}
          </option>
        ))}
      </select>
    </label>
  );
}
