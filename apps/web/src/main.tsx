import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import "./i18n";
import "./styles/bootstrap.scss";
import "./styles/base.css";
import "./styles/login.css";
import "./styles/shell.css";
import "./styles/exam.css";
import "./styles/monitoring.css";
import "./styles/admin.css";
import "./styles/appearance.css";
import "./lib/appearance";
import { App } from "./App";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
