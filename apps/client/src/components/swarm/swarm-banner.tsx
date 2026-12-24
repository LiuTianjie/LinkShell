import type { SwarmSnapshot } from "@linkshell/wire";
import { router, type Href } from "expo-router";
import { View } from "react-native";
import { Text } from "@/components/fixed-text";
import { Icon } from "@/components/icon";
import { PressableFeedback } from "@/components/pressable-feedback";
import { StatusDot } from "@/components/status";
import { haptics } from "@/lib/haptics";
import { useLocale } from "@/lib/locale";
import { isSwarmMemberRetired } from "@/lib/swarm-model";
import { colors } from "@/theme/colors";
import { radius, type } from "@/theme/type";

export function openSwarmBoard(sessionId: string) {
  haptics.selection();
  router.push({ pathname: "/session/[id]/swarm", params: { id: sessionId } } as unknown as Href);
}

/**
 * Compact Swarm Kanban Board entry bar matching LiveWorkflowsBar's visual language.
 * Displayed above the composer when a session has an active/historical Swarm, or inside Subagents.
 */
export function SwarmLiveBar({
  sessionId,
  swarm,
  insetHorizontal = 12,
}: {
  sessionId: string;
  swarm: SwarmSnapshot;
  insetHorizontal?: number;
}) {
  const { pick } = useLocale();
  const workingCount = swarm.members.filter((m) => m.state === "working" && !isSwarmMemberRetired(m)).length;
  const activeTotal = swarm.members.filter((m) => !isSwarmMemberRetired(m)).length;
  const title = swarm.title?.trim() || pick({ zh: "Swarm 协作看板", en: "Swarm Board", ja: "Swarm ボード" });

  const detailParts = [
    swarm.live
      ? workingCount > 0
        ? pick({
            zh: `${workingCount} 个成员工作中`,
            en: `${workingCount} working`,
            ja: `${workingCount} 名作業中`,
          })
        : pick({
            zh: `${activeTotal} 个成员待命`,
            en: `${activeTotal} standing by`,
            ja: `${activeTotal} 名待機中`,
          })
      : pick({
          zh: `${swarm.members.length} 个成员 · 已结束`,
          en: `${swarm.members.length} members · Ended`,
          ja: `${swarm.members.length} 名 · 終了`,
        }),
    swarm.head > 0
      ? pick({
          zh: `${swarm.head} 条动态`,
          en: `${swarm.head} posts`,
          ja: `${swarm.head} 件の投稿`,
        })
      : undefined,
  ].filter(Boolean);

  return (
    <PressableFeedback
      accessibilityRole="button"
      accessibilityLabel={pick({
        zh: `打开 Swarm 看板：${title}`,
        en: `Open Swarm board: ${title}`,
        ja: `Swarm ボードを開く：${title}`,
      })}
      onPress={() => openSwarmBoard(sessionId)}
      outerStyle={{ marginHorizontal: insetHorizontal, marginBottom: 2 }}
      style={{
        paddingHorizontal: 12,
        paddingVertical: 10,
        borderRadius: radius.card,
        borderCurve: "continuous",
        backgroundColor: colors.inset,
        flexDirection: "row",
        alignItems: "center",
        gap: 10,
      }}
    >
      <Icon
        sf="hexagon.fill"
        md="hub"
        size={17}
        color={swarm.live ? colors.running : colors.secondaryLabel}
      />
      <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          <Text numberOfLines={1} style={[type.footnote, { flexShrink: 1, color: colors.label, fontWeight: "600" }]}>
            {title}
          </Text>
          {swarm.live ? (
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: 4,
                paddingHorizontal: 6,
                paddingVertical: 1,
                borderRadius: radius.chip,
                borderCurve: "continuous",
                backgroundColor: colors.accentSoft,
              }}
            >
              <StatusDot color={colors.running} />
              <Text style={[type.caption2, { color: colors.running, fontWeight: "600" }]}>Live</Text>
            </View>
          ) : null}
        </View>
        <Text numberOfLines={1} style={[type.caption, { color: colors.secondaryLabel, fontVariant: ["tabular-nums"] }]}>
          {detailParts.join(" · ")}
        </Text>
      </View>
      <Icon sf="chevron.right" md="chevron_right" size={13} color={colors.tertiaryLabel} />
    </PressableFeedback>
  );
}
