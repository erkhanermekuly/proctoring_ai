import { useTranslation } from "react-i18next";

import type { Problem } from "../../lib/types/exams";

interface ProblemListProps {
  problems: Problem[];
  /** Question numbers for problems that reference `question_id` (exam publication). */
  questionNumbers?: Record<string, number>;
  id?: string;
}

/** Validation problems (client-side or `QUESTION_INVALID` / `EXAM_NOT_READY`) as a list. */
export function ProblemList({ problems, questionNumbers, id }: ProblemListProps) {
  const { t } = useTranslation();
  if (!problems.length) return null;
  const label = (problem: Problem): string => {
    const text = t(`authoring.problems.${problem.code}`, { defaultValue: problem.message ?? problem.code, ...problem });
    const number = problem.question_id ? questionNumbers?.[problem.question_id] : undefined;
    return number ? t("authoring.problems.inQuestion", { number, text }) : text;
  };
  return (
    <ul className="problem-list" id={id}>
      {problems.map((problem, index) => (
        <li key={`${problem.code}-${problem.question_id ?? ""}-${index}`}>
          {label(problem)}
          {problem.errors && problem.errors.length > 0 && (
            <ul>
              {problem.errors.map((nested, nestedIndex) => (
                <li key={`${nested.code}-${nestedIndex}`}>{label(nested)}</li>
              ))}
            </ul>
          )}
        </li>
      ))}
    </ul>
  );
}
