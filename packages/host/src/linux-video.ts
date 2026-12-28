import { spawn } from "node:child_process";
import { needsMutterScreenCast, openMutterScreenCast } from "./linux-mutter.js";
import { buildLinuxCapturePlan, probeLinuxScreen, type LinuxDisplayInfo, type LinuxScreenDiagnostics } from "./linux-screen.js";
import type { VideoCaptureOptions, WindowsVideoDeps } from "./windows-video.js";

/** The capture command for the video track: the compatibility stream's backend at the track's size and rate. */
export function linuxVideoCommand(
  diag: LinuxScreenDiagnostics,
  options: VideoCaptureOptions,
  display: LinuxDisplayInfo | undefined,
  env: NodeJS.ProcessEnv,
): { command: string; args: string[] } | undefined {
  const profile = { width: options.width, fps: options.fps, bitrate: options.bitrate, ceiling: Math.round(options.bitrate * 1.3) };
  const plan = buildLinuxCapturePlan(diag, 0, profile, display, env, options.baseline ? undefined : "main");
  // Two processes joined by a pipe (wf-recorder into ffmpeg) and JPEG stay on the compatibility stream.
  if (!plan || plan.format !== "h264" || plan.pipeTo) return undefined;
  return { command: plan.command, args: plan.args };
}

/**
 * Fallback video sender deps using external GStreamer/FFmpeg when the native `linkshell-screen`
 * binary is not installed. Supports live display lookup so monitor switching targets the chosen display.
 */
export async function prepareLinuxVideo(
  displayOrLookup: LinuxDisplayInfo | undefined | ((screen: number) => LinuxDisplayInfo | undefined),
  env: NodeJS.ProcessEnv = process.env,
  log?: (message: string) => void,
): Promise<{ deps: WindowsVideoDeps; close(): void } | undefined> {
  const resolveDisplay = typeof displayOrLookup === "function" ? displayOrLookup : () => displayOrLookup;
  const initialDisplay = resolveDisplay(0);
  const diag = await probeLinuxScreen();
  const probe: VideoCaptureOptions = { screen: 0, width: 1280, fps: 30, bitrate: 2_000_000, baseline: false };
  if (!linuxVideoCommand(diag, probe, initialDisplay, env)) return undefined;
  const cast = needsMutterScreenCast(diag.captureBackend, env)
    ? await openMutterScreenCast(undefined, undefined, 5000, { connector: initialDisplay?.output, log })
    : undefined;
  const captureEnv = cast ? { ...env, LINKSHELL_PIPEWIRE_NODE: cast.node } : env;
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    cast?.close();
  };
  return {
    close,
    deps: {
      platform: "Linux",
      encoder: diag.captureBackend ?? undefined,
      ended: close,
      displaySize: (screen) => resolveDisplay(screen),
      capture: (options) => {
        const target = resolveDisplay(options.screen) ?? initialDisplay;
        const { command, args } = linuxVideoCommand(diag, options, target, captureEnv)!;
        return spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] });
      },
    },
  };
}
