import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent } from "react";
import { useTranslation } from "react-i18next";

import type { Evidence, Incident } from "../../lib/types";
import { Icon } from "../Icon";
import { incidentTitle } from "../monitoring/incidentText";
import { requestEvidenceUrl } from "../monitoring/monitoringApi";
import {
  formatOffset,
  incidentConfidence,
  incidentsAt,
  positionOf,
  recordingSpans,
  spanAt,
  toMillis,
  type RecordingSpan,
  type TimeRange,
} from "./reviewModel";

interface RecordingPlayerProps {
  sessionId: string;
  segments: Evidence[];
  incidents: Incident[];
  range: TimeRange;
  selectedIncidentId: string | null;
  onSelectIncident: (incidentId: string) => void;
}

/** Ссылка на фрагмент живёт 5 мин (evidence_url_ttl_seconds): берём новую чуть раньше. */
const URL_REUSE_MS = 4 * 60_000;
/** Выбор инцидента перематывает чуть раньше его начала — видно, что было до. */
const LEAD_MS = 3_000;
const KEY_STEP_MS = 5_000;

/**
 * Полная запись попытки: фрагменты играют подряд как одно видео. Под видео — шкала всей попытки
 * с отрезками записи и метками инцидентов (щелчок — переход), сверху на видео — какие инциденты
 * идут в текущий момент. Каждая выдача ссылки на фрагмент аудируется сервером.
 */
