import type { ReactNode } from "react";

interface PageHeaderProps {
  eyebrow: string;
  title: string;
  intro?: string;
  aside?: ReactNode;
}

export function PageHeader({ eyebrow, title, intro, aside }: PageHeaderProps) {
  return (
    <header className="page-title">
      <div>
        <span className="eyebrow">{eyebrow}</span>
        <h1>{title}</h1>
        {intro && <p>{intro}</p>}
      </div>
      {aside}
    </header>
  );
}
