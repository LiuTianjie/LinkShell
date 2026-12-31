import { useMemo, useState } from "react";
import { Pressable, ScrollView, View } from "react-native";
import { documentSections, sectionQuote, transcriptCopy, transcriptDocumentBase } from "@linkshell/client-core";
import { LinkBase, useLinkBase } from "@/lib/links";
import { useLocale } from "@/lib/locale";
import { colors } from "@/theme/colors";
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
        <Pressable accessibilityRole="button" style={{ minHeight: 44, justifyContent: "center" }} onPress={() => add(text)}>
          <Text style={[type.footnote, { color: colors.accent }]}>{words.quote}</Text>
        </Pressable>
        {sections.length > 0 ? (
          <Pressable accessibilityRole="button" accessibilityState={{ expanded }}
            style={{ minHeight: 44, justifyContent: "center" }} onPress={() => setExpandedFor(expanded ? undefined : text)}>
            <Text style={[type.footnote, { color: colors.accent }]}>{expanded ? words.closeSections : words.section}</Text>
          </Pressable>
        ) : null}
      </View>
      {expanded ? (
        <ScrollView nestedScrollEnabled style={{ maxHeight: 240 }} keyboardShouldPersistTaps="handled">
          {sections.map(section => (
            <Pressable key={section.start} accessibilityRole="button" style={{ minHeight: 44, alignItems: "center", flexDirection: "row", gap: 10 }}
              onPress={() => add(sectionQuote(text, source, section))}>
              <Text style={[type.caption, { color: colors.secondaryLabel }]}>L{section.line}</Text>
              <Text numberOfLines={2} style={[type.subhead, { color: colors.label, flex: 1 }]}>{section.title}</Text>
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
