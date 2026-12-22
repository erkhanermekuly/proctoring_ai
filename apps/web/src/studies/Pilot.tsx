import { useCallback, useEffect, useMemo, useState } from "react";
import { OralAnswer, type VoiceProblem } from "../components/results/OralAnswer";
import { buildAnswer, nextCommand, type AnswerMethod } from "./answerCommand";
import { graphCurrent } from "./classifyAnswer";
import { useTranslation } from "react-i18next";
import { api, ApiError } from "../api";
import { approvedLine, type QuestionFormat } from "../speech/questionVoice";
import { uuid } from "../lib/uuid";
import { Findings, Comparison, Monitoring, Interpretation } from "./Assistants";
import { Method } from "./Method";
import { states, useCopy } from "./copy";
import { notify } from "./notify";
import { CameraCheck, Operations } from "./Operations";
import { pending, queue, stage } from "./queue";
import type { Home, Task, Send, Protocol } from "./types";
import "./pilot.css";

function Status({ value }: { value: string }) {
  const t = useCopy();
  return <span className="phase">{states[value] ? t(...states[value]) : value}</span>;
}

function Enrollment({ r, send }: { r: Protocol; send: Send }) {
  const t = useCopy();
  const { i18n } = useTranslation();
  const [language, speak] = useState<"ru" | "kk">(i18n.language.startsWith("kk") ? "kk" : "ru");
  if (r.paused)
    return (
      <p role="status">
        {t(
          "Пилот приостановлен: новые участники временно не принимаются. Начатые попытки продолжаются. Загляните позже.",
          "Пилот тоқтатылды: жаңа қатысушылар уақытша қабылданбайды. Басталған әрекеттер жалғасады. Кейінірек қайта кіріңіз.",
          "The pilot is paused: new participants are not accepted for now. Attempts in progress continue. Please come back later.",
        )}
      </p>
    );
  if (r.full)
    return (
      <p role="status">
        {t(
          "Набор участников завершён: утверждённый размер выборки достигнут.",
          "Қатысушыларды қабылдау аяқталды: бекітілген іріктеме көлемі толды.",
          "Recruitment is over: the approved sample size has been reached.",
        )}
      </p>
    );
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        const { voice_consent, ...fields } = Object.fromEntries(new FormData(e.currentTarget));
        void send("join", r, {
          ...fields,
          consent: true,
          ...(r.voice_trial && { voice_consent: voice_consent === "on" }),
        });
      }}
    >
      <h3>
        SQL.JOIN.01 ·{" "}
        {r.mode === "MAIN"
          ? t("Основная выборка", "Негізгі іріктеме", "Main sample")
          : t("Пилот", "Пилот", "Pilot")}{" "}
        · {r.minutes} {t("мин на этап", "минут / кезең", "min per stage")}
      </h3>
      {r.session_required && <label>{t("Идентификатор завершённой попытки", "Аяқталған әрекет идентификаторы", "Completed exam session ID")}
        <input name="session_id" required maxLength={36} />
      </label>}
      {r.voice_trial && (
        <label>
          <input type="checkbox" name="voice_consent" />{" "}
          {t(
            "Согласен отвечать голосом. Речь распознаётся на моём устройстве, запись не сохраняется и не передаётся; я проверяю текст перед отправкой. Без согласия ответы вводятся текстом.",
            "Дауыспен жауап беруге келісемін. Сөйлеу менің құрылғымда танылады, жазба сақталмайды және жіберілмейді; жіберер алдында мәтінді тексеремін. Келісімсіз жауаптар мәтінмен енгізіледі.",
            "I agree to answer by voice. Speech is recognized on my device, the recording is neither stored nor sent, and I check the text before sending. Without consent answers are typed.",
          )}
        </label>
      )}
      <div className="pilot-grid">
        <label>
          {t("Язык", "Тіл", "Language")}
          <select name="language" value={language} onChange={(e) => speak(e.target.value === "kk" ? "kk" : "ru")}>
            <option value="ru">Русский</option>
            <option value="kk">Қазақша</option>
          </select>
        </label>
        {r.level_required !== false && (
        <label>
          {t(
            "Входной уровень по предварительной оценке",
            "Алдын ала бағаланған деңгей",
            "Pre-assessed level",
          )}
          <select name="level">
            <option>L1</option>
            <option>L2</option>
          </select>
        </label>
        )}
      </div>
      {r.level_required === false && (
        <p className="pilot-note">
          {t(
            "Исходный уровень определяется по вашему входному экзамену.",
            "Бастапқы деңгей сіздің кіру емтиханыңыз бойынша анықталады.",
            "Your entry level comes from the entry exam.",
          )}
        </p>
      )}
      {r.consent && (
        <blockquote lang={language}>
          {r.consent[language]}
          <br />
          <small>
            {t("Версия текста", "Мәтін нұсқасы", "Text version")}: {r.consent.version}
          </small>
        </blockquote>
      )}
      <label>
        <input type="checkbox" required />{" "}
        {r.consent
          ? t(
              "Текст прочитан, согласие на участие даю.",
              "Мәтінді оқыдым, қатысуға келісім беремін.",
              "I have read the text and agree to take part.",
            )
          : t(
          "Согласен участвовать в учебной симуляции. Могу прекратить участие. В ведомость оценки не передаются.",
          "Оқу симуляциясына қатысуға келісемін. Бас тарта аламын. Баға ведомосқа берілмейді.",
          "I consent to a simulation. I can withdraw. Results stay outside the gradebook.",
        )}
      </label>
      <button className="primary">{t("Начать", "Бастау", "Start")}</button>
    </form>
  );
}

