import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { SESSION_MESSAGE_EVENT } from "../../hooks/useExamSession";
import { LiveResponder, parseLiveSignal, type LiveStreams } from "../../lib/liveView";
import type { SocketMessage } from "../../lib/sessionSocket";
import { Icon } from "../Icon";

interface LiveViewResponderProps {
  sessionId: string;
  getStreams: () => LiveStreams;
}

/**
 * Answers a proctor's live-view request with the camera (and shared screen) that proctoring
 * already uses; the video goes directly to the proctor and is not recorded. While someone watches,
 * the student sees who — the view is never hidden from them.
 */
export function LiveViewResponder({ sessionId, getStreams }: LiveViewResponderProps) {
  const { t } = useTranslation();
  const [viewers, setViewers] = useState<string[]>([]);
  const streamsRef = useRef(getStreams);
  streamsRef.current = getStreams;

  useEffect(() => {
    const responder = new LiveResponder(sessionId, () => streamsRef.current(), setViewers);
    const onMessage = (event: Event) => {
      const detail = (event as CustomEvent<{ sessionId: string; message: SocketMessage }>).detail;
      if (detail?.sessionId !== sessionId || detail.message.type !== "live.signal") return;
      const signal = parseLiveSignal(detail.message.payload);
      if (signal) void responder.handle(signal).catch(() => undefined);
    };
    window.addEventListener(SESSION_MESSAGE_EVENT, onMessage);
    return () => {
      window.removeEventListener(SESSION_MESSAGE_EVENT, onMessage);
      responder.closeAll();
    };
  }, [sessionId]);

  if (viewers.length === 0) return null;
  return (
    <div className="live-watch-notice" role="status">
      <span className="live-watch-icon" aria-hidden="true">
        <Icon name="eye" size={20} />
      </span>
      <div>
        <b>{t("student.live.title")}</b>
        <p>{t("student.live.text", { names: viewers.join(", ") })}</p>
      </div>
    </div>
  );
}
