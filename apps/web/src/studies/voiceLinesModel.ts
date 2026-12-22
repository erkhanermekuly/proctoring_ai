import { promptKey, promptText, type PromptAudioLine, type PromptAudioManifest } from "../speech/questionVoice";
import type { Bank } from "./types";

/** Реплика диалога, которой нужна запись: вопрос E, A, T или нейтральное уточнение. */
export interface VoiceLine {
  item: string;
  language: "ru" | "kk";
  text: string;
  key: string;
  recorded: PromptAudioLine | null;
}

/** Те же реплики, что требует сервер (`app/studies/voice.py`): тест и работы не озвучиваются. */
export async function linesOf(bank: Bank, manifest: PromptAudioManifest): Promise<VoiceLine[]> {
  const items = Object.keys(bank.items)
    .filter((code) => /^[EAT]/.test(code))
    .sort();
  return Promise.all(
    items.flatMap((item) =>
      (["ru", "kk"] as const).map(async (language) => {
        const text = promptText(bank.items[item][language]);
        const key = await promptKey(language, text);
        return { item, language, text, key, recorded: manifest.lines[key] ?? null };
      }),
    ),
  );
}

/** Задание диктору и вход для `scripts/prompt-audio.mjs keys|check`. */
export function recordingSheet(lines: readonly VoiceLine[]): string {
  const rows = lines.map(({ item, language, text, key }) => ({ item, language, text, file: `${language}/${key}` }));
  return JSON.stringify(rows, null, 2) + "\n";
}
