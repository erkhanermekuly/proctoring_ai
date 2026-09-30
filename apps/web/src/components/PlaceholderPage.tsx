import { useTranslation } from "react-i18next";

import { EmptyState } from "./EmptyState";
import { PageHeader } from "./PageHeader";

/** Временная страница раздела, который ещё наполняется. */
export function PlaceholderPage({ titleKey }: { titleKey: string }) {
  const { t } = useTranslation();
  return (
    <>
      <PageHeader eyebrow={t("app.brand")} title={t(titleKey)} />
      <EmptyState text={t("common.comingSoon")} />
    </>
  );
}
