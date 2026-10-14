import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import "../i18n";
import "./fonts.css";
import "./tokens.css";
import "./base.css";
import "./components.css";
import "./ornament/ornament.css";
import "./gallery.css";
import { Gallery } from "./Gallery";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <Gallery />
  </StrictMode>,
);
