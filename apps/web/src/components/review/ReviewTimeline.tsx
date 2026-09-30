import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";

import { Icon, type IconName } from "../Icon";
import { BASE_LANES, axisTicks, positionOf, type IncidentState, type Lane, type MarkTone, type TimeRange, type TimelineMark } from "./reviewModel";

interface ReviewTimelineProps {
  marks: TimelineMark[];
  range: TimeRange;
  selectedIncidentId: string | null;
  /** Окно выбранного инцидента — подсветка на всех дорожках. */
  selectedWindow: { from: number; to: number } | null;
  states: Record<string, IncidentState>;
  onSelect: (incidentId: string) => void;
  /** Элементы справа в заголовке шкалы (фильтр «Только ожидающие»). */
  toolbar?: ReactNode;
}

const TONE_WORD: Record<MarkTone, string> = { vio: "risk.band.vio", sus: "risk.band.sus", att: "risk.band.att", tech: "review.incident.technical" };
const TONE_ORDER: readonly MarkTone[] = ["vio", "sus", "att", "tech"];
const LANE_ICON: Record<Lane, IconName> = { video: "camera", audio: "mic", screen: "tab", proctor: "flag" };

/**
 * Шкала попытки: дорожки «Камера / Микрофон / Браузер» (и «Проктор», если есть ручные отметки).
 * У каждой дорожки — иконка, подпись «что отслеживает» и число событий; метка стоит на своём месте
 * во времени, цвет — по серьёзности (легенда сверху), клик выбирает инцидент.
 */
export function ReviewTimeline({ marks, range, selectedIncidentId, selectedWindow, states, onSelect, toolbar }: ReviewTimelineProps) {
  const { t } = useTranslation();
  const lanes: Lane[] = marks.some((mark) => mark.lane === "proctor") ? [...BASE_LANES, "proctor"] : [...BASE_LANES];
  const ticks = axisTicks(range);
  const tones = TONE_ORDER.filter((tone) => marks.some((mark) => mark.tone === tone));
  const band = selectedWindow
    ? { left: positionOf(selectedWindow.from, range), right: positionOf(selectedWindow.to, range) }
    : null;
  return (
    <div className="review-timeline" role="group" aria-label={t("review.timeline.label")}>
      <div className="timeline-head">
        <div className="timeline-title">
          <b>{t("review.timeline.title")}</b>
          {tones.length > 0 && (
            <ul className="timeline-legend" aria-label={t("review.timeline.legend")}>
              {tones.map((tone) => (
                <li key={tone}>
                  <span className={`legend-dot mark-${tone}`} aria-hidden="true" />
                  {t(TONE_WORD[tone])}
                </li>
              ))}
            </ul>
          )}
        </div>
        {toolbar && <div className="timeline-toolbar">{toolbar}</div>}
      </div>
      {lanes.map((lane) => {
        const laneMarks = marks.filter((mark) => mark.lane === lane);
        return (
          <div key={lane} className={`timeline-lane${laneMarks.length ? "" : " is-empty"}`}>
            <div className="lane-head">
              <span className="lane-icon" aria-hidden="true">
                <Icon name={LANE_ICON[lane]} size={16} />
              </span>
              <span className="lane-text">
                <span className="lane-name">{t(`review.timeline.lanes.${lane}`)}</span>
                <span className="lane-hint">{t(`review.timeline.hints.${lane}`)}</span>
              </span>
              <span className="lane-count" aria-label={t("review.timeline.count", { count: laneMarks.length })}>
                {laneMarks.length}
              </span>
            </div>
            <div className="lane-track">
              {ticks.map((tick) => (
                <span key={tick.left} className="lane-grid" style={{ left: `${tick.left}%` }} aria-hidden="true" />
              ))}
              {band && <div className="lane-window" aria-hidden="true" style={{ left: `${band.left}%`, width: `max(4px, ${band.right - band.left}%)` }} />}
              {laneMarks.length === 0 && <span className="lane-none">{t("review.timeline.laneEmpty")}</span>}
              <ul className="lane-marks">
                {laneMarks.map((mark) => {
                  const state = mark.incidentId ? states[mark.incidentId] : undefined;
                  const label = t("review.timeline.marker", {
                    title: mark.title,
                    time: mark.time,
                    band: t(TONE_WORD[mark.tone]),
                    status: state ? t(`review.events.status.${state}`) : "",
                  });
                  const selected = mark.incidentId !== null && mark.incidentId === selectedIncidentId;
                  const style = { left: `min(${mark.left}%, calc(100% - 12px))`, width: `max(12px, ${mark.width}%)` };
                  return (
                    <li key={mark.id}>
                      {mark.incidentId ? (
                        <button
                          type="button"
                          className={`lane-mark mark-${mark.tone}${selected ? " selected" : ""}`}
                          style={style}
                          aria-label={label}
                          aria-pressed={selected}
                          title={label}
                          onClick={() => mark.incidentId && onSelect(mark.incidentId)}
                        />
                      ) : (
                        <span className={`lane-mark mark-${mark.tone}`} style={style} role="img" aria-label={label} title={label} />
                      )}
                    </li>
                  );
                })}
              </ul>
            </div>
          </div>
        );
      })}
      <div className="timeline-axis">
        <div className="lane-head">
          <span className="axis-caption">{t("review.timeline.axis")}</span>
        </div>
        <div className="axis-labels">
          {ticks.map((tick) => (
            <span key={tick.left} style={{ left: `${tick.left}%` }}>
              {tick.label}
            </span>
          ))}
        </div>
      </div>
      {marks.length === 0 && <p className="muted timeline-empty">{t("review.timeline.empty")}</p>}
    </div>
  );
}
