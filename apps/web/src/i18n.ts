import i18n from "i18next";
import { initReactI18next } from "react-i18next";

/**
 * Переводы разложены по файлам `locales/<язык>/<раздел>.json` (common.json — общие строки,
 * остальные — по функциональным разделам) и сливаются в одно дерево ключей. Каждый раздел
 * владеет своим файлом; ключи разделов не пересекаются, общие ключи (например,
 * `errors.codes.*`) дополняются глубоким слиянием, а файлы разделов загружаются после common.
 *
 * В основном бандле — только русский (язык по умолчанию и fallback); казахский и английский —
 * отдельные чанки (`locale-kk`, `locale-en` в vite.config.ts), загружаемые перед первым
 * рендером, если язык выбран ранее, или при переключении (`changeLanguage`).
 */
type Tree = { [key: string]: string | Tree };
type Module = { default: Tree };

const bundled = import.meta.glob<Module>("./locales/ru/*.json", { eager: true });
const deferred = import.meta.glob<Module>(["./locales/kk/*.json", "./locales/en/*.json"]);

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

function mergeLanguage(language: string, modules: Record<string, Module>): Tree {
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
  document.title = (import.meta.env.VITE_DEV_INSTANCE === "true" ? "[DEV] " : "") + i18n.t("app.title");
  const description = document.querySelector('meta[name="description"]');
  if (description) description.setAttribute("content", i18n.t("app.description"));
}

const pending = new Map<Language, Promise<void>>();

/** Загружает переводы языка (один раз); русский уже в бандле. */
function loadLanguage(language: Language): Promise<void> {
  if (i18n.hasResourceBundle(language, "translation")) return Promise.resolve();
  let loading = pending.get(language);
  if (!loading) {
    const prefix = `./locales/${language}/`;
    const entries = Object.entries(deferred).filter(([path]) => path.startsWith(prefix));
    loading = Promise.all(entries.map(async ([path, load]) => [path, await load()] as const))
      .then((files) => {
        i18n.addResourceBundle(language, "translation", mergeLanguage(language, Object.fromEntries(files)));
      })
      .finally(() => pending.delete(language));
    pending.set(language, loading);
  }
  return loading;
}

/** Переключение языка интерфейса: сначала загружаются его переводы. */
export async function changeLanguage(language: Language): Promise<void> {
  await loadLanguage(language);
  await i18n.changeLanguage(language);
}

const initialLanguage = storedLanguage();

void i18n.use(initReactI18next).init({
  resources: { ru: { translation: mergeLanguage("ru", bundled) } },
  // Пока переводы выбранного языка грузятся, строки берутся из fallback (ru).
  lng: initialLanguage,
  fallbackLng: "ru",
  supportedLngs: [...LANGUAGES],
  initAsync: false,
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

/**
 * Готовность переводов выбранного ранее языка: main.tsx ждёт её перед первым рендером, чтобы
 * интерфейс не мигал русским. При сбое загрузки остаётся русский.
 */
export const i18nReady: Promise<void> =
  initialLanguage === "ru"
    ? Promise.resolve()
    : changeLanguage(initialLanguage).catch(() => i18n.changeLanguage("ru").then(() => undefined));

/** BCP-47 locale for `Intl.*` formatters, derived from the active UI language. */
export function intlLocale(language: string = i18n.language): string {
  return isLanguage(language) ? INTL_LOCALES[language] : language;
}

export default i18n;