export function RecordingPlayer({ sessionId, segments, incidents, range, selectedIncidentId, onSelectIncident }: RecordingPlayerProps) {
  const { t } = useTranslation();
  const video = useRef<HTMLVideoElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const urls = useRef(new Map<string, { url: string; at: number }>());
  const pending = useRef<{ offset: number; play: boolean } | null>(null);
  const spans = useMemo(() => recordingSpans(segments), [segments]);
  const [current, setCurrent] = useState<RecordingSpan | null>(null);
  const [position, setPosition] = useState(() => spans[0]?.start ?? range.origin);
  const [playing, setPlaying] = useState(false);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);

  const urlFor = useCallback(
    async (segment: Evidence) => {
      const cached = urls.current.get(segment.id);
      if (cached && Date.now() - cached.at < URL_REUSE_MS) return cached.url;
      const { url } = await requestEvidenceUrl(sessionId, segment.id);
      urls.current.set(segment.id, { url, at: Date.now() });
      return url;
    },
    [sessionId],
  );

  const seek = useCallback(
    async (at: number, play: boolean) => {
      const target = spanAt(spans, at);
      const element = video.current;
      if (!target || !element) {
        setPosition(at);
        return;
      }
      setPosition(target.span.start + target.offset * 1000);
      setFailed(false);
      if (current?.segment.id === target.span.segment.id && element.src) {
        element.currentTime = target.offset;
        if (play) void element.play().catch(() => undefined);
        return;
      }
      setCurrent(target.span);
      setLoading(true);
      pending.current = { offset: target.offset, play };
      try {
        element.src = await urlFor(target.span.segment);
      } catch {
        setLoading(false);
        setFailed(true);
      }
    },
    [spans, current, urlFor],
  );

  // Первый показ: к выбранному инциденту, иначе к началу записи.
  const selected = incidents.find((item) => item.id === selectedIncidentId) ?? null;
  const selectedStart = selected ? toMillis(selected.started_at) : null;
  useEffect(() => {
    void seek(selectedStart !== null ? selectedStart - LEAD_MS : spans[0]?.start ?? range.origin, !video.current?.paused);
    // Только при смене выбранного инцидента; seek меняется вместе с текущим фрагментом.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedIncidentId, spans.length]);

  const onLoaded = () => {
    const element = video.current;
    const request = pending.current;
    pending.current = null;
    setLoading(false);
    if (!element || !request) return;
    element.currentTime = Math.min(request.offset, Math.max(0, (element.duration || request.offset) - 0.1));
    if (request.play) void element.play().catch(() => undefined);
  };

  const onEnded = () => {
    if (!current) return;
    const next = spans.find((span) => span.start >= current.end - 500 && span.segment.id !== current.segment.id);
    if (next) void seek(next.start, true);
    else setPlaying(false);
  };

  const toggle = () => {
    const element = video.current;
    if (!element) return;
    if (!element.src) void seek(position, true);
    else if (element.paused) void element.play().catch(() => undefined);
    else element.pause();
  };

  const fullscreen = () => {
    if (document.fullscreenElement) void document.exitFullscreen();
    else void stage.current?.requestFullscreen?.().catch(() => undefined);
  };

  const fromPointer = (event: MouseEvent<HTMLDivElement>) => {
    const box = event.currentTarget.getBoundingClientRect();
    const share = Math.min(1, Math.max(0, (event.clientX - box.left) / box.width));
    void seek(range.from + share * (range.to - range.from), playing);
  };

  const onKey = (event: KeyboardEvent<HTMLDivElement>) => {
    const step = event.key === "ArrowRight" ? KEY_STEP_MS : event.key === "ArrowLeft" ? -KEY_STEP_MS : 0;
    if (!step) return;
    event.preventDefault();
    void seek(Math.min(range.to, Math.max(range.from, position + step)), playing);
  };

  const active = incidentsAt(incidents, position);
  const inGap = !spans.some((span) => position >= span.start && position < span.end);
  const total = formatOffset(range.to, range.origin);

  return (
    <div className="rec-player">
      <div className="rec-stage" ref={stage}>
        <video
          ref={video}
          playsInline
          preload="metadata"
          onLoadedMetadata={onLoaded}
          onTimeUpdate={(event) => current && setPosition(current.start + event.currentTarget.currentTime * 1000)}
          onPlay={() => setPlaying(true)}
          onPause={() => setPlaying(false)}
          onEnded={onEnded}
          onError={() => {
            urls.current.delete(current?.segment.id ?? "");
            setLoading(false);
            setFailed(true);
          }}
          onClick={toggle}
        />
        {active.length > 0 && (
          <ul className="rec-overlay" aria-live="polite">
            {active.map((incident) => {
              const start = toMillis(incident.started_at);
              const confidence = incidentConfidence(incident);
              return (
                <li key={incident.id}>
                  <b>{incidentTitle(t, incident)}</b>
                  <span>
                    {start !== null ? formatOffset(start, range.origin) : ""}
                    {confidence !== null ? ` · ${t("review.recording.confidence", { value: Math.round(confidence * 100) })}` : ""}
                  </span>
                </li>
              );
            })}
          </ul>
        )}
        {(inGap || failed || loading) && (
          <div className="rec-message" role="status">
            {loading ? t("common.loading") : failed ? t("review.recording.failed") : t("review.recording.gap")}
          </div>
        )}
      </div>

      <div className="rec-controls">
        <button type="button" className="rec-button" onClick={toggle} aria-label={playing ? t("review.recording.pause") : t("review.recording.play")}>
          <Icon name={playing ? "pause" : "review"} size={18} />
        </button>
        <span className="rec-time mono">
          {formatOffset(position, range.origin)} / {total}
        </span>
        <span className="rec-spacer" />
        <button type="button" className="rec-button" onClick={fullscreen} aria-label={t("review.recording.fullscreen")}>
          <Icon name="frame" size={18} />
        </button>
      </div>

      <div
        className="rec-scrubber"
        role="slider"
        tabIndex={0}
        aria-label={t("review.recording.position")}
        aria-valuemin={0}
        aria-valuemax={Math.round((range.to - range.origin) / 1000)}
        aria-valuenow={Math.round((position - range.origin) / 1000)}
        aria-valuetext={formatOffset(position, range.origin)}
        onClick={fromPointer}
        onKeyDown={onKey}
      >
        {spans.map((span) => (
          <span
            key={span.segment.id}
            className="rec-span"
            style={{ left: `${positionOf(span.start, range)}%`, width: `${Math.max(0.3, positionOf(span.end, range) - positionOf(span.start, range))}%` }}
          />
        ))}
        <span className="rec-head" style={{ left: `${positionOf(position, range)}%` }} />
      </div>
      <div className="rec-markers" aria-label={t("review.recording.markers")}>
        {incidents.map((incident) => {
          const start = toMillis(incident.started_at);
          if (start === null) return null;
          const label = `${incidentTitle(t, incident)} · ${formatOffset(start, range.origin)}`;
          return (
            <button
              key={incident.id}
              type="button"
              className={`rec-marker${incident.id === selectedIncidentId ? " selected" : ""}`}
              style={{ left: `${positionOf(start, range)}%` }}
              title={label}
              aria-label={label}
              aria-pressed={incident.id === selectedIncidentId}
              onClick={() => {
                // Новый выбор перематывает эффект выше; повторный щелчок по выбранному — сразу.
                if (incident.id === selectedIncidentId) void seek(start - LEAD_MS, true);
                else onSelectIncident(incident.id);
              }}
            />
          );
        })}
      </div>
      <div className="rec-axis" aria-hidden="true">
        <span>{formatOffset(range.from, range.origin)}</span>
        <span>{total}</span>
      </div>
    </div>
  );
}
