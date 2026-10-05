import { useId, useRef, useState, type KeyboardEvent } from "react";
import { useTranslation } from "react-i18next";

import { useAsyncData } from "../../../hooks/useAsyncData";
import { request, requestRaw } from "../../../lib/exams/http";
import { describeError } from "../../../lib/errors";
import type { ExamGroupAssignmentRow, StaffExam } from "../../../lib/types/exams";
import { Alert } from "../../Alert";
import { Icon } from "../../Icon";
import { AssignmentsPanel } from "./AssignmentsPanel";
import { StaffPanel } from "./StaffPanel";

type Part = "students" | "staff";

interface ExamParticipantsProps {
  exam: StaffExam;
  /** May see assignments (manage or oversight); otherwise only staff is shown. */
  canSeeAssignments: boolean;
  canManage: boolean;
  /** Assignments changed (the step state and the publication checklist use the count). */
  onAssignmentsChanged: () => void;
}

interface ExamGroupsSummaryProps {
  examId: string;
  version: number;
  canManage: boolean;
  onChanged: () => void;
}

/**
 * «Группы на экзамене»: постоянные связи экзамена с группами (новые участники получают экзамен
 * автоматически), по каждой — сколько активных студентов группы назначено. Снятие назначения
 * с группы останавливает автоназначение, доступ уже назначенных студентов сохраняется.
 */
function ExamGroupsSummary({ examId, version, canManage, onChanged }: ExamGroupsSummaryProps) {
  const { t } = useTranslation();
  const titleId = useId();
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);
  const groups = useAsyncData(
    (signal) => request<ExamGroupAssignmentRow[]>(`/exams/${examId}/assignments/groups`, { signal }),
    [examId, version],
  );
  const unassign = async (row: ExamGroupAssignmentRow) => {
    setBusyId(row.group_id);
    setError(null);
    try {
      await requestRaw(`/exams/${examId}/assignments/groups/${row.group_id}`, { method: "DELETE" });
      groups.reload();
      onChanged();
    } catch (cause) {
      setError(cause);
    } finally {
      setBusyId(null);
    }
  };
  const rows = groups.data ?? [];
  return (
    <section className="ap-card" aria-labelledby={titleId}>
      <div className="ap-card-head">
        <h2 className="ap-card-title" id={titleId}>
          {t("adminUi.participants.groupsTitle")}
        </h2>
        {groups.data && rows.length > 0 && <span className="count">{t("adminUi.participants.groupsCount", { count: rows.length })}</span>}
      </div>
      {groups.error !== null && <Alert tone="error">{describeError(groups.error, t)}</Alert>}
      {error !== null && <Alert tone="error">{describeError(error, t)}</Alert>}
      {!groups.data && groups.error === null && <p className="muted" role="status">{t("common.loading")}</p>}
      {groups.data && rows.length === 0 && <p className="ap-card-note">{t("adminUi.participants.noneYet")}</p>}
      {rows.length > 0 && (
        <>
          <ul className="ap-group-tiles">
            {rows.map((row) => (
              <li key={row.group_id} className="ap-group-tile">
                <span className="ap-group-icon" aria-hidden="true">
                  <Icon name="group" size={20} />
                </span>
                <span className="ap-group-tile-text">
                  <b>{row.name}</b>
                  <small>
                    {t("adminUi.participants.ofMembers", { count: row.assigned_count, total: row.member_count })}
                    {row.extra_time_minutes > 0 && ` · ${t("authoring.assignments.extraTime", { count: row.extra_time_minutes })}`}
                  </small>
                </span>
                {canManage && (
                  <button
                    type="button"
                    className="secondary small ap-group-unassign"
                    disabled={busyId !== null}
                    aria-label={t("adminUi.participants.unassignNamed", { name: row.name })}
                    onClick={() => void unassign(row)}
                  >
                    {busyId === row.group_id ? t("common.loading") : t("adminUi.participants.unassign")}
                  </button>
                )}
              </li>
            ))}
          </ul>
          <p className="ap-card-note">{t("adminUi.participants.groupsNote")}</p>
        </>
      )}
    </section>
  );
}

/** Step «Участники»: students and groups (assignments) and exam staff. */
export function ExamParticipants({ exam, canSeeAssignments, canManage, onAssignmentsChanged }: ExamParticipantsProps) {
  const { t } = useTranslation();
  const prefix = useId();
  const [part, setPart] = useState<Part>("students");
  const [version, setVersion] = useState(0);
  const refs = useRef<Array<HTMLButtonElement | null>>([]);
  const parts: Part[] = ["students", "staff"];
  const keyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    const next = event.key === "Home" ? 0 : event.key === "End" ? 1 : (index + 1) % 2;
    setPart(parts[next]);
    refs.current[next]?.focus();
  };
  const changed = () => {
    setVersion((value) => value + 1);
    onAssignmentsChanged();
  };
  return (
    <div className="ap-participants">
      <div className="segmented tinted" role="tablist" aria-label={t("adminUi.participants.partsLabel")}>
        {parts.map((item, index) => (
          <button
            key={item}
            ref={(element) => {
              refs.current[index] = element;
            }}
            type="button"
            role="tab"
            id={`${prefix}-tab-${item}`}
            aria-selected={part === item}
            aria-controls={`${prefix}-panel-${item}`}
            tabIndex={part === item ? 0 : -1}
            onClick={() => setPart(item)}
            onKeyDown={(event) => keyDown(event, index)}
          >
            <Icon name={item === "students" ? "group" : "shield"} size={18} />
            {t(`adminUi.participants.parts.${item}`)}
          </button>
        ))}
      </div>
      <div role="tabpanel" id={`${prefix}-panel-${part}`} aria-labelledby={`${prefix}-tab-${part}`} className="ap-stack">
        {part === "students" &&
          (canSeeAssignments ? (
            <>
              {exam.status === "DRAFT" && <Alert tone="info">{t("adminUi.participants.draftHint")}</Alert>}
              <ExamGroupsSummary examId={exam.id} version={version} canManage={canManage} onChanged={changed} />
              <AssignmentsPanel exam={exam} readOnly={!canManage} onChanged={changed} />
            </>
          ) : (
            <Alert tone="info">{t("authoring.exams.assignmentsReadOnly")}</Alert>
          ))}
        {part === "staff" && <StaffPanel exam={exam} />}
      </div>
    </div>
  );
}
