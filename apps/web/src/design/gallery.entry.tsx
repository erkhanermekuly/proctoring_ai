import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import "../i18n";
import "./index.css";
import "./gallery.css";
import { Gallery } from "./Gallery";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <Gallery />
  </StrictMode>,
);
