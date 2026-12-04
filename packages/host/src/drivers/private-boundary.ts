import { z } from "zod";

export type PrivateBoundaryErrorCode = "payload_too_large" | "schema_drift" | "circuit_open";

/**
 * Structured boundary fault for undocumented/private host integrations
 * (e.g., Codex desktop IPC bus, Antigravity local language server & SQLite).
 */
export class PrivateBoundaryError extends Error {
  constructor(
    readonly code: PrivateBoundaryErrorCode,
    readonly integration: string,
    message: string,
    readonly detail?: string,
  ) {
    super(message);
    this.name = "PrivateBoundaryError";
  }
}

export function isPrivateBoundaryError(
  error: unknown,
  code?: PrivateBoundaryErrorCode,
): error is PrivateBoundaryError {
  if (!(error instanceof PrivateBoundaryError)) return false;
  return code === undefined ? true : error.code === code;
}

/** Rejects a declared or observed byte length that exceeds the integration cap. */
export function assertByteLengthWithin(
  actualBytes: number,
  maxBytes: number,
  integration: string,
  label = "payload",
): void {
  if (!Number.isFinite(actualBytes) || actualBytes < 0 || actualBytes > maxBytes) {
    throw new PrivateBoundaryError(
      "payload_too_large",
      integration,
      `[${integration}] ${label} exceeded ${maxBytes} bytes (got ${actualBytes})`,
      `actualBytes=${actualBytes} maxBytes=${maxBytes}`,
    );
  }
}

/**
 * Reads an HTTP `Response` body as UTF-8 while enforcing a strict byte ceiling
 * before buffering the entire payload into memory.
 */
export async function readBoundedResponseText(
  response: Response,
  maxBytes: number,
  integration: string,
  label = "response",
): Promise<string> {
  const headerLength = response.headers?.get?.("content-length");
  if (headerLength !== null && headerLength !== undefined && headerLength.trim() !== "") {
    const parsedLength = Number(headerLength);
    if (Number.isFinite(parsedLength) && parsedLength > maxBytes) {
      try {
        await response.body?.cancel();
      } catch {
        // Ignore stream cancellation errors while failing closed on size cap.
      }
      assertByteLengthWithin(parsedLength, maxBytes, integration, label);
    }
  }

  const body = response.body;
  if (body && typeof body.getReader === "function") {
    const reader = body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          assertByteLengthWithin(total, maxBytes, integration, label);
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    return Buffer.concat(chunks, total).toString("utf8");
  }

  const text = await response.text();
  const actualBytes = Buffer.byteLength(text, "utf8");
  assertByteLengthWithin(actualBytes, maxBytes, integration, label);
  return text;
}

/** Validates an untrusted payload against a Zod schema, surfacing concise drift metadata. */
export function parseWithBoundary<T>(
  schema: z.ZodType<T>,
  value: unknown,
  integration: string,
  label: string,
): T {
  const parsed = schema.safeParse(value);
  if (parsed.success) return parsed.data;
  const summary = parsed.error.issues
    .slice(0, 3)
    .map((issue) => `${issue.path.length ? issue.path.join(".") : "<root>"}: ${issue.message}`)
    .join("; ");
  throw new PrivateBoundaryError(
    "schema_drift",
    integration,
    `[${integration}] ${label} schema mismatch: ${summary || "invalid shape"}`,
    summary,
  );
}

const pragmaTableInfoRowSchema = z.looseObject({
  name: z.string(),
});

export interface SqliteReadableLike {
  prepare(sql: string): { all(): unknown[] };
}

export type SqliteSchemaCheckResult =
  | { ok: true; columns: Set<string> }
  | { ok: false; missing: string[]; reason: string };

/**
 * Verifies that an undocumented SQLite table still exposes every expected column
 * via `PRAGMA table_info(...)` before issuing column-dependent `SELECT` queries.
 */
export function verifySqliteTableColumns(
  db: SqliteReadableLike,
  table: string,
  requiredColumns: readonly string[],
  integration: string,
): SqliteSchemaCheckResult {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(table)) {
    return { ok: false, missing: [...requiredColumns], reason: `invalid table identifier: ${table}` };
  }
  let rawRows: unknown[];
  try {
    rawRows = db.prepare(`PRAGMA table_info("${table}")`).all();
  } catch (error) {
    return {
      ok: false,
      missing: [...requiredColumns],
      reason: error instanceof Error ? error.message : String(error),
    };
  }
  let rows: { name: string }[];
  try {
    rows = parseWithBoundary(
      z.array(pragmaTableInfoRowSchema),
      rawRows,
      integration,
      `PRAGMA table_info(${table})`,
    );
  } catch (error) {
    return {
      ok: false,
      missing: [...requiredColumns],
      reason: error instanceof Error ? error.message : String(error),
    };
  }
  if (rows.length === 0) {
    return { ok: false, missing: [...requiredColumns], reason: `table "${table}" not found` };
  }
  const columns = new Set(rows.map((row) => row.name));
  const missing = requiredColumns.filter((column) => !columns.has(column));
  if (missing.length > 0) {
    return { ok: false, missing, reason: `table "${table}" missing columns: ${missing.join(", ")}` };
  }
  return { ok: true, columns };
}

