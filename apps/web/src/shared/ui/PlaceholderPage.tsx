import { useTranslation } from 'react-i18next';
import { PageHeader } from './Card';

export function PlaceholderPage({ section }: { section: string }) {
  const { t } = useTranslation();
  return (
    <div className="page">
      <PageHeader title={t(`nav.${section}`, { defaultValue: section })} />
      <p className="muted">{t('common.loading')}</p>
    </div>
  );
}
