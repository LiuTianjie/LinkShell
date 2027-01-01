import { useMemo } from "react";
import { useColorScheme, View } from "react-native";
import { Text } from "@/components/fixed-text";
import { parse, SvgAst } from "react-native-svg";
import { agentLook } from "@/theme/agents";
import { agentMarks, type AgentMark } from "@/theme/agent-marks";

/** The first path of a full icon when it is a plain white plate. */
const WHITE_PLATE = /(<path d="[^"]*" fill=")#fff(")/;
const marks = new Map<string, ReturnType<typeof parse>>();
const DARK_PLATE = "#1c1c1e";

/** How bright a `#rrggbb` tile is, 0 (black) to 1 (white). */
function brightness(hex: string): number {
  const value = Number.parseInt(hex.slice(1), 16);
  return (0.2126 * ((value >> 16) & 255) + 0.7152 * ((value >> 8) & 255) + 0.0722 * (value & 255)) / 255;
}

/**
 * Which of a mark's two variants to draw. Monochrome marks (Copilot, Grok, Cursor…) come as a dark
 * tile for light mode and a white one for dark mode: in a dark list those white squares were the
 * brightest thing on screen. In dark mode the darker of the two tiles is used, with its own
 * foreground, so every tile rests; the marks themselves are untouched.
 */
function markVariant(mark: AgentMark | undefined, scheme: "light" | "dark"): "light" | "dark" {
  if (scheme === "dark" && mark?.bg && brightness(mark.bg.light) < brightness(mark.bg.dark)) return "light";
  return scheme;
}

/** The agent's app-icon style tile, drawn from its official mark. */
export function AgentTile({ agent, size = 40, dimmed = false }: { agent: string; size?: number; dimmed?: boolean }) {
  const scheme = useColorScheme() === "dark" ? "dark" : "light";
  const mark = agentMarks[agent];
  const look = agentLook(agent);
  const corner = size * 0.26;
  const variant = markVariant(mark, scheme);
  const fgColor = mark?.fg?.[variant] ?? "#ffffff";
  const ast = useMemo(() => {
    if (!mark) return null;
    const key = `${agent}:${scheme}`;
    const cached = marks.get(key);
    if (cached) return cached;
    const svg = mark.svg
      .replace(/<path(?![^>]*\bfill=)/g, `<path fill="${fgColor}"`)
      .replaceAll("currentColor", fgColor);
    // A complete icon whose plate is plain white (Codex) was the one bright square left in a dark
    // list. Its glyph is untouched; only the plate goes dark, as the desktop shows the same glyph
    // on its dark surfaces.
    const parsed = parse(scheme === "dark" && mark.full ? svg.replace(WHITE_PLATE, `$1${DARK_PLATE}$2`) : svg);
    marks.set(key, parsed);
    return parsed;
  }, [agent, mark, fgColor, scheme]);

  const frame = {
    width: size,
    height: size,
    borderRadius: corner,
    borderCurve: "continuous" as const,
    overflow: "hidden" as const,
    opacity: dimmed ? 0.5 : 1,
    // A hairline keeps light tiles from dissolving into light backgrounds, and near-black ones into a black page.
    boxShadow: scheme === "light" ? "inset 0 0 0 0.5px rgba(0,0,0,0.08)" : "inset 0 0 0 0.5px rgba(255,255,255,0.16)",
  };

  if (mark && ast && mark.full) {
    return (
      <View style={frame} accessibilityRole="image" accessibilityLabel={look.name}>
        <SvgAst ast={ast} override={{ width: size, height: size }} />
      </View>
    );
  }

  const background = mark?.bg?.[variant] ?? (scheme === "dark" ? "#3a3b44" : "#767986");
  return (
    <View
      style={[frame, { backgroundColor: background, alignItems: "center", justifyContent: "center" }]}
      accessibilityRole="image"
      accessibilityLabel={look.name}
    >
      {ast ? (
        <SvgAst ast={ast} override={{ width: size * 0.62, height: size * 0.62, color: fgColor }} />
      ) : (
        <Text style={{ color: "#ffffff", fontSize: size * 0.44, fontWeight: "700" }}>{look.name.slice(0, 1).toUpperCase()}</Text>
      )}
    </View>
  );
}
