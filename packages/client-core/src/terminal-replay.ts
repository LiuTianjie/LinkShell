// Putting a terminal back the way the host has it: either one saved state in chunks, or the
// recorded frames since a point. Every page is checked against the one before it, because a
// gap or a repeat would leave a terminal that looks fine and is wrong.

/** A recording contains the geometry before each chunk, including resize-only frames. */
export interface TerminalFrame {
  frame: number;
  cols: number;
  rows: number;
  data: string;
}

export interface TerminalReplayPage {
  frames: TerminalFrame[];
  nextFrame: number;
  done: boolean;
}

/** What is written into: a native terminal view on the phone, xterm on the desktop. */
export interface TerminalReplayTarget {
  beginReplay(reset: boolean): Promise<void>;
  replay(data: string, cols: number, rows: number): Promise<void>;
  endReplay(): Promise<void>;
}

export type TerminalReplayProblem =
  /** The view was closed or replaced while pages were loading. */
  | "cancelled"
  | "state_incomplete"
  | "recording_incomplete"
  | "recording_out_of_order"
  | "recording_range_mismatch";

export interface TerminalReplay {
  restoreTerminalState(
    target: TerminalReplayTarget,
    state: { length: number; cols: number; rows: number },
    load: (offset: number) => Promise<{ data: string; nextOffset: number; done: boolean }>,
    current?: () => boolean,
  ): Promise<void>;
  restoreTerminalRecording(
    target: TerminalReplayTarget,
    range: { afterFrame: number; throughFrame: number },
    load: (afterFrame: number, throughFrame: number) => Promise<TerminalReplayPage>,
    current?: () => boolean,
  ): Promise<void>;
}

/** `errorFor` words what went wrong for the reader: each client has its own languages. */
export function createTerminalReplay(errorFor: (problem: TerminalReplayProblem) => Error): TerminalReplay {
  return {
    async restoreTerminalState(target, state, load, current = () => true) {
      await target.beginReplay(true);
      try {
        let offset = 0;
        while (offset < state.length) {
          if (!current()) throw errorFor("cancelled");
          const page = await load(offset);
          if (!current()) throw errorFor("cancelled");
          if (
            !page.data.length ||
            page.nextOffset !== offset + page.data.length ||
            page.nextOffset > state.length ||
            page.done !== (page.nextOffset === state.length)
          ) {
            throw errorFor("state_incomplete");
          }
          await target.replay(page.data, state.cols, state.rows);
          offset = page.nextOffset;
        }
      } finally {
        await target.endReplay();
      }
    },

    async restoreTerminalRecording(target, range, load, current = () => true) {
      await target.beginReplay(range.afterFrame === 0);
      try {
        let after = range.afterFrame;
        while (after < range.throughFrame) {
          if (!current()) throw errorFor("cancelled");
          const page = await load(after, range.throughFrame);
          if (!current()) throw errorFor("cancelled");
          if (page.nextFrame <= after || page.nextFrame > range.throughFrame || page.frames.length === 0) {
            throw errorFor("recording_incomplete");
          }
          let batch: { data: string; cols: number; rows: number } | undefined;
          for (const frame of page.frames) {
            if (frame.frame !== after + 1 || frame.cols < 1 || frame.rows < 1) {
              throw errorFor("recording_out_of_order");
            }
            // Keep resize boundaries, but hand the target one write per geometry instead of
            // one per tiny PTY write: on the phone each write crosses into native code.
            if (batch && (batch.cols !== frame.cols || batch.rows !== frame.rows)) {
              await target.replay(batch.data, batch.cols, batch.rows);
              batch = undefined;
            }
            if (batch) batch.data += frame.data;
            else batch = { data: frame.data, cols: frame.cols, rows: frame.rows };
            after = frame.frame;
          }
          if (after !== page.nextFrame || page.done !== (after === range.throughFrame)) {
            throw errorFor("recording_range_mismatch");
          }
          if (batch) await target.replay(batch.data, batch.cols, batch.rows);
        }
      } finally {
        // A target drains what it was given before it lets the terminal answer again.
        await target.endReplay();
      }
    },
  };
}
