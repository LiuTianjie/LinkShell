import { createTerminalReplay, type HostLink, type TerminalReplayProblem } from "@linkshell/client-core";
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

/** The host pages forward by bytes. A request for the last N frames can take
 * several pages. Keep the upper bound fixed even as the PTY appends output. */
export async function readTerminalWindow(
  link: Pick<HostLink, "call">,
  terminalId: string,
  throughFrame: number,
  current: () => boolean,
) {
  const afterFrame = Math.max(0, throughFrame - 32);
  let cursor = afterFrame;
  let truncated = false;
  const parts: string[] = [];
  while (cursor < throughFrame) {
    if (!current()) throw new Error(localText(PROBLEMS.cancelled));
    const page = await link.call("terminals.replay", { terminalId, afterFrame: cursor, throughFrame });
    if (!current()) throw new Error(localText(PROBLEMS.cancelled));
    // Host maintenance trims a prefix covered by a snapshot. Only the
    // read-only text log may stop at that boundary. A hole between pages
    // or frames is still a broken recording.
    if (cursor === afterFrame) {
      const first = page.frames[0];
      if (!first && page.nextFrame === cursor && !page.done) {
        return { afterFrame: 0, data: "", truncated: true };
      }
      if (first && first.frame > cursor + 1) {
        truncated = true;
        cursor = first.frame - 1;
      }
    }
    if (!page.frames.length) throw new Error(localText(PROBLEMS.recording_incomplete));
    for (const frame of page.frames) {
      if (frame.frame !== cursor + 1) throw new Error(localText(PROBLEMS.recording_out_of_order));
      parts.push(frame.data);
      cursor = frame.frame;
    }
    if (cursor !== page.nextFrame || cursor > throughFrame || page.done !== (cursor === throughFrame)) {
      throw new Error(localText(PROBLEMS.recording_range_mismatch));
    }
  }
  return { afterFrame: truncated ? 0 : afterFrame, data: parts.join(""), truncated };
}
