import { parseLatexAst, type LatexNode } from "@linkshell/client-core";
import { memo, useMemo } from "react";
import { Platform, ScrollView, StyleSheet, Text, View, type TextStyle } from "react-native";
import type { Palette } from "@/theme/colors";
import { radius } from "@/theme/type";

const MATH_SERIF = Platform.select({ ios: "Georgia", android: "serif", default: "serif" });

function MathNodes({
  nodes,
  fontSize,
  color,
}: {
  nodes: readonly LatexNode[];
  fontSize: number;
  color: string;
}) {
  const baseText: TextStyle = {
    fontFamily: MATH_SERIF,
    fontSize,
    lineHeight: Math.round(fontSize * 1.3),
    color,
  };
  const scriptSize = Math.max(10, Math.round(fontSize * 0.72));

  return (
    <View style={styles.row}>
      {nodes.map((node, index) => {
        switch (node.type) {
          case "text":
            return (
              <Text key={index} allowFontScaling={false} style={baseText}>
                {node.value}
              </Text>
            );
          case "symbol": {
            const isRelOrBin =
              node.value === "=" ||
              node.value === "+" ||
              node.value === "−" ||
              node.value === "≤" ||
              node.value === "≥" ||
              node.value === "≠" ||
              node.value === "≈" ||
              node.value === "→" ||
              node.value === "⇒" ||
              node.value === "∈";
            return (
              <Text
                key={index}
                allowFontScaling={false}
                style={[
                  baseText,
                  node.italic ? styles.italic : undefined,
                  isRelOrBin ? styles.opPad : undefined,
                  node.value === "," ? styles.commaPad : undefined,
                ]}
              >
                {node.value}
              </Text>
            );
          }
          case "operator":
            return (
              <Text key={index} allowFontScaling={false} style={[baseText, styles.operator]}>
                {node.value}
              </Text>
            );
          case "space":
            return (
              <View
                key={index}
                style={{ width: node.size === "quad" ? fontSize : node.size === "med" ? fontSize * 0.45 : fontSize * 0.25 }}
              />
            );
          case "frac": {
            const subSize = Math.max(11, Math.round(fontSize * 0.84));
            return (
              <View key={index} style={styles.frac}>
                <MathNodes nodes={node.num} fontSize={subSize} color={color} />
                {!node.barless && <View style={[styles.fracBar, { backgroundColor: color }]} />}
                <MathNodes nodes={node.den} fontSize={subSize} color={color} />
              </View>
            );
          }
          case "sqrt": {
            const subSize = Math.max(11, Math.round(fontSize * 0.92));
            return (
              <View key={index} style={styles.sqrtWrap}>
                {node.index && (
                  <View style={styles.sqrtIndex}>
                    <MathNodes nodes={node.index} fontSize={scriptSize} color={color} />
                  </View>
                )}
                <Text allowFontScaling={false} style={[baseText, { fontSize: Math.round(fontSize * 1.15) }]}>
                  √
                </Text>
                <View style={[styles.sqrtBody, { borderTopColor: color }]}>
                  <MathNodes nodes={node.body} fontSize={subSize} color={color} />
                </View>
              </View>
            );
          }
          case "bigop":
            return (
              <View key={index} style={styles.bigOp}>
                {node.sup && <MathNodes nodes={node.sup} fontSize={scriptSize} color={color} />}
                <Text allowFontScaling={false} style={[baseText, { fontSize: Math.round(fontSize * 1.45), lineHeight: Math.round(fontSize * 1.5) }]}>
                  {node.symbol}
                </Text>
                {node.sub && <MathNodes nodes={node.sub} fontSize={scriptSize} color={color} />}
              </View>
            );
          case "script":
            return (
              <View key={index} style={styles.scriptWrap}>
                <MathNodes nodes={[node.base]} fontSize={fontSize} color={color} />
                <View style={styles.scriptStack}>
                  {node.sup && (
                    <View style={styles.sup}>
                      <MathNodes nodes={node.sup} fontSize={scriptSize} color={color} />
                    </View>
                  )}
                  {node.sub && (
                    <View style={styles.sub}>
                      <MathNodes nodes={node.sub} fontSize={scriptSize} color={color} />
                    </View>
                  )}
                </View>
              </View>
            );
          case "delim": {
            const tall = node.body.some((child) => child.type === "frac" || child.type === "matrix" || child.type === "bigop");
            const delimStyle: TextStyle = {
              ...baseText,
              fontSize: tall ? Math.round(fontSize * 1.55) : fontSize,
              lineHeight: tall ? Math.round(fontSize * 1.75) : Math.round(fontSize * 1.3),
              fontWeight: tall ? "300" : "400",
            };
            return (
              <View key={index} style={styles.row}>
                {!!node.left && (
                  <Text allowFontScaling={false} style={[delimStyle, styles.delimLeft]}>
                    {node.left}
                  </Text>
                )}
                <MathNodes nodes={node.body} fontSize={fontSize} color={color} />
                {!!node.right && (
                  <Text allowFontScaling={false} style={[delimStyle, styles.delimRight]}>
                    {node.right}
                  </Text>
                )}
              </View>
            );
          }
          case "accent":
            return (
              <View key={index} style={styles.row}>
                <MathNodes nodes={node.body} fontSize={fontSize} color={color} />
                <Text allowFontScaling={false} style={baseText}>
                  {node.accent}
                </Text>
              </View>
            );
          case "matrix": {
            const cellSize = Math.max(12, Math.round(fontSize * 0.9));
            const delimStyle: TextStyle = {
              ...baseText,
              fontSize: Math.round(fontSize * Math.min(2.2, 1.15 + node.rows.length * 0.35)),
              fontWeight: "300",
            };
            return (
              <View key={index} style={styles.row}>
                {!!node.left && (
                  <Text allowFontScaling={false} style={[delimStyle, styles.delimLeft]}>
                    {node.left}
                  </Text>
                )}
                <View style={styles.matrixRows}>
                  {node.rows.map((row, rIdx) => (
                    <View key={rIdx} style={styles.matrixRow}>
                      {row.map((cell, cIdx) => (
                        <View key={cIdx} style={styles.matrixCell}>
                          <MathNodes nodes={cell} fontSize={cellSize} color={color} />
                        </View>
                      ))}
                    </View>
                  ))}
                </View>
                {!!node.right && (
                  <Text allowFontScaling={false} style={[delimStyle, styles.delimRight]}>
                    {node.right}
                  </Text>
                )}
              </View>
            );
          }
        }
      })}
    </View>
  );
}

