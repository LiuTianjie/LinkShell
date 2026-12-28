import {
  normalizeMarkdownForDisplay,
  replaceInlineMathWithUnicode,
  splitMarkdownDisplayMath,
  splitMarkdownImages,
  splitMarkdownMermaid,
  type MarkdownSegment,
} from "@linkshell/client-core";
import { memo, use, useMemo, type ComponentProps } from "react";
import { Platform, Pressable, View, useColorScheme } from "react-native";
import { Text } from "@/components/fixed-text";
import { Icon } from "@/components/icon";
import { openSwarmBoard } from "@/components/swarm/swarm-banner";
import { TimelineSession } from "@/components/timeline/context";
import { ContentBoundary } from "./content-boundary";
import { openLink, useLinkBase } from "@/lib/links";
import { useLocale, type Locale } from "@/lib/locale";
import { EnrichedMarkdownText, type MarkdownStyle, type TextContextMenuItem, type TextSelectionMenuConfig } from "react-native-enriched-markdown";
import { colors as themeColors, palette, type Palette } from "@/theme/colors";
import { mono, radius, type } from "@/theme/type";
import { MathBlock } from "./math-block";
import { MermaidBlock } from "./mermaid-block";
import { MarkdownImage } from "./timeline/attachments";

function markdownStyle(p: Palette, variant: "chat" | "thought", dark: boolean): MarkdownStyle {
  const body =
    variant === "thought"
      ? { fontSize: type.subhead.fontSize, lineHeight: 21, color: p.secondaryLabel }
      : { fontSize: type.chat.fontSize, lineHeight: type.chat.lineHeight, color: p.label };
  return {
    paragraph: { ...body, marginBottom: 10 },
    h1: { ...body, ...type.title, marginTop: 6, marginBottom: 8 },
    h2: { ...body, ...type.title3, marginTop: 6, marginBottom: 6 },
    h3: { ...body, ...type.headline, marginTop: 4, marginBottom: 4 },
    h4: { ...body, fontWeight: "600", marginBottom: 4 },
    h5: { ...body, fontWeight: "600", marginBottom: 4 },
    h6: { ...body, fontWeight: "600", color: p.secondaryLabel, marginBottom: 4 },
    list: { ...body, bulletColor: p.secondaryLabel, markerColor: p.secondaryLabel, gapWidth: 8, marginLeft: 18, itemSpacing: 4, marginBottom: 10 },
    // Explicitly clear the library's light-only #F9FAFB blockquote fill so dark mode never renders white boxes.
    blockquote: { ...body, color: p.secondaryLabel, backgroundColor: "transparent", borderColor: p.quote, borderWidth: 3, gapWidth: 12, marginBottom: 10 },
    // Android resolves a named family through React Native's font manager, where "monospace"
    // falls back to the proportional default; empty means the library's own monospace.
    // The border matches the fill: the library's default is a pink outline.
    code: {
      fontFamily: Platform.OS === "android" ? "" : mono,
      fontSize: 14,
      color: p.inlineCode,
      backgroundColor: p.inlineCodeBackground,
      borderColor: p.inlineCodeBackground,
    },
    codeBlock: {
      fontFamily: mono,
      fontSize: 13,
      lineHeight: 19,
      color: p.codeText,
      backgroundColor: p.code,
      borderColor: p.codeBorder,
      borderWidth: 1,
      borderRadius: radius.control,
      padding: 12,
      marginBottom: 12,
      syntaxColors: p.syntax,
    },
    link: { color: p.accent, underline: false },
    strong: { color: variant === "thought" ? p.secondaryLabel : p.label },
    underline: { color: body.color },
    strikethrough: { color: p.tertiaryLabel },
    highlight: { color: body.color, backgroundColor: dark ? "rgba(234,179,77,0.28)" : "rgba(254,240,138,0.65)" },
    spoiler: { color: p.secondaryLabel },
    math: { color: body.color, backgroundColor: p.code },
    inlineMath: { color: body.color },
    table: {
      fontSize: type.subhead.fontSize,
      color: p.label,
      borderColor: p.separator,
      borderRadius: radius.control,
      headerBackgroundColor: p.tableHeader,
      // The library's defaults are light-only (white rows, near-black header text).
      headerTextColor: p.label,
      rowEvenBackgroundColor: "transparent",
      rowOddBackgroundColor: p.inlineCodeBackground,
      cellPaddingHorizontal: 10,
      cellPaddingVertical: 7,
      marginBottom: 12,
    },
    thematicBreak: { color: p.separator, height: 1, marginTop: 8, marginBottom: 14 },
    taskList: { checkedColor: p.accent, borderColor: p.tertiaryLabel, checkmarkColor: p.onAccent, checkboxSize: 16, checkedTextColor: p.secondaryLabel },
  };
}


