const ESC = "\u001b";
const BEL = "\u0007";
const ANSI_CSI = new RegExp(`${ESC}\\[[0-?]*[ -/]*[@-~]`, "g");
const ANSI_OSC = new RegExp(`${ESC}\\][^${BEL}${ESC}]*(?:${BEL}|${ESC}\\\\)`, "g");
const CONTROL_CHARS = new RegExp(`[\\u0000-\\u0008\\u000b\\u000c\\u000e-\\u001f\\u007f]`, "g");

/**
 * Normalizes terminal carriage returns and strips ANSI/control characters so
 * iOS TextKit/Fabric never collapses multiline code output width to a few pixels.
 */
export function normalizeToolOutput(text: string): string {
  return text
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .replace(ANSI_CSI, "")
    .replace(ANSI_OSC, "")
    .replace(CONTROL_CHARS, "");
}
