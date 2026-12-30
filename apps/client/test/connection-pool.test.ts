import { describe, expect, it, vi } from "vitest";
import { ComputerConnectionPool, type PooledConnectionLike } from "../src/lib/connection-pool";

interface FakeConn extends PooledConnectionLike {
  id: string;
  label: string;
  streams: {
    start: ReturnType<typeof vi.fn>;
    stop: ReturnType<typeof vi.fn>;
  };
}

describe("ComputerConnectionPool", () => {
  it("shares one connection across metadata-only and full stream holders and promotes in 0ms", () => {
    const opened: string[] = [];
    const closed: string[] = [];
    const pool = new ComputerConnectionPool<FakeConn, { label: string }>(
      (key, desc) => {
        opened.push(key);
        const conn: FakeConn = {
          id: key,
          label: desc.label,
          streams: { start: vi.fn(), stop: vi.fn() },
        };
        return {
          connection: conn,
          close: () => closed.push(key),
        };
      },
      (conn, desc) => {
        conn.label = desc.label;
      },
    );

    // Background All-Computers retainer acquires metadata-only -> does not start HostStreams.
    const meta = pool.acquire("comp-b", { label: "Mac Mini" }, { metadataOnly: true });
    expect(opened).toEqual(["comp-b"]);
    expect(meta.connection.streams.start).not.toHaveBeenCalled();
    expect(pool.refCount("comp-b")).toEqual({ users: 1, streamUsers: 0 });

    // Switching active computer to comp-b reuses the exact same connection and starts streams.
    const active = pool.acquire("comp-b", { label: "Mac Mini (LAN)" }, { metadataOnly: false });
    expect(active.connection).toBe(meta.connection);
    expect(active.connection.label).toBe("Mac Mini (LAN)");
    expect(opened).toEqual(["comp-b"]);
    expect(meta.connection.streams.start).toHaveBeenCalledTimes(1);
    expect(pool.refCount("comp-b")).toEqual({ users: 2, streamUsers: 1 });

    // Switching away from comp-b stops streams but keeps the connection warm for metadata.
    active.release();
    expect(meta.connection.streams.stop).toHaveBeenCalledTimes(1);
    expect(closed).toEqual([]);
    expect(pool.has("comp-b")).toBe(true);
    expect(pool.refCount("comp-b")).toEqual({ users: 1, streamUsers: 0 });

    // Releasing the last retainer closes and evicts the entry.
    meta.release();
    expect(closed).toEqual(["comp-b"]);
    expect(pool.has("comp-b")).toBe(false);
    // Repeated release is idempotent.
    meta.release();
    expect(closed).toEqual(["comp-b"]);
  });

  it("supports adopting an existing connection via retainExisting without recreating it", () => {
    const closeSpy = vi.fn();
    const pool = new ComputerConnectionPool<FakeConn, { label: string }>(() => {
      throw new Error("should not call open when retainExisting provides the entry");
    });

    const existing: FakeConn = {
      id: "comp-a",
      label: "Studio",
      streams: { start: vi.fn(), stop: vi.fn() },
    };

    const held = pool.retainExisting(
      "comp-a",
      () => ({ connection: existing, close: closeSpy }),
      { label: "Studio" },
      { metadataOnly: false },
    );
    expect(held.connection).toBe(existing);
    expect(existing.streams.start).toHaveBeenCalledTimes(1);
    expect(pool.get("comp-a")).toBe(existing);

    // Acquiring metadata-only on the adopted connection shares it cleanly.
    const meta = pool.acquire("comp-a", { label: "Studio" }, { metadataOnly: true });
    expect(meta.connection).toBe(existing);
    expect(pool.refCount("comp-a")).toEqual({ users: 2, streamUsers: 1 });

    held.release();
    expect(existing.streams.stop).toHaveBeenCalledTimes(1);
    expect(closeSpy).not.toHaveBeenCalled();

    meta.release();
    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(pool.has("comp-a")).toBe(false);
  });

  it("rolls back refcounts and removes the entry if streams.start throws", () => {
    const closed: string[] = [];
    const pool = new ComputerConnectionPool<FakeConn, string>((key) => ({
      connection: {
        id: key,
        label: key,
        streams: {
          start: vi.fn(() => {
            throw new Error("stream boom");
          }),
          stop: vi.fn(),
        },
      },
      close: () => closed.push(key),
    }));

    expect(() => pool.acquire("bad", "bad", { metadataOnly: false })).toThrow("stream boom");
    expect(pool.has("bad")).toBe(false);
    expect(closed).toEqual(["bad"]);
  });

  it("adopts a seeded connection when a child acquires before the parent calls retainExisting", () => {
    const startSpy = vi.fn();
    const closeSpy = vi.fn();
    const pool = new ComputerConnectionPool<FakeConn, string>((key, label, seeded) => {
      const conn = seeded ?? {
        id: key,
        label,
        streams: { start: vi.fn(), stop: vi.fn() },
      };
      startSpy(conn);
      return { connection: conn, close: closeSpy };
    });

    const prebuilt: FakeConn = {
      id: "comp-1",
      label: "MacBook Pro",
      streams: { start: vi.fn(), stop: vi.fn() },
    };

    pool.seed("comp-1", prebuilt);
    // Child effect runs first with metadataOnly: true.
    const child = pool.acquire("comp-1", "MacBook Pro", { metadataOnly: true });
    expect(child.connection).toBe(prebuilt);
    expect(startSpy).toHaveBeenCalledTimes(1);
    expect(prebuilt.streams.start).not.toHaveBeenCalled();

    // Parent effect runs second with metadataOnly: false -> reuses the same connection and starts streams.
    const parent = pool.retainExisting(
      "comp-1",
      () => {
        throw new Error("must reuse adopted seeded entry");
      },
      "MacBook Pro",
      { metadataOnly: false },
    );
    expect(parent.connection).toBe(prebuilt);
    expect(prebuilt.streams.start).toHaveBeenCalledTimes(1);
    expect(pool.refCount("comp-1")).toEqual({ users: 2, streamUsers: 1 });

    parent.release();
    expect(prebuilt.streams.stop).toHaveBeenCalledTimes(1);
    expect(closeSpy).not.toHaveBeenCalled();
    child.release();
    expect(closeSpy).toHaveBeenCalledTimes(1);
  });
});
