import type { ReactNode } from "react";
import { Text } from "@/components/fixed-text";
import { useLocale } from "@/lib/locale";
import type { LocalizedTriplet } from "@/lib/locale-text";
import type { Row } from "@/lib/timeline-rows";
import { colors } from "@/theme/colors";
import { type } from "@/theme/type";
import { ContentBoundary } from "../content-boundary";

/** The desktop's words for the same fallback. */
export const ROW_FALLBACK_COPY: LocalizedTriplet = { zh: "这条内容无法显示", en: "This item can't be shown", ja: "この項目は表示できません" };

/**
 * What a row's content gets another try on: an item is replaced (not mutated) when it changes,
 * and a folded run's row is rebuilt whenever the items under it may have. A recycled cell gets
 * a new one, so a failure never sticks to the next row drawn in the same cell.
 */
export function rowResetKey(row: Row): unknown {
  return row.type === "item" ? row.item : row;
}

function RowFallback() {
  const { pick } = useLocale();
  return (
    <Text numberOfLines={1} style={[type.footnote, { color: colors.tertiaryLabel, paddingVertical: 4 }]}>
      {pick(ROW_FALLBACK_COPY)}
    </Text>
  );
}

/** One timeline row's content: if it throws, only this row falls back to one line, in its place in the list. */
export function RowBoundary({ row, children }: { row: Row; children: ReactNode }) {
  return (
    <ContentBoundary source="timeline-row" resetKey={rowResetKey(row)} fallback={<RowFallback />}>
      {children}
    </ContentBoundary>
  );
}
