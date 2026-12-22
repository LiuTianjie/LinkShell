import type { LiveActivityPayload } from "../../modules/link-layout";
import { useState } from "react";
import { Pressable, View } from "react-native";
import Animated, { FadeIn, FadeOut } from "react-native-reanimated";
import { Text } from "@/components/fixed-text";
import { haptics } from "@/lib/haptics";
import { useLocale } from "@/lib/locale";
import { phaseLabel, type AttentionPhase } from "@/lib/session-attention";
import { agentLook } from "@/theme/agents";
import brandColors from "@/theme/brand-colors.json";
import { radius, type } from "@/theme/type";
import { AgentTile } from "./agent-tile";
import { Icon } from "./icon";
import { StatusDot } from "./status";

/** The island is dark in both appearances, like the Dynamic Island it mirrors: it takes the dark half of each pair. */
const onDark = (name: keyof typeof brandColors) => brandColors[name][1];

/** The island's own dark surface and text, in one place (cf. LIVE_HUD_PALETTE). */
const ISLAND_PALETTE = {
  surface: "#141418",
  raised: "rgba(255,255,255,0.12)",
  raisedStrong: "rgba(255,255,255,0.14)",
  icon: "#ffffff",
  title: "#f3f3f7",
  strong: "#d1d1d8",
  subtitle: "#c8c9d4",
  secondary: "#a6a7b3",
  meta: "#8e8f9e",
} as const;

/** Anything waiting on the user is amber, approval or question alike; done and offline are grey. */
function phaseAccent(phase: AttentionPhase) {
  switch (phase) {
    case "waiting_for_approval":
    case "waiting_for_input":
      return onDark("waiting");
    case "failed":
      return onDark("danger");
    case "running":
    case "starting":
      return onDark("running");
    case "completed":
    case "stale":
      return onDark("tertiaryLabel");
  }
}

export interface AttentionIslandProps {
  payload: LiveActivityPayload;
  onOpenHero: () => void;
}

/**
 * Interactive Dynamic Island / Live Activity summary capsule on the Home screen.
 * Mirrors the single-card 7-phase attention aggregation sent to iOS ActivityKit,
 * and shows "离线" (`stale`) when the computer is out of reach.
 */
