// Long messages over an end-to-end channel, and the queue that sends them.
//
// A WebSocket message arrives whole: while a 13 MB picture crosses a slow link, nothing behind it
// is seen, not even the answer to a heartbeat. When both ends of a channel said `frag` in their
// handshake, a long message travels as part records instead. Each record is sealed like any
// other message of the channel (same keys, same counter), so the order and replay rules of
// `SecureChannel` cover it and the gateway still sees only ciphertext and lengths.

/** First character of a part record. JSON-RPC text starts with `{` or `[`, never with this. */
const PART = "\u0001";
const HEADER = /^(\d{1,15})\.(\d{1,9})\.([01])$/;
/**
 * A record that carries nothing: "your long message is arriving". The side sending one hears
 * nothing else until it is through, and not every socket can tell that its own data is leaving
 * (React Native's reports no send buffer), so the receiver says so now and then.
 */
export const PROGRESS_RECORD = "\u0002";

/** Longer messages are split, into parts of this many characters. */
export const FRAGMENT_CHARS = 64 * 1024;
/** The longest message a channel carries in parts: what one relay frame may hold. */
export const MAX_MESSAGE_CHARS = 40 * 1024 * 1024;
/** Messages one channel may be receiving at a time. A sender here has one. */
const MAX_PARTIAL_MESSAGES = 4;

export class FragmentError extends Error {}

export interface AssemblerLimits {
  maxMessageChars?: number;
  maxMessages?: number;
}

/** Receiving side of a channel that agreed to parts: gives back whole messages. */
export class FragmentAssembler {
  private readonly partial = new Map<number, { chunks: string[]; chars: number }>();
  private chars = 0;
  private readonly maxChars: number;
  private readonly maxMessages: number;

  constructor(limits: AssemblerLimits = {}) {
    this.maxChars = limits.maxMessageChars ?? MAX_MESSAGE_CHARS;
    this.maxMessages = limits.maxMessages ?? MAX_PARTIAL_MESSAGES;
  }

  /** Messages that have started and not finished. */
  get pending(): number {
    return this.partial.size;
  }

  /** Characters held for them. */
  get pendingChars(): number {
    return this.chars;
  }

  /**
   * Takes one opened record. Returns the message it completes (a record that isn't a part is a
   * whole message), or undefined while one is still arriving. Throws `FragmentError` for a part
   * that can't follow what came before: the channel is ordered, so that is never a late packet.
   */
  accept(plain: string): string | undefined {
    if (plain === PROGRESS_RECORD) return undefined;
    if (!plain.startsWith(PART)) return plain;
    const end = plain.indexOf("\n");
    const header = end > 0 && end <= 32 ? HEADER.exec(plain.slice(1, end)) : null;
    if (!header) throw new FragmentError("unreadable part");
    const id = Number(header[1]);
    const index = Number(header[2]);
    const last = header[3] === "1";
    const length = plain.length - end - 1;
    // An empty part adds nothing, so a message made of them would never reach its size limit.
    if (length === 0) throw new FragmentError("empty part");
    let entry = this.partial.get(id);
    if (index === 0) {
      if (entry) throw new FragmentError("message started twice");
      if (this.partial.size >= this.maxMessages) throw new FragmentError("too many messages at once");
      this.partial.set(id, (entry = { chunks: [], chars: 0 }));
    } else if (!entry || entry.chunks.length !== index) {
      throw new FragmentError("part out of order");
    }
    // Everything unfinished counts against one message's size: what a peer can make this side hold.
    if (this.chars + length > this.maxChars) throw new FragmentError("message too long");
    entry.chunks.push(plain.slice(end + 1));
    entry.chars += length;
    this.chars += length;
    if (!last) return undefined;
    this.partial.delete(id);
    this.chars -= entry.chars;
    return entry.chunks.join("");
  }

  clear(): void {
    this.partial.clear();
    this.chars = 0;
  }
}

/** Where a part of `size` characters starting at `from` ends: never between the halves of a surrogate pair. */
function partEnd(text: string, from: number, size: number): number {
  let end = Math.min(text.length, from + size);
  if (end < text.length) {
    const code = text.charCodeAt(end - 1);
    // Each part is encoded as UTF-8 on its own: half a pair would come out as U+FFFD.
    if (code >= 0xd800 && code <= 0xdbff) end = end - 1 > from ? end - 1 : end + 1;
  }
  return end;
}

/** The part records of `text`, in order. */
export function splitMessage(text: string, id: number, size = FRAGMENT_CHARS): string[] {
  const records: string[] = [];
  for (let from = 0, index = 0; from < text.length; index++) {
    const end = partEnd(text, from, size);
    records.push(`${PART}${id}.${index}.${end >= text.length ? 1 : 0}\n${text.slice(from, end)}`);
    from = end;
  }
  return records;
}

/** An answer to a request, as `RpcPeer` writes one. */
const RESPONSE = /^\{"jsonrpc":"2\.0","id":(?:-?\d+|"(?:[^"\\]|\\.)*"|null),"(?:result|error)":/;

export interface OutboxOptions<T> {
  /** Seals one record for `owner`'s channel and hands it to the connection; false when it can't take it. */
  write: (owner: T, record: string) => boolean;
  /** Bytes the connection has accepted and not written yet. */
  buffered: () => number;
  /** `write` said no: the channel is over, since a record was lost from it. */
  failed: (owner: T) => void;
  /** Nothing more is handed to the connection while it holds more than this (default 256 KB). */
  highWater?: number;
  /** How soon to look again after stopping for `highWater`. */
  retryMs?: number;
  fragmentChars?: number;
}

