import type { SessionSummary } from "@linkshell/wire";
import { memo, useState } from "react";
import { ActivityIndicator, Pressable, StyleSheet, View } from "react-native";
import { PressableFeedback, PressedWash } from "./pressable-feedback";
import { Text } from "@/components/fixed-text";
import { useActionsFor, useClientFor } from "@/lib/client";
import { needsUserInput, permissionChoices, sessionTitle, type PermissionChoice } from "@/lib/describe";
import { baseName, relativeTime } from "@/lib/format";
import { haptics } from "@/lib/haptics";
import { describeActionError, useLocale } from "@/lib/locale";
import { colors } from "@/theme/colors";
import { mono, radius, type } from "@/theme/type";
import { Icon } from "./icon";
import { openSession, SessionAvatar, type RowPosition } from "./session-row";

const ICON = 20;

/**
 * Compact grouped row for a session waiting on user approval or input.
 * Matches `ListRow`'s native iOS grouped list density so multiple waiting items
 * across computers never turn Home into a wall of oversized cards.
 */
export const NeedCard = memo(function NeedCard({
  session,
  computerKey,
  computerName,
  position = "only",
  now,
  onPress,
}: {
  session: SessionSummary;
  computerKey?: string;
  computerName?: string;
  position?: RowPosition;
  now: number;
  onPress?: () => void;
}) {
  const { respond } = useActionsFor(computerKey);
  const { pick } = useLocale();
  const online = useClientFor(computerKey, (state) => state.status === "online");
  const [busyState, setBusyState] = useState<{ requestId: string; optionId: string } | null>(null);
  const [errorState, setErrorState] = useState<{ requestId: string; message: string } | null>(null);

  const permission = session.permission;
  const requestId = permission?.requestId;
  const busy = requestId && busyState?.requestId === requestId ? busyState.optionId : null;
  const error = requestId && errorState?.requestId === requestId ? errorState.message : null;
  const question = session.asyncQuestions?.[0];
  const asks = permission ? !!permission.questions?.length : needsUserInput(session);
  // An authorization link is only opened from the session, where its address is shown first.
  const inSession = asks || !!permission?.url;
  const extra = Math.max(0, session.pendingPermissions + (session.asyncQuestions?.length ?? 0) - 1);

  const prompt =
    permission?.questions?.[0]?.text ??
    question?.title ??
    permission?.detail ??
    permission?.title ??
    pick({ zh: "等你确认", en: "Waiting for your approval", ja: "承認待ち" });
  const isMonoPrompt = !asks && !question && Boolean(permission?.detail) && prompt === permission?.detail;
  const open = onPress ?? (() => openSession(session.id, computerKey));

  const choices = permission ? permissionChoices(permission.options) : [];
  const reject = choices.find((c) => c.role === "reject") ?? choices.find((c) => c.role === "stop");
  const allow = choices.find((c) => c.role === "allow");
  const inlineChoices = [reject, allow].filter((c): c is PermissionChoice => !!c);

  const choose = async (choice: PermissionChoice) => {
    if (!permission || busy || !online) return;
    const activeRequestId = permission.requestId;
    setBusyState({ requestId: activeRequestId, optionId: choice.option.optionId });
    setErrorState(null);
    if (choice.role === "allow" || choice.role === "always") haptics.success();
    else haptics.light();
    try {
      await respond(session.id, activeRequestId, choice.option.optionId);
    } catch (reason) {
      haptics.error();
      setErrorState({ requestId: activeRequestId, message: describeActionError(reason) });
      setBusyState((current) => (current?.requestId === activeRequestId ? null : current));
    }
  };

  const top = position === "first" || position === "only";
  const bottom = position === "last" || position === "only";
  const corners = {
    borderTopLeftRadius: top ? radius.card : 0,
    borderTopRightRadius: top ? radius.card : 0,
    borderBottomLeftRadius: bottom ? radius.card : 0,
    borderBottomRightRadius: bottom ? radius.card : 0,
    borderCurve: "continuous",
  } as const;
  const project = baseName(session.worktree?.source ?? session.cwd);

  return (
    <View style={{ backgroundColor: colors.card, ...corners, paddingLeft: 14 }}>
      <PressableFeedback
        onPress={open}
        accessibilityRole="button"
        accessibilityLabel={pick({
          zh: `打开 ${sessionTitle(session)}`,
          en: `Open ${sessionTitle(session)}`,
          ja: `${sessionTitle(session)} を開く`,
        })}
      >
        {({ pressed }) => (
          <View style={{ paddingTop: 11, paddingBottom: 8, paddingRight: 14, gap: 4 }}>
            <PressedWash pressed={pressed} style={{ ...corners, left: -14 }} />
            {/* Line 1: Avatar + Title + Extra badge + Time */}
            <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
              <SessionAvatar session={session} size={ICON} />
              <Text numberOfLines={1} style={[type.callout, { flex: 1, minWidth: 0, fontWeight: "600", color: colors.label }]}>
                {sessionTitle(session)}
              </Text>
              {extra > 0 ? (
                <View
                  style={{
                    paddingHorizontal: 6,
                    paddingVertical: 1.5,
                    borderRadius: radius.chip,
                    borderCurve: "continuous",
                    backgroundColor: colors.waitingSoft,
                  }}
                >
                  <Text style={[type.caption2, { color: colors.waiting, fontWeight: "600", fontVariant: ["tabular-nums"] }]}>
                    +{extra}
                  </Text>
                </View>
              ) : null}
              <Text
                numberOfLines={1}
                style={[type.footnote, { maxWidth: "30%", color: colors.tertiaryLabel, fontVariant: ["tabular-nums"] }]}
              >
                {relativeTime(session.updatedAt, now)}
              </Text>
            </View>

            {/* Line 2: 1-line compact prompt/command */}
            <View style={{ flexDirection: "row", alignItems: "center", gap: 5, paddingLeft: ICON + 8 }}>
              <Icon
                sf={asks ? "questionmark.bubble.fill" : "hand.raised.fill"}
                md={asks ? "help" : "front_hand"}
                size={12}
                color={colors.waiting}
              />
              <Text
                numberOfLines={1}
                ellipsizeMode="tail"
                style={[
                  isMonoPrompt ? { fontFamily: mono, fontSize: 12.5, lineHeight: 17 } : type.footnote,
                  { flex: 1, minWidth: 0, color: colors.secondaryLabel },
                ]}
              >
                {prompt}
              </Text>
            </View>
          </View>
        )}
      </PressableFeedback>

      {/* Line 3: Context (project / computer) on left + sleek inline action pills on right */}
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
          paddingLeft: ICON + 8,
          paddingRight: 14,
          paddingBottom: 11,
        }}
      >
        <Text
          numberOfLines={1}
          ellipsizeMode="middle"
          style={[type.caption, { flex: 1, minWidth: 0, color: colors.tertiaryLabel }]}
        >
          {[computerName, project].filter(Boolean).join(" · ")}
        </Text>

        {inSession ? (
          <Pressable
            onPress={() => {
              haptics.selection();
              open();
            }}
            accessibilityRole="button"
            hitSlop={6}
            style={({ pressed }) => ({
              flexDirection: "row",
              alignItems: "center",
              gap: 4,
              height: 30,
              paddingHorizontal: 11,
              borderRadius: 15,
              borderCurve: "continuous",
              backgroundColor: colors.waitingSoft,
              opacity: pressed ? 0.65 : 1,
            })}
          >
            <Text style={[type.caption, { color: colors.waiting, fontWeight: "600" }]}>
              {asks ? pick({ zh: "回答", en: "Answer", ja: "回答" }) : pick({ zh: "查看", en: "Review", ja: "確認" })}
            </Text>
            <Icon sf="chevron.right" md="chevron_right" size={10} color={colors.waiting} weight="semibold" />
          </Pressable>
        ) : inlineChoices.length > 0 ? (
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexShrink: 0 }}>
            {inlineChoices.map((choice) => {
              const primary = choice.role === "allow";
              const isBusy = busy === choice.option.optionId;
              const disabled = !online || (busy !== null && !isBusy);
              return (
                <Pressable
                  key={choice.option.optionId}
                  disabled={disabled}
                  onPress={() => void choose(choice)}
                  accessibilityRole="button"
                  accessibilityLabel={choice.label}
                  accessibilityState={{ disabled, busy: isBusy }}
                  hitSlop={6}
                  style={({ pressed }) => ({
                    flexDirection: "row",
                    alignItems: "center",
                    justifyContent: "center",
                    minWidth: primary ? 58 : 54,
                    height: 30,
                    paddingHorizontal: 12,
                    borderRadius: 15,
                    borderCurve: "continuous",
                    backgroundColor: primary ? colors.accentFill : colors.fill,
                    opacity: disabled ? 0.4 : pressed ? 0.7 : 1,
                  })}
                >
                  {isBusy ? (
                    <ActivityIndicator size="small" color={primary ? colors.onAccent : colors.label} style={{ transform: [{ scale: 0.7 }] }} />
                  ) : (
                    <Text
                      numberOfLines={1}
                      style={[type.caption, { color: primary ? colors.onAccent : colors.label, fontWeight: "600" }]}
                    >
                      {choice.label}
                    </Text>
                  )}
                </Pressable>
              );
            })}
          </View>
        ) : null}
      </View>

      {error ? (
        <Text
          selectable
          style={[type.caption, { color: colors.danger, paddingLeft: ICON + 8, paddingRight: 14, paddingBottom: 10 }]}
        >
          {error}
        </Text>
      ) : null}

      {bottom ? null : (
        <View pointerEvents="none" style={{ position: "absolute", left: 0, right: 0, bottom: -1, height: 2, backgroundColor: colors.card }} />
      )}
      {bottom ? null : (
        <View
          style={{
            position: "absolute",
            left: 14 + ICON + 8,
            right: 0,
            bottom: 0,
            height: StyleSheet.hairlineWidth,
            backgroundColor: colors.separator,
          }}
        />
      )}
    </View>
  );
});
