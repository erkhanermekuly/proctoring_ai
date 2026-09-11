import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

/** Простой JSON-редактор с валидацией (для конфигураций политик, профилей, интеграций). */
export function JsonEditor({ value, onChange, rows = 10, label, id }: { value: unknown; onChange: (v: unknown) => void; rows?: number; label: string; id: string }) {
  const { t } = useTranslation('admin');
  const [text, setText] = useState(() => JSON.stringify(value ?? {}, null, 2));
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    setText(JSON.stringify(value ?? {}, null, 2));
  }, [value]);
  return (
    <div className={`field ${error ? 'field--error' : ''}`}>
      <label htmlFor={id} className="field__label">
        {label}
      </label>
      <textarea
        id={id}
        rows={rows}
        className="mono small"
        value={text}
        onChange={(e) => {
          setText(e.target.value);
          try {
            onChange(JSON.parse(e.target.value));
            setError(null);
          } catch {
            setError(t('common.jsonInvalid'));
          }
        }}
        spellCheck={false}
      />
      {error && <div className="field__error">{error}</div>}
    </div>
  );
}
