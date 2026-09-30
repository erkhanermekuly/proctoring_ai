import { useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { isAbortError } from "../../../api";
import { fileProblem, uploadAnswerFile, type FileProblem } from "../../../lib/answerFiles";
import { isFileAnswer } from "../../../lib/answers";
import { describeError } from "../../../lib/errors";
import { formatBytes } from "../../../lib/format";
import type { QuestionInputProps } from "./QuestionInputProps";

interface Preview {
  fileId: string;
  url: string;
}

/**
 * IMAGE_FILE: the file is uploaded first (`PUT …/answers/{question_id}/file`, progress and
 * retry), then the returned `{file_id, name, size, type, sha256}` becomes the answer value.
 */
export function FileQuestion({ question, value, onChange, labelId, number, disabled, sessionId, limits }: QuestionInputProps) {
  const { t, i18n } = useTranslation();
  const inputId = useId();
  const hintId = useId();
  const [file, setFile] = useState<File | null>(null);
  const [progress, setProgress] = useState<number | null>(null);
  const [problem, setProblem] = useState<FileProblem>(null);
  const [error, setError] = useState<unknown>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  const controller = useRef<AbortController | null>(null);
  const current = isFileAnswer(value) ? value : null;
  const maxBytes = limits.answer_file_max_bytes;
  const maxSize = formatBytes(maxBytes, i18n.language);

  useEffect(
    () => () => {
      controller.current?.abort();
    },
    [],
  );
  useEffect(() => {
    if (!preview) return;
    return () => URL.revokeObjectURL(preview.url);
  }, [preview]);

  const upload = async (selected: File) => {
    controller.current?.abort();
    const own = new AbortController();
    controller.current = own;
    setError(null);
    setProgress(0);
    try {
      const uploaded = await uploadAnswerFile(sessionId, question.id, selected, {
        signal: own.signal,
        onProgress: (fraction) => setProgress(fraction),
      });
      if (own.signal.aborted) return;
      setPreview(selected.type.startsWith("image/") ? { fileId: uploaded.file_id, url: URL.createObjectURL(selected) } : null);
      setFile(null);
      onChange(uploaded);
    } catch (cause) {
      if (own.signal.aborted || isAbortError(cause)) return;
      setError(cause);
    } finally {
      // Unmount aborts the upload: no state updates afterwards.
      if (controller.current === own && !own.signal.aborted) {
        controller.current = null;
        setProgress(null);
      }
    }
  };

  const choose = (selected: File | undefined) => {
    if (!selected) return;
    const issue = fileProblem(selected, maxBytes);
    setProblem(issue);
    setError(null);
    if (issue) return;
    setFile(selected);
    void upload(selected);
  };

  const busy = progress !== null;
  const shownPreview = current && preview?.fileId === current.file_id ? preview.url : null;

  return (
    <div className="file-answer">
      <label htmlFor={inputId} className="sr-only">
        {t("questions.answerLabel", { number })}
      </label>
      <input
        id={inputId}
        type="file"
        accept="image/png,image/jpeg,image/webp,application/pdf"
        aria-describedby={`${labelId} ${hintId}`}
        disabled={disabled || busy}
        onChange={(event) => {
          choose(event.target.files?.[0]);
          event.target.value = "";
        }}
      />
      <p id={hintId} className="muted small-text">
        {t("delivery.file.hint", { size: maxSize })}
      </p>
      {busy && (
        <div className="file-progress">
          <progress max={1} value={progress ?? 0} aria-label={t("delivery.file.progressLabel")} />
          <span aria-live="polite">{t("delivery.file.uploading", { percent: Math.round((progress ?? 0) * 100) })}</span>
        </div>
      )}
      {problem && (
        <p role="alert" className="form-error">
          {problem === "type" ? t("delivery.file.errorType") : t("delivery.file.errorSize", { size: maxSize })}
        </p>
      )}
      {error !== null && (
        <div role="alert" className="form-error file-error">
          <span>{t("delivery.file.failed", { message: describeError(error, t) })}</span>
          {file && (
            <button type="button" className="secondary small" onClick={() => void upload(file)} disabled={disabled}>
              {t("delivery.file.retry")}
            </button>
          )}
        </div>
      )}
      {current && (
        <div className="file-meta">
          {shownPreview && <img className="file-preview" src={shownPreview} alt={t("delivery.file.previewAlt", { name: current.name })} />}
          <p>{t("delivery.file.uploaded", { name: current.name, size: formatBytes(current.size, i18n.language) })}</p>
          <button type="button" className="secondary small" onClick={() => onChange(null)} disabled={disabled || busy}>
            {t("questions.fileRemove")}
          </button>
        </div>
      )}
    </div>
  );
}
