import { Pressable, View } from "react-native";
import { Text } from "./fixed-text";
import { Icon } from "./icon";
import { Glass } from "./glass";
import { useActions, useClient } from "@/lib/client";
import { useLocale } from "@/lib/locale";
import { colors } from "@/theme/colors";
import { radius, type } from "@/theme/type";

export function SessionNotices({ sessionId }: { sessionId: string }) {
  const notices = useClient((state) => state.notices[sessionId]);
  const { dismissNotice } = useActions();
  const { pick } = useLocale();
  return <>{notices?.map((notice) => <Glass key={notice.id} style={{ paddingLeft: 14, paddingRight: 2, paddingBottom: 12, borderRadius: radius.panel, gap: 2 }}>
    <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}><Text style={[type.subhead, { flex: 1, color: notice.severity === "error" ? colors.danger : notice.severity === "warning" ? colors.waiting : colors.label, fontWeight: "600" }]}>{notice.title}</Text><Pressable onPress={() => dismissNotice(sessionId, notice.id)} accessibilityRole="button" accessibilityLabel={pick({ zh: "关闭提示", en: "Dismiss", ja: "閉じる" })} style={{ width: 44, height: 44, alignItems: "center", justifyContent: "center" }}><Icon sf="xmark" md="close" size={12} color={colors.secondaryLabel} weight="semibold" /></Pressable></View>
    {notice.description ? <Text selectable style={[type.footnote, { color: colors.secondaryLabel, paddingRight: 12 }]}>{notice.description}</Text> : null}
  </Glass>)}</>;
}
