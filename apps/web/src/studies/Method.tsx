import { useState } from "react";
import { AuthorAssistant } from "./Assistants";
import { useCopy } from "./copy";
import type { Bank, Protocol, Send, Pair } from "./types";

export function Method({
  record,
  previous,
  allowMain,
  initial,
  editable,
  send,
}: {
  record?: Protocol;
  previous?: Protocol;
  allowMain?: boolean;
  initial: Bank;
  editable: boolean;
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
  const item = bank.items[slot];
  const update = (fn: (next: Bank) => void) => {
    const next = structuredClone(bank);
    fn(next);
    set(next);
  };
  const seen = new Map<string, string>(),
    duplicate: string[] = [];
  const missing: string[] = [];
  for (const [id, it] of Object.entries(bank.items))
    for (const key of ["ru", "kk", "family"] as const) {
      const v = it[key]
        .normalize("NFKC")
        .toLowerCase()
        .replace(/[^\p{L}\p{N}]/gu, "");
      if (!v) missing.push(id + "." + key);
      const token = key + ":" + v;
      if (seen.has(token)) duplicate.push(seen.get(token) + " / " + id + " · " + key);
      seen.set(token, id);
    }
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
        mode !== record.mode));
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void send("save", record, { bank, minutes, threshold, mode, voice_trial: mode === "PILOT" && voice, voice_seconds: voiceSeconds, practice_window_days: days });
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
        {pair(t("Результат обучения", "Оқу нәтижесі", "Learning outcome"), (d) => d.outcome)}
        {pair(t("Материал", "Материал", "Lesson"), (d) => d.lesson)}
        {["E", "A", "T"].map((s) => (
          <div key={s}>{pair(s, (d) => d.rubric[s])}</div>
        ))}
      </fieldset>
      <h3>{t("Банк заданий", "Тапсырмалар банкі", "Item bank")} · RU / KK</h3>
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
              if (slot === "K01") row.choices = [draft.key, ...draft.alternatives].sort();
              if (withClarification && draft.clarification)
                Object.assign(d.items[slot[0] + "01-C"], draft.clarification);
            })
          }
        />
      )}
      <fieldset disabled={!editable}>
        {pair(slot, (d) => d.items[slot])}
        {slot === "K01" && (
          <label>
            {t(
              "Варианты JOIN по одному на строке. Оставьте пустым для свободного ответа.",
              "JOIN нұсқалары бөлек жолда. Еркін жауап үшін бос қалдырыңыз.",
              "JOIN choices, one per line. Leave blank for free text.",
            )}
            <textarea
              rows={3}
              value={item.choices?.join("\n") ?? ""}
              onChange={(e) =>
                update((d) => {
                  if (e.target.value.trim()) d.items.K01.choices = e.target.value.split("\n");
                  else delete d.items.K01.choices;
                })
              }
            />
          </label>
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
        </div>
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
          <button disabled={!!(missing.length || duplicate.length)} className="primary">
            {t("Сохранить черновик", "Жобаны сақтау", "Save draft")}
          </button>
          {record && record.algorithm !== "sql-v2" && (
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
                record.algorithm !== "sql-v2" ||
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
