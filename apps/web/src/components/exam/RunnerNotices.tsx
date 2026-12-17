import { useTranslation } from "react-i18next";

import type { ExamSessionApi } from "../../hooks/useExamSession";
import type { AutoSubmitState } from "../../hooks/useExamSubmit";
import { Alert } from "../Alert";

interface RunnerNoticesProps {
  session: ExamSessionApi;
  auto: AutoSubmitState;
}

/** Neutral technical notices above the exam: network, reconnect, server notices, deadline. */
export function RunnerNotices({ session, auto }: RunnerNoticesProps) {
  const { t } = useTranslation();
  const running = session.status === "IN_PROGRESS" || session.status === "TEMP_OFFLINE";
  return (
    <>
      {!session.online && (
        <Alert tone="warning">
          {t("exam.runner.offlineBanner")}
          {session.detail?.proctoring?.offline_action === "PAUSE" && <> {t("delivery.runner.offlinePaused")}</>}
        </Alert>
      )}
      {session.reconnected && <Alert tone="success">{t("exam.runner.reconnected")}</Alert>}
      {session.status === "TEMP_OFFLINE" && session.online && <Alert tone="info">{t("delivery.runner.reconnecting")}</Alert>}
      {session.notices.map((code) => (
        <Alert key={code} tone="info">
          {t(`delivery.notice.${code}`, {
            defaultValue: t(`exam.runner.notice.${code}`, { defaultValue: t("delivery.notice.default") }),
          })}{" "}
          <button type="button" className="link" onClick={() => session.dismissNotice(code)}>
            {t("common.close")}
          </button>
        </Alert>
      ))}
      {auto === "running" && <Alert tone="warning">{t("delivery.auto.deadline")}</Alert>}
      {auto === "waiting" && <Alert tone="warning">{t("delivery.auto.waitingNetwork")}</Alert>}
      {auto === "failed" && <Alert tone="info">{t("delivery.auto.failed")}</Alert>}
      {auto === "idle" && session.warning === 0 && running && <Alert tone="warning">{t("exam.runner.deadlinePassed")}</Alert>}
    </>
  );
}
