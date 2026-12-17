/**
 * The four steps of an exam in the authoring workspace. The proctoring rules (what the AI
 * tracks, its sensitivity, how it reacts) come first: they are chosen before the exam itself
 * is described, and nothing is saved until «Создать черновик» on the step «Основное».
 */
export type ExamStep = "rules" | "basics" | "participants" | "publication";
export const EXAM_STEPS: ExamStep[] = ["rules", "basics", "participants", "publication"];

export type StepState = "done" | "todo";
