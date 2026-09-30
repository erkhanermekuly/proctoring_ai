import { useState } from "react";
import { useTranslation } from "react-i18next";

import { AppealDetailView } from "../components/appeals/AppealDetailView";
import { AppealQueue } from "../components/appeals/AppealQueue";
import { fetchAppeals } from "../components/appeals/appealsApi";
import { Alert } from "../components/Alert";
import { EmptyState } from "../components/EmptyState";
import { PageHeader } from "../components/PageHeader";
import { usePolling } from "../components/monitoring/usePolling";
import { useAsyncData } from "../hooks/useAsyncData";
import { describeError } from "../lib/errors";
import "../styles/proctoring.css";

const PAGE = 50;

/** Апелляции для комиссии (appeals.resolve): очередь, карточка, решение. */
export function AppealsPage() {
  const { t } = useTranslation();
  const [status, setStatus] = useState("OPEN");
  const [selected, setSelected] = useState<string | null>(null);
  const appeals = useAsyncData((signal) => fetchAppeals(status, PAGE, signal), [status]);
  usePolling(appeals.reload, 30_000);
  const items = appeals.data?.items ?? [];
  return (
    <>
      <PageHeader eyebrow={t("appeals.eyebrow")} title={t("appeals.title")} intro={t("appeals.intro")} />
      {appeals.error !== null && <Alert tone="error">{describeError(appeals.error, t)}</Alert>}
      <div className="appeals-layout">
        <AppealQueue
          appeals={items}
          total={appeals.data?.total ?? items.length}
          selectedId={selected}
          status={status}
          onStatus={(value) => {
            setStatus(value);
            setSelected(null);
          }}
          onSelect={setSelected}
        />
        {selected ? (
          <AppealDetailView key={selected} appealId={selected} onResolved={appeals.reload} />
        ) : (
          <EmptyState text={t("appeals.noSelection")} />
        )}
      </div>
    </>
  );
}
