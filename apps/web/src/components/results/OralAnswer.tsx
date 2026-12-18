import { useState, useRef, useEffect } from "react";
import { useTranslation } from "react-i18next";
import { captureSpeech } from "../../speech/captureSpeech";
import { recognizeLocal } from "../../speech/recognizeLocal";
import { apiFetch, API_BASE } from "../../api";
function QuestionAudio({
  path,
  auto,
  speed,
  ended,
  playing,
}: {
  path: string;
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
  const player = useRef<HTMLAudioElement | null>(null);
  const [state, setState] = useState<"loading" | "ready" | "playing" | "error">(
    "loading",
  );
  useEffect(() => {
    const controller = new AbortController();
    const audio = new Audio();
    player.current = audio;
    let url = "";
    const ready = () => setState("ready");
    audio.onplaying = () => {
      playing(true);
      setState("playing");
    };
    audio.onpause = () => {
      playing(false);
      ready();
    };
    audio.onended = () => {
      playing(false);
      ready();
      finish.current();
    };
    audio.onerror = () => {
      playing(false);
      setState("error");
    };
    void (async () => {
      try {
        const res = await apiFetch(API_BASE + path, {
          signal: controller.signal,
        });
        if (!res.ok) throw new Error();
        const wav = await res.blob();
        if (controller.signal.aborted) return;
        url = URL.createObjectURL(wav);
        audio.src = url;
        audio.playbackRate = speed / 100;
        ready();
        // Autoplay may require a user gesture. The play button always remains available.
        if (auto) await audio.play().catch(() => playing(false));
        else playing(false);
      } catch {
        if (!controller.signal.aborted) {
          playing(false);
          setState("error");
        }
      }
    })();
    return () => {
      controller.abort();
      audio.onplaying = audio.onpause = audio.onended = audio.onerror = null;
      audio.pause();
      audio.removeAttribute("src");
      if (url) URL.revokeObjectURL(url);
      player.current = null;
    };
  }, [path, auto, playing, speed]);
  if (state === "error")
    return <span role="status">{t("results.postTest.audioError")}</span>;
  return (
    <button
      className="secondary small"
      type="button"
      disabled={state === "loading"}
      onClick={() => {
        const audio = player.current;
        if (!audio) return;
        if (!audio.paused) {
          audio.pause();
          audio.currentTime = 0;
        } else void audio.play().catch(() => setState("error"));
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
      {t(
        state === "playing"
          ? "results.postTest.stop"
          : "results.postTest.listen",
      )}
    </button>
  );
}

function wave(pcm: ArrayBuffer): Blob {
  const header = new ArrayBuffer(44);
  const view = new DataView(header);
  const label = (offset: number, value: string) => {
    for (let i = 0; i < value.length; i++) view.setUint8(offset + i, value.charCodeAt(i));
  };
  label(0, "RIFF");
  view.setUint32(4, pcm.byteLength + 36, true);
  label(8, "WAVEfmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, 16000, true);
  view.setUint32(28, 32000, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  label(36, "data");
  view.setUint32(40, pcm.byteLength, true);
  return new Blob([header, pcm], {type: "audio/wav"});
}

type Props = {
  language: "ru" | "kk";
  options: {
    seconds: number;
    total: number;
    speed: number;
    handsFree: boolean;
  };
  path?: string;
  number: number;
  auto: boolean;
  setAuto: (v: boolean) => void;
  handsFree: boolean;
  setHandsFree: (v: boolean) => void;
  busy: boolean;
  send: (text: string) => void;
};
export function OralAnswer({
  language,
  path,
  number,
  options,
  auto,
  setAuto,
  handsFree,
  setHandsFree,
  busy,
  send,
}: Props) {
  const { t } = useTranslation();
  const label = (key: string) => t("results.postTest." + key);
  const [phase, change] = useState<
    "idle" | "opening" | "recording" | "processing" | "preview"
  >("idle");
  const [talking, playing] = useState(auto);
  const [seconds, elapsed] = useState(0);
  const [error, fail] = useState("");
  const [preview, show] = useState("");
  const [text, transcript] = useState("");
  const [replay, replaying] = useState(false);
  const active = useRef<AbortController | null>(null);
  const recorder = useRef<(() => void) | null>(null);
  const recorded = useRef<Blob | null>(null);
  const attempted = useRef(false);
  const processing = phase === "processing";
  const recording = phase === "recording";
  useEffect(
    () => () => {
      active.current?.abort();
    },
    [],
  );
  useEffect(
    () => () => {
      if (preview) URL.revokeObjectURL(preview);
    },
    [preview],
  );

  async function recognize(blob: Blob, signal: AbortSignal) {
    change("processing");
    fail("");
    const timer = window.setTimeout(() => active.current?.abort(), 55000);
    try {
      const pcm = await blob.slice(44).arrayBuffer();
      if (pcm.byteLength < 16000) {
        fail("silent");
        return;
      }
      const recognized = await recognizeLocal(pcm, language, signal);
      if (!signal.aborted) transcript(recognized);
    } catch {
      fail("recognizeError");
    } finally {
      window.clearTimeout(timer);
      change("preview");
    }
  }

  async function begin() {
    if (
      busy ||
      document.hidden ||
      recording ||
      processing ||
      phase === "opening" ||
      replay
    )
      return;
    attempted.current = true;
    active.current?.abort();
    const controller = (active.current = new AbortController());
    const { signal } = controller;
    fail("");
    transcript("");
    show("");
    elapsed(0);
    change("opening");
    playing(false);
    recorded.current = null;
    const cancel = () => { controller.abort(); setHandsFree(false); };
    const hide = () => { if (document.hidden) cancel(); };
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
      if (signal.aborted) return;
      const blob = wave(pcm);
      new Uint8Array(pcm).fill(0);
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
  return (
    <>
      {path && phase === "idle" && (
        <div className="post-test-head">
          <QuestionAudio
            path={path + "/speech/" + number}
            auto={auto}
            speed={options.speed}
            playing={playing}
            ended={() => {
              if (options.handsFree && handsFree && !attempted.current)
                void begin();
            }}
          />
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
        </div>
      )}
      <div className="oral-panel">
        <strong>{label("spoken")}</strong>
        <p className="post-test-note">
          {t("results.postTest.privacy", { seconds: options.seconds })}
        </p>
        {phase === "idle" && options.handsFree && auto && (
          <label>
            <input
              type="checkbox"
              checked={handsFree}
              onChange={(e) => setHandsFree(e.target.checked)}
            />{" "}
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
        {phase === "preview" && (
          <label>
            <strong>{label("recognized")}</strong>
            <textarea value={text} maxLength={2500} onChange={(event) => transcript(event.target.value)} />
          </label>
        )}
        {error && <p role="alert">{label(error)}</p>}
        <div className="oral-controls">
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
                setHandsFree(false);
                change("idle");
              }}
            >
              {label("discard")}
            </button>
          )}
          {(phase === "idle" || phase === "preview") && (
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
          {text && (
            <button
              type="button"
              className="btn btn-primary"
              disabled={busy || replay || !text.trim()}
              onClick={() => {
                recorded.current = null;
                show("");
                send(text.trim());
              }}
            >
              {label(
                busy ? "saving" : number === options.total ? "finish" : "next",
              )}
            </button>
          )}
        </div>
      </div>
    </>
  );
}
