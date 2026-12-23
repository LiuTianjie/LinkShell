import { createTerminalReplay, type TerminalReplayProblem } from "@linkshell/client-core";
import { localText, type LocalizedTriplet } from "./locale-text";

export type { TerminalReplayTarget } from "@linkshell/client-core";

const PROBLEMS: Record<TerminalReplayProblem, LocalizedTriplet> = {
  cancelled: { zh: "终端恢复已取消", en: "Terminal restore was cancelled", ja: "ターミナルの復元をキャンセルしました" },
  state_incomplete: { zh: "终端恢复状态不完整", en: "The terminal state is incomplete", ja: "ターミナルの状態が不完全です" },
  recording_incomplete: { zh: "终端回放数据不完整", en: "The terminal replay is incomplete", ja: "ターミナルの再生データが不完全です" },
  recording_out_of_order: { zh: "终端回放顺序无效", en: "The terminal replay is out of order", ja: "ターミナルの再生順序が不正です" },
  recording_range_mismatch: { zh: "终端回放范围不一致", en: "The terminal replay range doesn't match", ja: "ターミナルの再生範囲が一致しません" },
};

export const { restoreTerminalState, restoreTerminalRecording } = createTerminalReplay(
  (problem) => new Error(localText(PROBLEMS[problem])),
);
