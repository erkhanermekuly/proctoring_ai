import { Component, type ErrorInfo, type ReactNode } from "react";

import i18n from "../i18n";
import { Icon } from "./Icon";

interface ErrorBoundaryProps {
  children: ReactNode;
}

interface ErrorBoundaryState {
  failed: boolean;
}

/** Ошибка рендеринга не превращается в белый экран: показывается сообщение и перезагрузка. */
export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { failed: false };

  static getDerivedStateFromError(): ErrorBoundaryState {
    return { failed: true };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error("UI error", error, info.componentStack);
  }

  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <div className="boot" role="alert">
        <span className="brand-mark large" aria-hidden="true">
          <Icon name="logo" strokeWidth={2} />
        </span>
        <h1>{i18n.t("app.crashTitle")}</h1>
        <p>{i18n.t("app.crashText")}</p>
        <button type="button" className="btn btn-primary" onClick={() => window.location.reload()}>
          {i18n.t("app.reload")}
        </button>
      </div>
    );
  }
}
