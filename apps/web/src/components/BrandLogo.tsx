import { useId } from "react";

/**
 * Эмблема «Proctoring AI»: щит, рамка распознавания лица, силуэт и «пиксели» ИИ (векторная копия
 * логотипа, прозрачный фон). Декоративная (aria-hidden): название бренда всегда рядом текстом.
 * Та же эмблема — public/favicon.svg.
 */
export function BrandMark({ size = 32, className = "" }: { size?: number; className?: string }) {
  const id = useId().replace(/:/g, "");
  const blue = `brand-blue-${id}`;
  const navy = `brand-navy-${id}`;
  return (
    <svg className={`brand-logo ${className}`.trim()} width={size} height={size} viewBox="0 0 100 100" aria-hidden="true" focusable="false">
      <defs>
        <linearGradient id={blue} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#1e90ff" />
          <stop offset="1" stopColor="#0a3fd6" />
        </linearGradient>
        <linearGradient id={navy} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#2a4a8c" />
          <stop offset="1" stopColor="#14214d" />
        </linearGradient>
      </defs>
      {/* Щит: справа снизу разомкнут — там «пиксели». */}
      <path
        d="M86 56V24q0-3-3-4L52 8.6q-2-.8-4 0L17 20q-3 1-3 4v24c0 22 15 37 36 44.5l10-4"
        fill="none"
        stroke={`url(#${blue})`}
        strokeWidth="8.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <g fill={`url(#${blue})`}>
        <rect x="78.5" y="59.5" width="9" height="9" rx="1.8" />
        <rect x="69.5" y="69" width="9" height="9" rx="1.8" />
        <rect x="60.5" y="78.5" width="9" height="9" rx="1.8" />
      </g>
      {/* Рамка распознавания лица. */}
      <path
        d="M31 34v-6a3 3 0 0 1 3-3h6M60 25h6a3 3 0 0 1 3 3v6M69 52v6a3 3 0 0 1-3 3h-4M38 61h-4a3 3 0 0 1-3-3v-6"
        fill="none"
        stroke={`url(#${blue})`}
        strokeWidth="3.6"
        strokeLinecap="round"
      />
      {/* Силуэт. */}
      <g fill={`url(#${navy})`}>
        <circle cx="50" cy="39.5" r="11" />
        <path d="M33 70c1.8-10 8.6-15.5 17-15.5s15.2 5.5 17 15.5c-5.2 3.4-10.8 5-17 5s-11.8-1.6-17-5z" />
      </g>
    </svg>
  );
}

/** Название «Proctoring AI»: «Proctoring» тёмным, «AI» фирменным синим (как в логотипе). */
export function BrandName({ name, className = "" }: { name: string; className?: string }) {
  const [main, last] = name.endsWith(" AI") ? [name.slice(0, -3), "AI"] : [name, ""];
  return (
    <b className={`brand-name ${className}`.trim()}>
      {main}
      {last && (
        <>
          {" "}
          <span className="brand-name-accent">{last}</span>
        </>
      )}
    </b>
  );
}
