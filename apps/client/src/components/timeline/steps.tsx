import { describeFailures, describeSteps, describeTurnWork, tallySteps } from "@linkshell/client-core";
import { useTranscript } from "./context";
import type { Step } from "@/lib/timeline-rows";
import { memo } from "react";
import { Pressable } from "react-native";
import { Text } from "@/components/fixed-text";
import { duration } from "@/lib/format";
import { haptics } from "@/lib/haptics";
import { useLocale } from "@/lib/locale";
import { DiffStat } from "@/components/diff-stat";
import { colors } from "@/theme/colors";
import { type } from "@/theme/type";
import { Icon } from "../icon";
import { ROW_HEIGHT, ROW_SLOP, RowChevron, RowGlyph } from "./tool-call";

/**
 * A run of finished working steps folded into one line. The steps stay one
 * tap away, and open in place as ordinary rows.
 */
export const StepsSummary = memo(function StepsSummary({ steps, open, onToggle }: { steps: Step[]; open: boolean; onToggle: () => void }) {
  const { locale } = useLocale();
  const t = tallySteps(steps);
  const label = useTranscript().summary(steps, locale) ?? describeSteps(t, locale);
  const failures = describeFailures(t, locale);
  const first = steps[0]!;
  const last = steps[steps.length - 1]!;
  const end = last.endedTs ?? last.ts;
  const elapsed = end - first.ts;
  return (
    <Pressable
      onPress={() => {
        haptics.selection();
        onToggle();
      }}
      accessibilityRole="button"
      accessibilityState={{ expanded: open }}
      accessibilityLabel={`${label}${failures ?? ""}`}
      hitSlop={ROW_SLOP}
      style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", gap: 8, minHeight: ROW_HEIGHT, opacity: pressed ? 0.6 : 1 })}
    >
      <RowGlyph>
        <Icon sf="wrench.and.screwdriver" md="build" size={14} color={colors.secondaryLabel} />
      </RowGlyph>
      <Text numberOfLines={1} style={[type.subhead, { flex: 1, color: colors.secondaryLabel }]}>
        {label}
        {failures ? <Text style={{ color: t.failedAgents > 0 ? colors.danger : colors.secondaryLabel }}>{failures}</Text> : null}
      </Text>
      {t.added || t.removed ? (
        <Text style={[type.footnote, { fontVariant: ["tabular-nums"], fontWeight: "600" }]}>
          <DiffStat added={t.added} removed={t.removed} />
        </Text>
      ) : elapsed >= 2000 ? (
        <Text style={[type.footnote, { color: colors.tertiaryLabel }]}>{duration(elapsed)}</Text>
      ) : null}
      <RowChevron open={open} />
    </Pressable>
  );
}, (before, after) =>
  // The rows are built again on every streamed chunk, with new arrays of the same steps (and a new
  // toggle for the same run: the same steps are the same run).
  before.open === after.open && before.steps.length === after.steps.length && before.steps.every((step, index) => step === after.steps[index]));

/**
 * A completed turn's pre-answer work (intermediate commentary, tool runs, and
 * resolved permissions) collapsed into one quiet line right above the final
 * reply — matching the mainstream "用时 X 分 Y 秒 >" pattern across all agents.
 */
export const TurnWorkSummary = memo(function TurnWorkSummary({
  steps,
  durationMs,
  open,
  onToggle,
}: {
  steps: Step[];
  durationMs?: number;
  open: boolean;
  onToggle: () => void;
}) {
  const { locale } = useLocale();
  const { label, tally, agentFailureNote } = describeTurnWork(steps, durationMs, locale);
  return (
    <Pressable
      onPress={() => {
        haptics.selection();
        onToggle();
      }}
      accessibilityRole="button"
      accessibilityState={{ expanded: open }}
      accessibilityLabel={`${label}${agentFailureNote ?? ""}`}
      hitSlop={ROW_SLOP}
      style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", gap: 8, minHeight: ROW_HEIGHT, opacity: pressed ? 0.6 : 1 })}
    >
      {/* The same line as a run of steps: its glyph keeps the text on their edge and the opened steps' rule under it. */}
      <RowGlyph>
        <Icon sf="clock" md="schedule" size={14} color={colors.secondaryLabel} />
      </RowGlyph>
      <Text numberOfLines={1} style={[type.subhead, { flex: 1, color: colors.secondaryLabel, fontVariant: ["tabular-nums"] }]}>
        {label}
        {agentFailureNote ? <Text style={{ color: colors.danger }}>{agentFailureNote}</Text> : null}
      </Text>
      {tally.added || tally.removed ? (
        <Text style={[type.footnote, { fontVariant: ["tabular-nums"], fontWeight: "600" }]}>
          <DiffStat added={tally.added} removed={tally.removed} />
        </Text>
      ) : null}
      <RowChevron open={open} />
    </Pressable>
  );
}, (before, after) =>
  before.open === after.open &&
  before.durationMs === after.durationMs &&
  before.steps.length === after.steps.length &&
  before.steps.every((step, index) => step === after.steps[index]));
