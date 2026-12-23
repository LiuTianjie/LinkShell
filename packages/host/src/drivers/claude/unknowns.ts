// The transcript, the holder records and the CLI's flags are Claude Code's own,
// undocumented and changing with its versions. What this driver meets there and
// does not know is counted here, so the host's log says which reading fell back
// to the cautious answer instead of the code quietly taking a wrong branch.

const MAX_KINDS = 200;
const counts = new Map<string, number>();
let unreported = false;

/** Counts one thing read and not understood. `what` names the kind, so it must not hold a conversation's text. */
export function noteUnknown(what: string): void {
  const kind = what.length > 120 ? `${what.slice(0, 120)}…` : what;
  const count = counts.get(kind);
  if (count === undefined) {
    if (counts.size >= MAX_KINDS) return;
    // A kind not met before is worth a line at once; more of the same waits for the next summary.
    unreported = true;
  }
  counts.set(kind, (count ?? 0) + 1);
}

/** One line for the log with every kind and how often it was met, when a new kind turned up since the last call. */
export function unknownsReport(): string | undefined {
  if (!unreported) return undefined;
  unreported = false;
  return [...counts].map(([kind, count]) => `${kind} ×${count}`).join("; ");
}
