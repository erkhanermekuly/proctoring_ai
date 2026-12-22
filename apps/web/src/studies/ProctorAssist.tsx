import { useState } from "react";
import { useTranslation } from "react-i18next";
import { api } from "../api";
import { identityLines } from "../components/monitoring/identitySource";
import { useCurrentUser } from "../lib/currentUser";
import { isLocalProfile } from "../proctoring/sessionPolicy";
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
  profile: string;
  identity: string;
  identity_at: string | null;
  identity_required: boolean;
  rechecked_at: string | null;
  continuity_lost_at: string | null;
  sequence_gaps: { first: number; last: number }[];
  help_reason: string | null;
  missing: string[];
  questions: string[];
  events: {
    event_id: string;
    kind: string;
    start: string;
    end: string | null;
    evidence: string;
    technical: boolean;
    evidence_ids: string[];
    version?: string;
    quality?: number;
    incidents: string[];
  }[];
  incidents: { id: string; status: string; decided_at: string | null; decisions: string[]; uncertain: boolean }[];
};
export function ProctorAssist({ sessionId }: { sessionId: string }) {
  const t = useCopy(),
    { t: text, i18n } = useTranslation(),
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
    CHECK_SEQUENCE: t(
      "Почему часть событий журнала не дошла до сервера?",
      "Журналдағы кейбір оқиғалар серверге неге жетпеді?",
      "Why did some journal events not reach the server?",
    ),
    RECHECK_DOCUMENT: t(
      "Сверка лица на устройстве прервалась. Сверен ли документ после этого?",
      "Құрылғыда бетті салыстыру үзілді. Содан кейін құжат тексерілді ме?",
      "The on-device face check was interrupted. Was the document checked after that?",
    ),
    COMPARE_REVIEWS: t(
      "Почему разошлись решения проверяющих?",
      "Шешімдер неге әртүрлі?",
      "Why did reviewers disagree?",
    ),
  };
  const status = (code: string) => text(`incidentStatus.${code}`, { defaultValue: code });
  const evidence: Record<string, string> = {
    AVAILABLE: t("клип есть", "үзінді бар", "clip available"),
    MISSING: t("клипа нет", "үзінді жоқ", "no clip"),
    NOT_REQUIRED_BY_POLICY: t(
      "видео не требуется политикой",
      "саясат бойынша бейне қажет емес",
      "video not required by policy",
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
          "Сводка для ручной проверки. Сигнал камеры не доказывает нарушение, уровень звука не подтверждает речь.",
          "Қолмен тексеруге арналған. Камера сигналы бұзушылықты дәлелдемейді, дыбыс деңгейі сөйлеуді растамайды.",
          "For human review. A camera signal does not prove a violation; audio level alone cannot establish speech.",
        )}
      </p>
      <button type="button" className="secondary" disabled={busy} onClick={() => void load()}>
        {t("Собрать хронологию", "Хронологияны жинау", "Build timeline")}
      </button>
      {error && <p role="alert">{t("Сводка недоступна.", "Мәлімет қолжетімсіз.", "Summary unavailable.")}</p>}
      {view && (
        <>
          <p>
            {view.attempt} · {view.profile} {view.help_reason}
          </p>
          {identityLines(
            text,
            {
              source: view.identity,
              verified_at: view.identity_at,
              required: view.identity_required,
              rechecked_at: view.rechecked_at,
              continuity_lost_at: view.continuity_lost_at,
            },
            i18n.language,
          ).map((line) => (
            <p key={line}>{line}</p>
          ))}
          <p>
            {isLocalProfile(view.profile)
              ? t(
                  "Видео на сервер не передаётся по политике попытки. Его отсутствие не является пробелом.",
                  "Әрекет саясаты бойынша бейне серверге жіберілмейді. Оның болмауы олқылық емес.",
                  "By the attempt's policy no video is sent to the server. Its absence is not a gap.",
                )
              : `${t("События без подтверждающего клипа", "Бейнесіз оқиғалар", "Events without a clip")} · ${view.missing.length} / ${view.events.length}`}
          </p>
          {view.sequence_gaps.length > 0 && (
            <p>
              {t(
                "Номера событий, которых нет на сервере (причина неизвестна)",
                "Серверде жоқ оқиға нөмірлері (себебі белгісіз)",
                "Event numbers missing on the server (cause unknown)",
              )}{" "}
              · {view.sequence_gaps.map((g) => (g.first === g.last ? g.first : `${g.first}–${g.last}`)).join(", ")}
            </p>
          )}
          {view.questions.map((q) => (
            <p key={q}>
              <b>{questions[q] ?? q}</b>
            </p>
          ))}
          {view.incidents.map((i) => (
            <p key={i.id}>
              {t("Инцидент", "Оқиға", "Incident")} {i.id} · {status(i.status)} ·{" "}
              {i.decisions.map(status).join(" → ") || "—"}{" "}
              {i.decided_at && new Date(i.decided_at).toLocaleString()}{" "}
              {i.uncertain && <b>{t("Решения расходятся", "Шешімдер әртүрлі", "Conflicting decisions")}</b>}
            </p>
          ))}
          <ol>
            {view.events.map((e) => (
              <li key={e.event_id}>
                <b>{text(`proctoring.eventType.${e.kind}`, { defaultValue: e.kind })}</b>
                {e.technical && <> ({t("техническое", "техникалық", "technical")})</>} · {new Date(e.start).toLocaleString()} –{" "}
                {e.end ? new Date(e.end).toLocaleTimeString() : "…"} · {evidence[e.evidence] ?? e.evidence}{" "}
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
