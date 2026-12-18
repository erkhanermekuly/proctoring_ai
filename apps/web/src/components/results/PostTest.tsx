import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { api, apiFetch, API_BASE, ApiError } from "../../api";
import "../../styles/post-test.css";

type Saved = { question: string; text: string };
type Active = {
  state: "READY";
  id: string;
  language: string;
  number: number;
  question: string;
  history: Saved[];
};
type Round =
  | { state: "WAITING" }
  | { state: "FAILED"; id: string; retry: boolean }
  | Active
  | { state: "DONE"; id: string; language: string; history: Saved[] };

function QuestionAudio({ path, auto }: { path: string; auto: boolean }) {
  const { t } = useTranslation();
  const player = useRef<HTMLAudioElement | null>(null);
  const [state, setState] = useState<"loading" | "ready" | "playing" | "error">("loading");
  useEffect(() => {
    const controller = new AbortController();
    const audio = new Audio();
    player.current = audio;
    let url = "";
    const ready = () => setState("ready");
    audio.onplaying = () => setState("playing");
    audio.onpause = ready;
    audio.onended = ready;
    audio.onerror = () => setState("error");
    void (async () => {
      try {
        const res = await apiFetch(API_BASE + path, { signal: controller.signal });
        if (!res.ok) throw new Error();
        const wav = await res.blob();
        if (controller.signal.aborted) return;
        url = URL.createObjectURL(wav);
        audio.src = url;
        ready();
        // Autoplay may require a user gesture. The play button always remains available.
        if (auto) await audio.play().catch(() => undefined);
      } catch {
        if (!controller.signal.aborted) setState("error");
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
  }, [path, auto]);
  if (state === "error") return <span role="status">{t("results.postTest.audioError")}</span>;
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
      {t(state === "playing" ? "results.postTest.stop" : "results.postTest.listen")}
    </button>
  );
}

export function PostTest({ sessionId, collapsed = false }: { sessionId: string; collapsed?: boolean }) {
  const { t } = useTranslation();
  const [open, expand] = useState(!collapsed);
  const [round, set] = useState<Round>();
  const [error, fail] = useState("");
  const [refresh, reload] = useState(0);
  const [answer, write] = useState("");
  const question = useRef<HTMLParagraphElement>(null);
  const turnId = round?.state === "READY" ? round.id + "/" + round.number : "";
  useEffect(() => {
    if (turnId && !collapsed) question.current?.focus();
  }, [turnId, collapsed]);
  const draftFor = useRef("");
  const [busy, lock] = useState(false);
  const [auto, speak] = useState(true);
  const path = "/sessions/" + encodeURIComponent(sessionId) + "/post-test";
  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    let timer: number | undefined;
    let polls = 0;
    async function read() {
      try {
        const start = !collapsed && polls === 0;
        const current = await api<Round>(start ? path + "/start" : path, {
          method: start ? "POST" : "GET",
          signal: controller.signal,
        });
        if (controller.signal.aborted) return;
        const turn = current.state === "READY" ? current.id + "/" + current.number : "";
        if (turn !== draftFor.current) write("");
        draftFor.current = turn;
        set(current);
        fail("");
        if (current.state === "WAITING")
          timer = window.setTimeout(() => void read(), polls++ < 15 ? 2200 : 8000);
      } catch (e) {
        if (!controller.signal.aborted)
          fail(e instanceof ApiError && e.status === 409 ? "changed" : "loadError");
      }
    }
    void read();
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [open, path, refresh, collapsed]);
  async function submit(data: Active | Extract<Round, { state: "FAILED" }>) {
    lock(true);
    fail("");
    const retry = data.state === "FAILED";
    try {
      const current = await api<Round>(path + "/" + data.id + (retry ? "/retry" : "/answers"), {
        method: "POST",
        body: retry ? undefined : JSON.stringify({ number: data.number, text: answer.trim() }),
      });
      draftFor.current = current.state === "READY" ? current.id + "/" + current.number : "";
      set(current);
      write("");
      if (retry) reload((n) => n + 1);
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) {
        fail("changed");
        set(undefined);
        write("");
      } else fail(retry ? "loadError" : "sendError");
    } finally {
      lock(false);
    }
  }
  if (!open)
    return (
      <button type="button" className="secondary" onClick={() => expand(true)}>
        {t("results.postTest.title")}
      </button>
    );
  return (
    <section className="post-test" aria-label={t("results.postTest.title")}>
      <div className="post-test-head">
        <h3>{t("results.postTest.title")}</h3>
        <button
          className="link"
          type="button"
          disabled={busy}
          onClick={() => {
            expand(false);
            set(undefined);
          }}
        >
          {t("results.postTest.collapse")}
        </button>
      </div>
      <p className="post-test-note">{t("results.postTest.note")}</p>
      {error && (
        <p role="alert">
          {t("results.postTest." + error)}{" "}
          {error !== "sendError" && (
            <button type="button" className="link" onClick={() => reload((n) => n + 1)}>
              {t("results.postTest.retry")}
            </button>
          )}
        </p>
      )}
      {!error && (!round || round.state === "WAITING") && (
        <p role="status">{t("results.postTest.waiting")}</p>
      )}
      {round?.state === "FAILED" && (
        <div role="status">
          {t("results.postTest.failed")}{" "}
          {round.retry && (
            <button disabled={busy} type="button" className="secondary" onClick={() => void submit(round)}>
              {t("results.postTest.retry")}
            </button>
          )}
        </div>
      )}
      {round?.state === "READY" && (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            if (!busy && answer.trim()) void submit(round);
          }}
        >
          <div className="post-test-track" aria-hidden="true">
            {[1, 2, 3].map((n) => (
              <span key={n} data-active={n <= round.number} />
            ))}
          </div>
          <div aria-live="polite">
            <span className="post-test-num">{t("results.postTest.progress", { n: round.number })}</span>
            <p ref={question} tabIndex={-1} className="post-test-question" lang={round.language}>
              {round.question}
            </p>
          </div>
          <div className="post-test-head">
            <QuestionAudio
              key={round.id + ":" + round.number}
              path={path + "/" + round.id + "/speech/" + round.number}
              auto={auto}
            />
            <label>
              <input type="checkbox" checked={auto} onChange={(e) => speak(e.target.checked)} />{" "}
              {t("results.postTest.auto")}
            </label>
          </div>
          <label className="post-test-reply">
            {t("results.postTest.answer")}
            <textarea
              value={answer}
              maxLength={2500}
              rows={4}
              autoComplete="off"
              required
              disabled={busy}
              onChange={(e) => write(e.target.value)}
            />
          </label>
          <button className="btn btn-primary" type="submit" disabled={busy || !answer.trim()}>
            {t(
              busy
                ? "results.postTest.saving"
                : round.number === 3
                  ? "results.postTest.finish"
                  : "results.postTest.next",
            )}
          </button>
        </form>
      )}
      {round?.state === "DONE" && <strong role="status">{t("results.postTest.done")}</strong>}
      {round && "history" in round && round.history.length > 0 && (
        <details>
          <summary>
            {t("results.postTest.history")} · {round.history.length}
          </summary>
          {round.history.map((saved, i) => (
            <div key={i}>
              <p lang={round.language}>
                <b>
                  {i + 1}. {saved.question}
                </b>
              </p>
              <p>{saved.text}</p>
            </div>
          ))}
        </details>
      )}
    </section>
  );
}
