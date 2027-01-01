import { Text } from "@/components/fixed-text";
import { colors } from "@/theme/colors";
import { type } from "@/theme/type";

/** "+12 −3", leaving out a side that is zero: a new file is "+16", not "+16 −0" in red. Goes inside a Text. */
export function DiffStat({ added, removed }: { added: number; removed: number }) {
  return (
    <>
      {added ? <Text style={{ color: colors.diffAddText }}>+{added}</Text> : null}
      {added && removed ? " " : null}
      {removed ? <Text style={{ color: colors.diffDelText }}>−{removed}</Text> : null}
    </>
  );
}

/**
 * A change count standing by itself, beside a file or after a summary: one size and weight
 * wherever it is, so a total never reads as more important than the rows it adds up.
 */
export function DiffStatLabel({ added, removed }: { added: number; removed: number }) {
  if (!added && !removed) return null;
  return (
    <Text numberOfLines={1} style={[type.footnote, { flexShrink: 0, fontVariant: ["tabular-nums"], fontWeight: "600" }]}>
      <DiffStat added={added} removed={removed} />
    </Text>
  );
}
