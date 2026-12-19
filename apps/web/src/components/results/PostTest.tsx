import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { api, ApiError } from "../../api";
import { OralAnswer } from "./OralAnswer";
import "../../styles/post-test.css";

type Saved = { question: string; text: string };
type Active = {
  state: "READY";
  options: {
    total: number;
    seconds: number;
    speed: number;
    autoplay: boolean;
    handsFree: boolean;
  };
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

export function PostTest({
  sessionId,
  collapsed = false,
}: {
  sessionId: string;
  collapsed?: boolean;
}) {
  const { t } = useTranslation();
  const [open, expand] = useState(!collapsed);
  const [round, set] = useState<Round>();
  const [error, fail] = useState("");
  const [refresh, reload] = useState(0);
  const [handsFree, setHandsFree] = useState(false);
  const question = useRef<HTMLParagraphElement>(null);
  const turnId = round?.state === "READY" ? round.id + "/" + round.number : "";
  useEffect(() => {
    if (turnId && !collapsed) question.current?.focus();
  }, [turnId, collapsed]);

  const [busy, lock] = useState(false);
  const [auto, speak] = useState<boolean>();
  const [disabled, disable] = useState(false);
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
        set(current);
        fail("");
        if (current.state === "WAITING")
          timer = window.setTimeout(
            () => void read(),
            polls++ < 15 ? 2200 : 8000,
          );
      } catch (e) {
        if (e instanceof ApiError && e.code === "DISABLED") disable(true);
        else if (!controller.signal.aborted)
          fail(
            e instanceof ApiError && e.status === 409 ? "changed" : "loadError",
          );
      }
    }
    void read();
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [open, path, refresh, collapsed]);
  async function submit(
    data: Active | Extract<Round, { state: "FAILED" }>,
    answer = "",
  ) {
    lock(true);
    fail("");
    const retry = data.state === "FAILED";
    try {
      const current = await api<Round>(
        path + "/" + data.id + (retry ? "/retry" : "/answers"),
        {
          method: "POST",
          body: retry
            ? undefined
            : JSON.stringify({ number: data.number, text: answer.trim() }),
        },
      );

      set(current);

      if (retry) reload((n) => n + 1);
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) {
        fail("changed");
        set(undefined);
      } else fail(retry ? "loadError" : "sendError");
    } finally {
      lock(false);
    }
  }
  if (disabled) return null;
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
            setHandsFree(false);
            expand(false);
            set(undefined);
          }}
        >
          {t("results.postTest.collapse")}
        </button>
      </div>
      {error && (
        <p role="alert">
          {t("results.postTest." + error)}{" "}
          {error !== "sendError" && (
            <button
              type="button"
              className="link"
              onClick={() => reload((n) => n + 1)}
            >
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
            <button
              disabled={busy}
              type="button"
              className="secondary"
              onClick={() => void submit(round)}
            >
              {t("results.postTest.retry")}
            </button>
          )}
        </div>
      )}
      {round?.state === "READY" && (
        <div className="oral-turn">
          <div className="post-test-track" aria-hidden="true">
            {Array.from({ length: round.options.total }, (_, i) => i + 1).map(
              (n) => (
                <span key={n} data-active={n <= round.number} />
              ),
            )}
          </div>
          <div aria-live="polite">
            <span className="post-test-num">
              {t("results.postTest.progress", {
                n: round.number,
                total: round.options.total,
              })}
            </span>
            <p
              ref={question}
              tabIndex={-1}
              className="post-test-question"
              lang={round.language}
            >
              {round.question}
            </p>
          </div>
          <OralAnswer
            key={turnId}
            language={round.language === "kk" ? "kk" : "ru"}
            path={path + "/" + round.id}
            text={round.question}
            number={round.number}
            auto={auto ?? round.options.autoplay}
            options={round.options}
            setAuto={speak}
            handsFree={handsFree}
            setHandsFree={setHandsFree}
            busy={busy}
            send={(text) => void submit(round, text)}
          />
        </div>
      )}
      {round?.state === "DONE" && (
        <strong role="status">{t("results.postTest.done")}</strong>
      )}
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
