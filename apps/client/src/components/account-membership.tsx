import { useFocusEffect } from "expo-router";
import { useCallback, useEffect, useRef, useState } from "react";
import { ActivityIndicator, AppState, Pressable, View } from "react-native";
import {
  dateLocaleTag,
  membershipTierLabel,
  t as translateKey,
  type Locale,
  type ProMembership,
} from "@linkshell/client-core";
import { Text } from "@/components/fixed-text";
import { Icon } from "@/components/icon";
import { useAccount } from "@/lib/account";
import { loadAccountMembership } from "@/lib/account-membership";
import { haptics } from "@/lib/haptics";
import { useLocale } from "@/lib/locale";
import { pickLocaleText } from "@/lib/locale-text";
import { colors } from "@/theme/colors";
import { radius, type } from "@/theme/type";

interface MobileMembershipPresentation {
  headline: string;
  subtitle?: string;
  freeHint?: string;
}

export function formatMobileMembershipState(
  membership: ProMembership | undefined,
  loading: boolean,
  locale: Locale,
): MobileMembershipPresentation {
  if (membership?.plan === "pro") {
    const headline = membershipTierLabel(membership.tier, { locale });
    if (!membership.expiresAt) return { headline };
    const date = new Date(membership.expiresAt).toLocaleDateString(dateLocaleTag(locale));
    const subtitle = pickLocaleText(locale, { zh: `${date} 到期`, en: `Expires ${date}`, ja: `${date} まで有効` });
    return { headline, subtitle };
  }
  if (membership?.plan === "free") {
    return {
      headline: translateKey(locale, "mobile.membership.title"),
      subtitle: translateKey(locale, "mobile.membership.freeAccount"),
      freeHint: translateKey(locale, "mobile.membership.freeHint"),
    };
  }
  return {
    headline: translateKey(locale, "mobile.membership.title"),
    subtitle: translateKey(locale, loading ? "mobile.membership.loading" : "mobile.membership.unavailable"),
  };
}

/**
 * Shows the account's iTool entitlement status. The phone never sells anything: zero links,
 * zero URLs, zero prices, and zero buttons leading to a purchase (App Store 3.1.1).
 */
export function AccountMembership({ userId }: { userId: string }) {
  const { locale, t } = useLocale();
  const [membership, setMembership] = useState<ProMembership>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string>();
  const alive = useRef(true);
  const request = useRef(0);
  const current = useCallback(() => alive.current && useAccount.getState().session?.userId === userId, [userId]);

  useEffect(() => {
    const pending = request;
    alive.current = true;
    return () => {
      alive.current = false;
      pending.current++;
    };
  }, []);

  const refresh = useCallback(async () => {
    if (!current()) return;
    const attempt = ++request.current;
    setLoading(true);
    setError(undefined);
    try {
      const next = await loadAccountMembership(userId);
      if (current() && attempt === request.current) setMembership(next);
    } catch (reason) {
      // A failed read keeps what was last known; it says nothing about the account.
      if (current() && attempt === request.current) {
        setError(reason instanceof Error ? reason.message : t("mobile.membership.readFailed"));
      }
    } finally {
      if (current() && attempt === request.current) setLoading(false);
    }
  }, [current, t, userId]);

  useFocusEffect(
    useCallback(() => {
      void refresh();
      // Account status managed on a computer syncs automatically when returning to the app.
      const subscription = AppState.addEventListener("change", (state) => {
        if (state === "active") void refresh();
      });
      return () => subscription.remove();
    }, [refresh]),
  );

  const presentation = formatMobileMembershipState(membership, loading, locale);

  return (
    <View style={{ gap: 4 }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <View style={{ flex: 1, flexDirection: "row", flexWrap: "wrap", alignItems: "center", columnGap: 10, rowGap: 4 }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 4, backgroundColor: colors.fill, borderRadius: radius.chip, paddingHorizontal: 8, paddingVertical: 4 }}>
            {membership?.plan === "pro" ? <Icon sf="checkmark.seal.fill" md="verified" size={14} color={colors.label} /> : null}
            <Text style={[type.footnote, { color: colors.label, fontWeight: "600" }]}>{presentation.headline}</Text>
          </View>
          {presentation.subtitle ? (
            <Text style={[type.footnote, { color: colors.secondaryLabel, fontVariant: ["tabular-nums"] }]}>{presentation.subtitle}</Text>
          ) : null}
        </View>
        <Pressable
          onPress={() => {
            haptics.selection();
            void refresh();
          }}
          disabled={loading}
          accessibilityState={{ disabled: loading, busy: loading }}
          accessibilityRole="button"
          accessibilityLabel={loading ? t("mobile.membership.refreshing") : t("mobile.membership.refresh")}
          style={({ pressed }) => ({
            // A 17 pt glyph in a 44 pt target: its edge, not the target's, rests on the card's padding.
            width: 44, height: 44, marginRight: -13, alignItems: "center", justifyContent: "center",
            opacity: pressed ? 0.5 : 1,
          })}
        >
          {loading ? <ActivityIndicator size="small" color={colors.secondaryLabel} />
            : <Icon sf="arrow.clockwise" md="refresh" size={17} color={colors.secondaryLabel} weight="medium" />}
        </Pressable>
      </View>
      {presentation.freeHint ? <Text style={[type.footnote, { color: colors.secondaryLabel }]}>{presentation.freeHint}</Text> : null}
      {error ? <Text accessibilityRole="alert" accessibilityLiveRegion="polite" style={[type.footnote, { color: colors.danger }]}>{error}</Text> : null}
    </View>
  );
}
