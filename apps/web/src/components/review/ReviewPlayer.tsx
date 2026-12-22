import { useTranslation } from "react-i18next";

import type { Evidence, Incident } from "../../lib/types";
import { Icon } from "../Icon";
import { EvidencePlayer } from "../monitoring/EvidencePlayer";
import { requestEvidenceUrl } from "../monitoring/monitoringApi";
import { formatOffset, laneOf, toMillis } from "./reviewModel";

interface ReviewPlayerProps {
  sessionId: string;
  incident: Incident | null;
  clip: Evidence | null;
  origin: number | null;
  /** Профиль попытки не передаёт видео на сервер: отсутствие клипа — не пропуск. */
  noMedia?: boolean;
}

/**
 * Область записи выбранного события: видеофрагмент (ссылка выдаётся по кнопке, каждое открытие
 * аудируется) либо честное состояние «записи нет».
 */
export function ReviewPlayer({ sessionId, incident, clip, origin, noMedia = false }: ReviewPlayerProps) {
  const { t } = useTranslation();
  const start = incident ? toMillis(incident.started_at) : null;
  const clipStart = clip ? toMillis(clip.started_at) : null;
  const chipTime = clipStart ?? start;
  return (
    <div className="review-player">
      {incident && chipTime !== null && origin !== null && (
        <span className="player-chip">
          {t("review.player.chip", { lane: t(`review.timeline.lanes.${laneOf(incident.primary_event_type)}`), time: formatOffset(chipTime, origin) })}
        </span>
      )}
      {!incident ? (
        <div className="player-empty">
          <Icon name="review" size={28} />
          <p>{t("review.player.noSelection")}</p>
        </div>
      ) : clip && clip.status === "AVAILABLE" ? (
        <div className="player-video">
          <EvidencePlayer
            key={clip.id}
            kind="video"
            label={t("review.player.clip", { time: chipTime !== null && origin !== null ? formatOffset(chipTime, origin) : "", seconds: Math.round(clip.duration_ms / 1000) })}
            request={() => requestEvidenceUrl(sessionId, clip.id)}
          />
        </div>
      ) : (
        <div className="player-empty">
          <Icon name="cameraOff" size={28} />
          <b>{clip ? t("review.player.clipPending") : t(noMedia ? "review.player.notRequired" : "review.player.noClip")}</b>
          {!clip && <p>{t(noMedia ? "review.player.notRequiredHint" : "review.player.noClipHint")}</p>}
        </div>
      )}
    </div>
  );
}
