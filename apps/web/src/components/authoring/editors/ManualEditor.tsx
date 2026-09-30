import { useId } from "react";
import { useTranslation } from "react-i18next";

import type { EditorProps } from "./EditorProps";

/** SHORT_TEXT, ESSAY, IMAGE_FILE: graded manually; no correct answer is stored. */
export function ManualEditor({ draft, onChange, disabled }: EditorProps) {
  const { t } = useTranslation();
  const placeholderId = useId();
  return (
    <div className="editor-block">
      <p className="principle-inline">{t(`authoring.editor.manualNote.${draft.type}`)}</p>
      {draft.type !== "IMAGE_FILE" && (
        <div className="field">
          <label htmlFor={placeholderId}>{t("authoring.editor.placeholder")}</label>
          <input
            id={placeholderId}
            value={draft.placeholder}
            maxLength={200}
            onChange={(event) => onChange({ ...draft, placeholder: event.target.value })}
            disabled={disabled}
          />
        </div>
      )}
    </div>
  );
}
