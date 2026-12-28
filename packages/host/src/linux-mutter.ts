import { spawn } from "node:child_process";

// A Mutter screencast session lives only as long as the D-Bus connection that made it, so a
// helper process has to stay running for as long as the capture does. PyGObject ships with GNOME.
// Connector name is passed as argv[1] (empty string selects the primary monitor).
const HELPER = `
import sys
from gi.repository import Gio, GLib
NAME = "org.gnome.Mutter.ScreenCast"
connector = sys.argv[1] if len(sys.argv) > 1 else ""
bus = Gio.bus_get_sync(Gio.BusType.SESSION)
loop = GLib.MainLoop()
def call(path, iface, method, args):
    return bus.call_sync(NAME, path, iface, method, args, None, 0, 5000, None).unpack()
session = call("/org/gnome/Mutter/ScreenCast", NAME, "CreateSession", GLib.Variant("(a{sv})", ({},)))[0]
try:
    stream = call(session, NAME + ".Session", "RecordMonitor",
                  GLib.Variant("(sa{sv})", (connector, {"cursor-mode": GLib.Variant("u", 1)})))[0]
except Exception:
    stream = call(session, NAME + ".Session", "RecordMonitor",
                  GLib.Variant("(sa{sv})", ("", {"cursor-mode": GLib.Variant("u", 1)})))[0]
def added(*args):
    print(args[5].unpack()[0], flush=True)
bus.signal_subscribe(NAME, NAME + ".Stream", "PipeWireStreamAdded", stream, None, 0, added)
call(session, NAME + ".Session", "Start", None)
def closed(*_):
    loop.quit()
    return False
# The host closes stdin to release the stream; it also closes if the host dies.
GLib.io_add_watch(sys.stdin.fileno(), GLib.IO_IN | GLib.IO_HUP, closed)
loop.run()
`;

export interface MutterScreenCast {
  node: string;
  close(): void;
}

/** Whether capture needs a stream from Mutter: GNOME on Wayland and no node chosen by the user. */
export function needsMutterScreenCast(backend: string | null, env: NodeJS.ProcessEnv = process.env): boolean {
  if (!backend?.startsWith("wayland-gst-") && backend !== "wayland-ffmpeg-mjpeg") return false;
  if (env.LINKSHELL_PIPEWIRE_NODE?.trim()) return false;
  return (env.XDG_CURRENT_DESKTOP ?? "").split(":").some((name) => name.toUpperCase() === "GNOME");
}

/** Records the target (or primary) monitor; resolves with the PipeWire node, or undefined on failure. */
export function openMutterScreenCast(
  command = "python3",
  args?: string[],
  timeoutMs = 5000,
  options: { connector?: string; log?: (message: string) => void } = {},
): Promise<MutterScreenCast | undefined> {
  const finalArgs = args ?? ["-I", "-c", HELPER, options.connector ?? ""];
  return new Promise((resolve) => {
    const child = spawn(command, finalArgs, { stdio: ["pipe", "pipe", "pipe"] });
    let said = "";
    let stderr = "";
    let settled = false;
    const close = () => {
      child.stdin?.end();
      setTimeout(() => child.kill("SIGKILL"), 1000).unref();
    };
    const settle = (node?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (!node) {
        if (stderr.trim()) options.log?.(`[screen] Mutter screencast failed: ${stderr.trim().slice(0, 400)}`);
        close();
      }
      resolve(node ? { node, close } : undefined);
    };
    const timer = setTimeout(() => settle(), timeoutMs);
    child.stdin?.on("error", () => {});
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString("utf8")).slice(-800);
    });
    child.on("error", () => settle());
    child.on("exit", () => settle());
    child.stdout?.on("data", (chunk: Buffer) => {
      said += chunk.toString();
      const line = /^(\d+)\n/.exec(said);
      if (line) settle(line[1]);
    });
  });
}
