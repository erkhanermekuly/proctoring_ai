import { useState } from "react";
import { api, ApiError } from "../api";
import { useCopy } from "./copy";
import type { Protocol, Pair, Home } from "./types";

type Source = {
  status: string;
  reference: string;
  excerpt: string;
  section: string;
  page: number;
  source_id: string;
  outcome: string;
};
type Draft = Pair & {
  slot: string;
  key: string;
  alternatives: string[];
  explanation: Pair;
  errors: string[];
  clarification: Pair | null;
  fallback: string | null;
};

export function AuthorAssistant({
  record,
  slot,
  apply,
}: {
  record: Protocol;
  slot: string;
  apply: (draft: Draft, withClarification: boolean) => void;
}) {
  const t = useCopy();
  const [withClarification, include] = useState(false);
  const [topic, setTopic] = useState("LEFT JOIN"),
    [lang, language] = useState("ru");
  const [source, link] = useState<Source>(),
    [draft, preview] = useState<Draft>();
  const [busy, lock] = useState(false),
    [confirmed, confirm] = useState(false),
    [error, fail] = useState("");
  const reset = () => {
    link(undefined);
    preview(undefined);
    confirm(false);
    fail("");
  };
  async function run(generate: boolean) {
    lock(true);
    fail("");
    if (!generate) reset();
    const fields = generate ? { slot, reference: source?.reference, confirmed } : { topic, language: lang };
    const init = {
      method: "POST",
      body: JSON.stringify({ target: record.id, expected_version: record.version, ...fields }),
    };
    try {
      if (generate) preview(await api<Draft>("/studies/agents/draft", init));
      else link(await api<Source>("/studies/agents/source", init));
    } catch (e) {
      fail(e instanceof ApiError && e.code ? e.code : "ERROR");
    } finally {
      lock(false);
    }
  }
  const available = ["K01", "E01", "A01", "A02", "T01", "T02"].includes(slot);
  return (
    <details className="study-assistant">
      <summary>
        {t("Источник и черновик задания", "Дереккөз және тапсырма жобасы", "Source and item draft")} · A01 /
        A02
      </summary>
      <p>
        {t(
          "Поиск в сохранённом материале этого раздела. Для примера выберите фрагмент о LEFT JOIN.",
          "Осы бөлімнен LEFT JOIN туралы үзіндіні табыңыз.",
          "Search the saved lesson for a passage about LEFT JOIN.",
        )}
      </p>
      <fieldset disabled={busy}>
        <div className="pilot-row">
          <label>
            {t("Тема", "Тақырып", "Topic")}
            <input
              value={topic}
              maxLength={80}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  if (topic.trim().length > 1) void run(false);
                }
              }}
              onChange={(e) => {
                reset();
                setTopic(e.target.value);
              }}
            />
          </label>
          <label>
            {t("Язык материала", "Материал тілі", "Lesson language")}
            <select
              value={lang}
              onChange={(e) => {
                reset();
                language(e.target.value);
              }}
            >
              <option value="ru">Русский</option>
              <option value="kk">Қазақша</option>
            </select>
          </label>
          <button type="button" disabled={topic.trim().length < 2} onClick={() => void run(false)}>
            {t("Найти фрагмент", "Үзінді табу", "Find passage")}
          </button>
        </div>
        {source &&
          (source.status === "FOUND" ? (
            <>
              <h3>
                {record.bank.source} · {source.section} · {t("стр.", "бет", "p.")} {source.page}
              </h3>
              <blockquote>{source.excerpt}</blockquote>
              <p>
                {record.bank.code} · {source.outcome}
              </p>
              <small>SHA-256 {source.source_id}</small>
              {available ? (
                <>
                  <label>
                    <input
                      type="checkbox"
                      checked={confirmed}
                      onChange={(e) => {
                        confirm(e.target.checked);
                        preview(undefined);
                      }}
                    />{" "}
                    {t(
                      "Подтверждаю источник и привязку к заданию",
                      "Дереккөзді және байланысын растаймын",
                      "I confirm the source and its link to this item",
                    )}{" "}
                    {slot}
                  </label>
                  <button type="button" disabled={!confirmed} onClick={() => void run(true)}>
                    {t("Предложить вариант", "Нұсқа ұсыну", "Suggest variant")}
                  </button>
                </>
              ) : (
                <p>
                  {t(
                    "Выберите K01, E01, A01, A02, T01 или T02.",
                    "K01, E01, A01, A02, T01 не T02 таңдаңыз.",
                    "Select K01, E01, A01, A02, T01 or T02.",
                  )}
                </p>
              )}
            </>
          ) : (
            <p role="status">
              {t("В материале нет такого фрагмента.", "Үзінді табылмады.", "No passage found.")}
            </p>
          ))}
        {busy && (
          <p role="status">{t("Готовим предложение…", "Ұсыныс дайындалуда…", "Preparing suggestion…")}</p>
        )}
        {error && (
          <p role="alert">
            {t(
              "Проверьте источник и сохранённую версию.",
              "Дереккөзді және нұсқаны тексеріңіз.",
              "Check the saved source and revision.",
            )}{" "}
            · {error}
          </p>
        )}
        {draft && (
          <>
            <h3>
              {slot} ·{" "}
              {draft.fallback
                ? t("Резервный шаблон", "Резервтік үлгі", "Fallback template")
                : "Qwen · SQL.JOIN.01"}
            </h3>
            <div className="pilot-grid">
              {(["ru", "kk"] as const).map((l) => (
                <div key={l}>
                  <b>{l.toUpperCase()}</b>
                  <p>{draft[l]}</p>
                  <p>{draft.explanation[l]}</p>
                  {draft.clarification && <small>{draft.clarification[l]}</small>}
                </div>
              ))}
            </div>
            <p>
              {t("Ключ", "Кілт", "Key")} · <b>{draft.key}</b>
            </p>
            {!!draft.alternatives.length && (
              <p>
                {t("Неверные варианты", "Қате нұсқалар", "Distractors")} · {draft.alternatives.join(" / ")}
              </p>
            )}
            <small>{draft.errors.join(" · ")}</small>
            <p>
              {t(
                "Проверьте формулировки и ключ, затем сохраните черновик.",
                "Мәтін мен кілтті тексеріп, жобаны сақтаңыз.",
                "Check the wording and key, then save the draft.",
              )}
            </p>
            {draft.clarification && (
              <label>
                <input
                  type="checkbox"
                  checked={withClarification}
                  onChange={(e) => include(e.target.checked)}
                />{" "}
                {t(
                  "Также заменить общее уточнение",
                  "Ортақ нақтылауды да ауыстыру",
                  "Also replace the shared clarification",
                )}{" "}
                {slot[0]}01-C
              </label>
            )}
            <button type="button" className="primary" onClick={() => apply(draft, withClarification)}>
              {t("Перенести в черновик", "Жобаға қосу", "Apply to draft")}
            </button>
          </>
        )}
      </fieldset>
    </details>
  );
}