export interface CircuitDegradationEvent {
  integration: string;
  failures: number;
  openUntil: number;
  cooldownMs: number;
  reason: string;
  code?: string;
}

export interface PrivateCircuitBreakerOptions {
  name: string;
  /** Consecutive failures before tripping open (default: 3). */
  failureThreshold?: number;
  /** Cooldown period before allowing a probe again (default: 60s). */
  cooldownMs?: number;
  /** Clock hook for deterministic tests. */
  now?: () => number;
  onDegrade?: (event: CircuitDegradationEvent) => void;
  onRecover?: (integration: string) => void;
}

/**
 * Consecutive-failure circuit breaker with cooldown for undocumented desktop integrations.
 * After cooldown expires, one probe call is allowed through; success closes the circuit,
 * failure re-opens it for another cooldown window.
 */
export class PrivateCircuitBreaker {
  readonly name: string;
  private readonly failureThreshold: number;
  private readonly cooldownMs: number;
  private readonly now: () => number;
  private readonly onDegrade?: (event: CircuitDegradationEvent) => void;
  private readonly onRecover?: (integration: string) => void;

  private consecutiveFailures = 0;
  private openUntil = 0;
  private lastReason?: string;
  private degraded = false;

  constructor(options: PrivateCircuitBreakerOptions) {
    this.name = options.name;
    this.failureThreshold = Math.max(1, options.failureThreshold ?? 3);
    this.cooldownMs = Math.max(1, options.cooldownMs ?? 60_000);
    this.now = options.now ?? Date.now;
    this.onDegrade = options.onDegrade;
    this.onRecover = options.onRecover;
  }

  isOpen(): boolean {
    return this.openUntil > this.now();
  }

  remainingCooldownMs(): number {
    return Math.max(0, this.openUntil - this.now());
  }

  snapshot(): { open: boolean; failures: number; openUntil: number; lastReason?: string } {
    return {
      open: this.isOpen(),
      failures: this.consecutiveFailures,
      openUntil: this.openUntil,
      ...(this.lastReason ? { lastReason: this.lastReason } : {}),
    };
  }

  reset(): void {
    this.consecutiveFailures = 0;
    this.openUntil = 0;
    this.lastReason = undefined;
    this.degraded = false;
  }

  recordSuccess(): void {
    const wasDegraded = this.degraded || this.openUntil > 0;
    this.consecutiveFailures = 0;
    this.openUntil = 0;
    this.lastReason = undefined;
    this.degraded = false;
    if (wasDegraded) this.onRecover?.(this.name);
  }

  recordFailure(reason: unknown, options?: { tripImmediately?: boolean }): boolean {
    const message = reason instanceof Error ? reason.message : String(reason);
    const code = isPrivateBoundaryError(reason) ? reason.code : undefined;
    this.lastReason = message;
    this.consecutiveFailures = options?.tripImmediately
      ? Math.max(this.consecutiveFailures + 1, this.failureThreshold)
      : this.consecutiveFailures + 1;
    if (this.consecutiveFailures >= this.failureThreshold) {
      const wasOpen = this.isOpen();
      this.openUntil = this.now() + this.cooldownMs;
      this.degraded = true;
      if (!wasOpen) {
        this.onDegrade?.({
          integration: this.name,
          failures: this.consecutiveFailures,
          openUntil: this.openUntil,
          cooldownMs: this.cooldownMs,
          reason: message,
          ...(code ? { code } : {}),
        });
      }
      return true;
    }
    return false;
  }

  async guard<T>(
    operation: () => Promise<T>,
    options?: {
      shouldTrip?: (error: unknown) => boolean;
      tripImmediately?: (error: unknown) => boolean;
    },
  ): Promise<T> {
    if (this.isOpen()) {
      throw new PrivateBoundaryError(
        "circuit_open",
        this.name,
        `[${this.name}] integration temporarily degraded (${Math.ceil(this.remainingCooldownMs() / 1000)}s remaining)${this.lastReason ? `: ${this.lastReason}` : ""}`,
        this.lastReason,
      );
    }
    try {
      const result = await operation();
      this.recordSuccess();
      return result;
    } catch (error) {
      const trip = options?.shouldTrip ? options.shouldTrip(error) : true;
      if (trip) {
        this.recordFailure(error, { tripImmediately: options?.tripImmediately?.(error) });
      }
      throw error;
    }
  }
}
