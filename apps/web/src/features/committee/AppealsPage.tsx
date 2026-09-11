/** Отдельная страница апелляций комиссии (ТЗ §4): тот же список решений, что и во вкладке «Апелляции». */
import { useTranslation } from 'react-i18next';
import { AppealsBoard } from '@/features/proctor/CommitteePage';
import { PageHeader } from '@/shared/ui/Card';

export function CommitteeAppealsPage() {
  const { t } = useTranslation(['proctor', 'common']);
  return (
    <div className="page">
      <PageHeader title={t('committee.appeals')} subtitle={t('committee.subtitle')} />
      <AppealsBoard />
    </div>
  );
}
