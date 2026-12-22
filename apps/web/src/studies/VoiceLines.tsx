import { useEffect, useRef, useState } from "react";

import { recordedAudio, type PromptAudioLine, type PromptAudioManifest, PROMPT_AUDIO_DIR } from "../speech/questionVoice";
import { audioPlayback, type Playback } from "../speech/voicePlayback";
import { useCopy } from "./copy";
import type { Bank } from "./types";
import { linesOf, recordingSheet, type VoiceLine } from "./voiceLinesModel";

/**
 * Реплики голосового пилота: что записать, чего не хватает и как звучит то, что утверждают.
 * Рецензент слушает файл, сумма которого входит в протокол; другой файл не проигрывается.
 */
export function VoiceLines({
  bank,
  enabled,
  manifest,
  approved,
}: {
  bank: Bank;
  enabled: boolean;
  /** Записи, которые лежат на origin сейчас. */
  manifest: PromptAudioManifest;
  /** Записи сохранённого протокола; не задано — автор ещё правит черновик. */
  approved?: Record<string, PromptAudioLine>;
}) {
  const t = useCopy();
  const [lines, set] = useState<VoiceLine[]>([]);
  useEffect(() => {
    if (!enabled) return;
    let current = true;
    void linesOf(bank, approved ? { version: 1, lines: approved } : manifest).then((value) => {
      if (current) set(value);
    });
    return () => {
      current = false;
    };
  }, [bank, enabled, manifest, approved]);
  if (!enabled)
    return (
      <p className="pilot-note">
        {t(
          "Голос отключён: вопросы читаются с экрана, ответы вводятся текстом.",
          "Дауыс өшірулі: сұрақтар экраннан оқылады, жауаптар мәтінмен енгізіледі.",
          "Voice is off: questions are read on the screen, answers are typed.",
        )}
      </p>
    );
  const missing = lines.filter((line) => !line.recorded).length;
  return (
    <details open={missing > 0}>
      <summary>
        {t("Голосовые реплики", "Дауыстық репликалар", "Voice lines")} · {lines.length - missing}/{lines.length}
      </summary>
      <p className="pilot-note">
        {t(
          "Каждый вопрос E, A, T и уточнение нужно записать на русском и казахском. Методист проверяет, что записи равнозначны и не подсказывают ответ. Два рецензента утверждают записи вместе с текстами: изменённый текст или файл нужно утвердить заново.",
          "Әр E, A, T сұрағын және нақтылауды орыс және қазақ тілдерінде жазу керек. Әдіскер жазбалардың мәндес екенін және жауапты ишараламайтынын тексереді. Екі сарапшы жазбаларды мәтінмен бірге бекітеді: өзгерген мәтінді немесе файлды қайта бекіту керек.",
          "Every question E, A, T and every clarification is recorded in Russian and Kazakh. The methodologist checks that the recordings are equivalent and give no hint. Two reviewers approve them with the texts: a changed text or file is approved again.",
        )}
      </p>
      {missing > 0 && (
        <p role="alert">
          {t("Без записи", "Жазбасы жоқ", "Not recorded")}: {missing}.{" "}
          {t(
            "Черновик можно сохранить, но на рецензию он не уйдёт.",
            "Жобаны сақтауға болады, бірақ ол сараптамаға жіберілмейді.",
            "The draft can be saved but not sent for review.",
          )}
        </p>
      )}
      <ul className="voice-lines">
        {lines.map((line) => (
          <li key={line.key} data-recorded={!!line.recorded}>
            <span>
              <strong>
                {line.item} · {line.language.toUpperCase()}
              </strong>{" "}
              <span lang={line.language}>{line.text}</span>
            </span>
            {line.recorded ? (
              <Listen line={line.recorded} />
            ) : (
              <em>{t("нет записи", "жазба жоқ", "no recording")}</em>
            )}
          </li>
        ))}
      </ul>
      <button
        type="button"
        onClick={() => {
          const link = document.createElement("a");
          link.download = "voice-lines.json";
          link.href = URL.createObjectURL(new Blob([recordingSheet(lines)], { type: "application/json" }));
          link.click();
          setTimeout(() => URL.revokeObjectURL(link.href), 3000);
        }}
      >
        {t("Скачать список для записи", "Жазуға арналған тізімді жүктеу", "Download the recording list")}
      </button>
    </details>
  );
}

function Listen({ line }: { line: PromptAudioLine }) {
  const t = useCopy();
  const [state, set] = useState<"idle" | "playing" | "broken">("idle");
  const player = useRef<Playback | null>(null);
  const request = useRef<AbortController | null>(null);
  const release = () => {
    request.current?.abort();
    player.current?.dispose();
    player.current = null;
  };
  useEffect(() => release, []);
  const play = async () => {
    release();
    if (state === "playing") {
      set("idle");
      return;
    }
    const controller = (request.current = new AbortController());
    try {
      const url = PROMPT_AUDIO_DIR + line.file;
      const blob = await recordedAudio({ kind: "RECORDED", url, sha256: line.sha256 }, controller.signal);
      if (controller.signal.aborted) return;
      player.current = audioPlayback(blob, 1, {
        onStart: () => set("playing"),
        onStop: () => set("idle"),
        onError: () => set("broken"),
      });
      await player.current.start();
    } catch {
      if (!controller.signal.aborted) set("broken");
    }
  };
  if (state === "broken")
    return (
      <em role="status">
        {t("файл недоступен или изменён", "файл қолжетімсіз немесе өзгерген", "file is missing or altered")}
      </em>
    );
  return (
    <button type="button" onClick={() => void play()}>
      {state === "playing" ? t("Остановить", "Тоқтату", "Stop") : t("Прослушать", "Тыңдау", "Listen")}
    </button>
  );
}
