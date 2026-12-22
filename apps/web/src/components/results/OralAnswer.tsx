import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { apiFetch, API_BASE } from "../../api";
import { capturePcm, captureSpeech } from "../../speech/captureSpeech";
import {
  rememberReady,
  runSpeechDiagnostics,
  wasReady,
  type SpeechCheck,
} from "../../speech/diagnostics";
import {
  EMPTY_MANIFEST,
  loadManifest,
  promptKey,
  recordedAudio,
  voiceSources,
  type PromptAudioLine,
  type PromptAudioManifest,
  type QuestionFormat,
  type VoiceSource,
} from "../../speech/questionVoice";
import { recognizeLocal } from "../../speech/recognizeLocal";
import { SPEECH_MODEL, wave, wipe, type SpeechLanguage } from "../../speech/speechModel";
import { audioPlayback, devicePlayback, type Playback, type PlaybackEvents } from "../../speech/voicePlayback";

export type VoiceProblem = "CHECK_FAILED" | "ANSWER_FAILED";

/** Способ ответа: подтверждённая расшифровка или текст после отказа голосового ввода. */
export type OralMethod = "VOICE_CONFIRMED" | "TEXT_FALLBACK";

let manifestRequest: Promise<PromptAudioManifest> | undefined;
const promptManifest = () => (manifestRequest ??= loadManifest());

function deviceVoices(): SpeechSynthesisVoice[] {
  return typeof window !== "undefined" && "speechSynthesis" in window ? window.speechSynthesis.getVoices() : [];
}

/**
 * Озвучивание вопроса без внешнего сервиса (план P0-08): записанная реплика, озвучка
 * собственным сервером стенда (только post-test) или голос самого устройства. Если ни один
 * источник не сработал, показывается сообщение, а вопрос остаётся текстом на экране.
 */
function QuestionVoice({
  language,
  text,
  path,
  approved,
  onFormat,
  auto,
  speed,
  ended,
  playing,
}: {
  language: SpeechLanguage;
  text: string;
  path?: string;
  approved?: PromptAudioLine | null;
  onFormat?: (format: QuestionFormat) => void;
  auto: boolean;
  speed: number;
  ended: () => void;
  playing: (value: boolean) => void;
}) {
  const { t } = useTranslation();
  const finish = useRef(ended);
  useEffect(() => {
    finish.current = ended;
  }, [ended]);
  const format = useRef(onFormat);
  useEffect(() => {
    format.current = onFormat;
  }, [onFormat]);
  const player = useRef<Playback | null>(null);
  const [state, setState] = useState<"loading" | "ready" | "playing" | "error">("loading");
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let playback: Playback | null = null;
    let kind: VoiceSource["kind"] | null = null;
    const events: PlaybackEvents = {
      onStart: () => {
        playing(true);
        setState("playing");
        if (kind === "RECORDED" || kind === "DEVICE") format.current?.(kind);
      },
      onStop: (finished) => {
        playing(false);
        setState("ready");
        if (finished) finish.current();
      },
      onError: () => {
        playing(false);
        setState("error");
        format.current?.("UNAVAILABLE");
      },
    };
    const open = async (source: VoiceSource): Promise<Playback> => {
      if (source.kind === "RECORDED") return audioPlayback(await recordedAudio(source, signal), speed / 100, events);
      if (source.kind === "SERVER") {
        const response = await apiFetch(API_BASE + source.path, { signal });
        if (!response.ok) throw new Error("SPEECH_UNAVAILABLE");
        return audioPlayback(await response.blob(), speed / 100, events);
      }
      const voice = deviceVoices().find((item) => item.voiceURI === source.voiceURI && item.localService);
      if (!voice) throw new Error("VOICE_UNAVAILABLE");
      return devicePlayback(text, voice, speed / 100, events);
    };
    void (async () => {
      const [manifest, key] = await Promise.all([
        approved === undefined ? promptManifest() : EMPTY_MANIFEST,
        promptKey(language, text),
      ]);
      const sources = voiceSources({
        key,
        manifest,
        approved,
        serverPath: path,
        voices: deviceVoices(),
        language,
      });
      for (const source of sources) {
        if (signal.aborted) return;
        try {
          const next = await open(source);
          if (signal.aborted) {
            next.dispose();
            return;
          }
          playback = player.current = next;
          kind = source.kind;
          setState("ready");
          // Автовоспроизведение может потребовать жеста пользователя; кнопка остаётся доступной.
          if (auto) await next.start().catch(() => playing(false));
          else playing(false);
          return;
        } catch {
          // Источник недоступен — пробуем следующий.
        }
      }
      if (!signal.aborted) {
        playing(false);
        setState("error");
        format.current?.("UNAVAILABLE");
      }
    })();
    return () => {
      controller.abort();
      playback?.dispose();
      player.current = null;
    };
  }, [language, text, path, approved, auto, playing, speed]);
  if (state === "error") return <span role="status">{t("results.postTest.audioError")}</span>;
  return (
    <button
      className="secondary small"
      type="button"
      disabled={state === "loading"}
      onClick={() => {
        const playback = player.current;
        if (!playback) return;
        if (playback.active) playback.stop();
        else void playback.start().catch(() => setState("error"));
      }}
    >
      <svg
        viewBox="0 0 24 24"
        aria-hidden="true"
        width="18"
        height="18"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.7"
      >
        {state === "playing" ? (
          <rect x="5" y="5" width="14" height="14" fill="currentColor" />
        ) : (
          <path d="M3 9h4l5-4v14l-5-4H3z M15 8a6 6 0 0 1 0 8 M18 5a10 10 0 0 1 0 14" />
        )}
      </svg>
      {t(state === "playing" ? "results.postTest.stop" : "results.postTest.listen")}
    </button>
  );
}

