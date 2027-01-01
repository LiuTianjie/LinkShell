import { useMemo, useState } from "react";
import { Pressable, ScrollView, View } from "react-native";
import { documentSections, sectionQuote, transcriptCopy, transcriptDocumentBase } from "@linkshell/client-core";
import { LinkBase, useLinkBase } from "@/lib/links";
import { useLocale } from "@/lib/locale";
import { colors } from "@/theme/colors";
import { Icon } from "../icon";
import { type } from "@/theme/type";
import { Text } from "../fixed-text";
import { Markdown } from "../markdown";
import { useTimelineComposerActions } from "./context";

export function DocumentQuote({ text, source }: { text: string; source: string }) {
  const composer = useTimelineComposerActions();
  const { locale } = useLocale();
  const [expandedFor, setExpandedFor] = useState<string>();
  const sections = useMemo(() => documentSections(text), [text]);
  const expanded = expandedFor === text;
  const words = transcriptCopy(locale);
  if (!composer) return null;
  const add = (quote: string) => {
    setExpandedFor(undefined);
    composer.quote(quote, source);
  };
  return (
    <View>
      <View style={{ flexDirection: "row", flexWrap: "wrap", columnGap: 16 }}>
        <Pressable accessibilityRole="button" onPress={() => add(text)}
          style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", gap: 6, minHeight: 44, opacity: pressed ? 0.55 : 1 })}>
          <Icon sf="quote.opening" md="format_quote" size={14} color={colors.secondaryLabel} />
          <Text style={[type.footnote, { color: colors.label }]}>{words.quote}</Text>
        </Pressable>
        {sections.length > 0 ? (
          <Pressable accessibilityRole="button" accessibilityState={{ expanded }}
            style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", gap: 6, minHeight: 44, opacity: pressed ? 0.55 : 1 })}
            onPress={() => setExpandedFor(expanded ? undefined : text)}>
            <Text style={[type.footnote, { color: colors.label }]}>{expanded ? words.closeSections : words.section}</Text>
            <Icon sf={expanded ? "chevron.up" : "chevron.down"} md={expanded ? "expand_less" : "expand_more"}
              size={12} color={colors.quaternaryLabel} weight="semibold" />
          </Pressable>
        ) : null}
      </View>
      {expanded ? (
        <ScrollView nestedScrollEnabled style={{ maxHeight: 240, borderLeftWidth: 2, borderColor: colors.separator, marginLeft: 6 }} keyboardShouldPersistTaps="handled">
          {sections.map(section => (
            <Pressable key={section.start} accessibilityRole="button"
              style={({ pressed }) => ({
                minHeight: 44, paddingHorizontal: 12, alignItems: "center", flexDirection: "row", gap: 10,
                backgroundColor: pressed ? colors.fill : "transparent",
              })}
              onPress={() => add(sectionQuote(text, source, section))}>
              <Text numberOfLines={2} style={[type.subhead, { color: colors.label, flex: 1, paddingStart: Math.max(0, section.level - 2) * 12 }]}>{section.title}</Text>
              <Text style={[type.caption, { color: colors.secondaryLabel, fontVariant: ["tabular-nums"] }]}>L{section.line}</Text>
            </Pressable>
          ))}
        </ScrollView>
      ) : null}
    </View>
  );
}

/** Feedback stays in the user's draft until they send it. */
export function TranscriptDocument({ text, source, path }: { text: string; source: string; path?: string | null }) {
  const base = transcriptDocumentBase(path, useLinkBase());
  const composer = useTimelineComposerActions();
  const { locale } = useLocale();
  const menu = useMemo(() => composer ? [{
    text: transcriptCopy(locale).quote,
    icon: "quote.opening",
    onPress: (selection: { text: string }) => composer.quote(selection.text, source),
  }] : undefined, [composer, locale, source]);
  return <>
    <LinkBase value={base}><Markdown text={text} menu={menu} /></LinkBase>
    <DocumentQuote text={text} source={source} />
  </>;
}
