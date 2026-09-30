import { useTranslation } from "react-i18next";

import { useExamTabLock } from "../../hooks/useExamTabLock";
import type { Assignment } from "../../lib/types";
import { useImmersiveWhile } from "../../lib/examModeContext";
import { ExamSessionFlow } from "./ExamSessionFlow";
import { SingleTabNotice } from "./SingleTabNotice";
import { StudentHeader } from "./StudentHeader";

export interface ExamFlowProps {
  assignment: Assignment;
  sessionId: string;
  onExit: () => void;
  /** Opens «Мои результаты» when the host page can navigate there. */
  onOpenResults?: () => void;
}

/** One attempt runs in one browser tab (Web Lock `exam-session-<id>`); a second tab waits. */
export function ExamFlow(props: ExamFlowProps) {
  const { t } = useTranslation();
  const lock = useExamTabLock(props.sessionId);
  // No sidebar while an attempt is open (pre-exam checks, the exam and its result).
  useImmersiveWhile(true);
  if (lock === "busy") {
    return (
      <div className="student-flow">
        <StudentHeader title={props.assignment.exam.title} onBack={props.onExit} />
        <div className="student-status-layout">
          <SingleTabNotice title={props.assignment.exam.title} onExit={props.onExit} />
        </div>
      </div>
    );
  }
  if (lock === "pending") {
    return (
      <p className="loading student-loading" role="status">
        {t("delivery.tab.checking")}
      </p>
    );
  }
  return <ExamSessionFlow {...props} />;
}
