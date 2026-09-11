/**
 * i18n: русский (по умолчанию), казахский, английский (ТЗ §1, §27). Без hardcoded строк в компонентах (ТЗ §28).
 * Переопределения строк организации подгружаются с GET /api/v1/localization/{locale} (ТЗ §10).
 */
import i18n from 'i18next';
import { initReactI18next } from 'react-i18next';
import ru from './locales/ru/common.json';
import kk from './locales/kk/common.json';
import en from './locales/en/common.json';

export const SUPPORTED_LOCALES = ['ru', 'kk', 'en'] as const;
export type Locale = (typeof SUPPORTED_LOCALES)[number];

function detectLocale(): Locale {
  try {
    const saved = localStorage.getItem('proctoring.locale');
    if (saved && (SUPPORTED_LOCALES as readonly string[]).includes(saved)) return saved as Locale;
  } catch {
    /* ignore */
  }
  const nav = (typeof navigator !== 'undefined' ? navigator.language : 'ru').slice(0, 2);
  return (SUPPORTED_LOCALES as readonly string[]).includes(nav) ? (nav as Locale) : 'ru';
}

void i18n.use(initReactI18next).init({
  resources: { ru: { common: ru }, kk: { common: kk }, en: { common: en } },
  lng: detectLocale(),
  fallbackLng: 'ru',
  defaultNS: 'common',
  ns: ['common'],
  interpolation: { escapeValue: false },
  returnNull: false,
});

export function setLocale(locale: Locale): void {
  try {
    localStorage.setItem('proctoring.locale', locale);
  } catch {
    /* ignore */
  }
  void i18n.changeLanguage(locale);
  document.documentElement.lang = locale;
}

/** Регистрация словаря фичи (каждая фича хранит свои строки отдельно). */
export function registerBundle(ns: string, resources: Record<Locale, Record<string, unknown>>): void {
  for (const loc of SUPPORTED_LOCALES) {
    if (!i18n.hasResourceBundle(loc, ns)) i18n.addResourceBundle(loc, ns, resources[loc], true, true);
  }
}

/** Применение серверных переопределений организации. */
export function applyOverrides(locale: Locale, overrides: Record<string, string>): void {
  for (const [key, value] of Object.entries(overrides)) {
    const [ns, ...rest] = key.includes(':') ? key.split(':') : ['common', key];
    i18n.addResource(locale, ns, rest.join(':'), value);
  }
}

export default i18n;