function Step({ task, send, uid, clock }: { task: Task; send: Send; uid: string; clock: number }) {
  const t = useCopy(),
    key = uid + ":" + task.id + ":" + task.turn_id;
  const [text, set] = useState(""),
    [ready, enable] = useState(false),
    [saved, save] = useState(""),
    [now, tick] = useState(Date.now());
  const [broken, fail] = useState(false);
  const [inFlight, hold] = useState("");
  const [voiceProblem, noVoice] = useState<VoiceProblem | null>(null);
  const [questionFormat, heard] = useState<QuestionFormat>("NOT_PLAYED");
  // Обновление страницы приносит новый объект: запись перезагружается, только если она другая.
  const { file, sha256 } = task.voice_line ?? {};
  const line = useMemo(() => approvedLine({ file, sha256 }), [file, sha256]);
  const warn = () => fail(true);
  // Отказ проверки устройства виден организаторам; замеры и звук не передаются.
  const checkFailed = voiceProblem === "CHECK_FAILED";
  useEffect(() => {
    if (checkFailed) void notify(task, "VOICE_UNAVAILABLE").catch(() => undefined);
  }, [checkFailed, task]);
  const dialogue = task.state === "DIALOGUE" && !!task.graph_version;
  const outdated = dialogue && !graphCurrent(task);
  useEffect(() => {
    if (!broken) return;
    void notify(task, "STORAGE_UNAVAILABLE").catch(() => undefined);
  }, [broken, task]);
  useEffect(() => {
    void pending(key)
      .then((rows) => {
        set(rows[0]?.text ?? "");
        if (rows[0]?.body) hold(JSON.parse(rows[0].body).idempotency_key);
        enable(true);
      })
      .catch(() => {
        fail(true);
        enable(true);
      });
    const timer = setInterval(() => tick(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [key]);
  const remaining = Math.max(0, Math.ceil((Date.parse(task.deadline_at!) - now - clock) / 1000));
  const local = t("Сохранено на устройстве", "Құрылғыда сақталды", "Saved locally");
  const respond = async (confirmed = text, chosen?: AnswerMethod) => {
    if (!ready || !remaining || !confirmed.trim() || outdated) return;
    // В голосовом пилоте текст после отказа голоса помечается отдельно.
    const method = chosen ?? (task.voice_trial && voiceProblem ? "TEXT_FALLBACK" : "TEXT");
    const fresh = buildAnswer(task, confirmed, method, inFlight || uuid(), questionFormat);
    let command = fresh;
    enable(false);
    try {
      // Поставленная команда без квитанции неизменна: повторяется она, а не новая.
      const existing = await stage({ key, text: confirmed, body: fresh.body });
      command = nextCommand(fresh, existing.body);
      if (command !== fresh) set(existing.text);
    } catch {
      warn();
    }
    hold(command.idempotency_key);
    const status = await send(
      command.action,
      { id: command.target, version: command.expected_version, state: task.state },
      command.fields,
      command.idempotency_key,
    );
    if (status === "ok") {
      await queue((store) => store.delete(key)).catch(warn);
      return;
    }
    if (status === "rejected") {
      hold("");
      await queue((store) => store.put({ key, text: confirmed, conflict: true })).catch(warn);
    }
    enable(true);
  };
  // Черновик ответа хранится на устройстве; поставленная в очередь команда не меняется.
  const edit = (next: string) => {
    set(next);
    save("");
    void stage({ key, text: next })
      .then((draft) => {
        if (draft.body) {
          set(draft.text);
          hold(JSON.parse(draft.body).idempotency_key);
        } else save(local);
      })
      .catch(warn);
  };
  return (
    <>
      <div className="pilot-row">
        <strong>
          {t("Осталось", "Қалды", "Remaining")} {Math.floor(remaining / 60)}:
          {String(remaining % 60).padStart(2, "0")}
        </strong>
      </div>
      <CameraCheck task={task} />
      {task.progress && (
        <p className="pilot-note">
          {t("Обязательные шаги", "Міндетті қадамдар", "Mandatory steps")} · {task.progress.mandatory.length}/3 ·{" "}
          {t("уточнений", "нақтылау", "clarifications")} ·{" "}
          {Object.values(task.progress.clarifications).reduce((sum, value) => sum + value, 0)}
        </p>
      )}
      {outdated && (
        <p role="alert">
          {t(
            "Версия диалога обновилась. Обновите страницу, чтобы продолжить; введённый текст сохранён на устройстве.",
            "Диалог нұсқасы жаңартылды. Жалғастыру үшін бетті жаңартыңыз; енгізілген мәтін құрылғыда сақталды.",
            "The dialogue version has changed. Reload the page to continue; your text is saved on this device.",
          )}
        </p>
      )}
      {task.voice_trial && task.state === "DIALOGUE" && (
        <OralAnswer
          key={task.turn_id}
          language={task.language ?? "ru"}
          text={task.prompt}
          approved={line}
          onQuestionFormat={heard}
          number={1}
          options={{ seconds: task.voice_seconds ?? 30, total: 1, speed: 100, handsFree: false }}
          auto={false}
          handsFree={false}
          setHandsFree={() => undefined}
          busy={!ready || !remaining || Boolean(inFlight)}
          textFallback={false}
          onVoiceProblem={noVoice}
          confirmLabel={t("Подтвердить и отправить", "Растау және жіберу", "Confirm and send")}
          send={(value, method) => {
            set(value);
            void respond(value, method);
          }}
        />
      )}

      {task.test && (
        <p className="pilot-note">
          {t("Вопрос", "Сұрақ", "Question")} {task.test.position} {t("из", "/", "of")} {task.test.total}
        </p>
      )}
      {task.choices?.length ? (
        <fieldset disabled={!ready || !!inFlight}>
          <legend>{task.prompt}</legend>
          {task.choices.map((option) => (
            <label key={option}>
              <input
                type="radio"
                name={"choice-" + task.turn_id}
                checked={text === option}
                onChange={() => edit(option)}
              />{" "}
              {option}
            </label>
          ))}
        </fieldset>
      ) : (
        <label>
          {task.prompt}
          <textarea
            autoComplete="off"
            rows={6}
            readOnly={!!inFlight}
            disabled={!ready}
            maxLength={8000}
            value={text}
            onChange={(e) => edit(e.target.value)}
          />
        </label>
      )}
      <p role="status">
        {broken
          ? t(
              "Локальная запись недоступна. Не закрывайте страницу до подтверждения.",
              "Жергілікті сақтау мүмкін емес. Растауды күтіңіз.",
              "Local storage unavailable. Keep this page open until confirmed.",
            )
          : saved}
      </p>
      {inFlight && ready && (
        <p>
          {t(
            "Ждём подтверждения. Повторная отправка сохранит тот же ответ.",
            "Растауды күтеміз. Қайта жібергенде жауап өзгермейді.",
            "Awaiting confirmation. Retry sends the same answer.",
          )}
        </p>
      )}
      <button
        className="primary"
        disabled={!ready || !text.trim() || remaining === 0 || outdated}
        onClick={() => void respond()}
      >
        {remaining
          ? t("Отправить ответ", "Жауап жіберу", "Send answer")
          : t("Срок истёк", "Уақыт аяқталды", "Expired")}
      </button>
    </>
  );
}

function Rating({ task, send }: { task: Task; send: Send }) {
  const t = useCopy(),
    expert = !!task.solution;
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        const fd = new FormData(e.currentTarget);
        const stages = ["E", "A", "T"];
        const scores = stages.map((s) => (fd.get(s) === "missing" ? null : Number(fd.get(s))));
        const fields = expert
          ? { scores, text: fd.get("why") }
          : { scores, fragments: stages.map((s) => String(fd.get(s + "f") ?? "")) };
        void send(expert ? "rate" : task.state === "PREDICTED" ? "correction" : "score", task, fields);
      }}
    >
      {expert && (
        <>
          <p>{task.prompt}</p>
          <pre>{task.solution}</pre>
          <button type="button" onClick={() => saveFile("solution.txt", task.solution!, "text/plain")}>
            {t(
              "Скачать обезличенный ответ",
              "Иесіздендірілген жауапты жүктеу",
              "Download anonymized solution",
            )}
          </button>
          <p>
            {t(
              "0 — не выполнено, 1 — частично, 2 — полностью. Порог 5 из 6.",
              "0 — жоқ, 1 — ішінара, 2 — толық. Шек 5/6.",
              "0 absent, 1 partial, 2 complete. Pass at 5/6.",
            )}
          </p>
        </>
      )}
      {["E", "A", "T"].map((s, i) => (
        <div className="criterion" key={s}>
          {task.answers
            ?.filter((a) => a.stage === s)
            .map((a, j) => (
              <div key={j}>
                <p>{a.prompt}</p>
                <pre>{a.text}</pre>
              </div>
            ))}
          <label>
            {expert
              ? [
                  t("Связь таблиц", "Кесте байланысы", "Join"),
                  t("Агрегация", "Агрегация", "Aggregation"),
                  t("Нет совпадений", "Сәйкестік жоқ", "No matches"),
                ][i]
              : s + " · " + task.rubric?.[s].ru + " / " + task.rubric?.[s].kk}
            <select name={s} required defaultValue="">
              <option disabled value="">
                —
              </option>
              <option>0</option>
              <option>1</option>
              <option>2</option>
              {!expert && (
                <option value="missing">
                  {t("Технический пропуск", "Техникалық ақау", "Technical gap")}
                </option>
              )}
            </select>
          </label>
          {!expert && (
            <label>
              {t("Фрагмент ответа", "Жауап үзіндісі", "Excerpt")}
              <input name={s + "f"} />
            </label>
          )}
        </div>
      ))}
      {expert && (
        <label>
          {t("Обоснование", "Негіздеме", "Reason")}
          <textarea name="why" required />
        </label>
      )}
      <button className="primary">
        {expert
          ? t("Подписать оценку", "Бағаны бекіту", "Sign rating")
          : task.state === "PREDICTED"
            ? t("Добавить поправку", "Түзету қосу", "Append correction")
            : t("Зафиксировать прогноз", "Болжамды бекіту", "Lock prediction")}
      </button>
    </form>
  );
}

