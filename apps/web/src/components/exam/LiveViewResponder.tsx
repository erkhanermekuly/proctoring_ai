import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { SESSION_MESSAGE_EVENT } from "../../hooks/useExamSession";
import { LiveResponder, parseLiveSignal, type LiveStreams } from "../../lib/liveView";
import type { SocketMessage } from "../../lib/sessionSocket";
import { isServerAssisted, watchAttemptPolicy } from "../../proctoring/sessionPolicy";
import { Icon } from "../Icon";

interface LiveViewResponderProps {
  sessionId: string;
  screenState: string;
  cameraState: string;
  getStreams: () => LiveStreams;
  /** Кто сейчас смотрит (ФИО проверяющих): окно «Ваша камера» показывает это прямо на видео. */
  onViewers?: (names: string[]) => void;
}

/**
 * Answers a proctor's live-view request with the camera (and shared screen) that proctoring
 * already uses; the video goes directly to the proctor and is not recorded. While someone watches,
 * the student sees who — the view is never hidden from them.
 */
export function LiveViewResponder({ sessionId, getStreams, onViewers, cameraState, screenState }: LiveViewResponderProps) {
  const { t } = useTranslation();
  const [viewers, setViewers] = useState<string[]>([]);
  const active = useRef<LiveResponder | null>(null);
  const streamsRef = useRef(getStreams);
  streamsRef.current = getStreams;
  const viewersRef = useRef(onViewers);
  viewersRef.current = onViewers;

  const [allowed, setAllowed] = useState(() => isServerAssisted(sessionId));
  useEffect(() => {
    setAllowed(isServerAssisted(sessionId));
    return watchAttemptPolicy(sessionId, () => setAllowed(isServerAssisted(sessionId)));
  }, [sessionId]);

  useEffect(() => {
    // LOCAL_ONLY: запросы просмотра не слушаются, соединение WebRTC не создаётся.
    if (!allowed) {
      setViewers([]);
      viewersRef.current?.([]);
      return;
    }
    const responder = new LiveResponder(sessionId, () => streamsRef.current(), (names) => {
      setViewers(names);
      viewersRef.current?.(names);
    });
    active.current = responder;
    const onMessage = (event: Event) => {
      const detail = (event as CustomEvent<{ sessionId: string; message: SocketMessage }>).detail;
      if (detail?.sessionId !== sessionId || detail.message.type !== "live.signal") return;
      const signal = parseLiveSignal(detail.message.payload);
      if (signal) void responder.handle(signal).catch(() => undefined);
    };
    window.addEventListener(SESSION_MESSAGE_EVENT, onMessage);
    return () => {
      window.removeEventListener(SESSION_MESSAGE_EVENT, onMessage);
      active.current = null;
      responder.closeAll();
    };
  }, [sessionId, allowed]);

  useEffect(() => {
    active.current?.refreshStreams();
  }, [cameraState, screenState]);

  if (viewers.length === 0) return null;
  return (
    <div className="live-watch-notice" role="status">
      <span className="live-watch-icon" aria-hidden="true">
        <Icon name="eye" size={20} />
      </span>
      <div>
        <b>{t(screenState === "active" ? "student.live.titleScreen" : "student.live.title")}</b>
        <p>{t("student.live.text", { names: viewers.join(", ") })}</p>
      </div>
    </div>
  );
}
