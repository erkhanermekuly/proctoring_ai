import { useSyncExternalStore } from "react";

/**
 * Оформление интерфейса: фон рабочей области и прозрачность панелей поверх него. Настройка
 * личная и хранится только в этом браузере (localStorage), на сервер не уходит. Применяется
 * к <html>: атрибут `data-bg` выбирает пресет из styles/appearance.css, переменная
 * `--glass-alpha` задаёт непрозрачность панелей, `--app-bg-image` — своё изображение.
 */
export const BACKGROUNDS = ["ornek", "classic", "kok", "dala", "altyn", "custom"] as const;
export type Background = (typeof BACKGROUNDS)[number];

/** Прозрачность панелей в процентах: 0 — непрозрачные, MAX_TRANSPARENCY — самые «стеклянные». */
export const MAX_TRANSPARENCY = 80;

export interface Appearance {
  background: Background;
  transparency: number;
  /** data:-URL уменьшенного изображения; есть только у фона «custom». */
  image: string | null;
}

const STORAGE_KEY = "proctoring.appearance";
const DEFAULT_APPEARANCE: Appearance = { background: "ornek", transparency: 0, image: null };
/** Своё изображение ужимается до этой ширины/высоты, чтобы поместиться в localStorage. */
const IMAGE_MAX_SIDE = 1920;
/** Только base64 data:-URL картинки: значение подставляется в CSS `url("…")`. */
const DATA_IMAGE_URL = /^data:image\/[a-z0-9.+-]+;base64,[a-z0-9+/=]+$/i;

function isBackground(value: unknown): value is Background {
  return typeof value === "string" && (BACKGROUNDS as readonly string[]).includes(value);
}

function clampTransparency(value: unknown): number {
  const number = typeof value === "number" && Number.isFinite(value) ? value : DEFAULT_APPEARANCE.transparency;
  return Math.min(MAX_TRANSPARENCY, Math.max(0, Math.round(number)));
}

export function parseAppearance(raw: string | null): Appearance {
  if (!raw) return DEFAULT_APPEARANCE;
  try {
    const value = JSON.parse(raw) as Partial<Appearance>;
    const image = typeof value.image === "string" && DATA_IMAGE_URL.test(value.image) ? value.image : null;
    let background = isBackground(value.background) ? value.background : DEFAULT_APPEARANCE.background;
    if (background === "custom" && !image) background = DEFAULT_APPEARANCE.background;
    return { background, transparency: clampTransparency(value.transparency), image };
  } catch {
    return DEFAULT_APPEARANCE;
  }
}

function readStored(): Appearance {
  try {
    return parseAppearance(localStorage.getItem(STORAGE_KEY));
  } catch {
    /* storage may be unavailable (private mode, blocked) */
    return DEFAULT_APPEARANCE;
  }
}

let current: Appearance = readStored();
const listeners = new Set<() => void>();

/** Средняя яркость (0–1) с учётом вуали над фото: светлее этого порога фон считается светлым. */
const DARK_IMAGE_THRESHOLD = 0.55;
const VEIL_ALPHA = 0.12;
let toneFor: string | null = null;

/**
 * Тёмное или светлое фото: от этого зависит цвет текста, лежащего прямо на фоне. Меряется верхняя
 * часть кадра — там заголовки страниц; низ (снег, песок, стол) обычно светлее и не показателен.
 */
async function imageTone(dataUrl: string): Promise<"light" | "dark"> {
  const image = new Image();
  image.src = dataUrl;
  await image.decode();
  const canvas = document.createElement("canvas");
  canvas.width = 32;
  canvas.height = 16;
  const context = canvas.getContext("2d", { willReadFrequently: true });
  if (!context) return "light";
  context.drawImage(image, 0, 0, image.naturalWidth, image.naturalHeight * 0.4, 0, 0, 32, 16);
  const { data } = context.getImageData(0, 0, 32, 16);
  let sum = 0;
  for (let index = 0; index < data.length; index += 4) {
    sum += (0.2126 * data[index] + 0.7152 * data[index + 1] + 0.0722 * data[index + 2]) / 255;
  }
  const luminance = (sum / (data.length / 4)) * (1 - VEIL_ALPHA) + VEIL_ALPHA;
  return luminance < DARK_IMAGE_THRESHOLD ? "dark" : "light";
}

function apply(appearance: Appearance): void {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  root.dataset.bg = appearance.background;
  root.style.setProperty("--glass-alpha", String(1 - appearance.transparency / 100));
  // Размытие под панелями включается только при реальной прозрачности (экономит GPU).
  if (appearance.transparency > 0) root.dataset.glass = "1";
  else delete root.dataset.glass;
  if (appearance.background === "custom" && appearance.image) {
    // CSSOM, а не атрибут style: так переменная проходит CSP `style-src 'self'`.
    root.style.setProperty("--app-bg-image", `url("${appearance.image}")`);
    const image = appearance.image;
    if (toneFor !== image) {
      toneFor = image;
      void imageTone(image)
        .then((tone) => {
          if (toneFor === image) root.dataset.bgTone = tone;
        })
        .catch(() => {
          if (toneFor === image) root.dataset.bgTone = "light";
        });
    }
  } else {
    toneFor = null;
    root.style.removeProperty("--app-bg-image");
    root.dataset.bgTone = "light";
  }
}

/**
 * Сохраняет и применяет оформление. Возвращает false, если браузер не дал сохранить
 * (обычно — изображение не поместилось в хранилище); на экране оно всё равно применяется.
 */
export function setAppearance(patch: Partial<Appearance>): boolean {
  current = { ...current, ...patch, transparency: clampTransparency(patch.transparency ?? current.transparency) };
  apply(current);
  listeners.forEach((listener) => listener());
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(current));
    return true;
  } catch {
    return false;
  }
}

export function resetAppearance(): void {
  setAppearance(DEFAULT_APPEARANCE);
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useAppearance(): Appearance {
  return useSyncExternalStore(subscribe, () => current);
}

/** Уменьшает выбранный файл и кодирует его в JPEG data:-URL для хранения в localStorage. */
export async function imageFileToDataUrl(file: File): Promise<string> {
  if (!file.type.startsWith("image/")) throw new Error("not-an-image");
  const bitmap = await createImageBitmap(file);
  try {
    const scale = Math.min(1, IMAGE_MAX_SIDE / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const context = canvas.getContext("2d");
    if (!context) throw new Error("no-canvas");
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL("image/jpeg", 0.82);
  } finally {
    bitmap.close();
  }
}

apply(current);