export function Findings({ record: r }: { record: Protocol }) {
  const t = useCopy();
  const check = r.check;
  if (!check) return null;
  const messages: Record<string, string> = {
    AMBIGUOUS: t(
      "Уточните условие и оставьте один верный вариант.",
      "Бір дұрыс жауап қалдырыңыз.",
      "Clarify and keep a single correct choice.",
    ),
    KEY_LEAK: t("Уберите подсказку с ответом.", "Жауапты алып тастаңыз.", "Remove the leaked answer."),
    DUPLICATE: t(
      "Сверьте повторяющиеся задания.",
      "Қайталанған тапсырмаларды тексеріңіз.",
      "Compare duplicate items.",
    ),
    LEVEL_MISMATCH: t(
      "Сопоставьте сложность вариантов.",
      "Күрделілікті салыстырыңыз.",
      "Compare difficulty levels.",
    ),
    KEY_CONFLICT: t(
      "Проверьте ключ для LEFT JOIN.",
      "LEFT JOIN кілтін тексеріңіз.",
      "Check the LEFT JOIN key.",
    ),
    NUMBER_CHANGED: t("Сверьте числа в обеих версиях.", "Сандарды тексеріңіз.", "Compare the numbers."),
    SQL_CHANGED: t(
      "Согласуйте термины SQL и операторы.",
      "SQL терминдерін тексеріңіз.",
      "Match SQL terms and operators.",
    ),
    NEGATION_CHANGED: t(
      "Сверьте отрицание в переводе.",
      "Болымсыздықты тексеріңіз.",
      "Verify negation in translation.",
    ),
    CONTROL_WORK_REUSED: t(
      "Контрольная работа не должна повторяться в материале и упражнениях.",
      "Бақылау жұмысы материал мен жаттығуларда қайталанбауы керек.",
      "The control work must not appear in the lesson or the exercises.",
    ),
    UNTRUSTED: t(
      "Удалите посторонние инструкции.",
      "Бөтен нұсқауларды алып тастаңыз.",
      "Remove unrelated instructions.",
    ),
  };
  return (
    <div className="study-assistant">
      <strong>
        {t("Проверка заданий и перевода", "Тапсырма мен аударманы тексеру", "Items and translation")} · A03 /
        A04
      </strong>
      <p>
        {t("Словарь", "Сөздік", "Dictionary")} · {r.dictionary_version}
      </p>
      {r.agent_issues?.length ? (
        <div role="alert">
          {t("Исправьте и сохраните заново", "Түзетіп қайта сақтаңыз", "Fix and save again")}
          {r.agent_issues.map((x, i) => (
            <p key={i}>
              <b>{x.item}</b> · {messages[x.code] || x.code}
              <br />
              {x.fragment}
            </p>
          ))}
        </div>
      ) : (
        <p>{t("Формальные проверки пройдены.", "Ереже бойынша қате жоқ.", "Rule checks passed.")}</p>
      )}
      {check.status === "OK" ? (
        <details>
          <summary>
            {t("Замечания Qwen для рецензента", "Сарапшыға Qwen ескертулері", "Qwen flags for the reviewer")}{" "}
            · {check.issues.length}
          </summary>
          {!!check.unconfirmed && (
            <small>
              {t(
                "Метки без подтверждения в тексте, ключе или уровне исключены",
                "Мәтінде, кілтте немесе деңгейде расталмаған белгілер алынып тасталды",
                "Tags unsupported by the text, key or level were excluded",
              )}{" "}
              · {check.unconfirmed}
            </small>
          )}
          {check.issues.map((x, i) => (
            <p key={i}>
              <b>{x.item}</b> ·{" "}
              {x.code === "AMBIGUOUS"
                ? t(
                    "Можно ли понять условие несколькими способами?",
                    "Шартты бірнеше жолмен түсінуге бола ма?",
                    "Can the prompt be interpreted in different ways?",
                  )
                : messages[x.code] || x.code}
              <br />
              {x.fragment}
            </p>
          ))}
        </details>
      ) : check.status === "FALLBACK" ? (
        <p>
          {t(
            "Модель недоступна. Проверьте содержание вручную.",
            "Модель қолжетімсіз. Қолмен тексеріңіз.",
            "Model unavailable. Review content manually.",
          )}{" "}
          · {check.failure}
        </p>
      ) : check.status === "RESAVE" ? (
        <p>
          {t(
            "Сохраните черновик для запуска проверки.",
            "Тексеру үшін жобаны сақтаңыз.",
            "Save to run checks.",
          )}
        </p>
      ) : (
        <p role="status">{t("Qwen проверяет задания…", "Qwen тексеруде…", "Qwen is reviewing…")}</p>
      )}
    </div>
  );
}

