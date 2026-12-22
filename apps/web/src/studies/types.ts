import type { PromptAudioLine } from "../speech/questionVoice";

export type Pair = { ru: string; kk: string };
export type Item = Pair & {
  choices?: string[];
  key: string;
  family: string;
  difficulty: number;
  avoid: string;
  /** Версия текста задания, которую утверждают рецензенты. */
  version?: string;
  /** Языковые версии, утверждённые вместе: обе, иначе K несопоставим между языками. */
  languages?: ("ru" | "kk")[];
  /** Назначение задания, следует из его кода. */
  purpose?: "KNOWLEDGE" | "DIALOGUE" | "CLARIFICATION" | "PRACTICE" | "FOLLOWUP";
  /** Статус пригодности: в K входят только пригодные задания. */
  valid?: boolean;
};
export type Bank = {
  code: string;
  level: string;
  source: string;
  section: string;
  /** Версия утверждённой лекции, на которую ссылается рекомендация. */
  lecture_version?: string;
  /** Раздел и страница лекции по виду ошибки: E, A, T и R (закрепление). */
  references?: Record<string, { section: string; page: string }>;
  outcome: Pair;
  lesson: Pair;
  rubric: Record<string, Pair>;
  items: Record<string, Item>;
};
/** Текст согласия, который утверждают вместе с протоколом. */
export type ConsentText = Pair & { version: string };
export type SamplePlan = { error_b: number; effect_pp: number; alpha: number; power: number; dropout: number };
export type Ref = { id: string; version: number; state: string };
type Issue = { agent: string; code: string; item: string; fragment: string };
export type Protocol = Ref & {
  voice_trial?: boolean;
  voice_seconds?: number;
  /** Записи вопросов, которые утверждают рецензенты: ключ реплики → файл и сумма. */
  voice_lines?: Record<string, PromptAudioLine>;
  /** Реплики без записи, например «E01.kk»; пока список не пуст, голосовой пилот не открыть. */
  voice_missing?: string[];
  session_required?: boolean;
  /** Пилот приостановлен: запись новых участников закрыта, начатые попытки продолжаются. */
  paused?: boolean;
  agent_issues?: Issue[];
  dictionary_version?: string;
  check?: { unconfirmed?: number; status: string; failure?: string; model?: string; issues: Issue[] };
  consent?: ConsentText | null;
  /** Основная выборка: входной экзамен и балл, с которого уровень L2. */
  baseline?: { exam_id: string; cutoff: number } | null;
  sample?: (SamplePlan & { complete_per_group: number; per_group: number; total: number }) | null;
  /** Что не готово к утверждению основной выборки: «baseline», «sample», «draft: …». */
  unsettled?: string[];
  /** Студенту: уровень выбирает он сам (пилот), набор закрыт. */
  level_required?: boolean;
  full?: boolean;
  /** Утверждённый граф переходов диалога. */
  graph?: { version: string; digest: string };
  /** Теневая модель, которую утверждают вместе с протоколом; `null` — ответы видят только люди. */
  shadow?: { model: string; prompt: string } | null;
  revision: number;
  mode: "PILOT" | "MAIN";
  algorithm: string;
  /** Утверждаемый комплект K: число пригодных заданий, семейства и сложность. */
  knowledge?: {
    total: number;
    valid: number;
    families: Record<string, number>;
    difficulty: Record<string, number>;
  };
  practice_window_days?: number;
  exercises?: Record<string, Pair>;
  own: boolean;
  reviewed: boolean;
  reviews: number;
  digest: string;
  bank: Bank;
  threshold: number;
  minutes: number;
};
export type Task = Ref & {
  /** Версия и сумма графа переходов, по которому сервер ведёт диалог. */
  graph_version?: string;
  graph_digest?: string;
  /** Открытое положение в диалоге: этап и вид шага. Задание и группа не раскрываются. */
  step?: { stage: "E" | "A" | "T"; kind: "MAIN" | "CLARIFICATION" };
  progress?: { mandatory: string[]; clarifications: Record<string, number> };
  voice_trial?: boolean;
  /** Предел записи устного ответа, секунды (настройка попытки, 5–30). */
  voice_seconds?: number;
  /** Утверждённая запись текущего вопроса. */
  voice_line?: PromptAudioLine | null;
  turn_id?: string;
  prompt?: string;
  /** Варианты закрытого вопроса теста знаний. */
  choices?: string[];
  /** Положение в тесте знаний: номер вопроса и их число. */
  test?: { position: number; total: number };
  language?: "ru" | "kk";
  deadline_at?: string;
  receipts?: string[];
  answers?: { stage: string; prompt: string; text: string }[];
  solution?: string;
  rubric?: Bank["rubric"];
  lesson?: string;
  deviation?: boolean;
  example?: string;
  exercises?: string[];
  section?: string;
  source?: string;
  /** Версия лекции; страница приходит только в адресной рекомендации. */
  lecture_version?: string;
  page?: string;
  due?: string;
  /** До какого момента открыта повторная работа. */
  window_until?: string;
  practice_until?: string;
  opened?: boolean;
};
export interface Home {
  agent_counts?: { agent: string; status: string; count: number }[];
  camera_help?: { session_id: string; reason: string; at: string }[];
  shadow?: {
    target: string;
    revision: number;
    language: string;
    status: string;
    failure?: string;
    criteria: {
      stage: string;
      teacher: number | null;
      points: number | null;
      quote: string | null;
      reason: string;
      delta: number | null;
    }[];
    path: {
      item: string;
      label: string;
      next_item_id: string | null;
      reason_code: string;
      model: string | null;
      status: string;
    }[];
  }[];
  role: string;
  server_time: string;
  template?: Bank;
  consent_template?: ConsentText;
  /** Версия настроек протокола; более старый черновик сохраняют заново. */
  algorithm?: string;
  protocols: Protocol[];
  tasks: Task[];
  notifications?: { pending: number };
  originals?: { target: string; work: number; revision: number }[];
  diagnostics?: {
    target: string;
    reason: "CAMERA_DENIED" | "CAMERA_UNAVAILABLE" | "STORAGE_UNAVAILABLE" | "VOICE_UNAVAILABLE";
    at: string;
  }[];
}
export type Send = (
  action: string,
  obj?: Ref,
  fields?: Record<string, unknown>,
  key?: string,
) => Promise<"ok" | "retry" | "rejected">;
