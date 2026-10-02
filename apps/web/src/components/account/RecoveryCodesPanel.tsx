import { useId, useState } from "react";
import { useTranslation } from "react-i18next";

import { csvDownload } from "../../lib/lists";
import { Alert } from "../Alert";

interface RecoveryCodesPanelProps {
  codes: string[];
  email: string;
  onDone: () => void;
}

/** One-time display of recovery codes: the server keeps only their hashes. */
export function RecoveryCodesPanel({ codes, email, onDone }: RecoveryCodesPanelProps) {
  const { t } = useTranslation();
  const ids = { saved: useId(), list: useId() };
  const [saved, setSaved] = useState(false);

  const download = () => {
    const header = t("account.recovery.fileHeader", { brand: t("app.brand"), email });
    const text = [header, "", ...codes, ""].join("\r\n");
    csvDownload(new Blob([text], { type: "text/plain;charset=utf-8" }), "recovery-codes.txt");
  };

  return (
    <section className="recovery-codes print-area" aria-labelledby={ids.list}>
      <h3 id={ids.list}>{t("account.recovery.title")}</h3>
      <Alert tone="warning">{t("account.recovery.intro")}</Alert>
      <ol className="code-list" aria-label={t("account.recovery.listLabel")}>
        {codes.map((code) => (
          <li key={code}>
            <code>{code}</code>
          </li>
        ))}
      </ol>
      <div className="button-row no-print">
        <button type="button" className="secondary" onClick={download}>
          {t("account.recovery.download")}
        </button>
        <button type="button" className="secondary" onClick={() => window.print()}>
          {t("account.recovery.print")}
        </button>
      </div>
      <label className="inline-check no-print" htmlFor={ids.saved}>
        <input id={ids.saved} type="checkbox" checked={saved} onChange={(event) => setSaved(event.target.checked)} />
        {t("account.recovery.saved")}
      </label>
      <button type="button" className="btn btn-primary no-print" disabled={!saved} onClick={onDone}>
        {t("account.recovery.continue")}
      </button>
    </section>
  );
}
