import React from "react";
import ReactDOM from "react-dom/client";
import { Router } from "./router";
import { PortalLocaleProvider } from "./lib/i18n";
import "./portal.css";

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <PortalLocaleProvider>
      <Router />
    </PortalLocaleProvider>
  </React.StrictMode>,
);
