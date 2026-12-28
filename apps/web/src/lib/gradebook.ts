/**
 * Журнал преподавателя: типы ответа `GET /gradebook/groups/{id}` и чистые функции представления
 * (страница `GradebookPage`). Сервер уже выбрал показанную попытку (лучшая завершённая, иначе
 * идущая) и посчитал средние; здесь — только полосы, фильтр и вид ячейки.
 */
export type GradebookCellState = "NOT_ASSIGNED" | "NOT_STARTED" | "IN_PROGRESS" | "COMPLETED" | "TERMINATED";

export interface GradebookGroupItem {
  id: string;
  name: string;
  code: string | null;
  member_count: number;
  exam_count: number;
  /** UNGROUPED — раздел «Без группы»: студенты, назначенные на экзамены поимённо. */
  kind?: "GROUP" | "UNGROUPED";
}

export interface GradebookGroupList {
  items: GradebookGroupItem[];
}

export interface GradebookExam {
  id: string;
  title: string;
  status: string;
  starts_at: string;
  ends_at: string;
  max_attempts: number;
  assigned: number;
  finished: number;
  average_fraction: number | null;
}

export interface GradebookCell {
  exam_id: string;
  state: GradebookCellState;
  attempts: number;
  session_id: string | null;
  attempt_number: number | null;
  score_earned: number | null;
  score_possible: number | null;
  fraction: number | null;
  grading_status: string | null;
  submitted_at: string | null;
  risk_score: number | null;
}

export interface GradebookStudent {
  id: string;
  full_name: string;
  email: string;
  cells: GradebookCell[];
  finished: number;
  average_fraction: number | null;
}

export interface Gradebook {
  group: GradebookGroupItem;
  generated_at: string;
  exams: GradebookExam[];
  students: GradebookStudent[];
}

export type ScoreBand = "high" | "good" | "fair" | "low";

/** Доля балла (0–1) → целый процент; null — балла нет. */
export function percentOf(fraction: number | null | undefined): number | null {
  if (fraction === null || fraction === undefined || Number.isNaN(fraction)) return null;
  return Math.round(Math.max(0, Math.min(1, fraction)) * 100);
}

/** Полоса результата: 85–100 high, 70–84 good, 50–69 fair, ниже — low. */
export function scoreBand(fraction: number | null | undefined): ScoreBand | null {
  const percent = percentOf(fraction);
  if (percent === null) return null;
  if (percent >= 85) return "high";
  if (percent >= 70) return "good";
  if (percent >= 50) return "fair";
  return "low";
}

export type CellKind = "score" | "pending" | "progress" | "terminated" | "notStarted" | "notAssigned";

/** Что показывать в ячейке: балл есть — всегда балл, даже у прерванной попытки. */
export function cellKind(cell: Pick<GradebookCell, "state" | "fraction">): CellKind {
  switch (cell.state) {
    case "NOT_ASSIGNED":
      return "notAssigned";
    case "NOT_STARTED":
      return "notStarted";
    case "IN_PROGRESS":
      return "progress";
    case "TERMINATED":
      return cell.fraction === null ? "terminated" : "score";
    default:
      return cell.fraction === null ? "pending" : "score";
  }
}

/** Фильтр строк по имени или e-mail без учёта регистра; пустой запрос — все студенты. */
export function filterStudents(students: GradebookStudent[], query: string): GradebookStudent[] {
  const needle = query.trim().toLocaleLowerCase();
  if (!needle) return students;
  return students.filter(
    (student) =>
      student.full_name.toLocaleLowerCase().includes(needle) || student.email.toLocaleLowerCase().includes(needle),
  );
}

/** Раздел «Без группы»: имя берётся из перевода, а не из ответа сервера. */
export function isUngrouped(item: Pick<GradebookGroupItem, "kind">): boolean {
  return item.kind === "UNGROUPED";
}

/**
 * Какую группу открыть: выбранную раньше, если она ещё доступна; иначе первую, где есть и
 * студенты, и экзамены, — чтобы журнал не открывался на пустой группе, когда результаты есть в
 * другой; иначе первую со студентами; иначе первую в списке.
 */
export function defaultGroupId(items: GradebookGroupItem[], chosen: string): string {
  if (items.some((item) => item.id === chosen)) return chosen;
  const withResults = items.find((item) => item.member_count > 0 && item.exam_count > 0);
  return (withResults ?? items.find((item) => item.member_count > 0) ?? items[0])?.id ?? "";
}
