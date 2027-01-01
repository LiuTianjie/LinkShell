import {
  normalizeMarkdownForDisplay,
  replaceInlineMathWithUnicode,
  splitMarkdownDisplayMath,
  splitMarkdownImages,
  splitPreviewFences,
  unwrapMarkdownCarousels,
  type MarkdownSegment,
} from "@linkshell/client-core";
import { memo, use, useCallback, useMemo, useRef, type ComponentProps } from "react";
import { Platform, Pressable, View, useColorScheme } from "react-native";
import { Text } from "@/components/fixed-text";
import { Icon } from "@/components/icon";
import { openSwarmBoard } from "@/components/swarm/swarm-banner";
import { TimelineSession } from "@/components/timeline/context";
import { ContentBoundary } from "./content-boundary";
import { linkChatMarkdown } from "@/lib/chat-links";
import { openLink, useLinkBase } from "@/lib/links";
import { useLocale, type Locale } from "@/lib/locale";
import { EnrichedMarkdownText, type MarkdownStyle, type TextContextMenuItem, type TextSelectionMenuConfig } from "react-native-enriched-markdown";
import { colors as themeColors, palette, type Palette } from "@/theme/colors";
import { mono, radius, type } from "@/theme/type";
import { HtmlPreviewButton } from "./html-preview";
import { MathBlock } from "./math-block";
import { MermaidBlock } from "./mermaid-block";
import { LinkChip, MarkdownImage } from "./timeline/attachments";

function markdownStyle(p: Palette, variant: "chat" | "thought", dark: boolean, bleed: number): MarkdownStyle {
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
      // A table wider than the column rests on the text margin and scrolls out past it, to the
      // edge of the screen: the cut-off column at that edge is what says there is more.
      horizontalOverflow: bleed,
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
  | { kind: "html"; raw: string; code: string }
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

function parseRichMarkdownSegments(raw: string): RichMarkdownSegment[] {
  if (!raw) return [];
  const normalized = unwrapMarkdownCarousels(normalizeMarkdownForDisplay(raw));
  const fences = splitPreviewFences(normalized);
  const out: RichMarkdownSegment[] = [];
  for (const mSeg of fences) {
    if (mSeg.kind !== "markdown") {
      out.push(mSeg);
      continue;
    }
    const mathSegments = splitMarkdownDisplayMath(mSeg.text);
    for (const seg of mathSegments) {
      if (seg.kind === "math") {
        out.push(seg);
      } else {
        for (const piece of splitMarkdownImages(replaceInlineMathWithUnicode(seg.text))) {
          if (piece.kind === "markdown") out.push(...splitSwarmSidecarPills(linkChatMarkdown(piece.text)));
          else out.push(piece);
        }
      }
    }
  }
  return out;
}

const MOBILE_JOINED_LINE_RE =
  /^(\s{2,}|\t|\s{0,3}([-*+]|\d{1,9}[.)])(\s|$)|\s{0,3}>|\s*\|)/;
const MOBILE_LINK_REF_DEF_RE = /^ {0,3}\[[^\]]+\]:\s*\S/m;

function isEscapedChar(source: string, index: number): boolean {
  let backslashes = 0;
  for (let i = index - 1; i >= 0 && source[i] === "\\"; i -= 1) backslashes += 1;
  return backslashes % 2 === 1;
}

/**
 * Finds the furthest top-level blank-line block boundary in `tail` that is permanently complete
 * (outside code fences and display math, non-joined before/after lines, and `after` has completed
 * its `\n`), so completed streaming blocks freeze in O(1) without re-running regexes or GFM AST
 * parsing over 40 KB+ of finished Markdown at 20 Hz.
 */
