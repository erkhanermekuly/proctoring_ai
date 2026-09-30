import { useEffect, useId, useState } from "react";
import { useTranslation } from "react-i18next";

import { QUESTION_TYPES } from "../../lib/types";

export interface QuestionFilterValues {
  q: string;
  type: string;
  tag: string;
  includeInactive: boolean;
}

interface QuestionFiltersProps {
  value: QuestionFilterValues;
  onChange: (value: QuestionFilterValues) => void;
}

/** Text search and tag are applied after a short pause; type and "deleted" immediately. */
export function QuestionFilters({ value, onChange }: QuestionFiltersProps) {
  const { t } = useTranslation();
  const searchId = useId();
  const typeId = useId();
  const tagId = useId();
  const [q, setQ] = useState(value.q);
  const [tag, setTag] = useState(value.tag);

  useEffect(() => {
    const timer = setTimeout(() => {
      if (q.trim() !== value.q || tag.trim() !== value.tag) onChange({ ...value, q: q.trim(), tag: tag.trim() });
    }, 350);
    return () => clearTimeout(timer);
  }, [q, tag, value, onChange]);

  return (
    <div className="filters question-filters" role="search" aria-label={t("authoring.questions.filters")}>
      <div className="field">
        <label htmlFor={searchId}>{t("authoring.questions.search")}</label>
        <input id={searchId} type="search" value={q} onChange={(event) => setQ(event.target.value)} autoComplete="off" />
      </div>
      <div className="field">
        <label htmlFor={typeId}>{t("authoring.questions.type")}</label>
        <select id={typeId} value={value.type} onChange={(event) => onChange({ ...value, type: event.target.value })}>
          <option value="">{t("authoring.questions.allTypes")}</option>
          {QUESTION_TYPES.map((type) => (
            <option key={type} value={type}>
              {t(`questions.types.${type}`)}
            </option>
          ))}
        </select>
      </div>
      <div className="field">
        <label htmlFor={tagId}>{t("authoring.questions.tag")}</label>
        <input id={tagId} value={tag} onChange={(event) => setTag(event.target.value)} autoComplete="off" />
      </div>
      <label className="choice compact">
        <input type="checkbox" checked={value.includeInactive} onChange={(event) => onChange({ ...value, includeInactive: event.target.checked })} />
        <span>{t("authoring.questions.includeDeleted")}</span>
      </label>
    </div>
  );
}
