import { useTranslation } from "react-i18next";

export function BrandMark({ size = 32, className = "" }: { size?: number; className?: string }) {
  return (
    <img
      src="/proctoring-ai.png"
      className={`brand-logo ${className}`.trim()}
      width={size}
      height={size}
      alt=""
      aria-hidden="true"
    />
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
