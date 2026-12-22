/** How long the grid must hold still before the computer's terminal is resized to it. */
export const TERMINAL_RESIZE_SETTLE_MS = 120;

export interface TerminalGridSize {
  cols: number;
  rows: number;
}

/**
 * Sends only the size the grid settles on. The keyboard lifts the terminal frame by
 * frame, so the grid passes through a dozen row counts in a quarter second; resizing
 * the PTY at each one makes a full-screen program redraw that many times.
 */
export function createTrailingResize(send: (size: TerminalGridSize) => void, delayMs = TERMINAL_RESIZE_SETTLE_MS) {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let pending: TerminalGridSize | null = null;
  const cancel = () => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
    pending = null;
  };
  return {
    request(size: TerminalGridSize) {
      pending = size;
      if (timer !== null) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        const next = pending;
        pending = null;
        if (next) send(next);
      }, delayMs);
    },
    cancel,
  };
}

/**
 * The last `max` characters of a stream, kept as the chunks that arrived: appending
 * costs the chunk, not a copy of everything kept (output arrives in many small chunks).
 */
export class RecentOutput {
  private chunks: string[] = [];
  private head = 0;
  private size = 0;

  constructor(private readonly max: number) {}

  append(chunk: string): void {
    if (!chunk) return;
    this.chunks.push(chunk);
    this.size += chunk.length;
    while (this.chunks.length - this.head > 1 && this.size - this.chunks[this.head]!.length >= this.max) {
      this.size -= this.chunks[this.head]!.length;
      this.head += 1;
    }
    if (this.head > 256 && this.head * 2 > this.chunks.length) {
      this.chunks = this.chunks.slice(this.head);
      this.head = 0;
    }
  }

  text(): string {
    const joined = this.head === 0 ? this.chunks.join("") : this.chunks.slice(this.head).join("");
    return joined.length > this.max ? joined.slice(-this.max) : joined;
  }

  clear(): void {
    this.chunks = [];
    this.head = 0;
    this.size = 0;
  }
}
