/** Индикатор этапов подготовки к экзамену (ТЗ §35: SYSTEM_CHECK → IDENTITY_CHECK → READY → IN_PROGRESS). */
import { useTranslation } from 'react-i18next';
import { Icon, type IconName } from '@/shared/ui/Icon';

export interface Step { key: string; label: string; icon: IconName }

export function Stepper({ steps, current }: { steps: Step[]; current: string }) {
  const { t } = useTranslation(['student']);
  const activeIndex = steps.findIndex((s) => s.key === current);
  return (
    <ol className="stepper" aria-label={t('flow.steps.exam')}>
      {steps.map((s, i) => {
        const state = i < activeIndex ? 'done' : i === activeIndex ? 'current' : 'todo';
        return (
          <li key={s.key} className={`stepper__item stepper__item--${state}`} aria-current={state === 'current' ? 'step' : undefined}>
            <span className="stepper__mark">{state === 'done' ? <Icon name="check" size={15} /> : <Icon name={s.icon} size={15} />}</span>
            <span className="stepper__label">{s.label}</span>
          </li>
        );
      })}
    </ol>
  );
}
