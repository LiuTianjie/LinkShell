import { createHash, randomBytes } from "node:crypto";
import { closeSync, constants as fsConstants, existsSync, openSync, readFileSync, realpathSync, writeSync } from "node:fs";
import net from "node:net";
import { join } from "node:path";

/**
 * One host per LinkShell home, enforced by the kernel: the lock is released the instant the holding process dies,
 * however it dies (SIGKILL, crash, power loss), so there is never a stale lock to judge, reclaim or delete.
 *
 * - macOS: `open(O_EXLOCK | O_NONBLOCK)` on `run/host.instance`, held for the life of the process. The file is never
 *   unlinked: a second opener of a new inode would get its own lock.
 * - Linux: a listening abstract-namespace socket (no file at all).
 * - Windows: a named pipe server; libuv creates it with FILE_FLAG_FIRST_PIPE_INSTANCE, so a second listen fails.
 *
 * libuv opens files and sockets close-on-exec, so agents the host spawns never inherit the lock.
 */
export interface InstanceLock {
  release(): void;
  /** True when the filesystem can't lock and only the legacy `host.lock` protects this home. */
  degraded?: boolean;
}

// Darwin's <fcntl.h>; Node doesn't export it.
const O_EXLOCK = 0x20;

/**
 * A random value kept 0600 in the user's private run dir. Abstract sockets (Linux) and pipe names (Windows) have no
 * permissions, so a name another local user can predict could be taken first to keep this user's host from
 * starting; mixing in this secret makes the name unguessable to anyone who can't read the run dir.
 */
function instanceSecret(runDir: string): string {
  const path = join(runDir, "instance.key");
  try {
    return readFileSync(path, "utf8").trim();
  } catch {
    // First host for this home.
  }
  const secret = randomBytes(16).toString("hex");
  try {
    const fd = openSync(path, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL, 0o600);
    try { writeSync(fd, secret); } finally { closeSync(fd); }
    return secret;
  } catch {
    // Another host created it at the same moment: use theirs.
    return readFileSync(path, "utf8").trim();
  }
}

export function instanceLockName(home: string, runDir?: string): string {
  let resolved = home;
  try {
    resolved = realpathSync(home);
  } catch {
    // The home is created before the lock is taken; fall back to the given path.
  }
  const hash = createHash("sha256").update(resolved);
  if (runDir) hash.update("\0").update(instanceSecret(runDir));
  const digest = hash.digest("hex").slice(0, 24);
  const uid = process.getuid?.() ?? 0;
  return `linkshell-host-${uid}-${digest}`;
}

/** Resolves to the lock, or `undefined` when another live process holds it. */
export async function acquireInstanceLock(home: string, runDir: string): Promise<InstanceLock | undefined> {
  if (process.platform === "darwin") {
    let fd: number;
    try {
      fd = openSync(
        join(runDir, "host.instance"),
        fsConstants.O_RDWR | fsConstants.O_CREAT | fsConstants.O_NONBLOCK | O_EXLOCK,
        0o600,
      );
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EAGAIN" || code === "EWOULDBLOCK") return undefined;
      // A run dir on a filesystem without advisory locks (some network volumes): `host.lock` alone guards it,
      // exactly as before this lock existed, rather than a host that refuses to start.
      if (code === "ENOTSUP" || code === "EOPNOTSUPP") return { release() {}, degraded: true };
      throw error;
    }
    let released = false;
    return {
      release() {
        if (released) return;
        released = true;
        try { closeSync(fd); } catch {}
      },
    };
  }
  const name = instanceLockName(home, runDir);
  const address = process.platform === "win32" ? `\\\\.\\pipe\\${name}-lock` : `\0${name}`;
  const server = net.createServer((socket) => socket.destroy());
  const acquired = await new Promise<boolean>((resolve, reject) => {
    server.once("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "EADDRINUSE" || error.code === "EACCES") resolve(false);
      else reject(error);
    });
    server.listen(address, () => resolve(true));
  });
  if (!acquired) return undefined;
  server.unref();
  let released = false;
  return {
    release() {
      if (released) return;
      released = true;
      server.close();
    },
  };
}

/**
 * Resolves once the lock is taken, or `undefined` if another process still holds it after `waitMs`. Waiting covers
 * a host that is shutting down (up to 8 s) and the instant a CLI probe holds it, so neither makes a starting
 * host give up; a real duplicate gives up after the wait and exits.
 */
export async function acquireInstanceLockWithin(
  home: string,
  runDir: string,
  waitMs: number,
  holderAnswers: () => Promise<boolean> = async () => false,
): Promise<InstanceLock | undefined> {
  const deadline = Date.now() + waitMs;
  for (;;) {
    const lock = await acquireInstanceLock(home, runDir);
    if (lock || Date.now() >= deadline) return lock;
    // The holder is up and serving: this is a duplicate, and it leaves now rather than after the wait.
    if (await holderAnswers()) return undefined;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

/** True while a live host owns this home (starting, running or busy). Takes the lock for an instant when free. */
export async function instanceLockHeld(home: string, runDir: string): Promise<boolean> {
  // No run dir (or, off macOS, no lock secret) yet: no host has ever started for this home, and a probe must not
  // create either; the host makes them, with the right permissions, before it takes the lock.
  if (!existsSync(runDir)) return false;
  if (process.platform !== "darwin" && !existsSync(join(runDir, "instance.key"))) return false;
  const lock = await acquireInstanceLock(home, runDir);
  if (!lock) return true;
  lock.release();
  return false;
}
