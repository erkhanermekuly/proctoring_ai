import { useState, useRef, useEffect } from "react";
import { useTranslation } from "react-i18next";
import { api, apiFetch, API_BASE, ApiError } from "../../api";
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

// Decode browser-selected MediaRecorder format locally. Only bounded mono PCM leaves the browser.
async function samples(blob: Blob, seconds: number) {
  const ctx = new OfflineAudioContext(1, 1, 16000);
  const decoded = await ctx.decodeAudioData(await blob.arrayBuffer());
  const input = decoded.getChannelData(0);
  const bytes = new ArrayBuffer(Math.min(input.length, seconds * 16000) * 2);
  const out = new DataView(bytes);
  for (let i = 0; i < bytes.byteLength / 2; i++)
    out.setInt16(
      i * 2,
      Math.round(Math.max(-1, Math.min(1, input[i])) * 32767),
      true,
    );
  return bytes;
}

type Props = {
  options: {
    seconds: number;
    total: number;
    speed: number;
    handsFree: boolean;
  };
  path: string;
  number: number;
  auto: boolean;
  setAuto: (v: boolean) => void;
  handsFree: boolean;
  setHandsFree: (v: boolean) => void;
  busy: boolean;
  send: (text: string) => void;
};
export function OralAnswer({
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
  const recorder = useRef<MediaRecorder | null>(null);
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
      const pcm = await samples(blob, options.seconds);
      if (pcm.byteLength < 16000) {
        fail("silent");
        return;
      }
      const data = await api<{ text: string }>(path + "/transcribe/" + number, {
        method: "POST",
        headers: { "Content-Type": "application/octet-stream" },
        body: pcm,
        signal,
      });
      if (!signal.aborted) transcript(data.text);
    } catch (e) {
      fail(
        e instanceof ApiError && e.status === 422 ? "silent" : "recognizeError",
      );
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
    let stream: MediaStream | undefined;
    const release = () => stream?.getTracks().forEach((track) => track.stop());
    const cancel = () => {
      controller.abort();
      change("idle");
      setHandsFree(false);
    };
    try {
      if (
        !navigator.mediaDevices?.getUserMedia ||
        typeof MediaRecorder === "undefined"
      )
        throw new Error();
      stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          channelCount: 1,
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
        video: false,
      });
      if (signal.aborted || document.hidden) {
        release();
        change("idle");
        return;
      }
      const rec = (recorder.current = new MediaRecorder(stream));
      const chunks: Blob[] = [];
      rec.ondataavailable = (e) => {
        if (e.data.size) chunks.push(e.data);
      };
      const hide = () => {
        if (document.hidden) cancel();
      };
      rec.start();
      change("recording");
      const started = performance.now();
      const tick = window.setInterval(
        () => elapsed(Math.floor((performance.now() - started) / 1000)),
        250,
      );
      const stop = window.setTimeout(() => {
        if (rec.state === "recording") rec.stop();
      }, options.seconds * 1000);
      const cleanup = () => {
        window.clearInterval(tick);
        window.clearTimeout(stop);
        document.removeEventListener("visibilitychange", hide);
        window.removeEventListener("pagehide", cancel);
        release();
      };
      document.addEventListener("visibilitychange", hide);
      window.addEventListener("pagehide", cancel);
      signal.addEventListener(
        "abort",
        () => {
          if (rec.state === "recording") rec.stop();
          cleanup();
        },
        { once: true },
      );
      rec.onerror = () => {
        cancel();
        fail("micError");
      };
      rec.onstop = () => {
        cleanup();
        if (signal.aborted) return;
        const blob = new Blob(chunks, { type: rec.mimeType });
        recorded.current = blob;
        show(URL.createObjectURL(blob));
        void recognize(blob, signal);
      };
    } catch {
      release();
      if (!signal.aborted) {
        change("idle");
        fail("micError");
        setHandsFree(false);
      }
    }
  }
  return (
    <>
      {phase === "idle" && (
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
        {text && (
          <div role="status">
            <strong>{label("recognized")}</strong>
            <p>{text}</p>
          </div>
        )}
        {error && <p role="alert">{label(error)}</p>}
        <div className="oral-controls">
          {recording && (
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => {
                const rec = recorder.current;
                if (rec?.state === "recording") rec.stop();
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
              disabled={busy || replay}
              onClick={() => send(text)}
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
