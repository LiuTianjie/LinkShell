import type { ContentBlock } from "@linkshell/wire";

/**
 * Tracks the idempotency key (`clientMessageId`) bound to an in-progress or failed composer submission.
 * Unedited retries reuse the exact same `clientMessageId` so Host deduplication prevents duplicate
 * agent execution (U1); substantive edits or explicit discards mint a new ID.
 */
export interface PendingSubmission {
  clientMessageId: string;
  fingerprint: string;
  createdAt: number;
}

function fnv1a(input: string, seed: number): number {
  let hash = seed >>> 0;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

function sampleString(value: string | undefined): string {
  if (!value) return "";
  if (value.length <= 256) return `${value.length}:${value}`;
  return `${value.length}:${value.slice(0, 128)}:${value.slice(-128)}`;
}

/**
 * Computes a deterministic, synchronous fingerprint for outgoing `ContentBlock[]`.
 * Distinguishes text edits, attachment additions/removals, and attachment content changes.
 */
export function computeSubmissionFingerprint(blocks: readonly ContentBlock[]): string {
  const parts: string[] = [];
  for (const block of blocks) {
    switch (block.type) {
      case "text":
        parts.push(`t:${block.text.trim()}`);
        break;
      case "image":
        parts.push(`i:${block.mimeType}:${block.uri ?? ""}:${sampleString(block.data)}`);
        break;
      case "audio":
        parts.push(`a:${block.mimeType}:${block.uri ?? ""}:${sampleString(block.data)}`);
        break;
      case "resource":
        parts.push(
          `r:${block.resource.uri}:${block.resource.mimeType ?? ""}:${sampleString(block.resource.text)}:${sampleString(block.resource.blob)}`,
        );
        break;
      case "resource_link":
        parts.push(`l:${block.uri}:${block.name}:${block.mimeType ?? ""}:${block.kind ?? ""}`);
        break;
    }
  }
  const canonical = parts.join("\u001f");
  const h1 = fnv1a(canonical, 0x811c9dc5).toString(16).padStart(8, "0");
  const h2 = fnv1a(canonical, 0x9e3779b1).toString(16).padStart(8, "0");
  return `${blocks.length}:${canonical.length}:${h1}${h2}`;
}

/**
 * Resolves the `clientMessageId` for a composer submit attempt:
 * - Same content fingerprint as `pending` -> reuses `pending.clientMessageId` (`reused: true`).
 * - Different content (user edited draft) or no `pending` -> mints a fresh ID and reports any
 *   `supersededClientMessageId` so callers can discard an obsolete failed outbox entry.
 */
export function resolveSubmissionId(
  pending: PendingSubmission | undefined,
  blocks: readonly ContentBlock[],
  mintId: () => string,
  now = Date.now(),
): {
  submission: PendingSubmission;
  reused: boolean;
  supersededClientMessageId?: string;
} {
  const fingerprint = computeSubmissionFingerprint(blocks);
  if (pending && pending.fingerprint === fingerprint && pending.clientMessageId) {
    return { submission: pending, reused: true };
  }
  return {
    submission: {
      clientMessageId: mintId(),
      fingerprint,
      createdAt: now,
    },
    reused: false,
    ...(pending?.clientMessageId ? { supersededClientMessageId: pending.clientMessageId } : {}),
  };
}

/** Derives a stable `sessions.create` idempotency `requestId` from a submission `clientMessageId`. */
export function createSubmissionRequestId(clientMessageId: string): string {
  return `create-${clientMessageId}`;
}
