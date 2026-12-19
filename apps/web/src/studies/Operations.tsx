import { useState } from "react";
import { api } from "../api";
import { notify } from "./notify";
import type { Task, Home } from "./types";
import { useCopy } from "./copy";

export function CameraCheck({ task }: { task: Task }) {
  const t = useCopy();
  const [status, set] = useState("");
  const [running, lock] = useState(false);
  async function check() {
    lock(true);
    try {
      // User-initiated diagnostic only. No recording, transmission or scoring.
      const stream = await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
      stream.getTracks().forEach((track) => track.stop());
      set(t("Камера доступна", "Камера қолжетімді", "Camera available"));
    } catch (err) {
      const denied = err instanceof DOMException && err.name === "NotAllowedError";
      const cause = denied
        ? t("Нет разрешения на камеру", "Камераға рұқсат жоқ", "Camera permission denied")
        : t("Камера недоступна", "Камера қолжетімсіз", "Camera unavailable");
      try {
        await notify(task, denied ? "CAMERA_DENIED" : "CAMERA_UNAVAILABLE");
        set(cause + " · " + t("оператор уведомлён", "операторға хабарланды", "operator notified"));
      } catch {
        set(cause + " · " + t("уведомление не доставлено", "хабарлама жеткізілмеді", "notice not delivered"));
      }
    } finally {
      lock(false);
    }
  }
  return (
    <div className="pilot-row">
      <button type="button" disabled={running} onClick={() => void check()}>
        {t("Проверить камеру без записи", "Камераны жазбасыз тексеру", "Check camera without recording")}
      </button>
      <span role="status">{status}</span>
    </div>
  );
}

function Original({ entry }: { entry: NonNullable<Home["originals"]>[number] }) {
  const t = useCopy();
  const [text, set] = useState("");
  const [busy, wait] = useState(false);
  const [failed, error] = useState(false);
  return (
    <form
      onSubmit={async (e) => {
        e.preventDefault();
        const reason = new FormData(e.currentTarget).get("reason");
        error(false);
        wait(true);
        try {
          const result = await api<{ text: string }>("/studies/original", {
            method: "POST",
            body: JSON.stringify({ target: entry.target, work: entry.work, reason }),
          });
          set(result.text);
        } catch {
          error(true);
        } finally {
          wait(false);
        }
      }}
    >
      <small>
        v{entry.revision} · {entry.target} ·{" "}
        {entry.work === 0 ? t("Практика", "Практика", "Practice") : t("Повтор", "Қайталау", "Follow-up")}
      </small>
      {text ? (
        <>
          <pre>{text}</pre>
          <button type="button" onClick={() => set("")}>
            {t("Скрыть", "Жасыру", "Hide")}
          </button>
        </>
      ) : (
        <div className="pilot-row">
          <label>
            {t("Причина просмотра", "Көру себебі", "Access reason")}
            <select name="reason" required defaultValue="">
              <option value="" disabled>
                —
              </option>
              <option value="VERIFY_REDACTION">
                {t("Проверка обезличивания", "Иесіздендіруді тексеру", "Check redaction")}
              </option>
              <option value="APPEAL">{t("Апелляция", "Апелляция", "Appeal")}</option>
            </select>
          </label>
          <button disabled={busy}>{t("Открыть оригинал", "Түпнұсқаны ашу", "Open original")}</button>
          {failed && (
            <span role="alert">{t("Просмотр недоступен", "Көру мүмкін емес", "Access unavailable")}</span>
          )}
        </div>
      )}
    </form>
  );
}

export function Operations({ home }: { home: Home }) {
  const t = useCopy();
  const [visible, show] = useState(false);
  const reasons = {
    CAMERA_DENIED: t("Доступ к камере запрещён", "Камераға рұқсат жоқ", "Camera access denied"),
    CAMERA_UNAVAILABLE: t("Камера недоступна", "Камера қолжетімсіз", "Camera unavailable"),
    STORAGE_UNAVAILABLE: t(
      "Локальное хранилище недоступно",
      "Жергілікті сақтау қолжетімсіз",
      "Local storage unavailable",
    ),
    VOICE_UNAVAILABLE: t(
      "Голосовой ввод недоступен на устройстве",
      "Құрылғыда дауыспен енгізу қолжетімсіз",
      "Voice input unavailable on the device",
    ),
  };
  return (
    <>
      {home.notifications && (
        <p role="status">
          {t("Ожидают проверки", "Тексеруді күтуде", "Pending reviews")} · {home.notifications.pending}
        </p>
      )}
      {!!home.diagnostics?.length && (
        <section>
          <h2>{t("Технические события", "Техникалық оқиғалар", "Technical events")}</h2>
          {home.diagnostics.map((d) => (
            <p key={d.target + d.reason + d.at}>
              {new Date(d.at).toLocaleString()} · {reasons[d.reason]} · <small>{d.target}</small>
            </p>
          ))}
        </section>
      )}
      {!!home.originals?.length && (
        <section>
          <details onToggle={(e) => show(e.currentTarget.open)}>
            <summary>
              {t("Оригиналы работ", "Жұмыс түпнұсқалары", "Original submissions")} · {home.originals.length}
            </summary>
            <p>
              {t(
                "Каждый просмотр и его причина записываются в журнал.",
                "Әр қарау мен оның себебі журналға жазылады.",
                "Each access and its reason are logged.",
              )}
            </p>
            {visible && home.originals.map((x) => <Original key={x.target + x.work} entry={x} />)}
          </details>
        </section>
      )}
    </>
  );
}
