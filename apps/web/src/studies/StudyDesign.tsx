import { useCopy } from "./copy";
import type { ConsentText, Protocol, SamplePlan } from "./types";

export interface Design {
  consent?: ConsentText;
  baseline: { exam_id: string; cutoff: number };
  sample: SamplePlan | null;
}

/** Дизайн сохранённого протокола; для нового — черновик согласия и пустые условия выборки. */
// eslint-disable-next-line react-refresh/only-export-components
export function emptyDesign(source?: Protocol, template?: ConsentText): Design {
  const sample = source?.sample;
  return {
    consent: source?.consent ?? template,
    baseline: source?.baseline ?? { exam_id: "", cutoff: 60 },
    sample: sample
      ? {
          error_b: sample.error_b,
          effect_pp: sample.effect_pp,
          alpha: sample.alpha,
          power: sample.power,
          dropout: sample.dropout,
        }
      : null,
  };
}

/**
 * Что утверждают до набора: текст согласия, а для основной выборки ещё входной экзамен и размер.
 * Размер считает сервер из допущений; после открытия протокола изменить его нельзя.
 */
export function StudyDesign({
  value,
  change,
  main,
  record,
}: {
  value: Design;
  change: (next: Design) => void;
  main: boolean;
  record?: Protocol;
}) {
  const t = useCopy();
  const { consent, baseline } = value;
  const sample = value.sample ?? { error_b: 0, effect_pp: 0, alpha: 0.05, power: 0.8, dropout: 0.2 };
  const drafts = (record?.unsettled ?? []).filter((code) => code.startsWith("draft: ")).map((code) => code.slice(7));
  const items = drafts.filter((name) => name.startsWith("item ")).map((name) => name.slice(5));
  const missing = [
    record?.unsettled?.includes("baseline") && t("не задан входной экзамен", "кіру емтиханы берілмеген", "no entry exam"),
    record?.unsettled?.includes("sample") && t("не задан размер выборки", "іріктеме көлемі берілмеген", "no sample size"),
    drafts.includes("consent") && t("текст согласия — черновик", "келісім мәтіні — жоба", "the consent text is a draft"),
    drafts.includes("lecture") && t("лекция — черновик", "дәріс — жоба", "the lecture is a draft"),
    items.length > 0 && `${t("черновики заданий", "тапсырма жобалары", "draft items")}: ${items.join(", ")}`,
  ].filter(Boolean);
  const numbers: [keyof SamplePlan, string, number, number, number][] = [
    ["error_b", t("Ошибочных прогнозов в группе B (0–1)", "B тобындағы қате болжамдар (0–1)", "Wrong forecasts in group B (0–1)"), 0.01, 0.99, 0.01],
    ["effect_pp", t("Минимальное значимое снижение, п. п.", "Маңызды ең аз төмендеу, п. т.", "Smallest decrease that matters, pp"), 1, 99, 1],
    ["alpha", t("Уровень значимости", "Маңыздылық деңгейі", "Significance level"), 0.01, 0.2, 0.01],
    ["power", t("Мощность", "Қуаттылық", "Power"), 0.5, 0.99, 0.01],
    ["dropout", t("Доля выбывших", "Шығып қалғандар үлесі", "Dropout"), 0, 0.8, 0.01],
  ];
  return (
    <details open={(record?.unsettled?.length ?? 0) > 0}>
      <summary>{t("Дизайн исследования", "Зерттеу дизайны", "Study design")}</summary>
      {missing.length > 0 && (
        <p role="alert">
          {t("Не готово к основной выборке", "Негізгі іріктемеге дайын емес", "Not ready for the main sample")}:{" "}
          {missing.join("; ")}.
        </p>
      )}
      {consent && (
        <>
          <label>
            {t("Версия текста согласия", "Келісім мәтінінің нұсқасы", "Consent text version")}
            <input
              required
              maxLength={64}
              value={consent.version}
              onChange={(e) => change({ ...value, consent: { ...consent, version: e.target.value } })}
            />
          </label>
          <div className="pilot-grid">
            {(["ru", "kk"] as const).map((language) => (
              <label key={language}>
                {t("Согласие участника", "Қатысушының келісімі", "Participant's consent")} · {language.toUpperCase()}
                <textarea
                  required
                  rows={9}
                  minLength={40}
                  maxLength={6000}
                  lang={language}
                  value={consent[language]}
                  onChange={(e) => change({ ...value, consent: { ...consent, [language]: e.target.value } })}
                />
              </label>
            ))}
          </div>
          <p className="pilot-note">
            {t(
              "Участник видит этот текст перед вступлением. Рецензенты утверждают его вместе с протоколом.",
              "Қатысушы бұл мәтінді қосылар алдында көреді. Сарапшылар оны хаттамамен бірге бекітеді.",
              "The participant sees this text before joining. The reviewers approve it with the protocol.",
            )}
          </p>
        </>
      )}
      {main ? (
        <>
          <div className="pilot-grid">
            <label>
              {t("Идентификатор входного экзамена", "Кіру емтиханының идентификаторы", "Entry exam ID")}
              <input
                maxLength={36}
                value={baseline.exam_id}
                onChange={(e) => change({ ...value, baseline: { ...baseline, exam_id: e.target.value.trim() } })}
              />
            </label>
            <label>
              {t("Уровень L2 — от, % баллов", "L2 деңгейі — балдың %-ынан", "Level L2 from, % of points")}
              <input
                type="number"
                min={1}
                max={100}
                value={baseline.cutoff}
                onChange={(e) => change({ ...value, baseline: { ...baseline, cutoff: Number(e.target.value) } })}
              />
            </label>
            {numbers.map(([key, label, min, max, step]) => (
              <label key={key}>
                {label}
                <input
                  type="number"
                  min={min}
                  max={max}
                  step={step}
                  value={sample[key] || (key === "dropout" ? 0 : "")}
                  onChange={(e) => change({ ...value, sample: { ...sample, [key]: Number(e.target.value) } })}
                />
              </label>
            ))}
          </div>
          <p className="pilot-note">
            {record?.sample
              ? t(
                  `Нужно пригласить ${record.sample.total} человек: по ${record.sample.per_group} в группе, из них ${record.sample.complete_per_group} с полными данными. После этого набор закроется.`,
                  `${record.sample.total} адам шақыру керек: әр топта ${record.sample.per_group}, оның ${record.sample.complete_per_group} толық деректермен. Содан кейін қабылдау жабылады.`,
                  `Invite ${record.sample.total} people: ${record.sample.per_group} in a group, ${record.sample.complete_per_group} of them with complete data. Recruitment then closes.`,
                )
              : t(
                  "Размер выборки посчитает сервер после сохранения.",
                  "Іріктеме көлемін сервер сақтағаннан кейін есептейді.",
                  "The server computes the sample size after saving.",
                )}
          </p>
        </>
      ) : (
        <p className="pilot-note">
          {t(
            "В пилоте уровень участник называет сам, размер выборки не задан: выводов о пользе методики пилот не даёт.",
            "Пилотта деңгейді қатысушы өзі айтады, іріктеме көлемі берілмейді: пилот әдістеменің пайдасы туралы қорытынды бермейді.",
            "In the pilot the participant names the level and no sample size is set: it gives no conclusion about the method.",
          )}
        </p>
      )}
    </details>
  );
}
