import { useCallback, useEffect, useRef, useState, type MutableRefObject } from "react";
import { useTranslation } from "react-i18next";

import { describeError } from "../../../lib/errors";
import { LiveViewer, liveSupported, type LiveSignal, type ViewerState } from "../../../lib/liveView";
import { Alert } from "../../Alert";
import { Icon } from "../../Icon";

interface LiveViewProps {
  sessionId: string;
  studentName: string;
  /** The panel's session socket is open (signals from the student arrive through it). */
  socketOpen: boolean;
  /** The panel forwards `live.signal` messages of its socket to the handler set here. */
  signalHandler: MutableRefObject<((signal: LiveSignal) => void) | null>;
  /** Changes when the tile's «Смотреть» action asks to start the view at once. */
  autoStartNonce?: number;
}

function Video({ stream, label, className }: { stream: MediaStream; label: string; className: string }) {
  const ref = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    if (ref.current && ref.current.srcObject !== stream) ref.current.srcObject = stream;
  }, [stream]);
  return <video ref={ref} className={className} autoPlay playsInline muted aria-label={label} />;
}

/**
 * Live view of the student's camera and shared screen (WebRTC peer-to-peer). The video is not
 * recorded; the student sees that they are being watched. Audio is not transmitted.
 */
export function LiveView({ sessionId, studentName, socketOpen, signalHandler, autoStartNonce }: LiveViewProps) {
  const { t } = useTranslation();
  const [state, setState] = useState<ViewerState>("idle");
  const [streams, setStreams] = useState<{ camera: MediaStream | null; screen: MediaStream | null }>({ camera: null, screen: null });
  const [error, setError] = useState<unknown>(null);
  const viewer = useRef<LiveViewer | null>(null);

  useEffect(() => {
    signalHandler.current = (signal) => void viewer.current?.handle(signal).catch(() => setState("failed"));
    return () => {
      signalHandler.current = null;
    };
  }, [signalHandler]);

  const stop = useCallback(() => {
    viewer.current?.stop();
    viewer.current = null;
  }, []);

  const start = useCallback(async () => {
    stop();
    setError(null);
    const instance = new LiveViewer(sessionId, { onState: setState, onStreams: setStreams });
    viewer.current = instance;
    try {
      await instance.start();
    } catch (cause) {
      if (viewer.current === instance) {
        viewer.current = null;
        setState("idle");
        setError(cause);
      }
    }
  }, [sessionId, stop]);

  // The session changes (another tile) or the panel closes: the connection is closed.
  useEffect(() => stop, [sessionId, stop]);

  // Each «Смотреть» on a tile starts the view once, as soon as the socket is open.
  const handledNonce = useRef<number | undefined>(undefined);
  useEffect(() => {
    if (!autoStartNonce || !socketOpen || handledNonce.current === autoStartNonce) return;
    handledNonce.current = autoStartNonce;
    if (!viewer.current) void start();
  }, [autoStartNonce, socketOpen, start]);

  const active = state === "connecting" || state === "live";
  const supported = liveSupported();
  return (
    <section className="content-card live-view" data-live-section="watch" aria-labelledby={`live-view-${sessionId}`}>
      <div className="live-view-head">
        <div>
          <h3 id={`live-view-${sessionId}`}>{t("live.camera.title")}</h3>
          <p className="muted small-text">{t("live.camera.hint")}</p>
        </div>
        {active ? (
          <button type="button" className="secondary small" onClick={stop}>
            <Icon name="stop" size={16} />
            {t("live.camera.stop")}
          </button>
        ) : (
          <button type="button" className="btn btn-primary btn-sm" data-live-focus="watch" onClick={() => void start()} disabled={!supported || !socketOpen}>
            <Icon name="camera" size={16} />
            {t("live.camera.start")}
          </button>
        )}
      </div>
      <div className={`live-view-stage state-${state}`}>
        {streams.camera ? (
          <Video stream={streams.camera} className="live-view-camera" label={t("live.camera.cameraOf", { name: studentName })} />
        ) : (
          <div className="live-view-placeholder">
            <Icon name={state === "unavailable" || state === "failed" ? "cameraOff" : "camera"} size={28} />
            <p>{t(`live.camera.state.${supported ? state : "unsupported"}`)}</p>
            {state === "connecting" && <span className="spinner" aria-hidden="true" />}
          </div>
        )}
        {state === "live" && (
          <span className="live-view-chip">
            <span className="pulse-dot red" aria-hidden="true" />
            LIVE
          </span>
        )}
        {streams.screen && <Video stream={streams.screen} className="live-view-screen" label={t("live.camera.screenOf", { name: studentName })} />}
      </div>
      {state === "live" && <p className="muted small-text" role="status">{t("live.camera.state.live")}</p>}
      {error !== null && <Alert tone="error">{describeError(error, t)}</Alert>}
    </section>
  );
}
