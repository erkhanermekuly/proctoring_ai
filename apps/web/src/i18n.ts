import i18n from "i18next";
import { initReactI18next } from "react-i18next";

/**
 * Переводы разложены по файлам `locales/<язык>/<раздел>.json` (common.json — общие строки,
 * остальные — по функциональным разделам) и сливаются в одно дерево ключей. Каждый раздел
 * владеет своим файлом; ключи разделов не пересекаются, общие ключи (например,
 * `errors.codes.*`) дополняются глубоким слиянием, а файлы разделов загружаются после common.
 */
type Tree = { [key: string]: string | Tree };

const modules = import.meta.glob<{ default: Tree }>("./locales/*/*.json", { eager: true });

function deepMerge(target: Tree, source: Tree): Tree {
  for (const [key, value] of Object.entries(source)) {
    const current = target[key];
    if (value && typeof value === "object" && current && typeof current === "object") {
      deepMerge(current, value);
    } else {
      target[key] = value;
    }
  }
  return target;
}

function loadLanguage(language: string): Tree {
  const prefix = `./locales/${language}/`;
  const files = Object.keys(modules)
    .filter((path) => path.startsWith(prefix))
    .sort((left, right) => {
      const common = `${prefix}common.json`;
      if (left === common) return -1;
      if (right === common) return 1;
      return left.localeCompare(right);
    });
  return files.reduce<Tree>((tree, path) => deepMerge(tree, structuredClone(modules[path].default)), {});
}

const ru = loadLanguage("ru");
const kk = loadLanguage("kk");
const en = loadLanguage("en");

export const LANGUAGES = ["ru", "kk", "en"] as const;
export type Language = (typeof LANGUAGES)[number];

const STORAGE_KEY = "proctoring.language";
const INTL_LOCALES: Record<Language, string> = { ru: "ru-RU", kk: "kk-KZ", en: "en-GB" };

export function isLanguage(value: unknown): value is Language {
  return typeof value === "string" && (LANGUAGES as readonly string[]).includes(value);
}

function storedLanguage(): Language {
  try {
    const stored = localStorage.getItem(STORAGE_KEY);
    if (isLanguage(stored)) return stored;
  } catch {
    /* storage may be unavailable (private mode, blocked) */
  }
  return "ru";
}

function applyDocumentLanguage(language: string): void {
  if (typeof document === "undefined") return;
  document.documentElement.lang = language;
  document.title = i18n.t("app.title");
  const description = document.querySelector('meta[name="description"]');
  if (description) description.setAttribute("content", i18n.t("app.description"));
}

void i18n.use(initReactI18next).init({
  resources: {
    ru: { translation: ru },
    kk: { translation: kk },
    en: { translation: en },
  },
  lng: storedLanguage(),
  fallbackLng: "ru",
  supportedLngs: [...LANGUAGES],
  initImmediate: false,
  interpolation: { escapeValue: false },
  returnNull: false,
});

i18n.on("languageChanged", (language) => {
  try {
    localStorage.setItem(STORAGE_KEY, language);
  } catch {
    /* per-viewer convenience only */
  }
  applyDocumentLanguage(language);
});

applyDocumentLanguage(i18n.language);

/** BCP-47 locale for `Intl.*` formatters, derived from the active UI language. */
export function intlLocale(language: string = i18n.language): string {
  return isLanguage(language) ? INTL_LOCALES[language] : language;
}

export default i18n;
