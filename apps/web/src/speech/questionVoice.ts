import { sha256Hex, type SpeechLanguage } from "./speechModel";

/**
 * Озвучивание вопроса без внешнего сервиса (план P0-08). Порядок источников:
 *
 * 1. заранее записанная утверждённая реплика с origin приложения (`/audio/prompts/`);
 * 2. озвучка собственным сервером стенда — только в тренировочном сценарии post-test;
 * 3. синтез речи самого устройства — только голос с `localService === true`.
 *
 * Голос с неизвестным местом обработки (сетевые голоса браузера) не используется. Если ни один
 * источник не сработал, вопрос остаётся текстом. Текст вопроса наружу не передаётся.
 */
export const PROMPT_AUDIO_DIR = "/audio/prompts/";
export const PROMPT_AUDIO_MANIFEST = PROMPT_AUDIO_DIR + "manifest.json";

export interface PromptAudioLine {
  file: string;
  sha256: string;
}

export interface PromptAudioManifest {
  version: 1;
  lines: Record<string, PromptAudioLine>;
}

export const EMPTY_MANIFEST: PromptAudioManifest = { version: 1, lines: {} };

const KEY = /^[0-9a-f]{64}$/;
const FILE = /^(ru|kk)\/[0-9a-f]{64}\.(ogg|mp3|wav|m4a)$/;

/** Нормализация реплики: одинаковый текст даёт одинаковый ключ в браузере и в скрипте сборки. */
export function promptText(text: string): string {
  return text.normalize("NFC").replace(/\s+/gu, " ").trim();
}

/** Ключ реплики — SHA-256 от языка и нормализованного текста. Изменённый текст остаётся без записи. */
export function promptKey(language: SpeechLanguage, text: string): Promise<string> {
  const bytes = new TextEncoder().encode(language + "\n" + promptText(text));
  return sha256Hex(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer);
}

/** Манифест закрытой формы: неизвестная версия, чужой путь или не та сумма — запись отбрасывается. */
export function parseManifest(value: unknown): PromptAudioManifest {
  if (!value || typeof value !== "object") return EMPTY_MANIFEST;
  const { version, lines } = value as { version?: unknown; lines?: unknown };
  if (version !== 1 || !lines || typeof lines !== "object") return EMPTY_MANIFEST;
  const accepted: Record<string, PromptAudioLine> = {};
  for (const [key, line] of Object.entries(lines as Record<string, unknown>)) {
    if (!KEY.test(key) || !line || typeof line !== "object") continue;
    const { file, sha256 } = line as { file?: unknown; sha256?: unknown };
    if (typeof file !== "string" || typeof sha256 !== "string") continue;
    if (!FILE.test(file) || !KEY.test(sha256) || !file.includes("/" + key + ".")) continue;
    accepted[key] = { file, sha256 };
  }
  return { version: 1, lines: accepted };
}

type Fetcher = (input: string, init?: RequestInit) => Promise<Response>;
const SAME_ORIGIN: RequestInit = { mode: "same-origin", redirect: "error", credentials: "omit" };

/** Утверждённая запись из протокола исследования; неизвестная форма — записи нет. */
export function approvedLine(value: unknown): PromptAudioLine | null {
  if (!value || typeof value !== "object") return null;
  const { file, sha256 } = value as { file?: unknown; sha256?: unknown };
  if (typeof file !== "string" || typeof sha256 !== "string" || !FILE.test(file) || !KEY.test(sha256)) return null;
  return { file, sha256 };
}

/** Манифест читается с origin приложения; его отсутствие — обычная ситуация, а не ошибка. */
export async function loadManifest(fetcher: Fetcher = fetch): Promise<PromptAudioManifest> {
  try {
    const response = await fetcher(PROMPT_AUDIO_MANIFEST, SAME_ORIGIN);
    return response.ok ? parseManifest(await response.json()) : EMPTY_MANIFEST;
  } catch {
    return EMPTY_MANIFEST;
  }
}

export interface DeviceVoice {
  voiceURI: string;
  lang: string;
  localService: boolean;
  default?: boolean;
}

/** Голос устройства для языка вопроса. Сетевые голоса (`localService: false`) не подходят никогда. */
export function localVoice<V extends DeviceVoice>(voices: readonly V[], language: SpeechLanguage): V | null {
  const fitting = voices.filter(
    (voice) => voice.localService === true && voice.lang.toLowerCase().replace("_", "-").split("-")[0] === language,
  );
  return fitting.find((voice) => voice.default) ?? fitting[0] ?? null;
}

export type VoiceSource =
  | { kind: "RECORDED"; url: string; sha256: string }
  | { kind: "SERVER"; path: string }
  | { kind: "DEVICE"; voiceURI: string };

/** Чем прозвучал вопрос: идёт в ответ как формат, вариант UNAVAILABLE — голоса не было вовсе. */
export type QuestionFormat = "RECORDED" | "DEVICE" | "NOT_PLAYED" | "UNAVAILABLE";

export interface VoicePlan {
  key: string;
  manifest: PromptAudioManifest;
  /**
   * Исследование: только запись, утверждённая в протоколе (`null` — её нет). Манифест origin
   * тогда не читается: файл, заменённый после утверждения, не прозвучит.
   */
  approved?: PromptAudioLine | null;
  /** Путь озвучки собственным сервером стенда (post-test); в исследовании не задаётся. */
  serverPath?: string;
  voices: readonly DeviceVoice[];
  language: SpeechLanguage;
}

export function voiceSources({ key, manifest, approved, serverPath, voices, language }: VoicePlan): VoiceSource[] {
  const sources: VoiceSource[] = [];
  const line = approved === undefined ? manifest.lines[key] : approved;
  if (line) sources.push({ kind: "RECORDED", url: PROMPT_AUDIO_DIR + line.file, sha256: line.sha256 });
  if (serverPath) sources.push({ kind: "SERVER", path: serverPath });
  const voice = localVoice(voices, language);
  if (voice) sources.push({ kind: "DEVICE", voiceURI: voice.voiceURI });
  return sources;
}

/** Записанная реплика проверяется по сумме из манифеста; подменённый файл не проигрывается. */
export async function recordedAudio(
  source: Extract<VoiceSource, { kind: "RECORDED" }>,
  signal: AbortSignal,
  fetcher: Fetcher = fetch,
): Promise<Blob> {
  const response = await fetcher(source.url, { ...SAME_ORIGIN, signal });
  if (!response.ok) throw new Error("PROMPT_AUDIO_UNAVAILABLE");
  const type = response.headers.get("content-type") ?? "audio/ogg";
  const bytes = await response.arrayBuffer();
  if ((await sha256Hex(bytes)) !== source.sha256) throw new Error("PROMPT_AUDIO_INTEGRITY");
  return new Blob([bytes], { type });
}
