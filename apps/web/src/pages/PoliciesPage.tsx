import { useState } from "react";
import { useTranslation } from "react-i18next";

import { api } from "../api";
import { Alert } from "../components/Alert";
import { PolicyForm } from "../components/admin/PolicyForm";
import { PolicyList } from "../components/admin/PolicyList";
import { useAsyncData } from "../hooks/useAsyncData";
import { describeError } from "../lib/errors";
import { timeoutSignal } from "../lib/time";
import type { Policy } from "../lib/types";
import "../styles/accounts.css";
import "../styles/admin-panel.css";

/** Proctoring policy versions: the list with activation and the editor of a new version. */
export function PoliciesPage() {
  const { t } = useTranslation();
  const policies = useAsyncData((signal) => api<Policy[]>("/policies", { signal: timeoutSignal(undefined, signal) }), []);
  const [template, setTemplate] = useState<Policy | null>(null);
  return (
    <div className="ap-policies ap-stack">
      <header className="ap-page-head">
        <div className="ap-head-text">
          <h1>{t("policies.title")}</h1>
          <p>{t("policies.intro")}</p>
        </div>
        {template && (
          <div className="page-actions">
            <button type="button" className="secondary" onClick={() => setTemplate(null)}>
              {t("policies.startBlank")}
            </button>
          </div>
        )}
      </header>
      {policies.error !== null && <Alert tone="error">{describeError(policies.error, t)}</Alert>}
      {policies.loading && !policies.data && (
        <p className="muted" role="status">
          {t("common.loading")}
        </p>
      )}
      <PolicyList policies={policies.data ?? []} onChanged={policies.reload} onCopy={setTemplate} />
      <PolicyForm key={template?.id ?? "blank"} template={template} onCreated={policies.reload} />
    </div>
  );
}
