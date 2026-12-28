import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import { useTranslation } from "react-i18next";

import type { DeviceState } from "../../lib/proctoringController";
import type { CameraAlert } from "../../proctoring/cameraAlerts";
import { Icon, type IconName } from "../Icon";

const ALERT_ICONS: Record<CameraAlert, IconName> = {
  look_away: "face",
  identity_mismatch: "face",
  multiple_faces: "users",
  phone: "phone",
  book: "exams",
  no_face: "face",
  dark: "cameraOff",
  outside_voice: "voice",
};

const POSITION_KEY = "proctoring.selfCamera.position";
const EDGE = 8;
const KEY_STEP = 24;

interface Position {
  x: number;
  y: number;
}

function storedPosition(): Position | null {
  try {
    const value = JSON.parse(sessionStorage.getItem(POSITION_KEY) ?? "null") as Position | null;
    return value && Number.isFinite(value.x) && Number.isFinite(value.y) ? value : null;
  } catch {
    return null;
  }
}

function savePosition(position: Position | null): void {
  try {
    if (position) sessionStorage.setItem(POSITION_KEY, JSON.stringify(position));
    else sessionStorage.removeItem(POSITION_KEY);
  } catch {
    /* положение окна — удобство этой вкладки */
  }
}

/** Окно остаётся целиком в пределах экрана. */
function clamp(position: Position, element: HTMLElement): Position {
  const maxX = Math.max(EDGE, window.innerWidth - element.offsetWidth - EDGE);
  const maxY = Math.max(EDGE, window.innerHeight - element.offsetHeight - EDGE);
  return { x: Math.min(maxX, Math.max(EDGE, position.x)), y: Math.min(maxY, Math.max(EDGE, position.y)) };
}

interface SelfCameraProps {
  /** The proctoring camera stream (reused, never a second capture); null while the camera is off. */
  stream: MediaStream | null;
  camera: DeviceState;
  /** Что AI видит в кадре прямо сейчас: предупреждение поверх видео. */
  alerts?: readonly CameraAlert[];
  /** ФИО проверяющих, которые сейчас смотрят камеру: метка «Проктор смотрит» и уведомление. */
  watchers?: readonly string[];
  /** Студент показывает экран: проверяющие видят и его, уведомление об этом говорит. */
  screenShared?: boolean;
}

/**
 * Floating «Your camera» card: the student sees what the proctoring camera sees. Mint frame
 * while the camera works, amber «Attention» when it does not (the state is also written).
 * It can be collapsed so it never hides the question. AI warnings (several people, a phone,
 * nobody in view…) are shown over the video — and in the collapsed card too.
 */
