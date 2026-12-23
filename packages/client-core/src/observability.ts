// What every client does before an error leaves the app: take secrets, paths and prompts out
// of it. Which telemetry SDK receives it, where its settings come from and how uncaught errors
// are caught differ per platform, so those are handed in.

const SENSITIVE_KEY_PATTERN =
  /^(?:authorization|token|access_?token|refresh_?token|id_?token|grant|secret|password|passwd|api_?key|private_?key|sign_?key|box_?key|push_?to_?start_?token|ticket|desktop|desktop_?capability|prompt|prompts|user_?prompt|content|messages?|cookie|set-cookie|billing_?key|service_?role_?key|turn_?secret)$/i;

const MAX_SCRUB_DEPTH = 8;

/**
 * Scrubs secrets, capability params, tokens, grants, emails, and user home paths from strings
 * before any telemetry event or user-copyable crash summary leaves the app.
 */
export function scrubTelemetryString(input: string): string {
  let out = input;

  // Home directories on macOS, Linux, and Windows.
  out = out.replace(/(?:\/Users|\/home)\/[^/\s"'`:,)}\]]+/g, "~");
  out = out.replace(/[A-Za-z]:\\Users\\[^\\\s"'`:,)}\]]+/g, "~");

  // Authorization headers & Bearer / Basic credentials.
  out = out.replace(/(\bAuthorization\s*:\s*Bearer\s+)[^\s"'`,;}\]]+/gi, "$1[redacted]");
  out = out.replace(/(\bBearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, "$1[redacted]");
  out = out.replace(/(\bBasic\s+)[A-Za-z0-9+/=]{8,}/gi, "$1[redacted]");

  // JSON Web Tokens.
  out = out.replace(/\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\b/g, "[redacted-jwt]");

  // Known third-party API / provider tokens.
  out = out.replace(/\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{12,}\b/g, "[redacted-key]");
  out = out.replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g, "[redacted-key]");
  out = out.replace(/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, "[redacted-key]");
  out = out.replace(/\bAIza[0-9A-Za-z_-]{20,}\b/g, "[redacted-key]");

  // URL query/hash capability & secret parameters (including `#desktop=<cap>` and `?ticket=...`).
  out = out.replace(
    /([#?&](?:desktop|ticket|token|access_token|refresh_token|grant|code|secret|password|key|api_key|pushToStartToken)=)[^&#\s"'<>]+/gi,
    "$1[redacted]",
  );

  // Key-value secret pairs in error messages or JSON snippets.
  out = out.replace(
    /("(?:pushToStartToken|push_to_start_token|grant|token|accessToken|access_token|refreshToken|refresh_token|signKey|boxKey|secretKey|privateKey|desktop|desktopCapability|ticket|password|apiKey|authorization|prompt|prompts)"\s*:\s*)"[^"]*"/gi,
    '$1"[redacted]"',
  );
  out = out.replace(
    /(\b(?:desktop|ticket|grant|token|pushToStartToken|push_to_start_token|accessToken|refreshToken|apiKey|password|secret|prompt)\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;&"'}]+)/gi,
    "$1[redacted]",
  );

  // 64-hex grants, Ed25519/X25519 keys, and push tokens.
  out = out.replace(/(?<![A-Za-z0-9])[a-fA-F0-9]{64,}(?![A-Za-z0-9])/g, "[redacted-hex]");

  // Email local parts (keep domain for coarse diagnostics).
  out = out.replace(/(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@([A-Za-z0-9.-]+\.[A-Za-z]{2,})\b/g, "[redacted]@$1");

  return out;
}

function scrubInner(value: unknown, depth: number, seen: WeakSet<object>): unknown {
  if (typeof value === "string") return scrubTelemetryString(value);
  if (value === null || value === undefined || typeof value !== "object") return value;
  if (depth >= MAX_SCRUB_DEPTH) return "[truncated]";
  if (seen.has(value)) return "[circular]";
  seen.add(value);

  if (value instanceof Error) {
    const scrubbed = new Error(scrubTelemetryString(value.message || "Unexpected error"));
    scrubbed.name = scrubTelemetryString(value.name || "Error");
    if (value.stack) {
      scrubbed.stack = scrubTelemetryString(value.stack);
    }
    return scrubbed;
  }

  if (Array.isArray(value)) {
    return value.map((item) => scrubInner(item, depth + 1, seen));
  }

  const result: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (SENSITIVE_KEY_PATTERN.test(key)) {
      result[key] = "[redacted]";
    } else {
      result[key] = scrubInner(entry, depth + 1, seen);
    }
  }
  return result;
}

/** Recursively scrubs secrets, paths, tokens, grants, and prompt fields from any telemetry payload. */
export function scrubTelemetryPayload<T>(payload: T): T {
  return scrubInner(payload, 0, new WeakSet<object>()) as T;
}

function toScrubbedError(error: unknown): Error {
  if (error instanceof Error) {
    return scrubTelemetryPayload(error);
  }
  const message =
    typeof error === "string"
      ? scrubTelemetryString(error)
      : scrubTelemetryString(String(error ?? "Unknown error"));
  return new Error(message);
}

/**
 * A concise, scrubbed crash summary safe for users to copy into a bug report. `title` opens
 * it, beside the time; `details` are the client's own lines (its platform, say) above the error.
 */
export function formatCrashSummary(
  heading: { title: string; details?: readonly string[] },
  error: unknown,
  componentStack?: string,
): string {
  const scrubbed = toScrubbedError(error);
  const lines: string[] = [
    `${heading.title} (${new Date().toISOString()})`,
    ...(heading.details ?? []),
    `Error: ${scrubbed.name}: ${scrubbed.message}`,
  ];
  const stackLines = (scrubbed.stack ?? "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(1, 7);
  if (stackLines.length > 0) {
    lines.push("Stack:");
    for (const frame of stackLines) lines.push(`  ${frame}`);
  }
  if (componentStack?.trim()) {
    const compLines = scrubTelemetryString(componentStack)
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .slice(0, 6);
    if (compLines.length > 0) {
      lines.push("Component:");
      for (const frame of compLines) lines.push(`  ${frame}`);
    }
  }
  return lines.join("\n");
}

function isHttpUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

/** Telemetry is on only with both an endpoint and a key, and an endpoint that is an http(s) URL. */
export function isTelemetryConfigured(endpoint: string | undefined, key: string | undefined): boolean {
  return Boolean(endpoint && key && isHttpUrl(endpoint));
}

export interface ErrorReportContext {
  level?: string;
  tags?: Record<string, string>;
  extra?: Record<string, unknown>;
  traceId?: string;
}

/** The part of a telemetry SDK's client that errors are reported through. */
export interface ErrorReportClient {
  captureError(error: unknown, context?: ErrorReportContext): void;
  destroy(): void;
}

interface ErrorReporterStart<Client> {
  endpoint: string | undefined;
  key: string | undefined;
  /** Starts the platform's SDK; called only when telemetry is configured. */
  connect: (endpoint: string, key: string) => Client;
  /** Hooks the platform's uncaught errors up to `capture`; returns how to unhook them. */
  attach?: () => (() => void) | undefined;
}

/**
 * One opt-in telemetry client per app: nothing is sent unless it was started with an endpoint
 * and a key, and every error passes through the scrubbers on its way out.
 */
export class ErrorReporter<Client extends ErrorReportClient> {
  private active: Client | null = null;
  private detach: (() => void) | null = null;

  get enabled(): boolean {
    return this.active !== null;
  }

  start(options: ErrorReporterStart<Client>): Client | null {
    if (this.active) return this.active;
    const { endpoint, key } = options;
    if (!endpoint || !key || !isHttpUrl(endpoint)) return null;
    try {
      const client = options.connect(endpoint, key);
      this.active = client;
      this.detach = options.attach?.() ?? null;
      return client;
    } catch {
      this.active = null;
      return null;
    }
  }

  capture(error: unknown, context?: ErrorReportContext): void {
    if (!this.active) return;
    try {
      const scrubbedError = toScrubbedError(error);
      const scrubbedContext = context ? scrubTelemetryPayload(context) : undefined;
      this.active.captureError(scrubbedError, scrubbedContext);
    } catch {
      // Telemetry must never crash the app it reports on.
    }
  }

  stop(): void {
    this.detach?.();
    this.detach = null;
    try {
      this.active?.destroy();
    } catch {
      // A client that fails to shut down is dropped all the same.
    }
    this.active = null;
  }
}
