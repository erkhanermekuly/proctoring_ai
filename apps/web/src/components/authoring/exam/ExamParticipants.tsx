import { useId, useRef, useState, type KeyboardEvent } from "react";
import { useTranslation } from "react-i18next";

import { useAsyncData } from "../../../hooks/useAsyncData";
import { request } from "../../../lib/exams/http";
import { describeError } from "../../../lib/errors";
import { formatNumber } from "../../../lib/format";
import type { AssignmentRow, GroupSummary, Page, StaffExam } from "../../../lib/types/exams";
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

interface GroupLine {
  id: string;
  name: string;
  assigned: number;
  members: number | null;
}

/**
 * «Группы на экзамене»: which groups the exam is assigned to and how many of their students
 * (a teacher assigns whole groups). Built from the assignments (up to 2000) and the groups list.
 */
function ExamGroupsSummary({ examId, version }: { examId: string; version: number }) {
  const { t, i18n } = useTranslation();
  const titleId = useId();
  const assignments = useAsyncData(
    (signal) => request<Page<AssignmentRow>>(`/exams/${examId}/assignments?limit=2000&offset=0`, { signal }),
    [examId, version],
  );
  const groups = useAsyncData((signal) => request<Page<GroupSummary>>("/admin/groups?limit=500&offset=0", { signal }), []);
  if (assignments.error !== null) return <Alert tone="error">{describeError(assignments.error, t)}</Alert>;
  const page = assignments.data;
  const members = new Map((groups.data?.items ?? []).map((group) => [group.id, group.member_count ?? null]));
  const lines = new Map<string, GroupLine>();
  let individual = 0;
  for (const row of page?.items ?? []) {
    if (!row.groups.length) individual += 1;
    for (const group of row.groups) {
      const line = lines.get(group.id) ?? { id: group.id, name: group.name, assigned: 0, members: members.get(group.id) ?? null };
      line.assigned += 1;
      lines.set(group.id, line);
    }
  }
  const sorted = [...lines.values()].sort((left, right) => left.name.localeCompare(right.name, i18n.language));
  return (
    <section className="ap-card" aria-labelledby={titleId}>
      <div className="ap-card-head">
        <h2 className="ap-card-title" id={titleId}>
          {t("adminUi.participants.groupsTitle")}
        </h2>
        {page && <span className="count">{t("adminUi.participants.studentsTotal", { count: page.total })}</span>}
      </div>
      {!page && <p className="muted" role="status">{t("common.loading")}</p>}
      {page && page.total === 0 && <p className="ap-card-note">{t("adminUi.participants.noneYet")}</p>}
      {page && page.total > 0 && (
        <ul className="ap-group-tiles">
          {sorted.map((line) => (
            <li key={line.id} className="ap-group-tile">
              <span className="ap-group-icon" aria-hidden="true">
                <Icon name="group" size={20} />
              </span>
              <span>
                <b>{line.name}</b>
                <small>
                  {line.members !== null
                    ? t("adminUi.participants.ofMembers", { count: line.assigned, total: formatNumber(line.members, i18n.language) })
                    : t("adminUi.participants.assignedCount", { count: line.assigned })}
                </small>
              </span>
            </li>
          ))}
          {individual > 0 && (
            <li className="ap-group-tile" data-kind="individual">
              <span className="ap-group-icon" aria-hidden="true">
                <Icon name="user" size={20} />
              </span>
              <span>
                <b>{t("adminUi.participants.individual")}</b>
                <small>{t("adminUi.participants.assignedCount", { count: individual })}</small>
              </span>
            </li>
          )}
        </ul>
      )}
      {page && page.total > page.items.length && <p className="muted small-text">{t("adminUi.participants.partial", { count: page.items.length })}</p>}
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
              <ExamGroupsSummary examId={exam.id} version={version} />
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
