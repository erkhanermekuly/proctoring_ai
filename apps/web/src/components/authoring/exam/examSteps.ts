/** The four steps of an exam in the authoring workspace. */
export type ExamStep = "basics" | "rules" | "participants" | "publication";
export const EXAM_STEPS: ExamStep[] = ["basics", "rules", "participants", "publication"];

export type StepState = "done" | "todo";