export function AttentionIsland({ payload, onOpenHero }: AttentionIslandProps) {
  const [expanded, setExpanded] = useState(false);
  const { locale, pick } = useLocale();
  if (!payload.active || !payload.phase) return null;

  const phase = payload.phase;
  const accent = phaseAccent(phase);
  const resting = phase === "completed" || phase === "stale";
  const label = phaseLabel(phase, locale);
  const waiting = payload.waitingCount ?? 0;
  const running = payload.runningCount ?? 0;
  const failed = payload.failedCount ?? 0;
  const extraCount = Math.max(0, waiting + running + failed - 1);
  const agentName = payload.agent === "terminal" ? pick({ zh: "终端", en: "Terminal", ja: "ターミナル" }) : agentLook(payload.agent ?? "").short;

  return (
    <Animated.View entering={FadeIn.duration(180)} exiting={FadeOut.duration(140)} style={{ paddingBottom: 8 }}>
      <Pressable
        onPress={() => {
          haptics.selection();
          if (expanded) onOpenHero();
          else setExpanded(true);
        }}
        onLongPress={() => {
          haptics.medium();
          setExpanded((v) => !v);
        }}
        accessibilityRole="button"
        accessibilityLabel={pick({ zh: `实时活动：${label}，${payload.title ?? ""}`, en: `Live Activity: ${label}, ${payload.title ?? ""}`, ja: `ライブアクティビティ：${label}、${payload.title ?? ""}` })}
        accessibilityHint={expanded
          ? pick({ zh: "点击打开该会话", en: "Opens the session", ja: "セッションを開きます" })
          : pick({ zh: "点击展开实时活动详情", en: "Shows Live Activity details", ja: "ライブアクティビティの詳細を表示します" })}
        style={({ pressed }) => ({
          backgroundColor: ISLAND_PALETTE.surface,
          // A capsule while it is one line (half its 40 pt height or more), a panel once expanded.
          borderRadius: radius.panel,
          borderCurve: "continuous",
          paddingHorizontal: 14,
          paddingVertical: expanded ? 12 : 9,
          gap: expanded ? 10 : 0,
          opacity: pressed ? 0.6 : 1,
          boxShadow: "0 6px 20px rgba(0,0,0,0.22)",
        })}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
          {payload.agent && payload.agent !== "terminal" ? (
            <AgentTile agent={payload.agent} size={22} />
          ) : (
            <View
              style={{
                width: 22,
                height: 22,
                borderRadius: 22 * 0.26,
                borderCurve: "continuous",
                backgroundColor: ISLAND_PALETTE.raised,
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              <Icon sf="terminal" md="terminal" size={12} color={ISLAND_PALETTE.icon} />
            </View>
          )}
          <View style={{ flex: 1, flexDirection: "row", alignItems: "center", gap: 6 }}>
            <StatusDot color={accent} />
            <Text numberOfLines={1} style={[type.caption, { color: resting ? onDark("secondaryLabel") : accent, fontWeight: "600" }]}>
              {label}
            </Text>
            <Text numberOfLines={1} style={[type.footnote, { flex: 1, color: ISLAND_PALETTE.title, fontWeight: "600" }]}>
              {payload.title}
            </Text>
          </View>
          {extraCount > 0 ? (
            <View
              style={{
                paddingHorizontal: 7,
                paddingVertical: 2,
                borderRadius: radius.chip,
                borderCurve: "continuous",
                backgroundColor: ISLAND_PALETTE.raisedStrong,
              }}
            >
              <Text style={[type.caption2, { fontWeight: "600", color: ISLAND_PALETTE.strong, fontVariant: ["tabular-nums"] }]}>
                +{extraCount}
              </Text>
            </View>
          ) : null}
          <Icon
            sf={expanded ? "arrow.up.forward.circle.fill" : "chevron.down"}
            md={expanded ? "open_in_new" : "expand_more"}
            size={expanded ? 16 : 12}
            color={ISLAND_PALETTE.secondary}
          />
        </View>

        {expanded ? (
          <View style={{ gap: 8, paddingTop: 2 }}>
            {payload.subtitle ? (
              <Text numberOfLines={2} style={[type.footnote, { color: ISLAND_PALETTE.subtitle }]}>
                {payload.subtitle}
              </Text>
            ) : null}
            <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
              <Text numberOfLines={1} style={[type.caption, { color: ISLAND_PALETTE.meta, flex: 1 }]}>
                {[payload.computerName, payload.project, agentName].filter(Boolean).join(" · ")}
              </Text>
              <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                {waiting > 0 ? (
                  <Text style={[type.caption, { color: onDark("waiting"), fontWeight: "600" }]}>{pick({ zh: `${waiting} 等你处理`, en: `${waiting} need you`, ja: `確認待ち ${waiting}` })}</Text>
                ) : null}
                {failed > 0 ? (
                  <Text style={[type.caption, { color: onDark("danger"), fontWeight: "600" }]}>{pick({ zh: `${failed} 出错`, en: `${failed} failed`, ja: `エラー ${failed}` })}</Text>
                ) : null}
                {running > 0 ? (
                  <Text style={[type.caption, { color: onDark("running"), fontWeight: "600" }]}>{pick({ zh: `${running} 运行中`, en: `${running} running`, ja: `実行中 ${running}` })}</Text>
                ) : null}
                <Pressable
                  onPress={() => {
                    haptics.selection();
                    setExpanded(false);
                  }}
                  hitSlop={8}
                  style={({ pressed }) => ({ paddingHorizontal: 8, paddingVertical: 3, borderRadius: radius.chip, borderCurve: "continuous", backgroundColor: ISLAND_PALETTE.raised, opacity: pressed ? 0.6 : 1 })}
                >
                  <Text style={[type.caption, { color: ISLAND_PALETTE.strong, fontWeight: "600" }]}>{pick({ zh: "收起", en: "Hide", ja: "閉じる" })}</Text>
                </Pressable>
              </View>
            </View>
          </View>
        ) : null}
      </Pressable>
    </Animated.View>
  );
}
