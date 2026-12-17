import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { formatRelativeSeconds, initials } from "../../../lib/format";
import { eventTypeLabel } from "../incidentText";
import { Icon } from "../../Icon";
import { Modal } from "../../Modal";
import { isActive, liveState, type LiveRow } from "./liveModel";
import { useLiveStream, type LiveStreamState } from "./useLiveStream";

/** Режим «Проверка по записи»: живой просмотр сервер запрещает (409 LIVE_PROCTORING_DISABLED). */
function liveAllowed(row: LiveRow): boolean {
  return isActive(row) && row.proctoring_mode !== "RECORDED_REVIEW";
}

/** Пауза между стартами плиток: 30 запросов к браузерам студентов уходят за ~6 секунд. */
const START_STEP_MS = 200;

function Video({ stream, label, className }: { stream: MediaStream; label: string; className: string }) {
  const ref = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    if (ref.current && ref.current.srcObject !== stream) ref.current.srcObject = stream;
  }, [stream]);
  return <video ref={ref} className={className} autoPlay playsInline muted aria-label={label} />;
}

function StreamStage({ stream, row, big }: { stream: LiveStreamState; row: LiveRow; big?: boolean }) {
  const { t } = useTranslation();
  const name = row.student_name;
  const rowState = liveState(row);
  if (!liveAllowed(row)) {
    // Попытка ещё не началась (идут проверки), завершена или экзамен проверяется по записи.
    const key = isActive(row) ? "recorded" : rowState;
    const icon = rowState === "waiting" ? "clock" : isActive(row) ? "review" : "checkCircle";
    return (
      <div className="wall-placeholder">
        <Icon name={icon} size={big ? 36 : 26} />
        <p>{t(`live.wall.notActive.${key}`)}</p>
      </div>
    );
  }
  return (
    <>
      {stream.camera ? (
        <Video stream={stream.camera} className="wall-camera" label={t("live.camera.cameraOf", { name })} />
      ) : (
        <div className="wall-placeholder">
          <Icon name={stream.state === "unavailable" || stream.state === "failed" ? "cameraOff" : "camera"} size={big ? 36 : 26} />
          <p>{t(`live.camera.state.${stream.state}`)}</p>
          {stream.state === "connecting" && <span className="spinner" aria-hidden="true" />}
        </div>
      )}
      {stream.faceAlert && <span className="wall-face-alert" role="alert">{name} · {eventTypeLabel(t, stream.faceAlert)}</span>}
      {stream.screen && <Video stream={stream.screen} className="wall-screen" label={t("live.camera.screenOf", { name })} />}
      {stream.state === "live" && (
        <span className="wall-live-chip">
          <span className="wall-live-dot" aria-hidden="true" />
          LIVE
        </span>
      )}
    </>
  );
}

interface TileProps {
  row: LiveRow;
  index: number;
  paused: boolean;
  serverNow: number;
  onFocus: (row: LiveRow) => void;
  onReview: (sessionId: string) => void;
}

function WallTile({ row, index, paused, serverNow, onFocus, onReview }: TileProps) {
  const { t, i18n } = useTranslation();
  const active = liveAllowed(row) && !paused;
  const stream = useLiveStream(row.id, active, "grid", index * START_STEP_MS);
  const state = liveState(row);
  const groups = (row.groups ?? []).map((group) => group.name).join(", ");
  const attention = row.open_incidents > 0;
  return (
    <li className={`wall-tile state-${state}${attention ? " attention" : ""}`}>
      <button type="button" className="wall-stage" onClick={() => onFocus(row)} aria-label={t("live.wall.expand", { name: row.student_name })} disabled={!liveAllowed(row)}>
        <StreamStage stream={stream} row={row} />
        {liveAllowed(row) && (
          <span className="wall-expand" aria-hidden="true">
            <Icon name="frame" size={16} />
          </span>
        )}
      </button>
      <div className="wall-meta">
        <span className="avatar small" aria-hidden="true">
          {initials(row.student_name)}
        </span>
        <div className="wall-who">
          <b title={row.student_name}>{row.student_name}</b>
          <small>
            {t(`sessionStatus.${String(row.status)}`, { defaultValue: String(row.status) })}
            {row.last_heartbeat_at && isActive(row) ? ` · ${formatRelativeSeconds(row.last_heartbeat_at, serverNow, i18n.language)}` : ""}
            {groups ? ` · ${groups}` : ""}
          </small>
        </div>
        {attention ? (
          <button type="button" className="wall-flag" onClick={() => onReview(row.id)} title={t("live.wall.toReview")}>
            <Icon name="flag" size={14} variant="fill" />
            {row.open_incidents}
          </button>
        ) : null}
      </div>
    </li>
  );
}

interface LiveWallProps {
  rows: LiveRow[];
  /** Порядковый номер первой плитки на странице: старты всех групп идут одной очередью. */
  startIndex?: number;
  serverNow: number;
  onReview: (sessionId: string) => void;
}

/**
 * Видеостена проктора: плитка с живой камерой (и экраном, если студент его демонстрирует)
 * на каждого студента экзамена. Плитки идущих попыток подключаются к браузерам студентов
 * сами, в облегчённом качестве; щелчок разворачивает трансляцию в полном качестве.
 */
export function LiveWall({ rows, startIndex = 0, serverNow, onReview }: LiveWallProps) {
  const { t } = useTranslation();
  const [focused, setFocused] = useState<LiveRow | null>(null);
  const focusRow = focused ? rows.find((row) => row.id === focused.id) ?? focused : null;
  return (
    <section className="wall" aria-label={t("live.wall.label")}>
      <ul className="wall-grid">
        {rows.map((row, index) => (
          <WallTile key={row.id} row={row} index={startIndex + index} paused={focusRow?.id === row.id} serverNow={serverNow} onFocus={setFocused} onReview={onReview} />
        ))}
      </ul>
      {focusRow && <FocusView row={focusRow} onClose={() => setFocused(null)} onReview={onReview} />}
    </section>
  );
}

function FocusView({ row, onClose, onReview }: { row: LiveRow; onClose: () => void; onReview: (sessionId: string) => void }) {
  const { t } = useTranslation();
  const stream = useLiveStream(row.id, liveAllowed(row), "full");
  return (
    <Modal open title={row.student_name} onClose={onClose} closeOnBackdrop className="wall-focus" footer={
      <>
        <button type="button" className="secondary" onClick={onClose}>
          {t("common.close")}
        </button>
        <button type="button" className="btn btn-primary" onClick={() => { onClose(); onReview(row.id); }}>
          <Icon name="review" size={18} />
          {t("live.wall.openReview")}
        </button>
      </>
    }>
      <p className="muted small-text">{t("live.camera.hint")}</p>
      <div className="wall-focus-stage">
        <StreamStage stream={stream} row={row} big />
      </div>
    </Modal>
  );
}
