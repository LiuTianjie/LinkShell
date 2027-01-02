/**
 * `LINKSHELL_LAUNCH_TRACE=1`: one stderr line per launch milestone, in ms since this process
 * started, so a cold or warm launch can be timed without a profiler. Off, it costs one comparison.
 */
export const tracing = process.env.LINKSHELL_LAUNCH_TRACE === "1";

export function trace(label: string): void {
  if (!tracing) return;
  process.stderr.write(`[launch] ${performance.now().toFixed(0).padStart(6)} ms @${Date.now()} ${label}\n`);
}
