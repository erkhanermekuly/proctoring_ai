import { useTranslation } from 'react-i18next';
import { Shanyrak } from './Ornament';

/** Индикатор загрузки: вращающийся шаңырақ — узнаваемый национальный мотив вместо абстрактного круга. */
export function Spinner({ fullscreen, label, size = 40 }: { fullscreen?: boolean; label?: string; size?: number }) {
  const { t } = useTranslation();
  const text = label ?? t('a11y.loading');
  return (
    <div className={fullscreen ? 'spinner-wrap spinner-wrap--full' : 'spinner-wrap'} role="status" aria-live="polite">
      <Shanyrak size={size} spinning />
      {fullscreen ? <span className="spinner-wrap__label">{text}</span> : <span className="sr-only">{text}</span>}
    </div>
  );
}
