import { useState } from "react";
import { AuthorAssistant } from "./Assistants";
import { useCopy } from "./copy";
import { StudyDesign, emptyDesign } from "./StudyDesign";
import { VoiceLines } from "./VoiceLines";
import { linesOf } from "./voiceLinesModel";
import { useManifest } from "./useManifest";
import {
  FOCI,
  MIN_KNOWLEDGE,
  addKnowledgeItem,
  duplicateTexts,
  isKnowledge,
  knowledgeCodes,
  knowledgeSummary,
  missingFields,
  normalizeBank,
  reference,
  removeKnowledgeItem,
} from "./knowledgeSet";
import type { Bank, ConsentText, Protocol, Send, Pair } from "./types";

export function Method({
  record,
  previous,
  allowMain,
  initial,
  editable,
  algorithm,
  consentTemplate,
  send,
}: {
  record?: Protocol;
  previous?: Protocol;
  allowMain?: boolean;
  initial: Bank;
  editable: boolean;
  /** Текущая версия настроек протокола на сервере. */
  algorithm?: string;
  /** Черновик согласия для нового протокола. */
  consentTemplate?: ConsentText;
  send: Send;
}) {
  const t = useCopy();
  const [bank, set] = useState(initial);
  const [slot, choose] = useState("E01");
  const source = record ?? previous;
  const [threshold, k] = useState(source?.threshold ?? 70);
  const [minutes, time] = useState(source?.minutes ?? 15);
  const [mode, setMode] = useState(source?.mode ?? "PILOT");
  const [voice, setVoice] = useState(source?.voice_trial ?? false);
  const [voiceSeconds, setVoiceSeconds] = useState(source?.voice_seconds ?? 30);
  const [days, setDays] = useState(source?.practice_window_days ?? 7);
  const [design, plan] = useState(() => emptyDesign(source, consentTemplate));
  const spoken = mode === "PILOT" && voice;
  const manifest = useManifest(spoken && editable);
  const item = bank.items[slot] ?? bank.items.E01;
  const update = (fn: (next: Bank) => void) => {
    const next = structuredClone(bank);
    fn(next);
    set(next);
  };
  const duplicate = duplicateTexts(bank);
  const missing = missingFields(bank);
  const summary = knowledgeSummary(bank);
  const outdated = !!record && !!algorithm && record.algorithm !== algorithm;
  const spread = (values: Record<string, number>) =>
    Object.entries(values)
      .map(([name, n]) => name + " — " + n)
      .join(", ");
  const pair = (label: string, access: (b: Bank) => Pair) => (
    <div className="pilot-grid">
      {(["ru", "kk"] as const).map((l) => (
        <label key={l}>
          {label} · {l.toUpperCase()}
          <textarea
            required
            rows={3}
            maxLength={2000}
            value={access(bank)[l]}
            onChange={(e) => update((d) => (access(d)[l] = e.target.value))}
          />
        </label>
      ))}
    </div>
  );
  const dirty =
    JSON.stringify(initial) !== JSON.stringify(bank) ||
    (record &&
      (threshold !== record.threshold ||
        minutes !== record.minutes ||
        days !== record.practice_window_days || voice !== Boolean(record.voice_trial) ||
        voiceSeconds !== (record.voice_seconds ?? 30) ||
        JSON.stringify(design) !== JSON.stringify(emptyDesign(source, consentTemplate)) ||
        mode !== record.mode));
  return (
    <form
      onSubmit={async (e) => {
        e.preventDefault();
        const lines = spoken ? await linesOf(normalizeBank(bank), manifest) : [];
        void send("save", record, {
          bank: normalizeBank(bank),
          minutes,
          threshold,
          mode,
          voice_trial: spoken,
          // Рецензенты утверждают суммы записей вместе с текстами.
          ...(spoken && {
            voice_lines: Object.fromEntries(lines.flatMap((l) => (l.recorded ? [[l.key, l.recorded]] : []))),
          }),
          voice_seconds: voiceSeconds,
          practice_window_days: days,
          ...(design.consent && { consent_text: design.consent }),
          // Входной экзамен и размер выборки утверждают только для основного этапа.
          ...(mode === "MAIN" && design.baseline.exam_id && { baseline: design.baseline }),
          ...(mode === "MAIN" && design.sample && { sample: design.sample }),
        });
      }}
    >
      <fieldset disabled={!editable}>
        <h3>
          {t("Методика", "Әдістеме", "Methodology")} · {bank.code}
        </h3>
        {mode === "PILOT" && <label><input type="checkbox" checked={voice}
          onChange={e => setVoice(e.target.checked)} />
          {t("Голосовой пилот с добровольцами", "Еріктілермен дауыстық пилот", "Volunteer voice trial")}
        </label>}
        {mode === "PILOT" && voice && (
          <label>
            {t("Предел записи ответа, с (5–30)", "Жауап жазбасының шегі, с (5–30)", "Answer recording limit, s (5–30)")}
            <input
              type="number"
              min={5}
              max={30}
              step={1}
              required
              value={voiceSeconds}
              onChange={(e) => setVoiceSeconds(Number(e.target.value))}
            />
          </label>
        )}
        <div className="pilot-grid">
          <label>
            {t("Этап исследования", "Зерттеу кезеңі", "Study phase")}
            <select value={mode} onChange={(e) => setMode(e.target.value === "MAIN" ? "MAIN" : "PILOT")}>
              <option value="PILOT">{t("Пилот", "Пилот", "Pilot")}</option>
              <option value="MAIN" disabled={!allowMain}>
                {t("Основная выборка", "Негізгі іріктеме", "Main sample")}
              </option>
            </select>
          </label>
          <label>
            {t("Дней на начало практики", "Практиканы бастауға берілген күн", "Days to start practice")}
            <input
              required
              type="number"
              min="1"
              max="30"
              value={days}
              onChange={(e) => setDays(+e.target.value)}
            />
          </label>
          {(["source", "section", "level"] as const).map((key, i) => (
            <label key={key}>
              {
                [
                  t("Источник", "Дереккөз", "Source"),
                  t("Раздел", "Бөлім", "Section"),
                  t("Уровень", "Деңгей", "Level"),
                ][i]
              }
              <input
                required
                aria-invalid={!bank[key].trim()}
                value={bank[key]}
                onChange={(e) => update((d) => (d[key] = e.target.value))}
              />
            </label>
          ))}
          <label>
            {t("Порог K, %", "K шегі, %", "K threshold, %")}
            <input
              required
              type="number"
              min="1"
              max="100"
              value={threshold}
              onChange={(e) => k(+e.target.value)}
            />
          </label>
          <label>
            {t("Минут на этап", "Кезеңге минут", "Minutes per stage")}
            <input
              required
              type="number"
              min="1"
              max="60"
              value={minutes}
              onChange={(e) => time(+e.target.value)}
            />
          </label>
        </div>
        <label>
          {t("Версия утверждённой лекции", "Бекітілген дәріс нұсқасы", "Approved lecture version")}
          <input
            required
            maxLength={64}
            value={bank.lecture_version ?? ""}
            onChange={(e) => update((d) => (d.lecture_version = e.target.value))}
          />
        </label>
        {FOCI.map((focus) => (
          <div className="pilot-grid" key={focus}>
            <label>
              {t("Раздел лекции по ошибке", "Қате бойынша дәріс бөлімі", "Lecture section for error")} ·{" "}
              {focus}
              <input
                required
                maxLength={200}
                value={bank.references?.[focus]?.section ?? ""}
                onChange={(e) => update((d) => (reference(d, focus).section = e.target.value))}
              />
            </label>
            <label>
              {t("Страница", "Бет", "Page")} · {focus}
              <input
                required
                pattern="[0-9]{1,4}([–\-][0-9]{1,4})?"
                maxLength={9}
                value={bank.references?.[focus]?.page ?? ""}
                onChange={(e) => update((d) => (reference(d, focus).page = e.target.value))}
              />
            </label>
          </div>
        ))}
        <p className="pilot-note">
          {t(
            "Адресная рекомендация (TARGET) показывает версию лекции, раздел, страницу и упражнение по самой слабой части ответа: E — объяснение, A — применение, T — перенос, R — закрепление.",
            "Мекенжайлы ұсыныс (TARGET) дәріс нұсқасын, бөлімін, бетін және жауаптың ең әлсіз бөлігі бойынша жаттығуды көрсетеді: E — түсіндіру, A — қолдану, T — тасымалдау, R — бекіту.",
            "A targeted recommendation shows the lecture version, section, page and the exercise for the weakest part: E explanation, A application, T transfer, R consolidation.",
          )}
        </p>
        <StudyDesign value={design} change={plan} main={mode === "MAIN"} record={record} />
        {pair(t("Результат обучения", "Оқу нәтижесі", "Learning outcome"), (d) => d.outcome)}
        {pair(t("Материал", "Материал", "Lesson"), (d) => d.lesson)}
        {["E", "A", "T"].map((s) => (
          <div key={s}>{pair(s, (d) => d.rubric[s])}</div>
        ))}
      </fieldset>
      <VoiceLines bank={bank} enabled={spoken} manifest={manifest} approved={editable ? undefined : record?.voice_lines} />
      <h3>{t("Банк заданий", "Тапсырмалар банкі", "Item bank")} · RU / KK</h3>
      <p className="pilot-note">
        {t("Комплект K", "K жинағы", "Knowledge set")}: {summary.total} ·{" "}
        {t("пригодных", "жарамды", "valid")} {summary.valid}
        {summary.valid > 0 && (
          <>
            {" "}
            · {t("семейства", "топтамалар", "families")}: {spread(summary.families)} ·{" "}
            {t("сложность", "қиындық", "difficulty")}: {spread(summary.difficulty)}
          </>
        )}
        <br />
        {t(
          "K = 100 × верные / пригодные. Число и сопоставимость заданий утверждают два рецензента до набора.",
          "K = 100 × дұрыс / жарамды. Тапсырмалардың саны мен салыстырымдылығын жинауға дейін екі сарапшы бекітеді.",
          "K = 100 × correct / valid. Two reviewers approve the number and comparability of the items before recruitment.",
        )}
      </p>
      {summary.valid < MIN_KNOWLEDGE && (
        <p role="alert">
          {t(
            "В комплекте K должно быть не меньше двух пригодных заданий.",
            "K жинағында кемінде екі жарамды тапсырма болуы керек.",
            "The knowledge set needs at least two valid items.",
          )}
        </p>
      )}
      <div className="pilot-row">
        {Object.keys(bank.items).map((id) => (
          <button key={id} type="button" aria-pressed={slot === id} onClick={() => choose(id)}>
            {id}
          </button>
        ))}
      </div>
      {record && editable && !dirty && (
        <AuthorAssistant
          key={slot}
          record={record}
          slot={slot}
          apply={(draft, withClarification) =>
            update((d) => {
              const row = d.items[slot];
              row.ru = draft.ru;
              row.kk = draft.kk;
              row.key = draft.key;
              if (isKnowledge(slot)) row.choices = [draft.key, ...draft.alternatives].sort();
              if (withClarification && draft.clarification)
                Object.assign(d.items[slot[0] + "01-C"], draft.clarification);
            })
          }
        />
      )}
      <fieldset disabled={!editable}>
        {pair(slot, (d) => d.items[slot])}
        {isKnowledge(slot) && (
          <>
            <label>
              {t(
                "Варианты ответа по одному на строке (2–6). Ровно один совпадает с эталоном.",
                "Жауап нұсқалары бөлек жолда (2–6). Тек біреуі үлгіге сәйкес келеді.",
                "Answer options, one per line (2–6). Exactly one matches the reference.",
              )}
              <textarea
                rows={3}
                value={item.choices?.join("\n") ?? ""}
                onChange={(e) =>
                  update((d) => {
                    if (e.target.value.trim()) d.items[slot].choices = e.target.value.split("\n");
                    else delete d.items[slot].choices;
                  })
                }
              />
            </label>
            <label>
              <input
                type="checkbox"
                checked={item.valid === true}
                onChange={(e) => update((d) => (d.items[slot].valid = e.target.checked))}
              />{" "}
              {t(
                "Задание пригодно и входит в K. Отозванное задание участнику не выдаётся.",
                "Тапсырма жарамды және K құрамына кіреді. Кері алынған тапсырма қатысушыға берілмейді.",
                "The item is valid and counts towards K. A withdrawn item is not delivered.",
              )}
            </label>
          </>
        )}
        <div className="pilot-grid">
          {(["key", "family", "avoid"] as const).map((key, i) => (
            <label key={key}>
              {
                [
                  t("Эталон", "Үлгі", "Reference"),
                  t("Семейство", "Топтама", "Family"),
                  t("Не подсказывать", "Ишараға тыйым", "Forbidden hints"),
                ][i]
              }
              <input
                required
                value={item[key]}
                onChange={(e) => update((d) => (d.items[slot][key] = e.target.value))}
              />
            </label>
          ))}
          <label>
            {t("Сложность", "Қиындық", "Difficulty")}
            <input
              required
              type="number"
              min="1"
              max="5"
              value={item.difficulty}
              onChange={(e) => update((d) => (d.items[slot].difficulty = +e.target.value))}
            />
          </label>
          <label>
            {t("Версия задания", "Тапсырма нұсқасы", "Item version")}
            <input
              required
              maxLength={64}
              value={item.version ?? ""}
              onChange={(e) => update((d) => (d.items[slot].version = e.target.value))}
            />
          </label>
        </div>
        {editable && (
          <div className="pilot-row">
            <button
              type="button"
              disabled={knowledgeCodes(bank).length >= 99}
              onClick={() => {
                const added = addKnowledgeItem(bank, item.version ?? "");
                if (!added) return;
                set(added.bank);
                choose(added.code);
              }}
            >
              {t("Добавить задание K", "K тапсырмасын қосу", "Add a knowledge item")}
            </button>
            {isKnowledge(slot) && knowledgeCodes(bank).length > 1 && (
              <button
                type="button"
                onClick={() => {
                  const next = removeKnowledgeItem(bank, slot);
                  set(next);
                  choose(knowledgeCodes(next)[0]);
                }}
              >
                {t("Удалить", "Жою", "Remove")} {slot}
              </button>
            )}
          </div>
        )}
      </fieldset>
      {record?.exercises && (
        <details>
          <summary>
            {t("Упражнения после экспертизы", "Сараптамадан кейінгі жаттығулар", "Post-review exercises")}
          </summary>
          {Object.entries(record.exercises).map(([id, v]) => (
            <div key={id} className="pilot-grid">
              <p>{v.ru}</p>
              <p>{v.kk}</p>
            </div>
          ))}
        </details>
      )}
      {missing.length > 0 && (
        <p role="alert">
          {t("Пробелы", "Бос өрістер", "Missing")}: {missing.join(", ")}
        </p>
      )}
      {duplicate.length > 0 && (
        <p role="alert">
          {t("Повторы", "Қайталанған", "Duplicates")}: {duplicate.join(", ")}
        </p>
      )}
      {editable && (
        <div className="pilot-row">
          <button
            disabled={!!(missing.length || duplicate.length) || summary.valid < MIN_KNOWLEDGE}
            className="primary"
          >
            {t("Сохранить черновик", "Жобаны сақтау", "Save draft")}
          </button>
          {outdated && (
            <p>
              {t(
                "Сохраните черновик с новыми настройками перед рецензией.",
                "Тексеру алдында жаңа параметрлерді сақтаңыз.",
                "Save the new settings before review.",
              )}
            </p>
          )}
          {record && (
            <button
              type="button"
              disabled={
                !!dirty ||
                outdated ||
                !!record.agent_issues?.length ||
                (!!record.check && !["OK", "FALLBACK"].includes(record.check.status))
              }
              onClick={() => void send("publish", record)}
            >
              {t("На рецензию", "Тексеруге жіберу", "Send for review")}
            </button>
          )}
        </div>
      )}
    </form>
  );
}
