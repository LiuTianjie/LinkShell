import { Component, type ErrorInfo, type ReactNode } from "react";
import {
  captureClientError,
  formatSanitizedCrashSummary,
  scrubTelemetryString,
} from "../core/observability";
import { DesktopIcon } from "../icons";
import { Button } from "./Button";
import { cn } from "./utils";
import { getPrimitiveLabels } from "./labels";
import "./ErrorBoundary.css";

interface ErrorBoundaryProps {
  children: ReactNode;
  fallbackTitle?: ReactNode;
  fallbackDescription?: ReactNode;
  retryLabel?: string;
  /** Identifies which boundary caught the fault when reporting opt-in telemetry. */
  source?: string;
  /** Automatically clears captured error state when any key in this array changes. */
  resetKeys?: readonly unknown[];
  onReset?: () => void;
  className?: string;
  /**
   * `inline`: one line (icon, text, small retry) with no card, for boundaries around single
   * rows of a list. Its text defaults to `itemFailed`; `fallbackDescription` is not shown.
   */
  variant?: "card" | "inline";
}

interface ErrorBoundaryState {
  error: Error | null;
  componentStack?: string;
  copied: boolean;
}

function keysChanged(
  prev: readonly unknown[] | undefined,
  next: readonly unknown[] | undefined,
): boolean {
  if (prev === next) return false;
  if (!prev || !next || prev.length !== next.length) return true;
  for (let i = 0; i < prev.length; i += 1) {
    if (!Object.is(prev[i], next[i])) return true;
  }
  return false;
}

/**
 * Isolates rendering exceptions inside individual desktop panes (Main Stage, Inspector,
 * Bottom Terminal Dock, Remote Screen, System Modal) and the workspace root so a fault
 * never white-screens the window.
 */
export class ErrorBoundary extends Component<
  ErrorBoundaryProps,
  ErrorBoundaryState
> {
  override state: ErrorBoundaryState = { error: null, componentStack: undefined, copied: false };

  static getDerivedStateFromError(error: unknown): Partial<ErrorBoundaryState> {
    return {
      error: error instanceof Error ? error : new Error(String(error)),
      copied: false,
    };
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error("[LinkShell ErrorBoundary]", error, info.componentStack);
    const componentStack = info.componentStack ?? undefined;
    this.setState({ componentStack });
    captureClientError(error, {
      tags: { boundary: this.props.source ?? "pane" },
      extra: componentStack ? { componentStack } : undefined,
    });
  }

  override componentDidUpdate(prevProps: ErrorBoundaryProps): void {
    if (
      this.state.error !== null &&
      keysChanged(prevProps.resetKeys, this.props.resetKeys)
    ) {
      this.setState({ error: null, componentStack: undefined, copied: false });
    }
  }

  private readonly handleReset = (): void => {
    this.setState({ error: null, componentStack: undefined, copied: false });
    this.props.onReset?.();
  };

  private readonly handleCopySummary = (): void => {
    if (!this.state.error) return;
    const summary = formatSanitizedCrashSummary(this.state.error, this.state.componentStack);
    const clipboard = typeof navigator !== "undefined" ? navigator.clipboard : undefined;
    if (clipboard && typeof clipboard.writeText === "function") {
      void clipboard.writeText(summary).then(
        () => this.setState({ copied: true }),
        () => {},
      );
    }
  };

  override render(): ReactNode {
    const { error, copied } = this.state;
    if (!error) {
      return this.props.children;
    }

    const labels = getPrimitiveLabels();
    if (this.props.variant === "inline") {
      const { fallbackTitle = labels.itemFailed, retryLabel = labels.retry, className } =
        this.props;
      // Plain inline elements: readable on one line even before any stylesheet targets them.
      return (
        <div className={cn("ls-error-boundary--inline", className)} role="alert">
          <span className="ls-error-boundary__icon" aria-hidden="true">
            <DesktopIcon name="alert-circle" size="xs" />
          </span>{" "}
          <span className="ls-error-boundary__inline-text">{fallbackTitle}</span>{" "}
          <Button variant="ghost" size="xs" onClick={this.handleReset}>
            {retryLabel}
          </Button>
        </div>
      );
    }

    const {
      fallbackTitle = labels.panelFailed,
      fallbackDescription,
      retryLabel = labels.retry,
      className,
    } = this.props;
    const scrubbedMessage = error.message ? scrubTelemetryString(error.message) : "";

    return (
      <div className={cn("ls-error-boundary", className)} role="alert">
        <div className="ls-error-boundary__card">
          <div className="ls-error-boundary__icon" aria-hidden="true">
            <DesktopIcon name="alert-circle" size="md" />
          </div>
          <h3 className="ls-error-boundary__title">{fallbackTitle}</h3>
          {fallbackDescription ? (
            <p className="ls-error-boundary__desc">{fallbackDescription}</p>
          ) : null}
          {scrubbedMessage ? (
            <pre className="ls-error-boundary__detail" tabIndex={0}>
              {scrubbedMessage}
            </pre>
          ) : null}
          <div className="ls-error-boundary__actions">
            <Button
              variant="secondary"
              size="sm"
              leadingIcon="refresh"
              onClick={this.handleReset}
            >
              {retryLabel}
            </Button>
            <Button
              variant="ghost"
              size="sm"
              leadingIcon="copy"
              onClick={this.handleCopySummary}
            >
              {copied ? labels.copiedErrorSummary : labels.copyErrorSummary}
            </Button>
          </div>
        </div>
      </div>
    );
  }
}
