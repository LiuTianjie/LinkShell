import * as Clipboard from "expo-clipboard";
import { Component, Fragment, type ErrorInfo, type ReactNode } from "react";
import { Pressable, ScrollView, StyleSheet, View } from "react-native";
import { Text } from "@/components/fixed-text";
import {
  captureClientError,
  formatSanitizedCrashSummary,
  scrubTelemetryString,
} from "@/lib/observability";
import { localText } from "@/lib/locale-text";
import { colors } from "@/theme/colors";
import { mono, radius, type } from "@/theme/type";

interface ErrorBoundaryProps {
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

    const scrubbedMessage = scrubTelemetryString(error.message || localText({ zh: "发生未知渲染异常", en: "Unknown rendering error", ja: "不明な描画エラー" }));

    return (
      <View style={[styles.root, { backgroundColor: colors.background }]} accessibilityRole="alert">
        <View style={[styles.card, { backgroundColor: colors.card, borderColor: colors.separator }]}>
          <Text style={[styles.title, { color: colors.label }]}>{localText({ zh: "界面遇到意外错误", en: "Something went wrong", ja: "予期しないエラーが発生しました" })}</Text>
          <Text style={[styles.description, { color: colors.secondaryLabel }]}>
            {localText({ zh: "页面渲染发生异常，不会影响电脑上正在运行的任务。你可以尝试重新加载，或复制脱敏后的错误摘要用于排查。", en: "This page failed to render. Tasks running on your computer are not affected. Try reloading, or copy a redacted error summary for troubleshooting.", ja: "画面の描画でエラーが発生しました。PC で実行中のタスクには影響しません。再読み込みするか、匿名化したエラー概要をコピーして調査に使えます。" })}
          </Text>
          <ScrollView style={[styles.detailBox, { backgroundColor: colors.inset }]} contentContainerStyle={styles.detailContent}>
            <Text style={[styles.detailText, { color: colors.danger }]} selectable>
              {scrubbedMessage}
            </Text>
          </ScrollView>
          <View style={styles.actions}>
            <Pressable
              style={[styles.primaryButton, { backgroundColor: colors.accentFill }]}
              accessibilityRole="button"
              accessibilityLabel={localText({ zh: "重新加载", en: "Reload", ja: "再読み込み" })}
              onPress={this.handleReset}
            >
              <Text style={[styles.primaryButtonText, { color: colors.onAccent }]}>{localText({ zh: "重新加载", en: "Reload", ja: "再読み込み" })}</Text>
            </Pressable>
            <Pressable
              style={[styles.secondaryButton, { backgroundColor: colors.fill }]}
              accessibilityRole="button"
              accessibilityLabel={localText({ zh: "复制错误摘要", en: "Copy error summary", ja: "エラー概要をコピー" })}
              onPress={() => {
                void this.handleCopySummary();
              }}
            >
              <Text style={[styles.secondaryButtonText, { color: colors.label }]}>
                {copied
                  ? localText({ zh: "已复制脱敏摘要", en: "Summary copied", ja: "概要をコピーしました" })
                  : localText({ zh: "复制错误摘要", en: "Copy error summary", ja: "エラー概要をコピー" })}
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
  },
  card: {
    width: "100%",
    maxWidth: 420,
    borderRadius: radius.panel,
    padding: 20,
    gap: 12,
    borderWidth: StyleSheet.hairlineWidth,
  },
  title: {
    ...type.title3,
  },
  description: {
    ...type.subhead,
  },
  detailBox: {
    maxHeight: 140,
    borderRadius: radius.control,
  },
  detailContent: {
    padding: 12,
  },
  detailText: {
    ...type.footnote,
    fontFamily: mono,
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
  },
  primaryButtonText: {
    ...type.subhead,
    fontWeight: "600",
  },
  secondaryButton: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    paddingVertical: 11,
    paddingHorizontal: 14,
    borderRadius: radius.control,
  },
  secondaryButtonText: {
    ...type.subhead,
    fontWeight: "600",
  },
});