type Props = {
  language: SpeechLanguage;
  options: {
    seconds: number;
    total: number;
    speed: number;
    handsFree: boolean;
  };
  /** Озвучка сервером стенда (post-test). В исследовании не задаётся. */
  path?: string;
  /** Исследование: запись вопроса, утверждённая в протоколе, или `null`, если её нет. */
  approved?: PromptAudioLine | null;
  /** Чем прозвучал вопрос; не вызывается, пока студент его не слушал и голос доступен. */
  onQuestionFormat?: (format: QuestionFormat) => void;
  /** Текст вопроса для озвучивания; сам вопрос всегда показан на экране. */
  text?: string;
  number: number;
  auto: boolean;
  /** Не задано — вопрос звучит только по кнопке, флажка автоозвучки нет. */
  setAuto?: (v: boolean) => void;
  handsFree: boolean;
  setHandsFree: (v: boolean) => void;
  busy: boolean;
  /** Показывать ли поле для текста при отказе голоса (выключено, если поле есть на странице). */
  textFallback?: boolean;
  /**
   * Голосовой ввод недоступен: `CHECK_FAILED` — устройство не прошло проверку,
   * `ANSWER_FAILED` — не удалась запись или распознавание. Дальше ответ вводится текстом.
   */
  onVoiceProblem?: (problem: VoiceProblem | null) => void;
  /** Надпись кнопки подтверждения; по умолчанию — «дальше» или «завершить» тренировки. */
  confirmLabel?: string;
  send: (text: string, method: OralMethod) => void;
};