interface Entry<T> {
  owner: T;
  text: string;
  /** Sent in parts. */
  split: boolean;
  response: boolean;
  id: number;
  offset: number;
  index: number;
}

/**
 * What waits to be sent on the channels (`T`) that share one path: every channel of one device on
 * the computer, the one channel of a `TunnelSocket` on a device. Records are sealed when they
 * leave, not when they are queued, so the channel's counter follows the order on the wire.
 *
 * A channel's messages leave in the order they were sent, with one exception: a short answer
 * goes ahead of the parts still waiting of long answers. Two answers belong to two requests,
 * and neither waits for the other. Anything else keeps its place: a session's events are numbered,
 * and a client takes an answer to mean that what was sent before it has arrived.
 */
export class TunnelOutbox<T> {
  private queue: Entry<T>[] = [];
  private chars = 0;
  private held = false;
  private pumping = false;
  private timer?: ReturnType<typeof setTimeout>;
  private nextId = 1;
  private readonly highWater: number;
  private readonly retryMs: number;
  private readonly fragmentChars: number;

  constructor(private readonly options: OutboxOptions<T>) {
    this.highWater = options.highWater ?? 256 * 1024;
    this.retryMs = options.retryMs ?? 15;
    this.fragmentChars = options.fragmentChars ?? FRAGMENT_CHARS;
  }

  /** Characters waiting here. */
  get queued(): number {
    return this.chars;
  }

  get holding(): boolean {
    return this.held;
  }

  /**
   * Queues one message and sends what can go now. `fragments`: the channel agreed to parts.
   * False for a message no channel can carry; nothing is queued then.
   */
  send(owner: T, text: string, fragments: boolean): boolean {
    if (fragments && text.length > MAX_MESSAGE_CHARS) return false;
    const split = fragments && text.length > this.fragmentChars;
    const entry: Entry<T> = { owner, text, split, response: RESPONSE.test(text), id: split ? this.nextId++ : 0, offset: 0, index: 0 };
    let at = this.queue.length;
    if (!split) {
      while (at > 0) {
        const ahead = this.queue[at - 1]!;
        // Another channel's long message never orders this one; this channel's does unless both are answers.
        if (!ahead.split || (ahead.owner === owner && !(ahead.response && entry.response))) break;
        at--;
      }
    }
    this.queue.splice(at, 0, entry);
    this.chars += text.length;
    this.pump();
    return true;
  }

  /** Stops (the far side is backed up) or resumes handing records to the connection. */
  hold(on: boolean): void {
    this.held = on;
    if (!on) this.pump();
  }

  /** Sends everything `owner` has waiting now, whatever the buffers say: it is about to close and its messages go first. */
  flush(owner: T): void {
    for (const entry of this.queue.filter((candidate) => candidate.owner === owner)) {
      while (this.queue.includes(entry)) {
        if (!this.options.write(owner, this.take(entry))) return this.drop(owner);
      }
    }
  }

  /** Forgets what `owner` has waiting: its channel closed. */
  drop(owner: T): void {
    this.queue = this.queue.filter((entry) => {
      if (entry.owner !== owner) return true;
      this.chars -= entry.text.length - entry.offset;
      return false;
    });
    if (this.queue.length === 0) this.disarm();
  }

  clear(): void {
    this.queue = [];
    this.chars = 0;
    this.disarm();
  }

  pump(): void {
    // `write` and `failed` may come back here (a channel closing drops its entries).
    if (this.pumping) return;
    this.pumping = true;
    try {
      while (this.queue.length > 0 && !this.held) {
        if (this.options.buffered() > this.highWater) {
          this.arm();
          break;
        }
        const entry = this.queue[0]!;
        if (!this.options.write(entry.owner, this.take(entry))) this.options.failed(entry.owner);
      }
    } finally {
      this.pumping = false;
    }
  }

  /** The next record of `entry`, which leaves the queue with its last one. */
  private take(entry: Entry<T>): string {
    let record: string;
    let done = true;
    if (!entry.split) {
      record = entry.text;
      this.chars -= entry.text.length;
    } else {
      const end = partEnd(entry.text, entry.offset, this.fragmentChars);
      done = end >= entry.text.length;
      record = `${PART}${entry.id}.${entry.index++}.${done ? 1 : 0}\n${entry.text.slice(entry.offset, end)}`;
      this.chars -= end - entry.offset;
      entry.offset = end;
    }
    if (done) this.queue.splice(this.queue.indexOf(entry), 1);
    return record;
  }

  private arm(): void {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.pump();
    }, this.retryMs);
    (this.timer as { unref?: () => void }).unref?.();
  }

  private disarm(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
  }
}

/**
 * Whether a socket is getting its own data out. A connection busy sending a long message hears
 * nothing back until it is through, which looks like a dead one; a send buffer that shrinks by
 * real writes is the difference. Sockets that don't report a buffer never count as sending.
 */
export class SendProgress {
  private sent = 0;
  private flushed = 0;
  private backlog = 0;

  /** Call for everything handed to the socket (characters undercount bytes, which only makes this stricter). */
  wrote(chars: number): void {
    this.sent += chars;
  }

  /** True when a backlog seen at the previous look has since been written out, at least in part. */
  look(buffered: number | undefined): boolean {
    const now = buffered ?? 0;
    const flushed = this.sent - now;
    // A buffer that reads the same as last time proves nothing, whatever was handed over since:
    // some sockets report a number they never update.
    const advanced = this.backlog > 0 && now !== this.backlog && flushed > this.flushed;
    this.flushed = flushed;
    this.backlog = now;
    return advanced;
  }
}
