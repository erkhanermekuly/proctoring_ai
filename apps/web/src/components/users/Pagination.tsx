import { useTranslation } from "react-i18next";

interface PaginationProps {
  total: number;
  limit: number;
  offset: number;
  onChange: (offset: number) => void;
  label: string;
}

/** Previous/next pagination with a "shown X–Y of Z" status (server-side `total`). */
export function Pagination({ total, limit, offset, onChange, label }: PaginationProps) {
  const { t } = useTranslation();
  if (total <= 0) return null;
  const first = offset + 1;
  const last = Math.min(total, offset + limit);
  return (
    <nav className="pagination" aria-label={label}>
      <button type="button" className="secondary small" onClick={() => onChange(Math.max(0, offset - limit))} disabled={offset === 0}>
        <span aria-hidden="true">←</span> {t("pagination.previous")}
      </button>
      <span role="status">{t("pagination.range", { first, last, total })}</span>
      <button type="button" className="secondary small" onClick={() => onChange(offset + limit)} disabled={last >= total}>
        {t("pagination.next")} <span aria-hidden="true">→</span>
      </button>
    </nav>
  );
}
