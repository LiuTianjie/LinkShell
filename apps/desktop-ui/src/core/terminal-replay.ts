import { createTerminalReplay, type TerminalReplayPage, type TerminalReplayProblem } from "@linkshell/client-core";
import {
  MAX_CODE_FONT_SIZE,
  MIN_CODE_FONT_SIZE,
  clampCodeFontSize,
  readCodeFontSize,
  setCodeFontSize,
} from "./code-font";

export interface ReplayTerminal {
  reset(): void;
  resize(cols: number, rows: number): void;
  write(data: string, callback: () => void): void;
}

export const MIN_TERMINAL_FONT_SIZE = MIN_CODE_FONT_SIZE;
export const MAX_TERMINAL_FONT_SIZE = MAX_CODE_FONT_SIZE;
export const MAX_WARM_TERMINALS = 4;

export function clampTerminalFontSize(size: number): number {
  return clampCodeFontSize(size);
}

export function readTerminalFontSize(): number {
  return readCodeFontSize();
}

export function saveTerminalFontSize(size: number): number {
  return setCodeFontSize(size);
}

/** Updates an ordered warm terminal LRU list (`maxWarm = 4`), returning `{ next, evicted }`. */
export function touchTerminalLru(
  current: readonly string[],
  terminalId: string,
  maxWarm = MAX_WARM_TERMINALS,
): { next: string[]; evicted: string[] } {
  const filtered = current.filter((id) => id !== terminalId);
  filtered.push(terminalId);
  if (filtered.length <= maxWarm) {
    return { next: filtered, evicted: [] };
  }
  const split = filtered.length - maxWarm;
  return {
    next: filtered.slice(split),
    evicted: filtered.slice(0, split),
  };
}

const PROBLEMS: Record<TerminalReplayProblem, string> = {
  cancelled: "终端恢复已取消",
  state_incomplete: "终端恢复状态不完整",
  recording_incomplete: "终端回放数据不完整",
  recording_out_of_order: "终端回放顺序无效",
  recording_range_mismatch: "终端回放范围不一致",
};

const cancelled = () => new Error(PROBLEMS.cancelled);

const { restoreTerminalState, restoreTerminalRecording } = createTerminalReplay(
  (problem) => new Error(PROBLEMS[problem]),
);

export function writeTerminal(term: ReplayTerminal, data: string): Promise<void> {
  if (!data) return Promise.resolve();
  return new Promise((resolve) => term.write(data, resolve));
}

export async function replayTerminal(
  term: ReplayTerminal,
  result: {
    reset: boolean;
    replay: string;
    terminal: { cols: number; rows: number };
    recording?: { afterFrame: number; throughFrame: number };
    state?: {
      snapshotId: string;
      length: number;
      frame: number;
      cols: number;
      rows: number;
    };
  },
  load: (after: number, through: number) => Promise<TerminalReplayPage>,
  current: () => boolean,
  options?: {
    loadState: (
      snapshotId: string,
      offset: number,
    ) => Promise<{ data: string; nextOffset: number; done: boolean }>;
    onProgress?: (completed: number, total: number) => void;
  },
): Promise<void> {
  if (!current()) throw cancelled();
  if (result.state) {
    if (!options) throw new Error("终端恢复状态不可用，请重试");
    const state = result.state;
    let completed = 0;
    let pendingReset = true;
    options.onProgress?.(0, state.length);
    await restoreTerminalState(
      {
        beginReplay: async () => {
          // Defer `term.reset()` until the first snapshot chunk arrives over the network so
          // reconnecting / re-hydrating terminals never flash blank during WAN round-trips.
          pendingReset = true;
        },
        replay: async (data) => {
          if (!current()) throw cancelled();
          if (pendingReset) {
            pendingReset = false;
            term.reset();
            term.resize(state.cols, state.rows);
          }
          await writeTerminal(term, data);
          if (!current()) throw cancelled();
          completed += data.length;
          options.onProgress?.(completed, state.length);
        },
        endReplay: async () => {
          if (pendingReset && current()) {
            pendingReset = false;
            term.reset();
            term.resize(state.cols, state.rows);
          }
        },
      },
      state,
      (offset) => options.loadState(state.snapshotId, offset),
      current,
    );
  } else if (result.recording) {
    await restoreTerminalRecording(
      {
        beginReplay: async (reset) => {
          if (reset) term.reset();
        },
        replay: async (data, cols, rows) => {
          if (!current()) throw cancelled();
          term.resize(cols, rows);
          await writeTerminal(term, data);
        },
        endReplay: async () => {},
      },
      result.recording,
      load,
      current,
    );
  } else {
    if (result.reset) term.reset();
    term.resize(result.terminal.cols, result.terminal.rows);
    await writeTerminal(term, result.replay);
  }
  if (!current()) throw cancelled();
}