function findMobileFrozenBoundary(
  tail: string,
): { cutOffset: number; guardOffset: number } | null {
  if (!tail.includes("\n\n") && !/\n[ \t\r]+\n/.test(tail)) return null;
  const lines: { text: string; endOffset: number }[] = [];
  let pos = 0;
  while (pos <= tail.length) {
    const nl = tail.indexOf("\n", pos);
    if (nl === -1) {
      lines.push({ text: tail.slice(pos), endOffset: tail.length });
      break;
    }
    lines.push({ text: tail.slice(pos, nl), endOffset: nl + 1 });
    pos = nl + 1;
    if (pos === tail.length) {
      lines.push({ text: "", endOffset: tail.length });
      break;
    }
  }

  let fence: { char: string; length: number } | undefined;
  let mathBlock: "$$" | "\\[" | undefined;
  let beforeLine: string | undefined;
  let cutOffset = 0;
  let guardOffset = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!.text;
    const trimmed = line.trim();

    if (!mathBlock) {
      const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
      if (marker) {
        if (!fence) {
          fence = { char: marker[0]!, length: marker.length };
        } else if (
          marker[0] === fence.char &&
          marker.length >= fence.length &&
          /^ {0,3}[`~]+\s*$/.test(line)
        ) {
          fence = undefined;
        }
      }
    }

    if (!fence) {
      if (!mathBlock) {
        if (
          trimmed === "$$" ||
          (trimmed.startsWith("$$") &&
            !(
              trimmed.endsWith("$$") &&
              trimmed.length > 4 &&
              !isEscapedChar(trimmed, trimmed.length - 2)
            ) &&
            !trimmed.slice(2).includes("$$"))
        ) {
          mathBlock = "$$";
        } else if (trimmed.startsWith("\\[")) {
          const closeIdx = trimmed.indexOf("\\]", 2);
          if (closeIdx < 0 || isEscapedChar(trimmed, closeIdx)) {
            mathBlock = "\\[";
          }
        }
      } else if (
        mathBlock === "$$" &&
        (trimmed === "$$" || (trimmed.endsWith("$$") && !isEscapedChar(trimmed, trimmed.length - 2)))
      ) {
        mathBlock = undefined;
      } else if (mathBlock === "\\[") {
        const closeIdx = line.indexOf("\\]");
        if (closeIdx >= 0 && !isEscapedChar(line, closeIdx)) {
          mathBlock = undefined;
        }
      }
    }

    if (trimmed !== "") {
      beforeLine = line;
      continue;
    }

    if (fence || mathBlock || i === lines.length - 1 || !beforeLine) continue;
    if (MOBILE_JOINED_LINE_RE.test(beforeLine)) continue;

    let afterIdx = -1;
    for (let j = i + 1; j < lines.length; j += 1) {
      if (lines[j]!.text.trim() !== "") {
        afterIdx = j;
        break;
      }
    }
    if (afterIdx < 0 || afterIdx >= lines.length - 1) continue;
    if (MOBILE_JOINED_LINE_RE.test(lines[afterIdx]!.text)) continue;

    cutOffset = lines[i]!.endOffset;
    guardOffset = lines[afterIdx]!.endOffset;
    beforeLine = undefined;
  }

  return cutOffset > 0 ? { cutOffset, guardOffset } : null;
}

const MarkdownSegmentItem = memo(function MarkdownSegmentItem({
  segment,
  streaming,
  variant,
  style,
  colors,
  dark,
  sessionId,
  locale,
  menu,
  onLinkPress,
}: {
  segment: RichMarkdownSegment;
  streaming: boolean;
  variant: "chat" | "thought";
  style: MarkdownStyle;
  colors: Palette;
  dark: boolean;
  sessionId: string | undefined;
  locale: Locale;
  menu?: TextContextMenuItem[];
  onLinkPress: (event: { url: string }) => void;
}) {
  if (segment.kind === "image") {
    const image = <MarkdownImage url={segment.url} alt={segment.alt} />;
    return segment.href ? (
      <View style={{ gap: 4 }}>
        {image}
        <LinkChip block={{ type: "resource_link", uri: segment.href, name: segment.alt || segment.href }} />
      </View>
    ) : image;
  }
  if (segment.kind === "swarm-pill") {
    return sessionId ? (
      <Pressable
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
        <Icon sf="chevron.right" md="chevron_right" size={12} color={themeColors.quaternaryLabel} weight="semibold" />
      </Pressable>
    ) : (
      <Text style={[type.footnote, { color: colors.secondaryLabel }]}>
        {segment.label}
      </Text>
    );
  }
  if (segment.kind === "mermaid") {
    return (
      <ContentBoundary
        source="mermaid"
        resetKey={segment.code}
        fallback={<Text selectable style={{ fontFamily: mono, fontSize: 13, lineHeight: 19, color: colors.codeText }}>{segment.code}</Text>}
      >
        <MermaidBlock code={segment.code} colors={colors} dark={dark} />
      </ContentBoundary>
    );
  }
  if (segment.kind === "math") {
    return (
      <ContentBoundary
        source="math"
        resetKey={segment.tex}
        fallback={<Text selectable style={{ fontFamily: mono, fontSize: 13, lineHeight: 19, color: colors.codeText }}>{segment.tex}</Text>}
      >
        <MathBlock tex={segment.tex} colors={colors} compact={variant === "thought"} />
      </ContentBoundary>
    );
  }
  const rendered = (
    <EnrichedMarkdownText
      allowFontScaling={false}
      maxFontSizeMultiplier={1}
      markdown={segment.kind === "html" ? segment.raw : segment.text}
      flavor="github"
      markdownStyle={style}
      streamingAnimation={streaming}
      enableTaskListItemToggle={false}
      selectionColor={colors.accent}
      onLinkPress={onLinkPress}
      contextMenuItems={menu}
      selectionMenuConfig={SELECTION_MENU[locale]}
    />
  );
  return segment.kind === "html" ? (
    <View>
      <HtmlPreviewButton source={segment.code} />
      {rendered}
    </View>
  ) : rendered;
});

/** Agent markdown, rendered natively; the tail fades in while it streams. */
const MarkdownBody = memo(function MarkdownBody({
  text,
  streaming = false,
  variant = "chat",
  menu,
  bleed = 0,
}: {
  text: string;
  streaming?: boolean;
  variant?: "chat" | "thought";
  /** The margin between this text and the screen's edge, which a wide table may scroll into. 0 inside a card. */
  bleed?: number;
  /** Actions added to the menu of selected text, ahead of Copy. */
  menu?: TextContextMenuItem[];
}) {
  const dark = useColorScheme() === "dark";
  const colors = dark ? palette.dark : palette.light;
  const base = useLinkBase();
  const sessionId = use(TimelineSession);
  const { locale } = useLocale();
  const style = useMemo(() => markdownStyle(colors, variant, dark, bleed), [colors, variant, dark, bleed]);
  const handleLinkPress = useCallback(
    ({ url }: { url: string }) => openLink(url, base, sessionId),
    [base, sessionId],
  );

  const frozenRef = useRef<{
    guardText: string;
    frozenEnd: number;
    frozenSegments: RichMarkdownSegment[];
    hasLinkDefs: boolean;
  }>({
    guardText: "",
    frozenEnd: 0,
    frozenSegments: [],
    hasLinkDefs: false,
  });

  const segments = useMemo((): RichMarkdownSegment[] => {
    const cache = frozenRef.current;
    if (
      (cache.frozenEnd > 0 || cache.hasLinkDefs) &&
      (text.length < cache.guardText.length || !text.startsWith(cache.guardText))
    ) {
      cache.guardText = "";
      cache.frozenEnd = 0;
      cache.frozenSegments = [];
      cache.hasLinkDefs = false;
    }

    if (!streaming && (!cache.frozenEnd || cache.hasLinkDefs)) {
      cache.hasLinkDefs = false;
      return parseRichMarkdownSegments(text);
    }
    if (!cache.hasLinkDefs) {
      const tailRaw = cache.frozenEnd > 0 ? text.slice(cache.frozenEnd) : text;
      if (MOBILE_LINK_REF_DEF_RE.test(tailRaw)) {
        cache.hasLinkDefs = true;
        cache.guardText = text;
        cache.frozenEnd = 0;
        cache.frozenSegments = [];
      } else {
        const boundary = streaming && findMobileFrozenBoundary(tailRaw);
        let activeTailRaw = tailRaw;
        if (boundary) {
          const completedChunk = tailRaw.slice(0, boundary.cutOffset);
          const addedSegments = parseRichMarkdownSegments(completedChunk);
          for (const seg of addedSegments) cache.frozenSegments.push(seg);
          const nextGuardEnd = cache.frozenEnd + boundary.guardOffset;
          cache.frozenEnd += boundary.cutOffset;
          cache.guardText = text.slice(0, nextGuardEnd);
          activeTailRaw = tailRaw.slice(boundary.cutOffset);
        }
        const tailSegments = activeTailRaw.trim() ? parseRichMarkdownSegments(activeTailRaw) : [];
        if (cache.frozenSegments.length === 0) return tailSegments;
        if (tailSegments.length === 0) return cache.frozenSegments.slice();
        return [...cache.frozenSegments, ...tailSegments];
      }
    }

    return parseRichMarkdownSegments(text);
  }, [streaming, text]);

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
        selectionColor={colors.accent}
        onLinkPress={handleLinkPress}
        contextMenuItems={menu}
        selectionMenuConfig={SELECTION_MENU[locale]}
      />
    );
  }

  return (
    <View style={{ gap: 8 }}>
      {segments.map((segment, index) => (
        <MarkdownSegmentItem
          key={
            segment.kind === "image"
              ? `img:${index}:${segment.url}`
              : segment.kind === "swarm-pill"
                ? `swarm:${index}:${segment.url}`
                : `${segment.kind}:${index}`
          }
          segment={segment}
          streaming={streaming && index === segments.length - 1}
          variant={variant}
          style={style}
          colors={colors}
          dark={dark}
          sessionId={sessionId}
          locale={locale}
          menu={menu}
          onLinkPress={handleLinkPress}
        />
      ))}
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
