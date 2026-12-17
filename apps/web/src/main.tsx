import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import { i18nReady } from "./i18n";
import "./styles/base.css";
import "./styles/login.css";
import "./styles/shell.css";
import "./styles/exam.css";
import "./styles/monitoring.css";
import "./styles/admin.css";
import "./styles/appearance.css";
import "./lib/appearance";
import { App } from "./App";
import { installPreloadReload } from "./lib/preloadReload";

// Открытая до выката вкладка перезагружается сама, когда чанков прежней сборки уже нет.
installPreloadReload();

void i18nReady.then(() =>
  createRoot(document.getElementById("root")!).render(
    <StrictMode>
      <App />
    </StrictMode>,
  ),
);