export function SelfCamera({ stream, camera, alerts = [], watchers = [], screenShared = false }: SelfCameraProps) {
  const { t } = useTranslation();
  const videoRef = useRef<HTMLVideoElement>(null);
  const [collapsed, setCollapsed] = useState(false);
  const watched = watchers.length > 0;
  // Подключение нового проверяющего — всплывающее уведомление на несколько секунд.
  const [toast, setToast] = useState<string | null>(null);
  const seen = useRef<ReadonlySet<string>>(new Set());
  useEffect(() => {
    const added = watchers.filter((name) => !seen.current.has(name));
    seen.current = new Set(watchers);
    if (added.length === 0) return undefined;
    setToast(added.join(", "));
    const timer = setTimeout(() => setToast(null), 6_000);
    return () => clearTimeout(timer);
  }, [watchers]);
  const rootRef = useRef<HTMLElement>(null);
  const drag = useRef<{ dx: number; dy: number; pointerId: number } | null>(null);
  const [position, setPosition] = useState<Position | null>(storedPosition);
  const [dragging, setDragging] = useState(false);
  // На узком экране окно стоит в потоке страницы (student.css) — перетаскивание не нужно.
  const floating = () => rootRef.current !== null && getComputedStyle(rootRef.current).position === "fixed";

  const moveTo = useCallback((next: Position | null) => {
    const element = rootRef.current;
    const value = next && element ? clamp(next, element) : null;
    setPosition(value);
    return value;
  }, []);

  // Изменение размера окна браузера или сворачивание карточки: окно не уходит за край.
  useEffect(() => {
    const onResize = () => setPosition((current) => (current && rootRef.current ? clamp(current, rootRef.current) : current));
    window.addEventListener("resize", onResize);
    onResize();
    return () => window.removeEventListener("resize", onResize);
  }, [collapsed]);

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || (event.target as HTMLElement).closest("button") || !floating()) return;
    const rect = rootRef.current!.getBoundingClientRect();
    drag.current = { dx: event.clientX - rect.left, dy: event.clientY - rect.top, pointerId: event.pointerId };
    event.currentTarget.setPointerCapture(event.pointerId);
    setDragging(true);
    event.preventDefault();
  };
  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    if (!drag.current || drag.current.pointerId !== event.pointerId) return;
    moveTo({ x: event.clientX - drag.current.dx, y: event.clientY - drag.current.dy });
  };
  const onPointerUp = (event: PointerEvent<HTMLDivElement>) => {
    if (!drag.current || drag.current.pointerId !== event.pointerId) return;
    drag.current = null;
    setDragging(false);
    setPosition((current) => {
      savePosition(current);
      return current;
    });
  };
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!floating() || (event.target as HTMLElement).closest("button")) return;
    const deltas: Record<string, [number, number]> = { ArrowLeft: [-KEY_STEP, 0], ArrowRight: [KEY_STEP, 0], ArrowUp: [0, -KEY_STEP], ArrowDown: [0, KEY_STEP] };
    const delta = deltas[event.key];
    if (!delta) return;
    event.preventDefault();
    const rect = rootRef.current!.getBoundingClientRect();
    savePosition(moveTo({ x: rect.left + delta[0], y: rect.top + delta[1] }));
  };
  const resetPosition = () => {
    setPosition(null);
    savePosition(null);
  };
  const ok = camera === "active" && stream !== null;
  const warn = ok && alerts.length > 0;

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    if (video.srcObject !== stream) video.srcObject = stream;
    if (stream) void video.play().catch(() => undefined);
  }, [stream, collapsed]);

  const alertList = (
    <ul className="self-camera-alerts" aria-label={t("student.selfCam.alerts.label")}>
      {alerts.map((alert) => (
        <li key={alert} className={`self-camera-alert ${alert}`}>
          <Icon name={ALERT_ICONS[alert]} size={16} strokeWidth={2.2} />
          {t(`student.selfCam.alerts.${alert}`)}
        </li>
      ))}
    </ul>
  );

  return (
    <aside
      ref={rootRef}
      className={`self-camera ${ok ? "ok" : "attention"}${warn ? " alerting" : ""}${watched ? " watched" : ""}${collapsed ? " collapsed" : ""}${dragging ? " dragging" : ""}${position ? " moved" : ""}`}
      style={position ? { left: position.x, top: position.y, right: "auto", bottom: "auto" } : undefined}
      aria-label={t("student.selfCam.title")}
    >
      <div
        className="self-camera-head"
        tabIndex={0}
        role="group"
        aria-label={t("student.selfCam.move")}
        title={t("student.selfCam.move")}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
        onKeyDown={onKeyDown}
        onDoubleClick={resetPosition}
      >
        <span className="self-camera-title">{t("student.selfCam.title")}</span>
        {watched && (
          <span className="self-camera-watched" title={t("student.live.text", { names: watchers.join(", ") })}>
            <span className="self-camera-watched-dot" aria-hidden="true" />
            <Icon name="eye" size={13} strokeWidth={2.2} />
            <span className="self-camera-watched-text">{t("student.live.badge")}</span>
          </span>
        )}
        <span className="self-camera-state">
          {ok && !warn ? <span className="dot" aria-hidden="true" /> : <Icon name="warning" size={14} strokeWidth={2.2} />}
          {warn ? t("student.selfCam.attention") : ok ? t("student.selfCam.ok") : camera === "starting" ? t("student.selfCam.starting") : t("student.selfCam.attention")}
        </span>
        <button
          type="button"
          className="self-camera-toggle"
          aria-expanded={!collapsed}
          aria-label={collapsed ? t("student.selfCam.show") : t("student.selfCam.hide")}
          title={collapsed ? t("student.selfCam.show") : t("student.selfCam.hide")}
          onClick={() => setCollapsed((value) => !value)}
        >
          <Icon name={collapsed ? "chevronDown" : "close"} size={16} />
        </button>
      </div>
      {!collapsed && (
        <div className="self-camera-frame">
          {stream ? (
            <>
              <video ref={videoRef} muted playsInline aria-hidden="true" />
              {warn && alertList}
            </>
          ) : (
            <p className="self-camera-off">
              <Icon name="cameraOff" size={22} />
              {camera === "starting" ? t("student.selfCam.starting") : t("student.selfCam.off")}
            </p>
          )}
        </div>
      )}
      {collapsed && warn && alertList}
      {toast && (
        <div className={`self-camera-toast${position && position.y < 120 ? " below" : ""}`} role="status">
          <Icon name="eye" size={16} strokeWidth={2.2} />
          <span>{t(screenShared ? "student.live.toastScreen" : "student.live.toast", { names: toast })}</span>
        </div>
      )}
      <p className="sr-only" role="status" aria-live="assertive">
        {warn ? alerts.map((alert) => t(`student.selfCam.alerts.${alert}`)).join(". ") : ""}
      </p>
    </aside>
  );
}
