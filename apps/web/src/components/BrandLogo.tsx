import { useId } from "react";

/**
 * Знак платформы — «ботагөз» (глаз верблюжонка): ромб с четырьмя рогами внутри (төрт құлақ)
 * и золотым зрачком. В орнаменте ботагөз означает зоркий, внимательный взгляд — то, чем
 * занимается прокторинг. Декоративный (aria-hidden): название бренда всегда рядом текстом.
 * Та же эмблема — public/favicon.svg.
 */
export function BrandMark({ size = 32, className = "" }: { size?: number; className?: string }) {
  const id = useId().replace(/:/g, "");
  const kok = `brand-kok-${id}`;
  const gold = `brand-gold-${id}`;
  const horn = "M50 50V33c0-7-6-10-9-6-2.5 3.5 1 7 4 5";
  return (
    <svg className={`brand-logo ${className}`.trim()} width={size} height={size} viewBox="0 0 100 100" aria-hidden="true" focusable="false">
      <defs>
        <linearGradient id={kok} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#35a3ba" />
          <stop offset="1" stopColor="#085c6e" />
        </linearGradient>
        <linearGradient id={gold} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#e9c96a" />
          <stop offset="1" stopColor="#c3952a" />
        </linearGradient>
      </defs>
      <path d="M50 5 95 50 50 95 5 50z" fill="none" stroke={`url(#${kok})`} strokeWidth="9" strokeLinejoin="round" />
      <g fill="none" stroke={`url(#${kok})`} strokeWidth="5.5" strokeLinecap="round" strokeLinejoin="round">
        {[0, 90, 180, 270].map((deg) => (
          <path key={deg} d={horn} transform={`rotate(${deg} 50 50)`} />
        ))}
      </g>
      <circle cx="50" cy="50" r="9" fill={`url(#${gold})`} />
    </svg>
  );
}

/** Название «Proctoring AI»: «Proctoring» чернилами, «AI» цветом действия (көк). */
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
