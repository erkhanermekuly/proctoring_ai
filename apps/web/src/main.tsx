import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import i18n, { i18nReady } from "./i18n";
import "./styles/base.css";
import "./styles/login.css";
import "./styles/shell.css";
import "./styles/exam.css";
import "./styles/monitoring.css";
import "./styles/admin.css";
import "./styles/appearance.css";
import "./lib/appearance";

import { installPreloadReload } from "./lib/preloadReload";
import { parseProfile, setDeploymentProfile } from "./proctoring/sessionPolicy";
import { isolateLocalOrigin, shareDeploymentProfile } from "./proctoring/storageScope";

// Открытая до выката вкладка перезагружается сама, когда чанков прежней сборки уже нет.
installPreloadReload();

const root = createRoot(document.getElementById("root")!);
let stopSharing: (() => void) | null = null;

async function boot() {
  await i18nReady;
  try {
    const response = await fetch("/api/v1/processing-policy", {
      cache: "no-store", signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) throw new Error();
    // Режим обработки известен до загрузки приложения и до любых разрешений на устройства;
    // неизвестный профиль приложение не запускает.
    const profile = parseProfile((await response.json()).profile);
    if (!profile) throw new Error();
    setDeploymentProfile(profile);
    // План, P0-03: до загрузки приложения снимаются service worker'ы прежних версий, а вкладки,
    // открытые до перехода на LOCAL_ONLY, узнают о нём и прекращают свои отправки.
    await isolateLocalOrigin();
    stopSharing?.();
    stopSharing = shareDeploymentProfile();
    const { App } = await import("./App");
    root.render(<StrictMode><App /></StrictMode>);
  } catch {
    root.render(<main role="alert">
      <p>{i18n.t("processingPolicy.unavailable")}</p>
      <button type="button" onClick={() => void boot()}>{i18n.t("processingPolicy.retry")}</button>
    </main>);
  }
}

void boot();