/**
 * Zero-WebView native Flexbox renderer for display LaTeX math blocks (`\[...\]` / `$$...$$`).
 * Renders fractions, roots, stacked limits, superscripts/subscripts, and matrices at native 120fps.
 */
export const MathBlock = memo(function MathBlock({
  tex,
  colors,
  compact = false,
}: {
  tex: string;
  colors: Palette;
  compact?: boolean;
}) {
  const ast = useMemo(() => parseLatexAst(tex), [tex]);
  const fontSize = compact ? 15 : 17;

  return (
    <View
      style={[
        styles.container,
        {
          backgroundColor: colors.code,
          borderColor: colors.codeBorder,
        },
      ]}
    >
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        contentContainerStyle={styles.scrollContent}
      >
        <MathNodes nodes={ast} fontSize={fontSize} color={colors.label} />
      </ScrollView>
    </View>
  );
});

const styles = StyleSheet.create({
  container: {
    borderRadius: radius.control,
    borderWidth: StyleSheet.hairlineWidth,
    marginVertical: 4,
    overflow: "hidden",
  },
  scrollContent: {
    paddingHorizontal: 14,
    paddingVertical: 12,
    alignItems: "center",
    minWidth: "100%",
    justifyContent: "center",
  },
  row: {
    flexDirection: "row",
    alignItems: "center",
  },
  italic: {
    fontStyle: "italic",
  },
  operator: {
    marginHorizontal: 2,
  },
  opPad: {
    marginHorizontal: 4,
  },
  commaPad: {
    marginRight: 6,
  },
  frac: {
    alignItems: "center",
    marginHorizontal: 3,
  },
  fracBar: {
    height: 1,
    alignSelf: "stretch",
    marginVertical: 2,
    minWidth: 14,
  },
  sqrtWrap: {
    flexDirection: "row",
    alignItems: "center",
    marginHorizontal: 2,
  },
  sqrtIndex: {
    alignSelf: "flex-start",
    marginRight: -3,
  },
  sqrtBody: {
    borderTopWidth: 1,
    paddingTop: 1,
    paddingHorizontal: 2,
  },
  bigOp: {
    alignItems: "center",
    marginHorizontal: 4,
  },
  scriptWrap: {
    flexDirection: "row",
    alignItems: "center",
  },
  scriptStack: {
    justifyContent: "space-between",
    marginLeft: 1,
  },
  sup: {
    marginBottom: 4,
  },
  sub: {
    marginTop: 4,
  },
  delimLeft: {
    marginRight: 2,
  },
  delimRight: {
    marginLeft: 2,
  },
  matrixRows: {
    gap: 6,
    paddingHorizontal: 4,
  },
  matrixRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
  },
  matrixCell: {
    alignItems: "center",
  },
});
