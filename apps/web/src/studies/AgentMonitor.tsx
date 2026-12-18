import { useEffect, useState } from "react";
import { api } from "../api";
import { useAsyncData } from "../hooks/useAsyncData";
import { formatDateTime } from "../lib/format";
import { useCopy } from "./copy";
import { agentStatus } from "./agentStatus";
import "./agent-monitor.css";

type Run = {
  status: string;
  created_at: string;
  failure: string | null;
  duration_ms: number;
  model_version: string;
  prompt_version: string;
  schema_version: string;
};
type Agent = {
  id: string;
  counts: Record<string, number>;
  recent: Run[];
  expired?: boolean;
  check?: {
    at: string;
    duration_ms: number;
    failure: string | null;
    count: number;
  };
};
type Report = {
  at: string;
  worker: string;
  model: string;
  model_version: string;
  rules: string;
  items: Agent[];
};

export default function AgentMonitor() {
  const t = useCopy();
  const { data, error, loading, reload } = useAsyncData(
    (signal) => api<Report>("/studies/agents/monitor", { signal }),
    [],
  );
  const [filter, select] = useState("all");
  useEffect(() => {
    const tick = () => {
      if (!document.hidden) reload();
    };
    const timer = setInterval(tick, 15000);
    document.addEventListener("visibilitychange", tick);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", tick);
    };
  }, [reload]);
  const jobs: Record<string, [string, string]> = {
    A01: [
      t("Поиск источника", "Дереккөз іздеу", "Source search"),
      t(
        "По запросу автора находит фрагмент урока и номер страницы.",
        "Автордың сұрауы бойынша сабақ үзіндісі мен бетін табады.",
        "Finds the lesson excerpt and page requested by the author.",
      ),
    ],
    A02: [
      t("Черновик задания", "Тапсырма жобасы", "Item draft"),
      t(
        "По подтверждённому источнику готовит задание на двух языках и ключ.",
        "Расталған дереккөзден екі тілде тапсырма мен жауап дайындайды.",
        "Drafts a bilingual item and answer key from a confirmed source.",
      ),
    ],
    A03: [
      t("Проверка заданий", "Тапсырманы тексеру", "Item review"),
      t(
        "При сохранении ищет дубли, двусмысленности и ошибки ключа.",
        "Сақтау кезінде қайталау, екіұштылық және жауап қателерін іздейді.",
        "Checks duplicates, ambiguity and answer keys on save.",
      ),
    ],
    A04: [
      t("Сверка переводов", "Аударманы салыстыру", "Translation check"),
      t(
        "Сверяет числа, отрицания и SQL в русской и казахской версиях.",
        "Екі тілдегі сандарды, болымсыздықты және SQL кодын салыстырады.",
        "Compares numbers, negations and SQL in Russian and Kazakh.",
      ),
    ],
    A05: [
      t("Допуск и камера", "Рұқсат және камера", "Camera and admission"),
      t(
        "Принимает обращения о камере и показывает результат проверки личности.",
        "Камера туралы өтініштер мен жеке басты тексеру нәтижесін көрсетеді.",
        "Records camera help requests and reports identity check status.",
      ),
    ],
    A06: [
      t("События сессии", "Сессия оқиғалары", "Session events"),
      t(
        "При разборе собирает хронологию событий и ссылки на материалы.",
        "Талдау үшін оқиғалар мен материал сілтемелерін жинайды.",
        "Builds a timeline of events and evidence links for review.",
      ),
    ],
    A07: [
      t("Анализ ответа", "Жауапты талдау", "Answer analysis"),
      t(
        "Определяет тип ответа и сравнивает его с выводом модели.",
        "Жауап түрін анықтап, модель қорытындысымен салыстырады.",
        "Classifies answers and compares them with model predictions.",
      ),
    ],
    A08: [
      t("Следующий вопрос", "Келесі сұрақ", "Next question"),
      t(
        "После ответа выбирает задание по утверждённым правилам перехода.",
        "Жауаптан кейін бекітілген ережемен келесі тапсырманы таңдайды.",
        "Selects the next item using approved routing rules.",
      ),
    ],
    A09: [
      t("Сравнение оценок", "Бағаларды салыстыру", "Score comparison"),
      t(
        "После оценки преподавателя предлагает независимый разбор по критериям.",
        "Оқытушы бағасынан кейін критерийлер бойынша талдау ұсынады.",
        "Offers a rubric comparison after the first human score.",
      ),
    ],
    A10: [
      t("Обратная связь", "Кері байланыс", "Feedback"),
      t(
        "При выдаче материалов подбирает утверждённый пример для практики.",
        "Материал беру кезінде бекітілген мысалды таңдайды.",
        "Selects approved practice material when feedback is released.",
      ),
    ],
    A11: [
      t("Полнота проверки", "Тексеру толықтығы", "Review coverage"),
      t(
        "При разборе отмечает недостающие материалы и расхождения решений.",
        "Талдауда жетіспейтін материалдар мен шешім айырмасын белгілейді.",
        "Flags missing evidence and inconsistent decisions during review.",
      ),
    ],
    A12: [
      t("Пояснение отчёта", "Есеп түсіндірмесі", "Report notes"),
      t(
        "При экспорте поясняет таблицы, интервалы и пропуски данных.",
        "Экспорт кезінде кестелерді, аралықтарды және бос мәндерді түсіндіреді.",
        "Explains tables, intervals and missing data on export.",
      ),
    ],
  };
  const labels: Record<string, string> = {
    OK: t("Выполнено", "Орындалды", "Completed"),
    FOUND: t("Найдено", "Табылды", "Found"),
    NO_SOURCE: t(
      "Источник не найден",
      "Дереккөз табылмады",
      "Source not found",
    ),
    FALLBACK: t("Резервный сценарий", "Резервтік сценарий", "Fallback"),
    MANUAL_REVIEW: t("Ручная проверка", "Қолмен тексеру", "Manual review"),
    STALE: t("Устарело", "Ескірген", "Outdated"),
    available: t("Готов", "Дайын", "Ready"),
    workerDown: t(
      "Нет связи с очередью",
      "Кезекпен байланыс жоқ",
      "Worker offline",
    ),
    modelDown: t("Модель недоступна", "Модель қолжетімсіз", "Model offline"),
    checkFailed: t("Проверка не пройдена", "Тексеру сәтсіз", "Check failed"),
    RUNNING: t("Запущен", "Орындалуда", "Running"),
    QUEUED: t("В очереди", "Кезекте", "Queued"),
    idle: t("Нет запусков", "Іске қосылмады", "No runs"),
    expired: t("Истёк срок обработки", "Өңдеу уақыты бітті", "Lease expired"),
    ready: t("Доступна", "Қолжетімді", "Available"),
    recent: t("Есть сигнал", "Белгі бар", "Recent heartbeat"),
    missing: t("Нет сигнала", "Белгі жоқ", "No heartbeat"),
    unknown: t("Нет данных", "Дерек жоқ", "Unknown"),
    unavailable: t("Недоступна", "Қолжетімсіз", "Unavailable"),
    disabled: t("Отключено", "Өшірулі", "Disabled"),
  };
  const status = (a: Agent) =>
    agentStatus(a, error ? undefined : (data ?? undefined));
  const group = (s: string) =>
    ["OK", "FOUND", "ready", "recent", "available"].includes(s)
      ? "ok"
      : ["RUNNING", "QUEUED"].includes(s)
        ? "active"
        : s === "idle"
          ? "idle"
          : "warning";
  const badge = (s: string) => (
    <span className={"am-badge am-" + group(s)}>{labels[s] ?? s}</span>
  );
  const filters = [
    ["all", t("Все", "Барлығы", "All")],
    ["ok", t("Готовы", "Дайын", "Ready")],
    [
      "active",
      t("В работе и очереди", "Орындалуда және кезекте", "Active and queued"),
    ],
    ["warning", t("Требуют внимания", "Назар аударыңыз", "Needs attention")],
    ["idle", labels.idle],
  ];
  const list = (key: string) =>
    data?.items.filter((a) => key === "all" || group(status(a)) === key) ?? [];
  const studyRuns = (a: Agent) =>
    Object.values(a.counts).reduce((x, y) => x + y, 0);
  const sum = (a: Agent) => studyRuns(a) + (a.check?.count ?? 0);
  return (
    <section className="am-page">
      <div className="am-row">
        <h1>
          {t("ИИ-агенты", "ЖИ агенттері", "AI agents")}{" "}
          <small>{import.meta.env.VITE_DEV_INSTANCE === "true" && "DEV · "}SQL.JOIN.01</small>
        </h1>
        <button
          type="button"
          className="secondary"
          disabled={loading}
          onClick={reload}
        >
          {t("Обновить", "Жаңарту", "Refresh")}
        </button>
      </div>
      <p>
        {t(
          "Агенты запускаются по событиям. «Готов» означает, что агент ожидает задачу. Счётчики включают тестовые запуски.",
          "Агенттер оқиға бойынша қосылады. «Дайын» агент тапсырма күтеді. Сынақтар да есептеледі.",
          "Agents run on demand. Ready agents await work. Counts include diagnostic runs.",
        )}
      </p>
      {error != null && (
        <p role="alert">
          {t(
            "Не удалось обновить данные. Проверьте время последнего обновления.",
            "Дерек жаңартылмады. Соңғы жаңарту уақытын тексеріңіз.",
            "Refresh failed. Check the timestamp before using these results.",
          )}
        </p>
      )}
      {!data && loading && (
        <p role="status">{t("Загрузка…", "Жүктелуде…", "Loading…")}</p>
      )}
      {data && (
        <>
          <div className="am-metrics">
            <div>
              <strong>Qwen 2.5 · 3B</strong>
              {badge(data.model)}
              <small>{data.model_version}</small>
            </div>
            <div>
              <strong>
                {t("Обработчик очереди", "Кезек өңдегіші", "Queue worker")}
              </strong>
              {badge(data.worker)}
              <small>
                {t(
                  "Сигнал за 125 секунд",
                  "125 секундтағы белгі",
                  "Heartbeat within 125 s",
                )}
              </small>
            </div>
            <div>
              <strong>
                {t("Запусков за всё время", "Барлық іске қосу", "Total runs")}
              </strong>
              <b>{data.items.reduce((n, a) => n + sum(a), 0)}</b>
              <small>
                {t("Правила", "Ережелер", "Rules")} · {data.rules}
              </small>
            </div>
          </div>
          <small>
            {t(
              "Обновление каждые 15 секунд",
              "Әр 15 секунд сайын жаңарады",
              "Refreshes every 15 seconds",
            )}{" "}
            · {formatDateTime(data.at)}
          </small>
          <div className="am-filters">
            {filters.map(([key, name]) => (
              <button
                type="button"
                key={key}
                aria-pressed={filter === key}
                onClick={() => select(key)}
              >
                {name} ({list(key).length})
              </button>
            ))}
          </div>
          {!list(filter).length && (
            <p>
              {t(
                "По этому фильтру агентов нет.",
                "Бұл сүзгі бойынша агент жоқ.",
                "No matching agents.",
              )}
            </p>
          )}
          <div className="am-grid">
            {list(filter).map((a) => {
              const last = a.recent[0];
              const lastTime = [last?.created_at, a.check?.at]
                .filter((x): x is string => !!x)
                .sort((a, b) => Date.parse(b) - Date.parse(a))[0];
              const mode =
                a.id === "A02"
                  ? "Qwen"
                  : ["A03", "A07", "A09"].includes(a.id)
                    ? t("Очередь · Qwen", "Кезек · Qwen", "Queue · Qwen")
                    : t("Правила", "Ережелер", "Rules");
              return (
                <article key={a.id}>
                  <div className="am-row">
                    <strong>
                      {a.id} · {mode}
                    </strong>
                    {badge(status(a))}
                  </div>
                  <h2>{jobs[a.id][0]}</h2>
                  <p>{jobs[a.id][1]}</p>
                  <div className="am-row">
                    <span>
                      {t("Запуски", "Іске қосу", "Runs")} · {sum(a)}
                    </span>
                    <small>{lastTime ? formatDateTime(lastTime) : "—"}</small>
                  </div>
                  {a.check && (
                    <div className="am-run">
                      <div className="am-row">
                        <span>
                          {t("Тестовые запуски", "Сынақтар", "Test runs")} ·{" "}
                          {a.check.count}
                        </span>
                        {badge(a.check.failure ? "checkFailed" : "OK")}
                      </div>
                      <small>
                        {t("Последняя проверка", "Соңғы тексеру", "Last check")}{" "}
                        · {formatDateTime(a.check.at)} · {a.check.duration_ms}{" "}
                        {t("мс", "мс", "ms")}
                      </small>
                      {a.check.failure && <code>{a.check.failure}</code>}
                    </div>
                  )}
                  {last && (
                    <details>
                      <summary>
                        {t(
                          "История и версии",
                          "Тарих және нұсқалар",
                          "History and versions",
                        )}
                        · {studyRuns(a)}
                      </summary>
                      <p>
                        {Object.entries(a.counts)
                          .map(([s, n]) => (labels[s] ?? s) + " · " + n)
                          .join(" / ")}
                      </p>
                      {a.recent.map((r, i) => (
                        <div className="am-run" key={i}>
                          <strong>{labels[r.status] ?? r.status}</strong>{" "}
                          {r.failure && <code>{r.failure}</code>}
                          <small>
                            {formatDateTime(r.created_at)}{" "}
                            {r.duration_ms > 0
                              ? " · " +
                                r.duration_ms +
                                " " +
                                t("мс", "мс", "ms")
                              : ""}
                          </small>
                          <small>
                            {[
                              r.model_version,
                              r.prompt_version === "none"
                                ? ""
                                : r.prompt_version,
                              r.schema_version,
                            ]
                              .filter(Boolean)
                              .join(" · ")}
                          </small>
                        </div>
                      ))}
                    </details>
                  )}
                </article>
              );
            })}
          </div>
        </>
      )}
    </section>
  );
}
