import { useTranslation } from "react-i18next";

interface ItemRowControlsProps {
  /** Visible item text for accessible button names ("Move up: Alpha"). */
  label: string;
  index: number;
  count: number;
  onMove?: (from: number, to: number) => void;
  onRemove?: () => void;
  removeDisabled?: boolean;
  disabled?: boolean;
}

/** Keyboard-accessible move up / move down / remove buttons for editable lists. */
export function ItemRowControls({ label, index, count, onMove, onRemove, removeDisabled, disabled }: ItemRowControlsProps) {
  const { t } = useTranslation();
  const name = label.trim() || t("authoring.editor.itemNumber", { number: index + 1 });
  return (
    <span className="row-controls">
      {onMove && (
        <>
          <button
            type="button"
            className="icon-button"
            onClick={() => onMove(index, index - 1)}
            disabled={disabled || index === 0}
            aria-label={t("authoring.editor.moveUp", { item: name })}
            title={t("authoring.editor.moveUp", { item: name })}
          >
            <span aria-hidden="true">↑</span>
          </button>
          <button
            type="button"
            className="icon-button"
            onClick={() => onMove(index, index + 1)}
            disabled={disabled || index === count - 1}
            aria-label={t("authoring.editor.moveDown", { item: name })}
            title={t("authoring.editor.moveDown", { item: name })}
          >
            <span aria-hidden="true">↓</span>
          </button>
        </>
      )}
      {onRemove && (
        <button
          type="button"
          className="icon-button"
          onClick={onRemove}
          disabled={disabled || removeDisabled}
          aria-label={t("authoring.editor.remove", { item: name })}
          title={t("authoring.editor.remove", { item: name })}
        >
          <span aria-hidden="true">✕</span>
        </button>
      )}
    </span>
  );
}
