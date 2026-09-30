import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import "./i18n";
import "./styles/base.css";
import "./styles/login.css";
import "./styles/shell.css";
import "./styles/exam.css";
import "./styles/monitoring.css";
import "./styles/admin.css";
import { App } from "./App";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
