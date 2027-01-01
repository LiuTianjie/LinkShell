/**
 * Reference-counted multi-computer connection pool (mirrors desktop-ui's `ComputerConnections`).
 *
 * Separates lightweight RPC consumers (`metadataOnly: true`, e.g. All-Computers Home/Projects
 * summaries) from full active consumers (`metadataOnly: false`, which also manage `HostStreams`),
 * so switching into a computer that is already retained in the background promotes its existing
 * `HostLink` + `ClientStore` in 0ms with zero reconnection.
 */

export interface PooledConnectionLike {
  streams: {
    start(): void;
    stop(): void;
  };
}

export interface PooledConnectionEntry<T extends PooledConnectionLike> {
  connection: T;
  close: () => void;
  activate?: () => void;
}

interface InternalEntry<T extends PooledConnectionLike> {
  connection: T;
  close: () => void;
  activate?: () => void;
  users: number;
  streamUsers: number;
}

export interface AcquiredConnection<T extends PooledConnectionLike> {
  connection: T;
  release: () => void;
}

export class ComputerConnectionPool<T extends PooledConnectionLike, K = unknown> {
  private readonly entries = new Map<string, InternalEntry<T>>();
  private readonly seeded = new Map<string, T>();
  private readonly listeners = new Set<() => void>();

  constructor(
    private readonly open: (key: string, descriptor: K, seeded?: T) => PooledConnectionEntry<T>,
    private readonly updateDescriptor?: (connection: T, descriptor: K) => void,
  ) {}

  /**
   * Registers a pre-instantiated connection before effects run so any child `acquire(key)`
   * that executes prior to the owner's `retainExisting(key)` adopts this exact instance
   * instead of creating a duplicate connection.
   */
  seed(key: string, connection: T): void {
    if (!this.entries.has(key)) {
      this.seeded.set(key, connection);
    }
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private notify(): void {
    for (const listener of this.listeners) listener();
  }

  private attachRef(
    key: string,
    retained: InternalEntry<T>,
    created: boolean,
    options?: { metadataOnly?: boolean },
  ): AcquiredConnection<T> {
    retained.users += 1;
    const usesStreams = !options?.metadataOnly;
    if (usesStreams && retained.streamUsers++ === 0) {
      try {
        retained.activate?.();
        retained.connection.streams.start();
      } catch (error) {
        retained.streamUsers -= 1;
        retained.users -= 1;
        if (retained.users === 0) {
          this.remove(key);
        } else {
          retained.connection.streams.stop();
        }
        throw error;
      }
    }
    if (created) this.notify();

    let released = false;
    return {
      connection: retained.connection,
      release: () => {
        if (released || this.entries.get(key) !== retained) return;
        released = true;
        if (usesStreams) retained.streamUsers -= 1;
        retained.users -= 1;
        if (retained.users === 0) {
          this.remove(key);
        } else if (usesStreams && retained.streamUsers === 0) {
          retained.connection.streams.stop();
        }
      },
    };
  }

  acquire(
    key: string,
    descriptor: K,
    options?: { metadataOnly?: boolean },
  ): AcquiredConnection<T> {
    let entry = this.entries.get(key);
    let created = false;
    if (!entry) {
      const prebuilt = this.seeded.get(key);
      if (prebuilt !== undefined) this.seeded.delete(key);
      const opened = this.open(key, descriptor, prebuilt);
      entry = {
        connection: opened.connection,
        close: opened.close,
        activate: opened.activate,
        users: 0,
        streamUsers: 0,
      };
      this.entries.set(key, entry);
      created = true;
    } else if (this.updateDescriptor) {
      this.updateDescriptor(entry.connection, descriptor);
    }
    return this.attachRef(key, entry, created, options);
  }

  /**
   * Retains an already-instantiated `connection` if the pool does not hold `key` yet, or reuses
   * the existing pool entry when `connection` came from `pool.get(key)` or was adopted from `seed()`.
   */
  retainExisting(
    key: string,
    openExisting: () => PooledConnectionEntry<T>,
    descriptor?: K,
    options?: { metadataOnly?: boolean },
  ): AcquiredConnection<T> {
    let entry = this.entries.get(key);
    let created = false;
    if (!entry) {
      this.seeded.delete(key);
      const existing = openExisting();
      entry = {
        connection: existing.connection,
        close: existing.close,
        activate: existing.activate,
        users: 0,
        streamUsers: 0,
      };
      this.entries.set(key, entry);
      created = true;
    } else if (descriptor !== undefined && this.updateDescriptor) {
      this.updateDescriptor(entry.connection, descriptor);
    }
    return this.attachRef(key, entry, created, options);
  }

  get(key: string): T | undefined {
    return this.entries.get(key)?.connection;
  }

  has(key: string): boolean {
    return this.entries.has(key);
  }

  refCount(key: string): { users: number; streamUsers: number } {
    const entry = this.entries.get(key);
    return entry ? { users: entry.users, streamUsers: entry.streamUsers } : { users: 0, streamUsers: 0 };
  }

  values(): T[] {
    return [...this.entries.values()].map((entry) => entry.connection);
  }

  keys(): string[] {
    return [...this.entries.keys()];
  }

  remove(key: string): void {
    const entry = this.entries.get(key);
    if (!entry) return;
    this.entries.delete(key);
    entry.close();
    this.notify();
  }

  clear(): void {
    for (const key of [...this.entries.keys()]) {
      this.remove(key);
    }
  }
}
