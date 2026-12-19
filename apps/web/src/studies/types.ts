export type Pair = { ru: string; kk: string };
export type Item = Pair & {
  choices?: string[];
  key: string;
  family: string;
  difficulty: number;
  avoid: string;
};
export type Bank = {
  code: string;
  level: string;
  source: string;
  section: string;
  outcome: Pair;
  lesson: Pair;
  rubric: Record<string, Pair>;
  items: Record<string, Item>;
};
export type Ref = { id: string; version: number; state: string };
type Issue = { agent: string; code: string; item: string; fragment: string };
export type Protocol = Ref & {
  voice_trial?: boolean;
  voice_seconds?: number;
  session_required?: boolean;
  agent_issues?: Issue[];
  dictionary_version?: string;
  check?: { unconfirmed?: number; status: string; failure?: string; model?: string; issues: Issue[] };
  revision: number;
  mode: "PILOT" | "MAIN";
  algorithm: string;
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
  turn_id?: string;
  prompt?: string;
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
  due?: string;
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