function download(dataset: Record<string, unknown>, csv = false) {
  let text = JSON.stringify(dataset, null, 2);
  if (csv) {
    const rows = dataset.rows as Record<string, unknown>[];
    if (!rows.length) return;
    text =
      "\uFEFF" +
      [Object.keys(rows[0]), ...rows.map((r) => Object.values(r))]
        .map((row) => row.map((v) => '"' + String(v ?? "").replaceAll('"', '""') + '"').join(","))
        .join("\r\n");
  }
  saveFile(
    csv ? "sql-pilot.csv" : "sql-pilot.json",
    text,
    csv ? "text/csv;charset=utf-8" : "application/json",
  );
}

function saveFile(name: string, text: string, type: string) {
  const a = document.createElement("a");
  a.download = name;
  a.href = URL.createObjectURL(new Blob([text], { type }));
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 3000);
}

function rejected(error: unknown) {
  return error instanceof ApiError && [400, 403, 404, 409, 422].includes(error.status);
}

export default function Pilot({ uid }: { uid: string }) {
  const t = useCopy();
  const [home, set] = useState<Home>(),
    [busy, lock] = useState(false),
    [error, issue] = useState(""),
    [receipt, ack] = useState(""),
    [clock, align] = useState(0);
  const [conflict, keep] = useState("");
  const [data, exported] = useState<Record<string, unknown>>();
  const load = useCallback(async () => {
    const view = await api<Home>("/studies");
    align(Date.parse(view.server_time) - Date.now());
    set(view);
    return view;
  }, []);
  const refresh = useCallback(async () => {
    lock(true);
    issue("");
    try {
      const view = await api<Home>("/studies");
      let changed = false;
      if (view.role === "STUDENT") {
        const entries = await pending(uid + ":").catch(() => {
          issue("INDEXED_DB");
          return [];
        });
        for (const entry of entries) {
          if (!entry.body) {
            if (entry.conflict) keep(entry.text);
            continue;
          }
          try {
            const res = await api<{ receipt_id: string }>("/studies/commands", {
              method: "POST",
              body: entry.body,
            });
            await queue((store) => store.delete(entry.key));
            ack(res.receipt_id);
            changed = true;
          } catch (e) {
            keep(entry.text);
            issue(e instanceof ApiError ? e.code || String(e.status) : "OFFLINE");
            if (rejected(e)) {
              await queue((s) => s.put({ key: entry.key, text: entry.text, conflict: true }));
              changed = true;
              continue;
            }
            break;
          }
        }
      }
      if (changed) await load();
      else {
        align(Date.parse(view.server_time) - Date.now());
        set(view);
      }
    } catch (e) {
      issue(e instanceof ApiError ? e.code || String(e.status) : "OFFLINE");
    } finally {
      lock(false);
    }
  }, [load, uid]);
  useEffect(() => {
    void refresh();
    const online = () => void refresh();
    window.addEventListener("online", online);
    return () => window.removeEventListener("online", online);
  }, [refresh]);
  useEffect(() => {
    if (busy || !home) return;
    const pending = (status?: string) => status === "QUEUED" || status === "RUNNING";
    if (
      !home.protocols.some((r) => pending(r.check?.status)) &&
      !home.shadow?.some((r) => pending(r.status) || r.path.some((x) => pending(x.status)))
    )
      return;
    const timer = window.setTimeout(() => void load().catch(() => issue("REFRESH_REQUIRED")), 4000);
    return () => window.clearTimeout(timer);
  }, [busy, home, load]);
  const send: Send = async (action, obj, fields = {}, key = uuid()) => {
    lock(true);
    issue("");
    try {
      const result = await api<{ receipt_id: string; dataset?: Record<string, unknown> }>(
        "/studies/commands",
        {
          method: "POST",
          body: JSON.stringify({
            action,
            target: obj?.id ?? "",
            expected_version: obj?.version ?? 0,
            idempotency_key: key,
            ...fields,
          }),
        },
      );
      if (result.dataset) exported(result.dataset);
      if (action === "answer" || action === "submit") keep("");
      ack(result.receipt_id);
      // A failed refresh must not turn a confirmed POST into a second command.
      await load().catch(() => issue("REFRESH_REQUIRED"));
      return "ok";
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) {
        if ((action === "submit" || action === "answer") && typeof fields.text === "string")
          keep(fields.text);
        await load().catch(() => undefined);
      }
      issue(e instanceof ApiError ? e.code || String(e.status) : "OFFLINE");
      return rejected(e) ? "rejected" : "retry";
    } finally {
      lock(false);
    }
  };
  const author = home?.role === "TEACHER",
    admin = home?.role === "ADMINISTRATOR",
    student = home?.role === "STUDENT";
  const latest = home?.protocols[0];
  const allowMain = home?.protocols.some((r) => r.mode === "PILOT" && ["PILOT", "CLOSED"].includes(r.state));
  return (
    <div className="pilot">
      <header>
        <div>
          <small>DEV / SQL.JOIN.01</small>
          <h1>{t("Исследование", "Зерттеу", "Research")}</h1>
        </div>
        <button disabled={busy} onClick={() => void refresh()}>
          {busy ? t("Загрузка…", "Жүктелуде…", "Loading…") : t("Обновить", "Жаңарту", "Refresh")}
        </button>
      </header>
      <p className="pilot-note">
        {t(
          "Только синтетические данные. Не указывайте имена и контакты. Результаты отделены от ведомости.",
          "Тек жасанды деректер. Аты-жөніңізді және байланыс деректерін жазбаңыз. Нәтижелер ведомосқа түспейді.",
          "Synthetic data only. Omit names and contact details. No grades are posted.",
        )}
      </p>
      {conflict && (
        <details open>
          <summary>{t("Неподтверждённый ответ", "Расталмаған жауап", "Unconfirmed answer")}</summary>
          <pre>{conflict}</pre>
        </details>
      )}
      {error && (
        <p role="alert">
          {error === "REFRESH_REQUIRED"
            ? t(
                "Ответ принят. Обновите страницу.",
                "Жауап қабылданды. Бетті жаңартыңыз.",
                "Saved. Refresh the page.",
              )
            : error === "SQL_ONLY"
              ? t(
                  "Введите только SELECT с именами полей из условия.",
                  "Тек тапсырмадағы өрістермен SELECT енгізіңіз.",
                  "Use SELECT with the fields from the prompt.",
                )
              : error === "DESIGN_UNSETTLED"
                ? t(
                    "Основную выборку нельзя утвердить на черновиках. Чего не хватает, показано в разделе «Дизайн исследования».",
                    "Негізгі іріктемені жобалық материалдармен бекітуге болмайды. Не жетіспейтіні «Зерттеу дизайны» бөлімінде.",
                    "The main sample cannot be approved on drafts. See what is missing in «Study design».",
                  )
              : error === "BASELINE_REQUIRED" || error === "BASELINE_PENDING"
                ? t(
                    "Сначала завершите входной экзамен и дождитесь его проверки.",
                    "Алдымен кіру емтиханын аяқтап, тексерілуін күтіңіз.",
                    "First finish the entry exam and wait until it is graded.",
                  )
              : error === "VOICE_LINES_REQUIRED"
                ? t(
                    "Для голосового пилота нужна запись каждой реплики на двух языках. Список — в разделе «Голосовые реплики».",
                    "Дауыстық пилот үшін әр репликаның екі тілдегі жазбасы керек. Тізім «Дауыстық репликалар» бөлімінде.",
                    "A voice trial needs a recording of every line in both languages. See «Voice lines».",
                  )
              : error === "VERSION_CONFLICT"
                ? t(
                    "Конфликт версий. Сверьте изменения.",
                    "Нұсқа қайшылығы. Өзгерістерді салыстырыңыз.",
                    "Version conflict. Review changes.",
                  )
                : t(
                    "Проверьте данные и повторите.",
                    "Деректерді тексеріп, қайталаңыз.",
                    "Check and retry.",
                  )}{" "}
          · {error}
        </p>
      )}
      {author && latest?.state === "DRAFT" && (
        <p>
          {t(
            "Проверьте критерии и обе языковые версии. После сохранения отправьте комплект двум рецензентам.",
            "Критерийлер мен екі тілдегі нұсқаны тексеріп, екі рецензентке жіберіңіз.",
            "Check the criteria and both translations, then send the kit to two reviewers.",
          )}
        </p>
      )}
      {receipt && (
        <p role="status">
          {t("Принято сервером", "Сервер қабылдады", "Server receipt")} · {receipt}
        </p>
      )}
      <fieldset disabled={busy}>
        {home && <Operations key={home.server_time} home={home} />}
        {home && <Monitoring home={home} />}
        {home && author && <Comparison home={home} />}
        {author && home?.template && (!latest || ["PILOT", "MAIN", "CLOSED"].includes(latest.state)) && (
          <section>
            <details open={!latest}>
              <summary>
                {t("Новая версия методики", "Әдістеменің жаңа нұсқасы", "New methodology revision")}
              </summary>
              <Method
                initial={latest?.bank ?? home.template}
                previous={latest}
                allowMain={allowMain}
                editable
                algorithm={home.algorithm}
                consentTemplate={home.consent_template}
                send={send}
              />
            </details>
          </section>
        )}
        {home?.protocols.map((r) => (
          <section key={r.id + r.version}>
            {student ? (
              <Enrollment r={r} send={send} />
            ) : (
              <>
                <div className="pilot-row">
                  <h2>SQL.JOIN.01 v{r.revision}</h2>
                  <Status value={r.state} />
                </div>
                <p>
                  {t("Рецензии", "Пікірлер", "Reviews")} {r.reviews}/2 · K ≥ {r.threshold}% · D ≥ 5/6 ·{" "}
                  {r.minutes} min
                </p>
                <small>SHA-256 {r.digest}</small>
                <p className="pilot-note">
                  {t("Диалог ведут правила", "Диалогты ережелер жүргізеді", "The dialogue follows rules")}{" "}
                  {r.graph?.version ?? "—"}.{" "}
                  {r.shadow
                    ? t(
                        `Теневая модель ${r.shadow.model} читает учебные ответы; на ветку и оценку она не влияет.`,
                        `${r.shadow.model} көлеңкелі моделі оқу жауаптарын оқиды; тармаққа және бағаға әсер етпейді.`,
                        `Shadow model ${r.shadow.model} reads the learning answers; it changes neither branch nor mark.`,
                      )
                    : t(
                        "Теневой модели нет: ответы читают только люди.",
                        "Көлеңкелі модель жоқ: жауаптарды тек адамдар оқиды.",
                        "No shadow model: only people read the answers.",
                      )}
                </p>
                <Findings record={r} />
                <details open={r.state === "DRAFT"}>
                  <summary>
                    {t("Методика и задания", "Әдістеме мен тапсырмалар", "Methodology and items")}
                  </summary>
                  <Method
                    initial={r.bank}
                    record={r}
                    allowMain={allowMain}
                    editable={r.own && r.state === "DRAFT"}
                    algorithm={home.algorithm}
                    consentTemplate={home.consent_template}
                    send={send}
                  />
                </details>
                {r.state === "REVIEW" && (
                  <p>
                    {t(
                      "Два рецензента, кроме автора, проверяют смысл, перевод и сложность.",
                      "Автордан бөлек екі сарапшы мазмұнды, аударманы және қиындықты тексереді.",
                      "Two reviewers other than the author check meaning, translation and difficulty.",
                    )}
                  </p>
                )}
                <div className="pilot-row">
                  {r.state === "REVIEW" && !r.own && !r.reviewed && r.reviews < 2 && (
                    <>
                      <button onClick={() => void send("approve", r)}>
                        {t("Подтвердить", "Растау", "Approve")}
                      </button>
                      <button onClick={() => void send("reject", r)}>
                        {t("Вернуть автору", "Авторға қайтару", "Return to author")}
                      </button>
                    </>
                  )}
                  {admin && r.state === "REVIEW" && r.reviews >= 2 && (
                    <button onClick={() => void send("freeze", r)}>
                      {t("Зафиксировать", "Бекіту", "Freeze")}
                    </button>
                  )}
                  {admin && r.state === "FROZEN" && (
                    <button onClick={() => void send("open", r)}>
                      {r.mode === "MAIN"
                        ? t("Открыть основную выборку", "Негізгі іріктемені ашу", "Open main sample")
                        : t("Открыть пилот", "Пилотты ашу", "Open pilot")}
                    </button>
                  )}
                  {admin && ["PILOT", "MAIN"].includes(r.state) && (
                    <button onClick={() => void send("close", r)}>
                      {r.mode === "MAIN"
                        ? t("Закрыть основную выборку", "Негізгі іріктемені жабу", "Close main sample")
                        : t("Закрыть пилот", "Пилотты жабу", "Close pilot")}
                    </button>
                  )}
                  {admin && r.state === "CLOSED" && (
                    <button onClick={() => void send("export", r)}>
                      {t("Сформировать отчёт", "Есеп дайындау", "Generate report")}
                    </button>
                  )}
                </div>
              </>
            )}
          </section>
        ))}
        {home?.tasks.map((task) => (
          <section key={task.id + task.version}>
            <div className="pilot-row">
              <Status value={task.state} />
              <small>{task.id}</small>
            </div>
            {task.turn_id && <Step task={task} send={send} uid={uid} clock={clock} />}
            {task.practice_until && (
              <p>
                {t("Начните практику до", "Практиканы бастау мерзімі", "Start practice by")} ·{" "}
                {new Date(task.practice_until).toLocaleString()}
              </p>
            )}
            {student && ["PREDICTED", "FOLLOWUP"].includes(task.state) && (
              <button className="primary" onClick={() => void send("start", task)}>
                {t("Начать практическую работу", "Практикалық жұмысты бастау", "Start practice")}
              </button>
            )}
            {((author && !!task.answers) || task.solution) && <Rating task={task} send={send} />}
            {admin && (
              <button onClick={() => void send("release", task)}>
                {task.state === "UNASSIGNED"
                  ? t("Назначить экспертов", "Сарапшыларды тағайындау", "Assign experts")
                  : t("Опубликовать материалы", "Материалдарды жариялау", "Release materials")}
              </button>
            )}
            {task.lesson && (
              <>
                <p>
                  {task.source}
                  {task.lecture_version &&
                    " · " + t("версия", "нұсқа", "version") + " " + task.lecture_version}{" "}
                  · {task.section}
                  {task.page && " · " + t("стр.", "бет", "p.") + " " + task.page}
                </p>
                <p className="pilot-note">
                  {t("Повторная работа", "Қайталама жұмыс", "Follow-up work")}:{" "}
                  {new Date(task.due!).toLocaleDateString()}
                  {task.window_until && " – " + new Date(task.window_until).toLocaleDateString()}
                </p>
                {task.opened ? (
                  <>
                    {task.deviation && (
                      <p role="status">
                        {t(
                          "Выдан резервный материал.",
                          "Қосалқы материал берілді.",
                          "Fallback material provided.",
                        )}
                      </p>
                    )}
                    <p>{task.lesson}</p>
                    {task.example && <strong>{task.example}</strong>}
                    <ul>
                      {task.exercises
                        ?.filter((x) => x !== task.example)
                        .map((x) => (
                          <li key={x}>{x}</li>
                        ))}
                    </ul>
                  </>
                ) : (
                  <button onClick={() => void send("read", task)}>
                    {t("Открыть материал", "Материалды ашу", "Open material")}
                  </button>
                )}
              </>
            )}
            {task.receipts && (
              <details>
                <summary>
                  {t("Квитанции", "Түбіртектер", "Receipts")} · {task.receipts.length}
                </summary>
                {task.receipts.map((r) => (
                  <p key={r}>{r}</p>
                ))}
              </details>
            )}
            {student && !["DONE", "WITHDRAWN", "MISSING"].includes(task.state) && (
              <button
                onClick={() => {
                  if (window.confirm(t("Прекратить участие?", "Қатысуды тоқтату керек пе?", "Withdraw?")))
                    void send("withdraw", task);
                }}
              >
                {t("Прекратить участие", "Қатысуды тоқтату", "Withdraw")}
              </button>
            )}
          </section>
        ))}
        {home && !home.tasks.length && !home.protocols.length && !author && (
          <section>
            {t("Пока нет доступных заданий.", "Әзірге тапсырма жоқ.", "No tasks available yet.")}
          </section>
        )}
        {data && (
          <section>
            <h2>{t("Результаты исследования", "Зерттеу нәтижелері", "Study results")}</h2>
            <div className="pilot-grid">
              {["A", "B", "C"].map((arm, i) => {
                const x = (data.stats as Record<string, { full: number; missing: number; errors: number }>)[
                  arm
                ];
                return (
                  <section key={arm}>
                    <h3>
                      {
                        [
                          t("Тест", "Тест", "Test"),
                          t("Фиксированный", "Тұрақты", "Fixed"),
                          t("Адаптивный", "Бейімделген", "Adaptive"),
                        ][i]
                      }
                    </h3>
                    <strong>{x.full ? x.errors + " / " + x.full : "—"}</strong>{" "}
                    {t("расхождений", "сәйкессіздік", "discordant")}
                    <p>
                      {t("Неполные пары", "Толық емес жұп", "Incomplete pairs")} · {x.missing}
                    </p>
                  </section>
                );
              })}
            </div>
            <Interpretation data={data} />
            <details>
              <summary>{t("Расчёты и интервалы", "Есеп пен аралықтар", "Statistics and intervals")}</summary>
              <pre>{JSON.stringify(data.stats, null, 2)}</pre>
            </details>
            <div className="pilot-row">
              <button onClick={() => download(data)}>JSON</button>
              <button onClick={() => download(data, true)}>CSV</button>
            </div>
          </section>
        )}
      </fieldset>
    </div>
  );
}
