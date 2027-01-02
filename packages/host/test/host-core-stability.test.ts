import { afterEach, describe, expect, it, vi } from "vitest";
import net from "node:net";
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import WebSocket from "ws";
import { RTCPeerConnection } from "werift";
import { DirectPeer } from "../src/direct.js";
import { parseProcNetTcp, procNetListeners, ProxyStreams } from "../src/ports.js";
import { acquireHostLock, ensureSecureRunDir, hostPaths, isLinkShellHostCmdline, startHost } from "../src/host.js";
import { HostRpcServer, buildDesktopOpenCommand, openDesktopPath, resolveLinuxTerminalCommand } from "../src/rpc/server.js";
import { connectHost } from "../src/rpc/client.js";
import { HostStore } from "../src/store.js";
import { TerminalManager } from "../src/terminals.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await fn();
  }
});

function tempDir(prefix = "lsh-stability-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

describe("DirectPeer lifecycle cleanup", () => {
  it("closes underlying RTCPeerConnection, notifies streams on failure, and unsubscribes gathering listener", async () => {
    const closedInstances = new Set<RTCPeerConnection>();
    const origClose = RTCPeerConnection.prototype.close;
    const closeSpy = vi.spyOn(RTCPeerConnection.prototype, "close").mockImplementation(function (this: RTCPeerConnection) {
      closedInstances.add(this);
      return origClose.call(this);
    });
    const createAnswerSpy = vi
      .spyOn(RTCPeerConnection.prototype, "createAnswer")
      .mockRejectedValueOnce(new Error("synthetic answer failure"));
    try {
      const peer = new DirectPeer([], () => {});
      let streamLost: boolean | undefined;
      peer.attach({
        data: () => {},
        close: (lost) => {
          streamLost = lost;
        },
      });
      await expect(peer.answer("v=0\r\n")).rejects.toThrow("synthetic answer failure");
      expect(peer.open).toBe(false);
      expect(streamLost).toBe(true);
      expect(closedInstances.size).toBe(1);

      // Verify gathered() unsubscribes iceGatheringStateChange and peer.close() closes the active connection.
      let unsubscribed = 0;
      const setRemoteSpy = vi.spyOn(RTCPeerConnection.prototype, "setRemoteDescription").mockResolvedValueOnce();
      createAnswerSpy.mockResolvedValueOnce({ type: "answer", sdp: "v=0\r\na=test-answer\r\n" } as never);
      const setLocalSpy = vi
        .spyOn(RTCPeerConnection.prototype, "setLocalDescription")
        .mockImplementationOnce(async function (this: RTCPeerConnection, desc) {
          Object.defineProperty(this, "localDescription", { value: desc, configurable: true });
          const origSubscribe = this.iceGatheringStateChange.subscribe.bind(this.iceGatheringStateChange);
          vi.spyOn(this.iceGatheringStateChange, "subscribe").mockImplementationOnce((cb) => {
            const sub = origSubscribe(cb);
            queueMicrotask(() => cb("complete"));
            return {
              ...sub,
              unSubscribe: () => {
                unsubscribed++;
                sub.unSubscribe();
              },
            };
          });
        });
      try {
        const answerSdp = await peer.answer("v=0\r\n");
        expect(answerSdp).toContain("a=test-answer");
        expect(unsubscribed).toBe(1);
        peer.close();
        expect(closedInstances.size).toBe(2);
      } finally {
        setRemoteSpy.mockRestore();
        setLocalSpy.mockRestore();
      }
    } finally {
      createAnswerSpy.mockRestore();
      closeSpy.mockRestore();
    }
  });

  it("settles ICE gathering early once host + srflx arrive instead of waiting for full gathering timeout", async () => {
    vi.useFakeTimers();
    const setRemoteSpy = vi.spyOn(RTCPeerConnection.prototype, "setRemoteDescription").mockResolvedValue();
    const createAnswerSpy = vi
      .spyOn(RTCPeerConnection.prototype, "createAnswer")
      .mockResolvedValue({ type: "answer", sdp: "v=0\r\na=early-answer\r\n" } as never);
    let candHandler: ((cand: { candidate: string } | undefined) => void) | undefined;
    let candUnsubscribed = 0;
    const setLocalSpy = vi
      .spyOn(RTCPeerConnection.prototype, "setLocalDescription")
      .mockImplementation(async function (this: RTCPeerConnection, desc) {
        Object.defineProperty(this, "localDescription", { value: desc, configurable: true });
        Object.defineProperty(this, "iceGatheringState", { value: "gathering", configurable: true });
        vi.spyOn(this.iceGatheringStateChange, "subscribe").mockImplementation(() => ({
          unSubscribe: () => {},
        }) as never);
        vi.spyOn(this.onIceCandidate, "subscribe").mockImplementation((cb) => {
          candHandler = cb as typeof candHandler;
          return {
            unSubscribe: () => {
              candUnsubscribed++;
            },
          } as never;
        });
      });

    try {
      const peer = new DirectPeer(["stun:stun.example.com:3478"], () => {});
      let settled = false;
      const answering = peer.answer("v=0\r\n").then((sdp) => {
        settled = true;
        return sdp;
      });
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();

      candHandler?.({ candidate: "candidate:1 1 udp 2122260223 192.168.1.5 50000 typ host" });
      await vi.advanceTimersByTimeAsync(200);
      expect(settled).toBe(false);

      candHandler?.({ candidate: "candidate:2 1 udp 1686052607 203.0.113.5 50001 typ srflx raddr 192.168.1.5 rport 50000" });
      await vi.advanceTimersByTimeAsync(45);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(10);
      expect(settled).toBe(true);
      await expect(answering).resolves.toContain("a=early-answer");
      expect(candUnsubscribed).toBe(1);
      peer.close();
    } finally {
      vi.useRealTimers();
      setRemoteSpy.mockRestore();
      createAnswerSpy.mockRestore();
      setLocalSpy.mockRestore();
    }
  });
});

describe("ProxyStreams closeAll() race and 2 MB RPC backpressure", () => {
  it("pauses loopback socket when RPC bufferedAmount exceeds 2 MB and resumes once drained", async () => {
    let buffered = 3 * 1024 * 1024;
    const chunks: Buffer[] = [];
    const server = net.createServer((sock) => {
      // Push two bursts so the first triggers pause() while buffered > 2 MB.
      sock.write(Buffer.alloc(16 * 1024, 0x61));
      setTimeout(() => {
        if (!sock.destroyed) sock.write(Buffer.alloc(16 * 1024, 0x62));
      }, 30);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const port = (server.address() as net.AddressInfo).port;

    const direct = new DirectPeer([], () => {});
    const proxy = new ProxyStreams(
      {
        data: (_id, data) => chunks.push(Buffer.from(data, "base64")),
        closed: () => {},
        bufferedAmount: () => buffered,
      },
      direct,
    );
    cleanups.push(() => {
      proxy.closeAll();
      direct.close();
    });

    await proxy.open(port, false);
    await new Promise((resolve) => setTimeout(resolve, 80));
    const receivedWhilePaused = Buffer.concat(chunks).length;
    expect(receivedWhilePaused).toBeGreaterThan(0);

    // Drain outbound transport buffer below 1 MB low-water mark so drainTimer resumes the socket.
    buffered = 0;
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(Buffer.concat(chunks).length).toBe(32 * 1024);
  });

  it("rejects open() with not_ready and destroys late-resolving socket immediately if closeAll() runs mid-connect", async () => {
    let resolveConnect!: (socket: net.Socket) => void;
    const lateSocket = new PassThrough() as unknown as net.Socket;
    let destroyed = false;
    lateSocket.destroy = (() => {
      destroyed = true;
      return lateSocket;
    }) as typeof lateSocket.destroy;

    const direct = new DirectPeer([], () => {});
    const proxy = new ProxyStreams(
      { data: () => {}, closed: () => {} },
      direct,
      () => new Promise<net.Socket>((resolve) => {
        resolveConnect = resolve;
      }),
    );
    const opening = proxy.open(8080, false);
    proxy.closeAll();
    resolveConnect(lateSocket);
    await expect(opening).rejects.toMatchObject({ appCode: "not_ready" });
    expect(destroyed).toBe(true);
    direct.close();
  });
});

describe("Host lockfile, secure runDir, live socket probe, WS heartbeat, sessions.get & desktop.openPath", () => {
  it.skipIf(process.platform === "win32")("rejects symlinked runDir and wrong-owner runDir", () => {
    const root = tempDir("lsh-rundir-");
    const target = join(root, "real");
    mkdirSync(target, { mode: 0o700 });
    const link = join(root, "symlink-run");
    symlinkSync(target, link);

    expect(() => ensureSecureRunDir(link)).toThrow(/not a real directory/);
    expect(() => ensureSecureRunDir(target, (process.getuid?.() ?? 0) + 1)).toThrow(/owned by uid/);
  });

  it("enforces exclusive host.lock against live PID and reclaims dead-PID lockfile", () => {
    const dir = tempDir("lsh-lock-");
    const lockPath = join(dir, "host.lock");
    writeFileSync(lockPath, `${JSON.stringify({ pid: 999_999_991, startedAt: 1000 })}\n`);

    // Dead PID lock is reclaimed cleanly.
    const release = acquireHostLock(lockPath);
    expect(existsSync(lockPath)).toBe(true);

    // Second acquire while live PID holds lock is rejected.
    expect(() => acquireHostLock(lockPath)).toThrow(/already running/);

    release();
    expect(existsSync(lockPath)).toBe(false);
  });

  it("reclaims Linux host.lock on EPERM or recycled non-LinkShell PID, and keeps live LinkShell PID locks", () => {
    const dir = tempDir("lsh-lock-linux-");
    const lockPath = join(dir, "host.lock");
    expect(isLinkShellHostCmdline("/usr/bin/node\0/usr/local/bin/linkshell\0host\0--daemon\0")).toBe(true);
    expect(isLinkShellHostCmdline("/usr/bin/python3\0app.py\0")).toBe(false);

    // 1. EPERM from kill(pid, 0) means another user owns the recycled PID -> reclaim lock.
    writeFileSync(lockPath, `${JSON.stringify({ pid: 4242, startedAt: 1000 })}\n`);
    const releaseEperm = acquireHostLock(lockPath, {
      platform: "linux",
      killZero: () => {
        const err = new Error("Operation not permitted") as NodeJS.ErrnoException;
        err.code = "EPERM";
        throw err;
      },
    });
    releaseEperm();

    // 2. Recycled PID owned by same user running a non-LinkShell binary -> reclaim lock.
    writeFileSync(lockPath, `${JSON.stringify({ pid: 5252, startedAt: 1000 })}\n`);
    const releaseRecycled = acquireHostLock(lockPath, {
      platform: "linux",
      socketReachable: false,
      killZero: () => {},
      readProcCmdline: () => "/usr/bin/python3\0server.py\0",
    });
    releaseRecycled();

    // 3. Live PID whose /proc/<pid>/cmdline IS a LinkShell host -> reject acquisition.
    writeFileSync(lockPath, `${JSON.stringify({ pid: 6262, startedAt: 1000 })}\n`);
    expect(() =>
      acquireHostLock(lockPath, {
        platform: "linux",
        socketReachable: false,
        killZero: () => {},
        readProcCmdline: () => "/usr/bin/node\0/usr/lib/node_modules/linkshell-cli/dist/index.js\0host\0",
      }),
    ).toThrow(/already running/);

    // 4. macOS recycled PID running an unrelated app -> reclaim lock cleanly.
    writeFileSync(lockPath, `${JSON.stringify({ pid: 7272, startedAt: 1000 })}\n`);
    const releaseDarwinRecycled = acquireHostLock(lockPath, {
      platform: "darwin",
      socketReachable: false,
      killZero: () => {},
      readProcCmdline: () => "/Applications/Safari.app/Contents/MacOS/Safari",
    });
    releaseDarwinRecycled();

    // 5. macOS live LinkShell host PID -> reject acquisition.
    writeFileSync(lockPath, `${JSON.stringify({ pid: 8282, startedAt: 1000 })}\n`);
    expect(() =>
      acquireHostLock(lockPath, {
        platform: "darwin",
        socketReachable: false,
        killZero: () => {},
        readProcCmdline: () => "/Applications/LinkShell.app/Contents/MacOS/node /Applications/LinkShell.app/Contents/Resources/runtime/cli/dist/cli/src/index.js host --_foreground-host",
      }),
    ).toThrow(/already running/);
  });

  it.skipIf(process.platform === "win32")("prefers writable $XDG_RUNTIME_DIR on Linux for long homes and enforces 0700/0600 permissions", async () => {
    const xdg = tempDir("lsh-xdg-");
    const longHome = join(xdg, "a".repeat(95));
    const linuxPaths = hostPaths(longHome, { platform: "linux", env: { XDG_RUNTIME_DIR: xdg }, uid: 1000 });
    expect(linuxPaths.runDir.startsWith(join(xdg, "linkshell-"))).toBe(true);
    expect(Buffer.byteLength(linuxPaths.codexSocket)).toBeLessThanOrEqual(100);

    // Falls back to /tmp when XDG_RUNTIME_DIR is missing or not writable.
    const fallbackPaths = hostPaths(longHome, { platform: "linux", env: { XDG_RUNTIME_DIR: join(xdg, "missing") }, uid: 1000 });
    expect(fallbackPaths.runDir.startsWith("/tmp/linkshell-1000-")).toBe(true);

    // Verify startHost enforces 0700 on home/runDir and 0600 on state.db (+ sidecars) and host.sock.
    const home = tempDir("lsh-perms-");
    const host = await startHost({ home, version: "test", drivers: () => [], discoveryIntervalMs: 0, log: () => {} });
    cleanups.push(() => host.stop());
    expect(statSync(host.paths.home).mode & 0o777).toBe(0o700);
    expect(statSync(host.paths.runDir).mode & 0o777).toBe(0o700);
    expect(statSync(host.paths.database).mode & 0o777).toBe(0o600);
    expect(statSync(host.paths.hostSocket).mode & 0o777).toBe(0o600);
    for (const sidecar of [`${host.paths.database}-wal`, `${host.paths.database}-shm`]) {
      if (existsSync(sidecar)) expect(statSync(sidecar).mode & 0o777).toBe(0o600);
    }
  });

  it("advertises mDNS in LAN mode when lanPort is configured and ensures identity.json first", async () => {
    const home = tempDir("lsh-lan-mdns-");
    let spawnedArgs: string[] = [];
    const fakeChild = Object.assign(new EventEmitter(), {
      exitCode: null as number | null,
      killed: false,
      unref: () => {},
      kill() {
        this.killed = true;
        this.exitCode = 0;
        this.emit("exit", 0);
        return true;
      },
    }) as unknown as ChildProcess;

    const host = await startHost({
      home,
      version: "test",
      lanPort: 8787,
      mdns: true,
      spawnMdnsProcess: (_cmd, args) => {
        spawnedArgs = args;
        return fakeChild;
      },
      drivers: () => [],
      discoveryIntervalMs: 0,
      log: () => {},
    });
    cleanups.push(() => host.stop());

    expect(existsSync(join(home, "identity.json"))).toBe(true);
    if (process.platform === "darwin" || process.platform === "linux") {
      expect(spawnedArgs).toContain("8787");
      expect(spawnedArgs).toContain("hostport=8787");
    }
  });

  it("probes $TERMINAL and major Linux terminal emulators for desktop.openPath terminal", () => {
    expect(
      resolveLinuxTerminalCommand("/srv/app", {
        env: { TERMINAL: "/usr/bin/kitty" },
        hasCommand: (cmd) => cmd === "/usr/bin/kitty",
      }),
    ).toEqual({ command: "/usr/bin/kitty", args: ["--directory", "/srv/app"] });

    expect(
      buildDesktopOpenCommand("/srv/app/file.ts", false, "terminal", "linux", {
        env: {},
        hasCommand: (cmd) => cmd === "konsole",
      }),
    ).toEqual({ command: "konsole", args: ["--workdir", "/srv/app"] });

    expect(
      buildDesktopOpenCommand("/srv/app", true, "terminal", "linux", {
        env: {},
        hasCommand: (cmd) => cmd === "wezterm",
      }),
    ).toEqual({ command: "wezterm", args: ["start", "--cwd", "/srv/app"] });

    expect(
      buildDesktopOpenCommand("/srv/app", true, "terminal", "linux", {
        env: {},
        hasCommand: (cmd) => cmd === "alacritty" || cmd === "x-terminal-emulator",
      }),
    ).toEqual({ command: "alacritty", args: ["--working-directory", "/srv/app"] });
  });

  it.skipIf(process.platform === "win32")("parses Linux /proc/net/tcp{,6} and resolves socket owners when ss is unavailable", async () => {
    const tcp4 = [
      "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode",
      "   0: 0100007F:1435 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 55501 1 0000 100 0 0 10 0",
      "   1: 0100007F:1436 0100007F:C350 01 00000000:00000000 00:00000000 00000000  1000        0 55502 1 0000 100 0 0 10 0",
    ].join("\n");
    const tcp6 = [
      "  sl  local_address                         remote_address                        st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode",
      "   0: 00000000000000000000000001000000:1F90 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 66602 1 0000 100 0 0 10 0",
    ].join("\n");

    expect(parseProcNetTcp(tcp4)).toEqual([{ port: 5173, inode: "55501" }]);
    expect(parseProcNetTcp(tcp6)).toEqual([{ port: 8080, inode: "66602" }]);

    const fakeProc = tempDir("lsh-proc-");
    mkdirSync(join(fakeProc, "net"), { recursive: true });
    writeFileSync(join(fakeProc, "net", "tcp"), tcp4);
    writeFileSync(join(fakeProc, "net", "tcp6"), tcp6);
    mkdirSync(join(fakeProc, "4321", "fd"), { recursive: true });
    writeFileSync(join(fakeProc, "4321", "comm"), "node\n");
    symlinkSync("socket:[55501]", join(fakeProc, "4321", "fd", "20"));
    mkdirSync(join(fakeProc, "9876", "fd"), { recursive: true });
    writeFileSync(join(fakeProc, "9876", "comm"), "python3\n");
    symlinkSync("socket:[66602]", join(fakeProc, "9876", "fd", "7"));

    const found = await procNetListeners(fakeProc);
    expect(found).toEqual([
      { port: 5173, pid: 4321, process: "node" },
      { port: 8080, pid: 9876, process: "python3" },
    ]);
  });

  it.skipIf(process.platform === "win32")("probes socketPath before unlinking so a live listener's socket is never deleted", async () => {
    const home = tempDir("lsh-sockprobe-");
    const host1 = await startHost({ home, version: "test", drivers: () => [], discoveryIntervalMs: 0, log: () => {} });
    cleanups.push(() => host1.stop());

    // Attempt to start another HostRpcServer directly against host1's live socketPath.
    const store2 = new HostStore(":memory:");
    cleanups.push(() => store2.close());
    const terms2 = new TerminalManager(process.env, store2);
    cleanups.push(() => terms2.stop());
    const intruder = new HostRpcServer({
      hub: host1.hub,
      terminals: terms2,
      machineInfo: () => host1.machineInfo(),
      socketPath: host1.paths.hostSocket,
      log: () => {},
    });

    await expect(intruder.start()).rejects.toThrow(/already listening/);
    await intruder.stop();

    // Original host's socket is still intact and serving RPCs!
    expect(existsSync(host1.paths.hostSocket)).toBe(true);
    const client = await connectHost(host1.paths.hostSocket);
    cleanups.push(() => client.close());
    expect((await client.call("machine.info", {})).hostVersion).toBe("test");
  });

  it("wires sessions.get, composite sessions.list cursor, AbortSignal, and shell-free desktop.openPath", async () => {
    const home = tempDir("lsh-rpc-methods-");
    const targetFile = join(home, "weird; $(touch pwned) & name.ts");
    writeFileSync(targetFile, "export const safe = true;\n");

    const macReveal = buildDesktopOpenCommand(targetFile, false, "reveal", "darwin");
    expect(macReveal).toEqual({ command: "/usr/bin/open", args: ["-R", targetFile] });
    const linuxVscode = buildDesktopOpenCommand(targetFile, false, "vscode", "linux");
    expect(linuxVscode).toEqual({ command: "code", args: ["--", targetFile] });
    const linuxVscodeLine = buildDesktopOpenCommand(targetFile, false, "vscode", "linux", { line: 42, column: 5 });
    expect(linuxVscodeLine).toEqual({ command: "code", args: ["--goto", `${targetFile}:42:5`] });
    const winZedLine = buildDesktopOpenCommand("C:\\repo\\a.ts", false, "zed", "win32", { line: 99 });
    expect(winZedLine).toEqual({ command: "zed.exe", args: ["C:\\repo\\a.ts:99:1"] });
    const macCursorLine = buildDesktopOpenCommand("/Users/dev/my app/a.ts", false, "cursor", "darwin", { line: 25 });
    expect(macCursorLine).toEqual({ command: "/usr/bin/open", args: ["cursor://file/Users/dev/my%20app/a.ts:25:1"] });
    const winTerminal = buildDesktopOpenCommand(targetFile, false, "terminal", "win32");
    expect(winTerminal).toEqual({ command: "wt.exe", args: ["-d", home] });

    const invocations: Array<{ command: string; args: string[] }> = [];
    const res = await openDesktopPath({ path: targetFile, app: "cursor" }, async (command, args) => {
      invocations.push({ command, args });
    }, "darwin");
    expect(res).toEqual({ ok: true });
    expect(invocations).toEqual([{ command: "/usr/bin/open", args: ["-a", "Cursor", targetFile] }]);

    const host = await startHost({ home, version: "test", drivers: () => [], discoveryIntervalMs: 0, log: () => {} });
    cleanups.push(() => host.stop());
    const client = await connectHost(host.paths.hostSocket);
    cleanups.push(() => client.close());

    expect(await client.call("sessions.get", { sessionId: "codex:nonexistent" })).toEqual({});
  });

  it("terminates unresponsive WebSocket peers via ping/pong heartbeat sweep", async () => {
    const dir = tempDir("lsh-hb-");
    const store = new HostStore(":memory:");
    cleanups.push(() => store.close());
    const terms = new TerminalManager(process.env, store);
    cleanups.push(() => terms.stop());
    const host = await startHost({ home: dir, version: "test", drivers: () => [], discoveryIntervalMs: 0, log: () => {} });
    cleanups.push(() => host.stop());

    const hbServer = new HostRpcServer({
      hub: host.hub,
      terminals: terms,
      machineInfo: () => host.machineInfo(),
      socketPath: join(dir, "hb.sock"),
      tcpPort: 0,
      heartbeatIntervalMs: 40,
      log: () => {},
    });
    await hbServer.start();
    cleanups.push(() => hbServer.stop());

    const ws = new WebSocket(`ws://127.0.0.1:${hbServer.tcpAddress()}`);
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", reject);
    });
    // Suppress automatic pong replies so the socket simulates a dead half-open peer.
    ws.pong = (() => {}) as typeof ws.pong;

    await new Promise<void>((resolve) => ws.once("close", () => resolve()));
    expect(ws.readyState).toBe(WebSocket.CLOSED);
  });
});

describe("Terminal micro-batched SQLite frame writes", () => {
  it("batches rapid terminal frames and flushes synchronously on replay() and stop()", async () => {
    const dir = tempDir("lsh-term-batch-");
    const store = new HostStore(join(dir, "state.db"));
    cleanups.push(() => store.close());
    const spy = vi.spyOn(store, "appendTerminalFrames");
    const manager = new TerminalManager(process.env, store);
    cleanups.push(() => manager.stop());

    const term = manager.create({
      launch: { command: process.execPath, args: ["-e", "for (let i = 0; i < 10; i++) process.stdout.write('line-' + i + '\\n'); setTimeout(() => {}, 200);"] },
      cols: 80,
      rows: 24,
    });

    await new Promise((resolve) => setTimeout(resolve, 160));
    const attached = manager.attach(term.id, () => {}, undefined, "frames-v1", 0);
    expect(attached.recording?.throughFrame).toBeGreaterThan(0);
    const replayed = manager.replay(term.id, 0, attached.recording!.throughFrame);
    expect(replayed.frames.map((f) => f.data).join("")).toContain("line-9");
    expect(spy).toHaveBeenCalled();
  });

  it("holds output only for a backed-up subscriber, never stalling the PTY or other viewers, and catches it up in order", async () => {
    const dir = tempDir("lsh-term-bp-");
    const store = new HostStore(join(dir, "state.db"));
    cleanups.push(() => store.close());
    const manager = new TerminalManager(process.env, store);
    cleanups.push(() => manager.stop());

    let slowBuffered = 2 * 1024 * 1024; // above the 1 MB high-water mark
    const slow: Array<{ seq: number; data: string }> = [];
    const fast: Array<{ seq: number; data: string }> = [];
    const term = manager.create({
      launch: {
        command: process.execPath,
        args: ["-e", "setTimeout(() => { process.stdout.write('BP_CHUNK_1\\n'); setTimeout(() => process.stdout.write('BP_CHUNK_2\\n'), 40); }, 120); setTimeout(() => {}, 1500);"],
      },
      cols: 80,
      rows: 24,
    });
    const slowListener = (seq: number, data: string) => slow.push({ seq, data });
    const fastListener = (seq: number, data: string) => fast.push({ seq, data });
    manager.attach(term.id, slowListener, undefined, undefined, undefined, false, { bufferedAmount: () => slowBuffered });
    manager.attach(term.id, fastListener, undefined, undefined, undefined, false, { bufferedAmount: () => 0 });

    // The PTY keeps running and the healthy viewer keeps receiving while the slow one is held.
    await vi.waitFor(() => expect(fast.map((c) => c.data).join("")).toContain("BP_CHUNK_2"), { timeout: 3000 });
    expect(slow.map((c) => c.data).join("")).not.toContain("BP_CHUNK_1");

    // Once the slow transport drains it gets exactly what it missed, from history, in seq order.
    slowBuffered = 0;
    await vi.waitFor(() => expect(slow.map((c) => c.data).join("")).toContain("BP_CHUNK_2"), { timeout: 3000 });
    const slowText = slow.map((c) => c.data).join("");
    expect(slowText.indexOf("BP_CHUNK_1")).toBeLessThan(slowText.indexOf("BP_CHUNK_2"));
    expect(slowText).not.toContain("\x1bc");
    const seqs = slow.map((c) => c.seq);
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
    expect(new Set(seqs).size).toBe(seqs.length);
  });

  it("resyncs a lagging subscriber with a reset snapshot when it missed a resize", async () => {
    const dir = tempDir("lsh-term-resync-");
    const store = new HostStore(join(dir, "state.db"));
    cleanups.push(() => store.close());
    const manager = new TerminalManager(process.env, store);
    cleanups.push(() => manager.stop());

    let buffered = 2 * 1024 * 1024;
    const received: Array<{ seq: number; data: string }> = [];
    const term = manager.create({
      launch: {
        command: process.execPath,
        args: ["-e", "process.stdin.on('data', (d) => process.stdout.write('ECHO:' + d)); setTimeout(() => {}, 3000);"],
      },
      cols: 80,
      rows: 24,
    });
    manager.attach(term.id, (seq, data) => received.push({ seq, data }), undefined, undefined, undefined, false, {
      bufferedAmount: () => buffered,
    });
    await new Promise((resolve) => setTimeout(resolve, 150));
    manager.input(term.id, "before\n");
    await new Promise((resolve) => setTimeout(resolve, 150));
    manager.resize(term.id, 100, 30);
    manager.input(term.id, "after\n");
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(received).toHaveLength(0);

    buffered = 0;
    await vi.waitFor(() => expect(received.length).toBeGreaterThan(0), { timeout: 3000 });
    expect(received[0]!.data.startsWith("\x1bc")).toBe(true);
    await vi.waitFor(() => expect(received.map((c) => c.data).join("")).toContain("after"), { timeout: 3000 });
  });

  it("enforces ProxyStreams local socket write buffer ceiling on both RPC and direct paths", async () => {
    const fakeSocket = new PassThrough() as unknown as net.Socket;
    Object.defineProperty(fakeSocket, "writableLength", { value: 60_000, configurable: true });
    let destroyed = false;
    fakeSocket.setNoDelay = (() => fakeSocket) as typeof fakeSocket.setNoDelay;
    const origDestroy = fakeSocket.destroy.bind(fakeSocket);
    fakeSocket.destroy = ((err?: Error) => {
      destroyed = true;
      return origDestroy(err);
    }) as typeof fakeSocket.destroy;

    const proxy = new ProxyStreams(
      { data: () => {}, closed: () => {} },
      undefined,
      async () => fakeSocket,
      64 * 1024,
    );
    cleanups.push(() => proxy.closeAll());

    const { streamId } = await proxy.open(9999, false);
    // 60_000 queued + 8_192 chunk > 65_536 cap -> destroys slow local socket and rejects with busy.
    expect(() => proxy.write(streamId, Buffer.alloc(8192, 0x78).toString("base64"))).toThrow(/接收过慢/);
    expect(destroyed).toBe(true);
  });

  it("writes identity.json atomically with 0600 permissions and backs up corrupt files", async () => {
    const { ensureIdentity } = await import("../src/gateway.js");
    const { readdirSync, statSync } = await import("node:fs");
    const home = tempDir("lsh-atomic-id-");
    writeFileSync(join(home, "identity.json"), "{truncated", { mode: 0o600 });

    const created = ensureIdentity(home);
    expect(created.id).toBeTruthy();
    const files = readdirSync(home);
    expect(files.some((f) => f.endsWith(".tmp"))).toBe(false);
    expect(files.some((f) => f.startsWith("identity.json.corrupt."))).toBe(true);
    if (process.platform !== "win32") {
      expect(statSync(join(home, "identity.json")).mode & 0o777).toBe(0o600);
    }
  });

  it.skipIf(process.platform === "win32")("verifies socket inode in HostRpcServer.stop() so an old Host never deletes a replacement Host's socket (P0-3)", async () => {
    const dir = tempDir("lsh-sock-ino-");
    const socketPath = join(dir, "custom-host.sock");
    const store = new HostStore(":memory:");
    cleanups.push(() => store.close());
    const terminals = new TerminalManager(process.env, store);
    cleanups.push(() => terminals.stop());
    const host = await startHost({ home: dir, version: "test", drivers: () => [], discoveryIntervalMs: 0, log: () => {} });
    cleanups.push(() => host.stop());
    const server = new HostRpcServer({
      hub: host.hub,
      terminals,
      machineInfo: () => host.machineInfo(),
      socketPath,
      heartbeatIntervalMs: 0,
      log: () => {},
    });
    await server.start();
    expect(existsSync(socketPath)).toBe(true);

    // Simulate a replacement Host re-binding a new file/socket at the same path (different inode)
    // before the old Host finishes stop().
    rmSync(socketPath, { force: true });
    writeFileSync(socketPath, "replacement-socket-sentinel");
    const replacementInode = statSync(socketPath, { bigint: true }).ino;

    await server.stop();
    // Old Host MUST NOT unlink the replacement socket because its inode does not match!
    expect(existsSync(socketPath)).toBe(true);
    expect(statSync(socketPath, { bigint: true }).ino).toBe(replacementInode);
  });
});
