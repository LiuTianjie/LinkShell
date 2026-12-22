import { Component, type ErrorInfo, type ReactNode } from "react";
import { captureClientError } from "@/lib/observability";

interface ContentBoundaryProps {
  /** What one piece of content shows instead when it cannot render. */
  fallback: ReactNode;
  /** Content that changed (a streamed message's next text) gets another try. */
  resetKey?: unknown;
  /** Names the content in the error report. */
  source: string;
  children: ReactNode;
}

/** Failed, but the props it failed with are not known yet (`getDerivedStateFromError` gets none). */
const PENDING = Symbol("pending");

interface ContentBoundaryState {
  failed: boolean;
  failedKey: unknown;
}

/**
 * Keeps one malformed message, attachment or formula from taking the whole
 * screen to the root error page: only that piece falls back.
 */
export class ContentBoundary extends Component<ContentBoundaryProps, ContentBoundaryState> {
  override state: ContentBoundaryState = { failed: false, failedKey: undefined };

  static getDerivedStateFromError(): Partial<ContentBoundaryState> {
    return { failed: true, failedKey: PENDING };
  }

  static getDerivedStateFromProps(props: ContentBoundaryProps, state: ContentBoundaryState): Partial<ContentBoundaryState> | null {
    if (!state.failed) return null;
    if (state.failedKey === PENDING) return { failedKey: props.resetKey };
    return state.failedKey === props.resetKey ? null : { failed: false, failedKey: undefined };
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    captureClientError(error, {
      tags: { boundary: this.props.source },
      extra: info.componentStack ? { componentStack: info.componentStack } : undefined,
    });
  }

  override render(): ReactNode {
    return this.state.failed ? this.props.fallback : this.props.children;
  }
}
