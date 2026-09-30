import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";

import { formatDate } from "../../../lib/format";
import { parseServerDate } from "../../../lib/time";
import type { ExamSummary } from "../../../lib/types";
import { serverNow } from "../../../proctoring/clock";
import { Icon } from "../../Icon";
import { ExamPicker } from "../ExamPicker";
import { splitDuration } from "./liveModel";

const TICK_MS = 30_000;

/** Серверное «сейчас», обновляемое раз в 30 с — для «идёт N мин, осталось M мин». */
function useServerNow(): number {
  const [now, setNow] = useState(() => serverNow());
  useEffect(() => {
    const timer = setInterval(() => setNow(serverNow()), TICK_MS);
    return () => clearInterval(timer);
  }, []);
  return now;
}

interface LiveHeaderProps {
  exam: ExamSummary | null;
  exams: ExamSummary[];
  examsLoading: boolean;
  examId: string;
  onChooseExam: (examId: string) => void;
  live: boolean;
  groupNames: string[];
  modeSummary: string | null;
  search: string;
  onSearch: (value: string) => void;
  timeFormat: Intl.DateTimeFormat;
}

export function LiveHeader({ exam, exams, examsLoading, examId, onChooseExam, live, groupNames, modeSummary, search, onSearch, timeFormat }: LiveHeaderProps) {
  const { t, i18n } = useTranslation();
  const now = useServerNow();

  const span = (ms: number) => {
    const { hours, minutes } = splitDuration(ms);
    return hours > 0 ? t("live.duration.hm", { hours, minutes }) : t("live.duration.m", { minutes });
  };

  const parts: string[] = [];
  if (groupNames.length > 0) parts.push(groupNames.join(", "));
  if (exam) {
    const starts = parseServerDate(exam.starts_at);
    const ends = parseServerDate(exam.ends_at);
    parts.push(t("live.window", { date: formatDate(exam.starts_at, i18n.language), from: timeFormat.format(starts), to: timeFormat.format(ends) }));
    if (now < starts) parts.push(t("live.startsIn", { span: span(starts - now) }));
    else if (now < ends) parts.push(t("live.running", { elapsed: span(now - starts), left: span(ends - now) }));
    else parts.push(t("live.windowClosed"));
  }

  return (
    <header className="live-header">
      <div className="live-title">
        <div className="live-title-row">
          <h1>{exam?.title ?? t("live.pageTitle")}</h1>
          {live && (
            <span className="live-badge">
              <span className="pulse-dot red" aria-hidden="true" />
              {t("live.chip")}
              <span className="sr-only"> — {t("live.chipLabel")}</span>
            </span>
          )}
        </div>
        <p className="live-subtitle">{exam ? parts.join(" · ") : t("live.pageIntro")}</p>
        {modeSummary && <p className="live-subtitle small-text">{modeSummary}</p>}
      </div>
      <div className="live-header-tools">
        {examId && (
          <label className="live-search">
            <Icon name="search" size={18} />
            <span className="sr-only">{t("live.search.label")}</span>
            <input type="search" value={search} placeholder={t("live.search.placeholder")} onChange={(event) => onSearch(event.target.value)} />
          </label>
        )}
        <ExamPicker exams={exams} value={examId} onChange={onChooseExam} disabled={examsLoading} compact />
      </div>
    </header>
  );
}
