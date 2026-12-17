import { FILL, OUTLINE, opticalStroke, type Glyph, type IconName } from "./paths";

export type { IconName } from "./paths";
export type IconVariant = "outline" | "fill";

export interface IconProps {
  name: IconName;
  /** Сторона квадрата в px; по умолчанию 20. */
  size?: number;
  /** Толщина штриха в единицах сетки 24; без значения подбирается под размер (оптический вес). */
  strokeWidth?: number;
  /** `fill` — заливочное начертание (активный раздел, выбранное состояние), иначе контур. */
  variant?: IconVariant;
  className?: string;
  /** Доступное имя, когда иконка — единственное содержимое элемента управления. */
  label?: string;
}

function parts(glyph: Glyph) {
  return typeof glyph === "string" ? [{ d: glyph }] : glyph;
}

export function Icon({ name, size = 20, strokeWidth, variant = "outline", className, label }: IconProps) {
  const glyph = (variant === "fill" && FILL[name]) || OUTLINE[name];
  const width = strokeWidth ?? opticalStroke(size);
  return (
    <svg
      className={className ? `icon icon-${name} ${className}` : `icon icon-${name}`}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={width}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden={label ? undefined : true}
      role={label ? "img" : undefined}
      aria-label={label}
      focusable="false"
      data-variant={variant}
    >
      {parts(glyph).map((part, index) =>
        part.fill ? (
          <path
            key={index}
            d={part.d}
            fill={part.knock ? "var(--icon-knockout, #fff)" : "currentColor"}
            stroke="none"
            fillRule={part.evenodd ? "evenodd" : undefined}
          />
        ) : part.knock ? (
          <path key={index} d={part.d} stroke="var(--icon-knockout, #fff)" />
        ) : (
          <path key={index} d={part.d} />
        ),
      )}
    </svg>
  );
}
