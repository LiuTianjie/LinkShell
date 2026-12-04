import * as Clipboard from "expo-clipboard";
import { Component, Fragment, type ErrorInfo, type ReactNode } from "react";
import { Pressable, ScrollView, StyleSheet, View } from "react-native";
import { Text } from "@/components/fixed-text";
import {
  captureClientError,
  formatSanitizedCrashSummary,
  scrubTelemetryString,
} from "@/lib/observability";
import { colors } from "@/theme/colors";
import { mono, radius, type } from "@/theme/type";

export interface ErrorBoundaryProps {
  children: ReactNode;
  source?: string;
  onReset?: () => void;
}

interface ErrorBoundaryState {
  error: Error | null;
  componentStack?: string;
  resetCount: number;
  copied: boolean;
}

/**
 * Top-level React ErrorBoundary preventing unhandled render faults from white-screening
 * the mobile app, with Chinese recovery actions and scrubbed crash summary export.
 */
export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  override state: ErrorBoundaryState = {
    error: null,
    componentStack: undefined,
    resetCount: 0,
    copied: false,
  };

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
      tags: { boundary: this.props.source ?? "root" },
      extra: componentStack ? { componentStack } : undefined,
    });
  }

  readonly handleReset = (): void => {
    this.setState((prev) => ({
      error: null,
      componentStack: undefined,
      resetCount: prev.resetCount + 1,
      copied: false,
    }));
    this.props.onReset?.();
  };

  readonly handleCopySummary = async (): Promise<void> => {
    if (!this.state.error) return;
    const summary = formatSanitizedCrashSummary(this.state.error, this.state.componentStack);
    try {
      await Clipboard.setStringAsync(summary);
      this.setState({ copied: true });
    } catch {
      // Clipboard may be unavailable in restricted contexts; ignore gracefully.
    }
  };

  override render(): ReactNode {
    const { error, resetCount, copied } = this.state;
    if (!error) {
      return <Fragment key={resetCount}>{this.props.children}</Fragment>;
    }

    const scrubbedMessage = scrubTelemetryString(error.message || "发生未知渲染异常");

    return (
      <View style={styles.root} accessibilityRole="alert">
        <View style={styles.card}>
          <Text style={styles.title}>界面遇到意外错误</Text>
          <Text style={styles.description}>
            页面渲染发生异常，不会影响电脑上正在运行的任务。你可以尝试重新加载，或复制脱敏后的错误摘要用于排查。
          </Text>
          <ScrollView style={styles.detailBox} contentContainerStyle={styles.detailContent}>
            <Text style={styles.detailText} selectable>
              {scrubbedMessage}
            </Text>
          </ScrollView>
          <View style={styles.actions}>
            <Pressable
              style={styles.primaryButton}
              accessibilityRole="button"
              accessibilityLabel="重新加载"
              onPress={this.handleReset}
            >
              <Text style={styles.primaryButtonText}>重新加载</Text>
            </Pressable>
            <Pressable
              style={styles.secondaryButton}
              accessibilityRole="button"
              accessibilityLabel="复制错误摘要"
              onPress={() => {
                void this.handleCopySummary();
              }}
            >
              <Text style={styles.secondaryButtonText}>
                {copied ? "已复制脱敏摘要" : "复制错误摘要"}
              </Text>
            </Pressable>
          </View>
        </View>
      </View>
    );
  }
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    justifyContent: "center",
    alignItems: "center",
    paddingHorizontal: 24,
    paddingVertical: 32,
    backgroundColor: colors.background,
  },
  card: {
    width: "100%",
    maxWidth: 420,
    borderRadius: radius.panel,
    backgroundColor: colors.card,
    padding: 20,
    gap: 12,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.separator,
  },
  title: {
    ...type.title3,
    color: colors.label,
  },
  description: {
    ...type.subhead,
    color: colors.secondaryLabel,
  },
  detailBox: {
    maxHeight: 140,
    borderRadius: radius.control,
    backgroundColor: colors.inset,
  },
  detailContent: {
    padding: 12,
  },
  detailText: {
    ...type.footnote,
    fontFamily: mono,
    color: colors.danger,
  },
  actions: {
    flexDirection: "row",
    gap: 10,
    marginTop: 4,
  },
  primaryButton: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    paddingVertical: 11,
    paddingHorizontal: 14,
    borderRadius: radius.control,
    backgroundColor: colors.accentFill,
  },
  primaryButtonText: {
    ...type.subhead,
    fontWeight: "600",
    color: colors.onAccent,
  },
  secondaryButton: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    paddingVertical: 11,
    paddingHorizontal: 14,
    borderRadius: radius.control,
    backgroundColor: colors.fill,
  },
  secondaryButtonText: {
    ...type.subhead,
    fontWeight: "600",
    color: colors.label,
  },
});
