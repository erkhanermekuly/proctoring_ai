import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { useAsyncData } from "../../hooks/useAsyncData";
import { request } from "../../lib/exams/http";
import { describeError } from "../../lib/errors";
import { formatDateTime, formatNumber } from "../../lib/format";
import type { GradingItem, ManualGradeResult, SessionGrading as SessionGradingData } from "../../lib/types/exams";
import { Alert } from "../Alert";
import { StatusBadge } from "../StatusBadge";
import { GradingItemCard } from "./GradingItemCard";

interface SessionGradingProps {
  sessionId: string;
  onBack: () => void;
  onChanged: () => void;
}

function pendingIndex(items: GradingItem[], after: number): number {
  for (let step = 1; step <= items.length; step += 1) {
    const index = (after + step) % items.length;
    if (items[index].requires_manual_grading) return index;
  }
  return -1;
}

/**
 * Grading screen of one attempt: one question at a time, a navigator with the state of every
 * question, and after each saved grade the focus moves to the next ungraded question.
 */
export function SessionGrading({ sessionId, onBack, onChanged }: SessionGradingProps) {
  const { t, i18n } = useTranslation();
  const data = useAsyncData((signal) => request<SessionGradingData>(`/sessions/${sessionId}/grading`, { signal }), [sessionId]);
  const [index, setIndex] = useState<number | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const moved = useRef(false);
  const items = data.data?.items ?? [];
  const current = index ?? Math.max(0, pendingIndex(items, -1));

  useEffect(() => {
    // The first question shown is fixed once loaded: grading must not make the view jump.
    if (index === null && data.data) setIndex(Math.max(0, pendingIndex(data.data.items, -1)));
  }, [index, data.data]);

  useEffect(() => {
    if (moved.current) heading.current?.focus();
    moved.current = false;
  }, [current]);

  const go = (next: number) => {
    moved.current = true;
    setIndex(next);
  };

  const graded = (item: GradingItem, result: ManualGradeResult) => {
    data.setData((previous) => {
      if (!previous) return previous;
      const nextItems = previous.items.map((entry) =>
        entry.question_id === item.question_id
          ? {
              ...entry,
              awarded_points: result.awarded_points,
              grader_comment: result.comment,
              is_correct: result.is_correct,
              requires_manual_grading: false,
              overridden: !entry.manual,
              graded_at: new Date().toISOString(),
            }
          : entry,
      );
      return {
        session: { ...previous.session, score_earned: result.score_earned, grading_status: result.grading_status },
        items: nextItems,
      };
    });
    onChanged();
    const next = pendingIndex(
      items.map((entry) => (entry.question_id === item.question_id ? { ...entry, requires_manual_grading: false } : entry)),
      current,
    );
    if (next >= 0) go(next);
  };

  if (data.error !== null) {
    return (
      <>
        <Alert tone="error">{describeError(data.error, t)}</Alert>
        <button type="button" className="secondary" onClick={onBack}>
          {t("gradingPage.back")}
        </button>
      </>
    );
  }
  if (!data.data) {
    return (
      <p className="muted" role="status">
        {t("common.loading")}
      </p>
    );
  }
  const { session } = data.data;
  const pending = items.filter((item) => item.requires_manual_grading).length;
  const item = items[current];
  return (
    <div className="session-grading">
      <section className="content-card grading-summary">
        <div className="card-heading">
          <div>
            <h2>{session.student_name}</h2>
            <p className="muted">
              {session.student_email} · {session.exam_title} · {t("gradingPage.attempt", { number: session.attempt_number })}
            </p>
          </div>
          <button type="button" className="secondary" onClick={onBack}>
            {t("gradingPage.back")}
          </button>
        </div>
        <dl className="summary-list">
          <dt>{t("common.status")}</dt>
          <dd>
            <StatusBadge kind="session" value={session.status} />
          </dd>
          <dt>{t("gradingPage.submittedAt")}</dt>
          <dd>{formatDateTime(session.submitted_at, i18n.language)}</dd>
          <dt>{t("gradingPage.score")}</dt>
          <dd>
            {session.score_earned === null || session.score_possible === null
              ? t("common.empty")
              : t("gradingPage.pointsOf", {
                  points: formatNumber(session.score_earned, i18n.language),
                  max: formatNumber(session.score_possible, i18n.language),
                })}
          </dd>
          <dt>{t("gradingPage.status")}</dt>
          <dd role="status">
            {pending ? t("gradingPage.pendingCount", { count: pending }) : t(`grading.${session.grading_status ?? "unknown"}`, { defaultValue: t("grading.unknown") })}
          </dd>
        </dl>
      </section>
      <nav className="grading-navigator" aria-label={t("gradingPage.navigator")}>
        <ol>
          {items.map((entry, position) => (
            <li key={entry.question_id}>
              <button
                type="button"
                className={position === current ? "active" : undefined}
                aria-current={position === current ? "step" : undefined}
                onClick={() => go(position)}
                aria-label={t("gradingPage.navItem", { number: entry.number, state: t(`gradingPage.navState.${entry.requires_manual_grading ? "pending" : entry.answered ? "done" : "empty"}`) })}
              >
                <span aria-hidden="true">{entry.number}</span>
                {entry.requires_manual_grading && <span aria-hidden="true" className="nav-dot">●</span>}
              </button>
            </li>
          ))}
        </ol>
        <div className="button-row">
          <button type="button" className="secondary small" onClick={() => go(current - 1)} disabled={current === 0}>
            {t("gradingPage.previous")}
          </button>
          <button type="button" className="secondary small" onClick={() => go(current + 1)} disabled={current >= items.length - 1}>
            {t("gradingPage.next")}
          </button>
          <button type="button" className="secondary small" onClick={() => go(pendingIndex(items, current))} disabled={pending === 0}>
            {t("gradingPage.nextPending")}
          </button>
        </div>
      </nav>
      {item && <GradingItemCard key={item.question_id} ref={heading} sessionId={sessionId} item={item} total={items.length} onGraded={graded} />}
    </div>
  );
}
