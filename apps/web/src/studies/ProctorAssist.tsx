import { useState } from "react";
import { api } from "../api";
import { useCurrentUser } from "../lib/currentUser";
import { useCopy } from "./copy";

export function CameraHelp({ sessionId, dark }: { sessionId: string; dark: boolean }) {
  const t = useCopy();
  const [state, set] = useState("");
  async function request() {
    set("pending");
    try {
      await api("/studies/agents/help/" + sessionId, {
        method: "POST",
        body: JSON.stringify({ reason: dark ? "LOW_LIGHT" : "CAMERA_UNAVAILABLE" }),
      });
      set("sent");
    } catch {
      set("error");
    }
  }
  return (
    <div>
      {state === "sent" ? (
        <p role="status">
          {t(
            "Запрос передан проктору. Допуск требует отдельного подтверждения.",
            "Өтініш прокторға берілді. Рұқсат бөлек расталады.",
            "Request sent. Admission requires separate confirmation.",
          )}
        </p>
      ) : (
        <button
          type="button"
          className="secondary"
          disabled={state === "pending"}
          onClick={() => void request()}
        >
          {t("Запросить помощь проктора", "Проктордан көмек сұрау", "Ask the proctor for help")}
        </button>
      )}
      {state === "error" && (
        <p role="alert">
          {t(
            "Запрос не отправлен. Повторите попытку.",
            "Өтініш жіберілмеді. Қайталаңыз.",
            "Could not send. Try again.",
          )}
        </p>
      )}
    </div>
  );
}

type View = {
  attempt: string;
  identity: string;
  help_reason: string | null;
  missing: string[];
  questions: string[];
  events: {
    event_id: string;
    kind: string;
    start: string;
    end: string | null;
    evidence: string;
    evidence_ids: string[];
    version?: string;
    quality?: number;
    incidents: string[];
  }[];
  incidents: { id: string; decisions: string[]; uncertain: boolean }[];
};
export function ProctorAssist({ sessionId }: { sessionId: string }) {
  const t = useCopy(),
    user = useCurrentUser();
  const [view, show] = useState<View>(),
    [busy, lock] = useState(false),
    [error, fail] = useState(false);
  if (!user?.roles.some((r) => r.code === "PROCTOR" || r.code === "ADMINISTRATOR")) return null;
  async function load() {
    lock(true);
    fail(false);
    try {
      show(await api<View>("/studies/agents/observations/" + sessionId, { method: "POST" }));
    } catch {
      fail(true);
      show(undefined);
    } finally {
      lock(false);
    }
  }
  const questions: Record<string, string> = {
    CHECK_GAPS: t(
      "Какие интервалы остались без подтверждения?",
      "Қай аралық расталмады?",
      "Which intervals lack evidence?",
    ),
    VERIFY_IDENTITY: t(
      "Нужна ли повторная проверка личности?",
      "Тұлғаны қайта тексеру қажет пе?",
      "Does identity need another check?",
    ),
    COMPARE_REVIEWS: t(
      "Почему разошлись решения проверяющих?",
      "Шешімдер неге әртүрлі?",
      "Why did reviewers disagree?",
    ),
  };
  return (
    <details
      className="review-card"
      style={{ padding: "1rem", marginBottom: "1rem", overflowWrap: "anywhere" }}
    >
      <summary>{t("Помощник проктора", "Проктор көмекшісі", "Proctor assistant")} · A05 / A06 / A11</summary>
      <p>
        {t(
          "Сводка для ручной проверки. Уровень звука не подтверждает речь.",
          "Қолмен тексеруге арналған. Дыбыс деңгейі сөйлеуді растамайды.",
          "For human review. Audio level alone cannot establish speech.",
        )}
      </p>
      <button type="button" className="secondary" disabled={busy} onClick={() => void load()}>
        {t("Собрать хронологию", "Хронологияны жинау", "Build timeline")}
      </button>
      {error && <p role="alert">{t("Сводка недоступна.", "Мәлімет қолжетімсіз.", "Summary unavailable.")}</p>}
      {view && (
        <>
          <p>
            {view.attempt} · {t("Проверка личности", "Тұлғаны тексеру", "Identity")} · {view.identity}{" "}
            {view.help_reason}
          </p>
          <p>
            {t("События без подтверждающего клипа", "Бейнесіз оқиғалар", "Events without a clip")} ·{" "}
            {view.missing.length} / {view.events.length}
          </p>
          {view.questions.map((q) => (
            <p key={q}>
              <b>{questions[q] ?? q}</b>
            </p>
          ))}
          {view.incidents.map((i) => (
            <p key={i.id}>
              {t("Инцидент", "Оқиға", "Incident")} {i.id} · {i.decisions.join(" → ") || "—"}{" "}
              {i.uncertain && <b>{t("Решения расходятся", "Шешімдер әртүрлі", "Conflicting decisions")}</b>}
            </p>
          ))}
          <ol>
            {view.events.map((e) => (
              <li key={e.event_id}>
                <b>{e.kind}</b> · {new Date(e.start).toLocaleString()} –{" "}
                {e.end ? new Date(e.end).toLocaleTimeString() : "…"} · {e.evidence}{" "}
                {e.evidence_ids.join(", ")}
                <div>
                  <small>
                    {e.event_id} · {e.version ?? "—"} · {t("Качество", "Сапа", "Quality")} {e.quality ?? "—"}{" "}
                    · {e.incidents.join(", ")}
                  </small>
                </div>
              </li>
            ))}
          </ol>
        </>
      )}
    </details>
  );
}
