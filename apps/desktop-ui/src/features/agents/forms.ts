/** Lines of `name=value` (first `=` splits), as the forms write environment variables and headers. */
export function parsePairs(text: string, badLine: (line: string) => string): Record<string, string> {
  const entries = text.split("\n").map((line) => line.trim()).filter(Boolean).map((line) => {
    const at = line.indexOf("=");
    if (at <= 0) throw new Error(badLine(line));
    return [line.slice(0, at).trim(), line.slice(at + 1).trim()] as const;
  });
  return Object.fromEntries(entries);
}

export function writePairs(record: Record<string, string> | undefined): string {
  return Object.entries(record ?? {}).map(([name, value]) => `${name}=${value}`).join("\n");
}

export function nonEmptyLines(text: string): string[] {
  return text.split("\n").map((line) => line.trim()).filter(Boolean);
}

/** A connection ID from a display name: what `acpRemoteAgentSchema` accepts, or "". */
export function idFromName(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^[^a-z]+/, "").replace(/-+$/, "").slice(0, 64);
}

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