export function Comparison({ home }: { home: Home }) {
  const t = useCopy();
  if (!home.shadow?.length) return null;
  const reasons: Record<string, string> = {
    FULL: t("Полный ответ", "Толық жауап", "Full response"),
    PARTIAL: t("Частичный ответ", "Ішінара жауап", "Partial response"),
    MISCONCEPTION: t("Возможное заблуждение", "Ықтимал қате түсінік", "Possible misconception"),
    UNCERTAIN: t("Недостаточно данных", "Дерек жеткіліксіз", "Insufficient evidence"),
    ABSTAIN: t("Модель воздержалась от оценки", "Модель баға ұсынбады", "Model abstained"),
  };
  const groups = new Map<string, number[]>();
  for (const row of home.shadow)
    for (const c of row.criteria) {
      const key = row.language.toUpperCase() + " · " + c.stage;
      if (!groups.has(key)) groups.set(key, []);
      if (c.delta !== null) groups.get(key)!.push(c.delta);
    }
  return (
    <section>
      <h2>
        {t("Сравнение после оценки", "Бағалаудан кейінгі салыстыру", "Post-rating comparison")} · A07 – A09
      </h2>
      <p>
        {t(
          "Сравнение с первой оценкой преподавателя. Предложения модели не меняют баллы и маршрут.",
          "Бастапқы баға салыстырылады. Модель балл мен бағытты өзгертпейді.",
          "Compared with the first teacher mark. Model results do not change scores or routing.",
        )}
      </p>
      <small>{t("Расхождения / сравнения", "Айырмашылық / салыстыру", "Differences / comparisons")}</small>
      <div className="pilot-row">
        {Array.from(groups, ([key, d]) => (
          <span key={key} className="phase">
            {key} · {d.length ? d.filter((x) => x !== 0).length + " / " + d.length : "—"}
          </span>
        ))}
      </div>
      {home.shadow.map((r) => (
        <details key={r.target}>
          <summary>
            v{r.revision} · {r.language.toUpperCase()} · {r.target.slice(0, 8)} · {r.failure ?? r.status}
          </summary>
          <p>
            {t(
              "Задание · правило / модель → переход",
              "Тапсырма · ереже / модель → өту",
              "Item · rule / model → next",
            )}
          </p>
          {r.path.map((s) => (
            <div key={s.item}>
              <b>{s.item}</b> · {reasons[s.label] ?? s.label} /{" "}
              {s.model ? (reasons[s.model] ?? s.model) : s.status} → {s.next_item_id ?? "✓"} · {s.reason_code}
            </div>
          ))}
          <div className="pilot-grid">
            {r.criteria.map((c) => (
              <div className="criterion" key={c.stage}>
                <b>{c.stage}</b> · {t("Преподаватель", "Оқытушы", "Teacher")} {c.teacher ?? "—"} / Qwen{" "}
                {c.points ?? "—"}
                <p>{r.status === "OK" ? (reasons[c.reason] ?? c.reason) : (r.failure ?? r.status)}</p>
                {c.quote && <blockquote>{c.quote}</blockquote>}
              </div>
            ))}
          </div>
        </details>
      ))}
    </section>
  );
}

