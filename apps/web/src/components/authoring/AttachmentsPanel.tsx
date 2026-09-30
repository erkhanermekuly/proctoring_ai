import { useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { sendJson, uploadBody } from "../../lib/exams/http";
import { describeError } from "../../lib/errors";
import { formatBytes } from "../../lib/format";
import type { AttachmentInfo, AuthoringQuestion } from "../../lib/types/exams";
import { Alert } from "../Alert";
import { ConfirmDialog } from "../ConfirmDialog";
import { ATTACHMENT_MAX_BYTES, serverAttachmentLimit } from "./attachmentLimit";
import { useMounted } from "./useMounted";

const IMAGE_TYPES = ["image/png", "image/jpeg", "image/webp", "image/gif"];

interface AttachmentsPanelProps {
  question: AuthoringQuestion;
  onChanged: () => void;
  disabled?: boolean;
}

/** Images of a question: upload (PNG/JPEG/WebP/GIF ≤ 5 MB), preview and removal. */
export function AttachmentsPanel({ question, onChanged, disabled }: AttachmentsPanelProps) {
  const { t, i18n } = useTranslation();
  const inputId = useId();
  const hintId = useId();
  const mounted = useMounted();
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [notice, setNotice] = useState("");
  const [removing, setRemoving] = useState<AttachmentInfo | null>(null);
  // Лимит, который сообщил сервер (413): он может отличаться от значения по умолчанию.
  const [maxBytes, setMaxBytes] = useState(ATTACHMENT_MAX_BYTES);
  const maxSize = formatBytes(maxBytes, i18n.language);

  const upload = async (file: File) => {
    setError(null);
    setNotice("");
    if (!IMAGE_TYPES.includes(file.type)) {
      setNotice(t("authoring.attachments.wrongType"));
      return;
    }
    if (file.size <= 0 || file.size > maxBytes) {
      setNotice(t("authoring.attachments.tooLarge", { size: maxSize }));
      return;
    }
    setBusy(true);
    try {
      await uploadBody(`/questions/${question.id}/attachments`, file);
      if (!mounted.current) return;
      setNotice(t("authoring.attachments.uploaded", { name: file.name }));
      onChanged();
    } catch (cause) {
      if (!mounted.current) return;
      const limit = serverAttachmentLimit(cause);
      if (limit === null) {
        setError(cause);
      } else {
        setMaxBytes(limit);
        setNotice(t("authoring.attachments.tooLarge", { size: formatBytes(limit, i18n.language) }));
      }
    } finally {
      if (mounted.current) setBusy(false);
      if (input.current) input.current.value = "";
    }
  };

  const remove = async () => {
    if (!removing) return;
    setBusy(true);
    setError(null);
    try {
      await sendJson(`/questions/${question.id}/attachments/${removing.id}`, "DELETE");
      if (!mounted.current) return;
      setRemoving(null);
      onChanged();
    } catch (cause) {
      if (mounted.current) {
        setError(cause);
        setRemoving(null);
      }
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  return (
    <section className="editor-block attachments" aria-labelledby={`${inputId}-title`}>
      <h3 id={`${inputId}-title`}>{t("authoring.attachments.title")}</h3>
      {question.attachments.length === 0 && <p className="muted small-text">{t("authoring.attachments.none")}</p>}
      <ul className="attachment-grid">
        {question.attachments.map((item) => (
          <li key={item.id}>
            <figure>
              {item.url ? (
                <img src={item.url} alt={t("authoring.attachments.alt", { name: item.filename })} loading="lazy" />
              ) : (
                <span className="attachment-placeholder" aria-hidden="true">
                  ▣
                </span>
              )}
              <figcaption>
                <span className="attachment-name">{item.filename}</span>
                <small>{formatBytes(item.size_bytes, i18n.language)}</small>
              </figcaption>
            </figure>
            <button
              type="button"
              className="secondary small"
              onClick={() => setRemoving(item)}
              disabled={disabled || busy}
              aria-label={t("authoring.attachments.removeNamed", { name: item.filename })}
            >
              {t("authoring.attachments.remove")}
            </button>
          </li>
        ))}
      </ul>
      {!disabled && (
        <div className="field">
          <label htmlFor={inputId}>{t("authoring.attachments.add")}</label>
          <input
            ref={input}
            id={inputId}
            type="file"
            accept={IMAGE_TYPES.join(",")}
            aria-describedby={hintId}
            disabled={busy}
            onChange={(event) => {
              const file = event.target.files?.[0];
              if (file) void upload(file);
            }}
          />
          <small id={hintId}>{t("authoring.attachments.hint", { size: maxSize })}</small>
        </div>
      )}
      {busy && (
        <p className="muted" role="status">
          {t("common.loading")}
        </p>
      )}
      {notice && <Alert tone="info">{notice}</Alert>}
      {error !== null && <Alert tone="error">{describeError(error, t)}</Alert>}
      <ConfirmDialog
        open={removing !== null}
        title={t("authoring.attachments.removeTitle")}
        confirmLabel={t("authoring.attachments.remove")}
        danger
        busy={busy}
        onConfirm={() => void remove()}
        onCancel={() => setRemoving(null)}
      >
        <p>{t("authoring.attachments.removeText", { name: removing?.filename ?? "" })}</p>
      </ConfirmDialog>
    </section>
  );
}
