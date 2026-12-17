import { useState } from "react";
import { useTranslation } from "react-i18next";

import { describeError } from "../../lib/errors";
import type { DownloadUrl } from "../../lib/types";
import { Alert } from "../Alert";

interface EvidencePlayerProps {
  /** Готовая ссылка /api/v1/media/<token> (карточка апелляции) либо запрос ссылки по требованию. */
  url?: string | null;
  request?: () => Promise<DownloadUrl>;
  label: string;
  kind: "video" | "image";
}

/**
 * Встроенный просмотр evidence/снимка с того же origin (CSP media-src 'self'): ссылка
 * короткоживущая и выдаётся по кнопке — каждое открытие аудируется сервером.
 */
export function EvidencePlayer({ url, request, label, kind }: EvidencePlayerProps) {
  const { t } = useTranslation();
  const [source, setSource] = useState<string | null>(url ?? null);
  const [open, setOpen] = useState(Boolean(url) && kind === "image");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  const load = async () => {
    setError(null);
    if (!request) {
      setOpen(true);
      return;
    }
    setBusy(true);
    try {
      const link = await request();
      setSource(link.url);
      setOpen(true);
    } catch (cause) {
      setError(cause);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="evidence-player">
      {!open ? (
        <button type="button" className="secondary small" onClick={() => void load()} disabled={busy || (!request && !source)}>
          {busy ? t("common.loading") : kind === "video" ? t("monitoring.evidence.play") : t("monitoring.evidence.showPhoto")}
          <span className="sr-only"> {label}</span>
        </button>
      ) : (
        source && (
          <figure className="media-frame">
            {kind === "video" ? (
              <video controls preload="metadata" src={source} aria-label={label} onError={() => request && setOpen(false)} />
            ) : (
              <img src={source} alt={label} />
            )}
            <figcaption>
              <a href={`${source}?download=1`} download>
                {t("monitoring.evidence.download")}
              </a>{" "}
              <button type="button" className="link" onClick={() => setOpen(false)}>
                {t("monitoring.evidence.hide")}
              </button>
            </figcaption>
          </figure>
        )
      )}
      {error !== null && <Alert tone="error">{describeError(error, t)}</Alert>}
    </div>
  );
}