type Line = {
  table_id: string;
  full?: number;
  errors?: number;
  missing?: number;
  state: string;
  delta_pp?: number;
  ci95?: number[];
};
export function Interpretation({ data }: { data: Record<string, unknown> }) {
  const t = useCopy();
  const lines = data.explanation as Line[] | undefined;
  if (!lines?.length) return null;
  return (
    <div className="study-assistant">
      <strong>{t("Пояснение к таблицам", "Кестелерге түсініктеме", "Table notes")} · A12</strong>
      {lines.map((x) => (
        <p key={x.table_id}>
          <code>{x.table_id}</code> ·{" "}
          {x.state === "NO_DATA" ? (
            t("Нет данных", "Дерек жоқ", "No data")
          ) : x.delta_pp != null ? (
            <>
              {t("Разница частот ошибок", "Қателер жиілігінің айырмасы", "Error rate difference")}{" "}
              {x.delta_pp.toFixed(2)} {t("п. п.", "п. т.", "pp")} · 95% [
              {x.ci95?.map((v) => v.toFixed(2)).join(", ")}]
            </>
          ) : (
            <>
              {t("Расхождения", "Айырмашылық", "Differences")} {x.errors} / {x.full}
            </>
          )}
          {x.missing != null && (
            <>
              {" "}
              · {t("Пропуски", "Бос деректер", "Missing")} {x.missing}
            </>
          )}
        </p>
      ))}
      <small>
        {t(
          "Учитываются полные пары. Разница сама по себе не доказывает эффект.",
          "Толық жұптар есептеледі. Айырма әсерді дәлелдемейді.",
          "Only complete pairs are counted. A difference alone does not prove an effect.",
        )}
      </small>
    </div>
  );
}

export function Monitoring({ home }: { home: Home }) {
  const t = useCopy();
  return (
    <>
      {!!home.camera_help?.length && (
        <section>
          <h2>{t("Запросы помощи с камерой", "Камера бойынша өтініштер", "Camera assistance")} · A05</h2>
          {home.camera_help.map((entry) => (
            <p key={entry.session_id}>
              {new Date(entry.at).toLocaleString()} · {entry.reason} · {entry.session_id}
            </p>
          ))}
        </section>
      )}
      {!!home.agent_counts?.length && (
        <section>
          <details>
            <summary>
              {t("Журнал запусков по агентам", "Агенттердің жұмыс журналы", "Assistant runs by status")}
            </summary>
            <div className="pilot-grid">
              {home.agent_counts.map((r) => (
                <p key={r.agent + r.status}>
                  <b>{r.agent}</b> · {r.status} · {r.count}
                </p>
              ))}
            </div>
          </details>
        </section>
      )}
    </>
  );
}
