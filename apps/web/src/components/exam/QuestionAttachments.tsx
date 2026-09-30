import { useState } from "react";
import { useTranslation } from "react-i18next";

import type { DeliveryAttachment } from "../../lib/types/delivery";

interface QuestionAttachmentsProps {
  attachments: DeliveryAttachment[];
  number: number;
  /** Links expire with the attempt; a failed image asks for a fresh session payload. */
  onReload?: () => void;
}

/** Images and documents attached to a question (same-origin media links). */
export function QuestionAttachments({ attachments, number, onReload }: QuestionAttachmentsProps) {
  const { t } = useTranslation();
  const [failed, setFailed] = useState<Record<string, boolean>>({});
  if (attachments.length === 0) return null;
  return (
    <section className="question-attachments" aria-label={t("delivery.attachments.label")}>
      {attachments.map((attachment, index) => {
        const isImage = attachment.media_type.startsWith("image/");
        if (failed[attachment.url]) {
          return (
            <p key={attachment.id} className="form-error attachment-failed">
              {t("delivery.attachments.failed")}{" "}
              {onReload && (
                <button type="button" className="link" onClick={onReload}>
                  {t("delivery.attachments.reload")}
                </button>
              )}
            </p>
          );
        }
        return isImage ? (
          <figure key={attachment.id} className="attachment-figure">
            <img
              src={attachment.url}
              alt={t("delivery.attachments.image", { index: index + 1, number })}
              loading="lazy"
              onError={() => setFailed((current) => ({ ...current, [attachment.url]: true }))}
            />
            <figcaption>{attachment.filename}</figcaption>
          </figure>
        ) : (
          <p key={attachment.id} className="attachment-link">
            <a href={attachment.url} target="_blank" rel="noopener noreferrer">
              {t("delivery.attachments.open", { name: attachment.filename })}
            </a>
          </p>
        );
      })}
    </section>
  );
}