export function OralAnswer({
  language,
  path,
  approved,
  onQuestionFormat,
  text: question,
  number,
  options,
  auto,
  setAuto,
  handsFree,
  setHandsFree,
  busy,
  textFallback = true,
  onVoiceProblem,
  confirmLabel,
  send,
}: Props) {
  const { t } = useTranslation();
  const label = (key: string) => t("results.postTest." + key);
  const [phase, change] = useState<"idle" | "opening" | "recording" | "processing" | "preview">("idle");
  const [talking, playing] = useState(auto);
  const [seconds, elapsed] = useState(0);
  const [error, fail] = useState("");
  const [preview, show] = useState("");
  const [text, transcript] = useState("");
  const [replay, replaying] = useState(false);
  const [voiced, voice] = useState(false);
  const [check, examined] = useState<SpeechCheck | "PENDING" | "RUNNING" | "READY">(() =>
    wasReady(globalThis.sessionStorage, SPEECH_MODEL.sha256) ? "READY" : "PENDING",
  );
  const active = useRef<AbortController | null>(null);
  const recorder = useRef<(() => void) | null>(null);
  const recorded = useRef<Blob | null>(null);
  const attempted = useRef(false);
  const processing = phase === "processing";
  const recording = phase === "recording";
  const ready = check === "READY" || (typeof check === "object" && check.verdict === "READY");
  const textOnly = typeof check === "object" && check.verdict === "TEXT_ONLY";
  const problem: VoiceProblem | null = textOnly
    ? "CHECK_FAILED"
    : error === "micError" || error === "recognizeError" || error === "silent"
      ? "ANSWER_FAILED"
      : null;
  const report = useRef(onVoiceProblem);
  useEffect(() => {
    report.current = onVoiceProblem;
  }, [onVoiceProblem]);
  useEffect(() => {
    report.current?.(problem);
  }, [problem]);
  // Отмена и выход: запись останавливается, ссылка на неё и Blob URL освобождаются.
  useEffect(
    () => () => {
      active.current?.abort();
      recorded.current = null;
    },
    [],
  );
  useEffect(
    () => () => {
      if (preview) URL.revokeObjectURL(preview);
    },
    [preview],
  );
  const forget = useCallback(() => {
    recorded.current = null;
    voice(false);
    show("");
  }, []);

  async function examine() {
    active.current?.abort();
    const controller = (active.current = new AbortController());
    examined("RUNNING");
    fail("");
    try {
      const result = await runSpeechDiagnostics(
        {
          deviceMemoryGb: (navigator as Navigator & { deviceMemory?: number }).deviceMemory,
          recognize: recognizeLocal,
          recordProbe: async (length, signal) => (await capturePcm(length, signal)).complete,
        },
        language,
        controller.signal,
      );
      if (controller.signal.aborted) return;
      if (result.verdict === "READY") rememberReady(globalThis.sessionStorage, SPEECH_MODEL.sha256);
      else setHandsFree(false);
      examined(result);
    } catch {
      if (!controller.signal.aborted) examined("PENDING");
    }
  }

  async function recognize(blob: Blob, signal: AbortSignal) {
    change("processing");
    fail("");
    voice(false);
    const timer = window.setTimeout(() => active.current?.abort(), 55000);
    let pcm: ArrayBuffer | undefined;
    try {
      pcm = await blob.slice(44).arrayBuffer();
      if (pcm.byteLength < 16000) {
        fail("silent");
        return;
      }
      const recognized = await recognizeLocal(pcm, language, signal);
      if (signal.aborted) return;
      if (!recognized.text) {
        fail("silent");
        return;
      }
      voice(true);
      transcript(recognized.text);
    } catch {
      fail("recognizeError");
    } finally {
      window.clearTimeout(timer);
      // Буфер передан воркеру во владение; при раннем выходе обнуляем его сами.
      wipe(pcm);
      change("preview");
    }
  }

  async function begin() {
    if (!ready || busy || document.hidden || recording || processing || phase === "opening" || replay) return;
    attempted.current = true;
    active.current?.abort();
    const controller = (active.current = new AbortController());
    const { signal } = controller;
    fail("");
    transcript("");
    forget();
    elapsed(0);
    change("opening");
    playing(false);
    const cancel = () => {
      controller.abort();
      setHandsFree(false);
    };
    const hide = () => {
      if (document.hidden) cancel();
    };
    document.addEventListener("visibilitychange", hide);
    window.addEventListener("pagehide", cancel);
    let tick: number | undefined;
    try {
      const capture = await captureSpeech(options.seconds, signal);
      recorder.current = capture.stop;
      change("recording");
      const start = performance.now();
      tick = window.setInterval(() => elapsed(Math.floor((performance.now() - start) / 1000)), 250);
      const pcm = await capture.complete;
      window.clearInterval(tick);
      if (signal.aborted) {
        wipe(pcm);
        return;
      }
      const blob = wave(pcm);
      wipe(pcm);
      recorded.current = blob;
      show(URL.createObjectURL(blob));
      await recognize(blob, signal);
    } catch {
      if (!signal.aborted) fail("micError");
      change("idle");
      setHandsFree(false);
    } finally {
      window.clearInterval(tick);
      recorder.current = null;
      document.removeEventListener("visibilitychange", hide);
      window.removeEventListener("pagehide", cancel);
    }
  }

  const typing = textFallback && (textOnly || error === "micError") && phase === "idle";
  return (
    <>
      {question && phase === "idle" && (
        <div className="post-test-head">
          <QuestionVoice
            language={language}
            text={question}
            path={path ? path + "/speech/" + number : undefined}
            approved={approved}
            onFormat={onQuestionFormat}
            auto={auto}
            speed={options.speed}
            playing={playing}
            ended={() => {
              if (options.handsFree && handsFree && !attempted.current) void begin();
            }}
          />
          {setAuto && (
            <label>
              <input
                type="checkbox"
                checked={auto}
                onChange={(e) => {
                  setAuto(e.target.checked);
                  playing(e.target.checked);
                  if (!e.target.checked) setHandsFree(false);
                }}
              />
              {label("auto")}
            </label>
          )}
        </div>
      )}
      <div className="oral-panel">
        <strong>{label("spoken")}</strong>
        <p className="post-test-note">{t("results.postTest.privacy", { seconds: options.seconds })}</p>
        {check === "PENDING" && <p className="post-test-note">{label("checkIntro")}</p>}
        {check === "RUNNING" && <p role="status">{label("checking")}</p>}
        {typeof check === "object" && (
          <div role="status">
            {check.verdict === "READY" ? (
              <p className="post-test-note">
                {t("results.postTest.checkPassed", {
                  seconds: Math.max(1, Math.round((check.recognitionMs ?? 0) / 1000)),
                })}
              </p>
            ) : (
              <>
                <p>{label("textOnly")}</p>
                <ul>
                  {check.problems.map((item) => (
                    <li key={item}>{label("problem." + item)}</li>
                  ))}
                </ul>
              </>
            )}
          </div>
        )}
        {phase === "idle" && ready && options.handsFree && auto && (
          <label>
            <input type="checkbox" checked={handsFree} onChange={(e) => setHandsFree(e.target.checked)} />{" "}
            {label("handsFree")}
          </label>
        )}
        {phase === "opening" && <p role="status">{label("opening")}</p>}
        {recording && (
          <div className="oral-live">
            <span role="status">{label("recording")}</span> 0:
            {String(seconds).padStart(2, "0")} / 0:
            {String(options.seconds).padStart(2, "0")}
          </div>
        )}
        {preview && (
          <audio
            aria-label={label("spoken")}
            controls
            src={preview}
            onPlay={() => replaying(true)}
            onPause={() => replaying(false)}
            onEnded={() => replaying(false)}
          />
        )}
        {processing && <p role="status">{label("processing")}</p>}
        {(phase === "preview" || typing) && (textFallback || voiced) && (
          <label>
            <strong>{label(voiced ? "recognized" : "typed")}</strong>
            <textarea value={text} maxLength={2500} onChange={(event) => transcript(event.target.value)} />
          </label>
        )}
        {error && <p role="alert">{label(error)}</p>}
        {problem && !textFallback && <p role="status">{label("useText")}</p>}
        <div className="oral-controls">
          {(check === "PENDING" || textOnly) && (
            <button
              type="button"
              className={textOnly ? "secondary" : "btn btn-primary"}
              disabled={busy}
              onClick={() => void examine()}
            >
              {label(textOnly ? "checkAgain" : "check")}
            </button>
          )}
          {recording && (
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => {
                recorder.current?.();
              }}
            >
              {label("stopRecord")}
            </button>
          )}
          {(recording || phase === "opening") && (
            <button
              type="button"
              className="secondary"
              onClick={() => {
                active.current?.abort();
                forget();
                setHandsFree(false);
                change("idle");
              }}
            >
              {label("discard")}
            </button>
          )}
          {ready && (phase === "idle" || phase === "preview") && (
            <button
              type="button"
              className={text ? "secondary" : "btn btn-primary"}
              disabled={busy || replay || talking}
              onClick={() => void begin()}
            >
              {label(phase === "preview" ? "again" : "startRecord")}
            </button>
          )}
          {error === "recognizeError" && recorded.current && !processing && (
            <button
              type="button"
              className="secondary"
              onClick={() => {
                const c = (active.current = new AbortController());
                void recognize(recorded.current!, c.signal);
              }}
            >
              {label("retry")}
            </button>
          )}
          {text && (textFallback || voiced) && (
            <button
              type="button"
              className="btn btn-primary"
              disabled={busy || replay || !text.trim()}
              onClick={() => {
                // Подтверждение: запись больше не нужна, в сеть уходит только текст.
                const method: OralMethod = voiced ? "VOICE_CONFIRMED" : "TEXT_FALLBACK";
                forget();
                send(text.trim(), method);
              }}
            >
              {busy ? label("saving") : (confirmLabel ?? label(number === options.total ? "finish" : "next"))}
            </button>
          )}
        </div>
      </div>
    </>
  );
}
