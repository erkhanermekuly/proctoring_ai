import { useTranslation } from "react-i18next";

/**
 * Знак платформы — «ботагөз»: ромб с четырьмя рогами и зрачком. По правилам Carbon знак плоский и
 * одноцветный (`currentColor`): белый в тёмной шапке, тёмный на светлом фоне. Декоративный
 * (aria-hidden): название продукта всегда рядом текстом. Та же форма — public/favicon.svg.
 */
export function BrandMark({ size = 32, className = "" }: { size?: number; className?: string }) {
  const horn = "M50 50V33c0-7-6-10-9-6-2.5 3.5 1 7 4 5";
  return (
    <svg className={`brand-logo ${className}`.trim()} width={size} height={size} viewBox="0 0 100 100" aria-hidden="true" focusable="false">
      <path d="M50 5 95 50 50 95 5 50z" fill="none" stroke="currentColor" strokeWidth="9" strokeLinejoin="miter" />
      <g fill="none" stroke="currentColor" strokeWidth="6" strokeLinecap="square" strokeLinejoin="miter">
        {[0, 90, 180, 270].map((deg) => (
          <path key={deg} d={horn} transform={`rotate(${deg} 50 50)`} />
        ))}
      </g>
      <rect x="42" y="42" width="16" height="16" fill="currentColor" transform="rotate(45 50 50)" />
    </svg>
  );
}

/**
 * Название продукта в шапке, как в Carbon UI Shell: префикс обычным начертанием, название —
 * полужирным («Proctoring AI» → «Proctoring» 600 + «AI» 400). Подпись — только на входе.
 */
export function BrandName({ name, className = "", caption = false }: { name: string; className?: string; caption?: boolean }) {
  const { t } = useTranslation();
  const [main, last] = name.endsWith(" AI") ? [name.slice(0, -3), "AI"] : [name, ""];
  return (
    <b className={`brand-name ${className}`.trim()}>
      <span className="brand-name-title">
        {main}
        {last && (
          <>
            {" "}
            <span className="brand-name-accent">{last}</span>
          </>
        )}
      </span>
      {caption && <span className="brand-name-caption">{t("brand.caption")}</span>}
    </b>
  );
}
