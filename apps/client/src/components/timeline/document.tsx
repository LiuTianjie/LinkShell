import { useMemo } from "react";
import { Pressable } from "react-native";
import { transcriptCopy } from "@linkshell/client-core";
import { useLocale } from "@/lib/locale";
import { colors } from "@/theme/colors";
import { type } from "@/theme/type";
import { Text } from "../fixed-text";
import { Markdown } from "../markdown";
import { useTimelineComposerActions } from "./context";

export function DocumentQuote({ text, source }: { text: string; source: string }) {
  const composer = useTimelineComposerActions();
  const { locale } = useLocale();
  if (!composer) return null;
  return (
    <Pressable accessibilityRole="button" style={{ alignSelf: "flex-start", minHeight: 44, justifyContent: "center" }}
      onPress={() => composer.quote(text, source)}>
      <Text style={[type.footnote, { color: colors.accent }]}>{transcriptCopy(locale).quote}</Text>
    </Pressable>
  );
}

/** Feedback stays in the user's draft until they send it. */
export function TranscriptDocument({ text, source }: { text: string; source: string }) {
  const composer = useTimelineComposerActions();
  const { locale } = useLocale();
  const menu = useMemo(() => composer ? [{
    text: transcriptCopy(locale).quote,
    icon: "quote.opening",
    onPress: (selection: { text: string }) => composer.quote(selection.text, source),
  }] : undefined, [composer, locale, source]);
  return <>
    <Markdown text={text} menu={menu} />
    <DocumentQuote text={text} source={source} />
  </>;
}
