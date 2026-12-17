import type { QuestionDraft } from "../../../lib/exams/questionDraft";

export interface EditorProps {
  draft: QuestionDraft;
  onChange: (draft: QuestionDraft) => void;
  disabled?: boolean;
}