/** The selection menu in the app's language: the library's labels are English. */
const SELECTION_MENU: Record<Locale, TextSelectionMenuConfig> = {
  zh: {
    copy: { label: "复制" },
    copyAsMarkdown: { label: "复制为 Markdown" },
    copyImageUrl: { label: "复制图片地址", pluralLabels: { other: "复制 {count} 个图片地址" } },
  },
  en: {
    copy: { label: "Copy" },
    copyAsMarkdown: { label: "Copy as Markdown" },
    copyImageUrl: { label: "Copy Image URL", pluralLabels: { one: "Copy Image URL", other: "Copy {count} Image URLs" } },
  },
  ja: {
    copy: { label: "コピー" },
    copyAsMarkdown: { label: "Markdown としてコピー" },
    copyImageUrl: { label: "画像の URL をコピー", pluralLabels: { other: "画像の URL を {count} 件コピー" } },
  },
};

const STANDALONE_SWARM_LINK_RE =
  /^\[([^\]]+)\]\((sidecar:\/\/swarm\/swarm_board[^)\s]*)\)$/i;

type RichMarkdownSegment =
  | MarkdownSegment
  | { kind: "math"; tex: string }
  | { kind: "mermaid"; code: string }
  | { kind: "swarm-pill"; label: string; url: string };

function splitSwarmSidecarPills(markdown: string): RichMarkdownSegment[] {
  if (!markdown.includes("sidecar://swarm/swarm_board")) {
    return [{ kind: "markdown", text: markdown }];
  }
  const lines = markdown.split("\n");
  const out: RichMarkdownSegment[] = [];
  let buffer: string[] = [];
  const flush = () => {
    const joined = buffer.join("\n").trim();
    if (joined) out.push({ kind: "markdown", text: joined });
    buffer = [];
  };
  for (const line of lines) {
    const match = STANDALONE_SWARM_LINK_RE.exec(line.trim());
    if (match) {
      flush();
      out.push({ kind: "swarm-pill", label: match[1]!.trim(), url: match[2]!.trim() });
    } else {
      buffer.push(line);
    }
  }
  flush();
  return out;
}

