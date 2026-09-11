/** Универсальный рендер JSON-структур отчётов (ключ/значение, таблицы) — схема отчётов частично свободная (dict[str, Any]). */
import { useTranslation } from 'react-i18next';
import { fmtDateTime } from '@/shared/utils/format';

type Row = Record<string, unknown>;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/;

export function fmtValue(v: unknown, t: (k: string) => string): string {
  if (v === null || v === undefined || v === '') return '—';
  if (typeof v === 'boolean') return v ? t('common:common.yes') : t('common:common.no');
  if (typeof v === 'number') return Number.isInteger(v) ? String(v) : v.toFixed(3).replace(/\.?0+$/, '');
  if (typeof v === 'string') return ISO.test(v) ? fmtDateTime(v) : v;
  if (Array.isArray(v)) return v.every((x) => typeof x !== 'object') ? v.map(String).join(', ') : JSON.stringify(v);
  return JSON.stringify(v);
}

export function KeyValues({ data, labelFor }: { data: Row; labelFor?: (k: string) => string }) {
  const { t } = useTranslation(['teacher', 'common']);
  const entries = Object.entries(data).filter(([, v]) => v === null || typeof v !== 'object' || (Array.isArray(v) && v.every((x) => typeof x !== 'object')));
  if (entries.length === 0) return null;
  return (
    <dl className="grid grid--3 small">
      {entries.map(([k, v]) => (
        <div key={k}>
          <dt className="muted">{labelFor ? labelFor(k) : k}</dt>
          <dd>{fmtValue(v, t)}</dd>
        </div>
      ))}
    </dl>
  );
}

export function GenericTable({ rows, labelFor, caption }: { rows: Row[]; labelFor?: (k: string) => string; caption: string }) {
  const { t } = useTranslation(['teacher', 'common']);
  if (rows.length === 0) return <p className="muted small">{t('common:common.empty')}</p>;
  const keys = [...new Set(rows.slice(0, 5).flatMap((r) => Object.keys(r)))].filter((k) => rows.some((r) => r[k] === null || typeof r[k] !== 'object' || Array.isArray(r[k])));
  return (
    <div className="table-wrap">
      <table className="table small">
        <caption className="sr-only">{caption}</caption>
        <thead>
          <tr>
            {keys.map((k) => (
              <th key={k} scope="col">
                {labelFor ? labelFor(k) : k}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={String(r.id ?? r.session_id ?? r.question_id ?? r.detector ?? i)}>
              {keys.map((k) => (
                <td key={k}>{fmtValue(r[k], t)}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** Раскладывает произвольный объект отчёта: скаляры → KeyValues, массивы объектов → таблица, словарь словарей → таблица с колонкой key. */
export function GenericReport({ data, labelFor }: { data: Row; labelFor: (k: string) => string }) {
  const sections = Object.entries(data).filter(([, v]) => v && typeof v === 'object' && !(Array.isArray(v) && v.every((x) => typeof x !== 'object')));
  return (
    <div className="stack">
      <KeyValues data={data} labelFor={labelFor} />
      {sections.map(([k, v]) => {
        let rows: Row[] | null = null;
        let kv: Row | null = null;
        if (Array.isArray(v)) rows = v as Row[];
        else {
          const obj = v as Row;
          const vals = Object.values(obj);
          if (vals.length > 0 && vals.every((x) => x && typeof x === 'object' && !Array.isArray(x))) rows = Object.entries(obj).map(([key, val]) => ({ key, ...(val as Row) }));
          else kv = obj;
        }
        return (
          <section key={k}>
            <h3 className="small">{labelFor(k)}</h3>
            {rows && <GenericTable rows={rows} labelFor={labelFor} caption={labelFor(k)} />}
            {kv && <GenericReport data={kv} labelFor={labelFor} />}
          </section>
        );
      })}
    </div>
  );
}
