import { localText } from "./locale-text";

const cancelled = () => new Error(localText({ zh: "终端恢复已取消", en: "Terminal restore was cancelled", ja: "ターミナルの復元をキャンセルしました" }));

/** A recording contains the geometry before each chunk, including resize-only frames. */
export interface TerminalFrame { frame: number; cols: number; rows: number; data: string }
export interface TerminalReplayPage { frames: TerminalFrame[]; nextFrame: number; done: boolean }
export interface TerminalReplayTarget {
  beginReplay(reset: boolean): Promise<void>;
  replay(data: string, cols: number, rows: number): Promise<void>;
  endReplay(): Promise<void>;
}

export async function restoreTerminalState(
  target: TerminalReplayTarget,
  state: { length: number; cols: number; rows: number },
  load: (offset: number) => Promise<{ data: string; nextOffset: number; done: boolean }>,
  current: () => boolean = () => true,
): Promise<void> {
  await target.beginReplay(true);
  try {
    let offset = 0;
    while (offset < state.length) {
      if (!current()) throw cancelled();
      const page = await load(offset);
      if (!current()) throw cancelled();
      if (!page.data.length || page.nextOffset !== offset + page.data.length || page.nextOffset > state.length || page.done !== (page.nextOffset === state.length)) {
        throw new Error(localText({ zh: "终端恢复状态不完整", en: "The terminal state is incomplete", ja: "ターミナルの状態が不完全です" }));
      }
      await target.replay(page.data, state.cols, state.rows);
      offset = page.nextOffset;
    }
  } finally { await target.endReplay(); }
}

export async function restoreTerminalRecording(
  target: TerminalReplayTarget,
  range: { afterFrame: number; throughFrame: number },
  load: (afterFrame: number, throughFrame: number) => Promise<TerminalReplayPage>,
  current: () => boolean = () => true,
): Promise<void> {
  await target.beginReplay(range.afterFrame === 0);
  try {
    let after = range.afterFrame;
    while (after < range.throughFrame) {
      if (!current()) throw cancelled();
      const page = await load(after, range.throughFrame);
      if (!current()) throw cancelled();
      if (page.nextFrame <= after || page.nextFrame > range.throughFrame || page.frames.length === 0) throw new Error(localText({ zh: "终端回放数据不完整", en: "The terminal replay is incomplete", ja: "ターミナルの再生データが不完全です" }));
      let batch: { data: string; cols: number; rows: number } | undefined;
      for (const frame of page.frames) {
        if (frame.frame !== after + 1 || frame.cols < 1 || frame.rows < 1) throw new Error(localText({ zh: "终端回放顺序无效", en: "The terminal replay is out of order", ja: "ターミナルの再生順序が不正です" }));
        // Keep resize boundaries, but drain the native parser once per batch
        // instead of crossing the JS/native bridge for every tiny PTY write.
        if (batch && (batch.cols !== frame.cols || batch.rows !== frame.rows)) {
          await target.replay(batch.data, batch.cols, batch.rows);
          batch = undefined;
        }
        if (batch) batch.data += frame.data;
        else batch = { data: frame.data, cols: frame.cols, rows: frame.rows };
        after = frame.frame;
      }
      if (after !== page.nextFrame || page.done !== (after === range.throughFrame)) throw new Error(localText({ zh: "终端回放范围不一致", en: "The terminal replay range doesn't match", ja: "ターミナルの再生範囲が一致しません" }));
      if (batch) await target.replay(batch.data, batch.cols, batch.rows);
    }
  } finally {
    // Native implementations drain their parser before unmuting writebacks.
    await target.endReplay();
  }
}