/** Agent markdown, rendered natively; the tail fades in while it streams. */
const MarkdownBody = memo(function MarkdownBody({
  text,
  streaming = false,
  variant = "chat",
  menu,
}: {
  text: string;
  streaming?: boolean;
  variant?: "chat" | "thought";
  /** Actions added to the menu of selected text, ahead of Copy. */
  menu?: TextContextMenuItem[];
}) {
  const dark = useColorScheme() === "dark";
  const colors = dark ? palette.dark : palette.light;
  const base = useLinkBase();
  const sessionId = use(TimelineSession);
  const { locale } = useLocale();
  const style = useMemo(() => markdownStyle(colors, variant, dark), [colors, variant, dark]);
  const segments = useMemo((): RichMarkdownSegment[] => {
    const normalized = normalizeMarkdownForDisplay(text);
    const mermaidSegments = splitMarkdownMermaid(normalized);
    const out: RichMarkdownSegment[] = [];
    for (const mSeg of mermaidSegments) {
      if (mSeg.kind === "mermaid") {
        out.push(mSeg);
        continue;
      }
      const mathSegments = splitMarkdownDisplayMath(mSeg.text);
      for (const seg of mathSegments) {
        if (seg.kind === "math") {
          out.push(seg);
        } else {
          for (const piece of splitMarkdownImages(replaceInlineMathWithUnicode(seg.text))) {
            if (piece.kind === "markdown") out.push(...splitSwarmSidecarPills(piece.text));
            else out.push(piece);
          }
        }
      }
    }
    return out;
  }, [text]);
  const selectionColor = colors.accent;

  if (segments.length === 1 && segments[0]!.kind === "markdown") {
    return (
      <EnrichedMarkdownText
        allowFontScaling={false}
        maxFontSizeMultiplier={1}
        markdown={segments[0]!.text}
        flavor="github"
        markdownStyle={style}
        streamingAnimation={streaming}
        enableTaskListItemToggle={false}
        selectionColor={selectionColor}
        onLinkPress={({ url }) => openLink(url, base, sessionId)}
        contextMenuItems={menu}
        selectionMenuConfig={SELECTION_MENU[locale]}
      />
    );
  }

  return (
    <View style={{ gap: 8 }}>
      {segments.map((segment, index) =>
        segment.kind === "image" ? (
          <MarkdownImage key={`img:${index}:${segment.url}`} url={segment.url} alt={segment.alt} />
        ) : segment.kind === "swarm-pill" ? (
          sessionId ? (
            <Pressable
              key={`swarm:${index}:${segment.url}`}
              accessibilityRole="button"
              accessibilityLabel={segment.label}
              onPress={() => openSwarmBoard(sessionId)}
              style={({ pressed }) => ({
                alignSelf: "flex-start",
                flexDirection: "row",
                alignItems: "center",
                gap: 6,
                height: 32,
                paddingHorizontal: 12,
                borderRadius: 999,
                borderWidth: 1,
                borderColor: colors.separator,
                backgroundColor: pressed ? themeColors.fill : themeColors.inset,
              })}
            >
              <Icon sf="hexagon" md="hub" size={14} color={colors.secondaryLabel} />
              <Text style={[type.footnote, { color: colors.label, fontWeight: "500" }]}>
                {segment.label}
              </Text>
              <Icon sf="chevron.right" md="chevron_right" size={12} color={colors.tertiaryLabel} />
            </Pressable>
          ) : (
            <Text key={`swarm:${index}`} style={[type.footnote, { color: colors.secondaryLabel }]}>
              {segment.label}
            </Text>
          )
        ) : segment.kind === "mermaid" ? (
          <ContentBoundary
            key={`mermaid:${index}`}
            source="mermaid"
            resetKey={segment.code}
            fallback={<Text selectable style={{ fontFamily: mono, fontSize: 13, lineHeight: 19, color: colors.codeText }}>{segment.code}</Text>}
          >
            <MermaidBlock code={segment.code} colors={colors} dark={dark} />
          </ContentBoundary>
        ) : segment.kind === "math" ? (
          <ContentBoundary
            key={`math:${index}`}
            source="math"
            resetKey={segment.tex}
            fallback={<Text selectable style={{ fontFamily: mono, fontSize: 13, lineHeight: 19, color: colors.codeText }}>{segment.tex}</Text>}
          >
            <MathBlock tex={segment.tex} colors={colors} compact={variant === "thought"} />
          </ContentBoundary>
        ) : (
          <EnrichedMarkdownText
            key={`md:${index}`}
            allowFontScaling={false}
            maxFontSizeMultiplier={1}
            markdown={segment.text}
            flavor="github"
            markdownStyle={style}
            streamingAnimation={streaming && index === segments.length - 1}
            enableTaskListItemToggle={false}
            selectionColor={selectionColor}
            onLinkPress={({ url }) => openLink(url, base, sessionId)}
            contextMenuItems={menu}
            selectionMenuConfig={SELECTION_MENU[locale]}
          />
        ),
      )}
    </View>
  );
});

/** Markdown that fails to render shows as the plain text it was, not the app's error page. */
export const Markdown = memo(function Markdown(props: ComponentProps<typeof MarkdownBody>) {
  const dark = useColorScheme() === "dark";
  const colors = dark ? palette.dark : palette.light;
  const thought = props.variant === "thought";
  const fallback = (
    <Text selectable style={[thought ? type.subhead : type.chat, { color: thought ? colors.secondaryLabel : colors.label }]}>
      {props.text}
    </Text>
  );
  return (
    <ContentBoundary source="markdown" resetKey={props.text} fallback={fallback}>
      <MarkdownBody {...props} />
    </ContentBoundary>
  );
});
