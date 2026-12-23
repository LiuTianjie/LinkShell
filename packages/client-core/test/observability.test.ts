import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ErrorReporter,
  formatCrashSummary,
  isTelemetryConfigured,
  scrubTelemetryPayload,
  scrubTelemetryString,
  type ErrorReportClient,
} from "../src/observability.js";

const HEX_64 = "a".repeat(64);
const JWT = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U";

afterEach(() => {
  vi.useRealTimers();
});

describe("scrubTelemetryString", () => {
  it.each([
    ["a macOS home directory", "open /Users/alice/code/app.ts", "open ~/code/app.ts"],
    ["a Linux home directory", "at /home/bob/.linkshell/state.db", "at ~/.linkshell/state.db"],
    ["a Windows home directory", "C:\\Users\\Carol\\AppData\\x.log", "~\\AppData\\x.log"],
    ["an Authorization header", "Authorization: Bearer abc.def-123", "Authorization: Bearer [redacted]"],
    ["a bearer credential", "sent Bearer abcdefgh12345678 ok", "sent Bearer [redacted] ok"],
    ["a basic credential", "Basic dXNlcjpwYXNzd29yZA==", "Basic [redacted]"],
    ["a JWT", `session ${JWT} expired`, "session [redacted-jwt] expired"],
    ["an OpenAI-style key", "key sk-proj-abcdefghijklmnop1234", "key [redacted-key]"],
    ["a GitHub token", "ghp_abcdefghijklmnopqrstuvwxyz0123", "[redacted-key]"],
    ["a GitHub fine-grained token", "github_pat_abcdefghijklmnopqrstuv_1234", "[redacted-key]"],
    ["a Google key", "AIzaSyA1234567890abcdefghijklmn", "[redacted-key]"],
    [
      "capability and secret URL parameters",
      "linkshell-app://workspace/#desktop=cap123&view=manage?ticket=t-1&x=1",
      "linkshell-app://workspace/#desktop=[redacted]&view=manage?ticket=[redacted]&x=1",
    ],
    ["a quoted JSON secret", '{"refreshToken":"r-1","name":"ok"}', '{"refreshToken":"[redacted]","name":"ok"}'],
    ["a key=value secret", "failed: password=hunter2, retry", "failed: password=[redacted], retry"],
    ["a 64-hex grant or key", `grant ${HEX_64} used`, "grant [redacted-hex] used"],
    ["an email address", "user alice.smith@example.com signed in", "user [redacted]@example.com signed in"],
  ])("takes out %s", (_name, input, expected) => {
    expect(scrubTelemetryString(input)).toBe(expected);
  });

  it("leaves ordinary text, short hex and version numbers alone", () => {
    const text = "Session 7 failed at step 3 (commit fdcb3dd3, v0.10.163): socket closed";
    expect(scrubTelemetryString(text)).toBe(text);
  });
});

describe("scrubTelemetryPayload", () => {
  it("redacts sensitive keys whole and scrubs strings at any depth", () => {
    const scrubbed = scrubTelemetryPayload({
      tags: { source: "window.error", cwd: "/Users/alice/app" },
      extra: {
        token: "t-1",
        access_token: "t-2",
        refreshToken: "t-3",
        prompt: "write me a poem",
        messages: [{ role: "user" }],
        Cookie: "sid=1",
        nested: [{ apiKey: "k", note: "mail bob@example.com" }],
        count: 3,
        ok: true,
        nothing: null,
      },
    });
    expect(scrubbed).toEqual({
      tags: { source: "window.error", cwd: "~/app" },
      extra: {
        token: "[redacted]",
        access_token: "[redacted]",
        refreshToken: "[redacted]",
        prompt: "[redacted]",
        messages: "[redacted]",
        Cookie: "[redacted]",
        nested: [{ apiKey: "[redacted]", note: "mail [redacted]@example.com" }],
        count: 3,
        ok: true,
        nothing: null,
      },
    });
  });

  it("does not change what it was given", () => {
    const original = { extra: { token: "t-1", path: "/Users/alice/x" } };
    scrubTelemetryPayload(original);
    expect(original).toEqual({ extra: { token: "t-1", path: "/Users/alice/x" } });
  });

  it("stops at circular references and at eight levels deep", () => {
    const loop: Record<string, unknown> = { name: "loop" };
    loop.self = loop;
    expect(scrubTelemetryPayload(loop)).toEqual({ name: "loop", self: "[circular]" });

    let deep: Record<string, unknown> = { leaf: "/Users/alice/secret" };
    for (let i = 0; i < 9; i += 1) deep = { child: deep };
    let cursor = scrubTelemetryPayload(deep) as Record<string, unknown> | string;
    let levels = 0;
    while (typeof cursor === "object") {
      cursor = cursor.child as Record<string, unknown> | string;
      levels += 1;
    }
    expect(cursor).toBe("[truncated]");
    expect(levels).toBe(8);
  });

  it("rebuilds an Error with a scrubbed name, message and stack", () => {
    const error = new TypeError("cannot read /Users/alice/.linkshell/auth.json");
    error.stack = `TypeError: cannot read /Users/alice/.linkshell/auth.json\n    at load (/Users/alice/app/main.js:1:1)`;
    const scrubbed = scrubTelemetryPayload(error);
    expect(scrubbed).toBeInstanceOf(Error);
    expect(scrubbed).not.toBe(error);
    expect(scrubbed.name).toBe("TypeError");
    expect(scrubbed.message).toBe("cannot read ~/.linkshell/auth.json");
    expect(scrubbed.stack).toBe("TypeError: cannot read ~/.linkshell/auth.json\n    at load (~/app/main.js:1:1)");
  });
});

describe("formatCrashSummary", () => {
  it("opens with the title and time, then the client's own lines, then the scrubbed error", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-23T08:00:00.000Z"));
    const error = new Error("token=abc123 rejected for alice@example.com");
    error.stack = ["Error: token=abc123 rejected", ...Array.from({ length: 8 }, (_, i) => `    at frame${i} (/Users/alice/app.js:${i}:1)`)].join("\n");
    const summary = formatCrashSummary(
      { title: "LinkShell Test Crash Summary", details: ["Platform: test"] },
      error,
      "\n    at Composer (/Users/alice/src/composer.tsx)\n    at Screen\n",
    );
    expect(summary.split("\n")).toEqual([
      "LinkShell Test Crash Summary (2026-12-23T08:00:00.000Z)",
      "Platform: test",
      "Error: Error: token=[redacted] rejected for [redacted]@example.com",
      "Stack:",
      // Six frames, without the line that repeats the message.
      ...Array.from({ length: 6 }, (_, i) => `  at frame${i} (~/app.js:${i}:1)`),
      "Component:",
      "  at Composer (~/src/composer.tsx)",
      "  at Screen",
    ]);
  });

  it("takes anything that was thrown, and leaves out sections with nothing in them", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-23T08:00:00.000Z"));
    const frameless = new Error("plain");
    frameless.stack = "Error: plain";
    expect(formatCrashSummary({ title: "T" }, frameless, "   ")).toBe("T (2026-12-23T08:00:00.000Z)\nError: Error: plain");
    expect(formatCrashSummary({ title: "T" }, "password=hunter2").split("\n")[1]).toBe("Error: Error: password=[redacted]");
    expect(formatCrashSummary({ title: "T" }, undefined).split("\n")[1]).toBe("Error: Error: Unknown error");
  });
});

describe("isTelemetryConfigured", () => {
  it("needs an endpoint that is an http(s) URL and a key", () => {
    expect(isTelemetryConfigured("https://eye.example.com", "k")).toBe(true);
    expect(isTelemetryConfigured("http://127.0.0.1:4318", "k")).toBe(true);
    expect(isTelemetryConfigured("https://eye.example.com", undefined)).toBe(false);
    expect(isTelemetryConfigured("https://eye.example.com", "")).toBe(false);
    expect(isTelemetryConfigured(undefined, "k")).toBe(false);
    expect(isTelemetryConfigured("eye.example.com", "k")).toBe(false);
    expect(isTelemetryConfigured("ftp://eye.example.com", "k")).toBe(false);
  });
});

describe("ErrorReporter", () => {
  function client() {
    const captured: unknown[][] = [];
    const sdk: ErrorReportClient & { destroyed: number } = {
      destroyed: 0,
      captureError(error, context) {
        captured.push([error, context]);
      },
      destroy() {
        this.destroyed += 1;
      },
    };
    return { sdk, captured };
  }

  it.each([
    ["no endpoint", undefined, "key"],
    ["no key", "https://eye.example.com", undefined],
    ["an endpoint that is not a URL", "not a url", "key"],
    ["an endpoint that is not http", "file:///tmp/eye", "key"],
  ])("sends nothing and starts no SDK with %s", (_name, endpoint, key) => {
    const reporter = new ErrorReporter();
    const connect = vi.fn();
    const attach = vi.fn();
    expect(reporter.start({ endpoint, key, connect, attach })).toBeNull();
    expect(reporter.enabled).toBe(false);
    expect(connect).not.toHaveBeenCalled();
    expect(attach).not.toHaveBeenCalled();
    reporter.capture(new Error("dropped"));
    reporter.stop();
  });

  it("starts the SDK once with the settings, then hooks up uncaught errors", () => {
    const reporter = new ErrorReporter();
    const { sdk } = client();
    const order: string[] = [];
    const connect = vi.fn((endpoint: string, key: string) => {
      order.push(`connect ${endpoint} ${key}`);
      return sdk;
    });
    const attach = vi.fn(() => {
      // Hooks may report straight away: the client has to be in place by now.
      order.push(`attach enabled=${reporter.enabled}`);
      return undefined;
    });
    expect(reporter.start({ endpoint: "https://eye.example.com", key: "k", connect, attach })).toBe(sdk);
    expect(order).toEqual(["connect https://eye.example.com k", "attach enabled=true"]);

    // A second start keeps the first client, whatever it is given.
    expect(reporter.start({ endpoint: undefined, key: undefined, connect, attach })).toBe(sdk);
    expect(connect).toHaveBeenCalledTimes(1);
    expect(attach).toHaveBeenCalledTimes(1);
  });

  it("scrubs the error and its context before the SDK sees them", () => {
    const reporter = new ErrorReporter();
    const { sdk, captured } = client();
    reporter.start({ endpoint: "https://eye.example.com", key: "k", connect: () => sdk });

    const error = new Error(`grant ${HEX_64} refused for /Users/alice/project`);
    const context = { level: "fatal", tags: { source: "test" }, extra: { token: "t-1", cwd: "/home/bob/x" } };
    reporter.capture(error, context);
    reporter.capture("Bearer abcdefgh12345678 expired");
    reporter.capture(null);

    const [first, second, third] = captured;
    expect((first![0] as Error).message).toBe("grant [redacted-hex] refused for ~/project");
    expect(first![0]).not.toBe(error);
    expect(first![1]).toEqual({ level: "fatal", tags: { source: "test" }, extra: { token: "[redacted]", cwd: "~/x" } });
    expect(second![0]).toBeInstanceOf(Error);
    expect((second![0] as Error).message).toBe("Bearer [redacted] expired");
    expect(second![1]).toBeUndefined();
    expect((third![0] as Error).message).toBe("Unknown error");
    // The caller's objects are untouched.
    expect(context.extra.token).toBe("t-1");
  });

  it("never lets a failing SDK throw into the app", () => {
    const reporter = new ErrorReporter();
    reporter.start({
      endpoint: "https://eye.example.com",
      key: "k",
      connect: () => ({
        captureError() {
          throw new Error("queue full");
        },
        destroy() {
          throw new Error("already destroyed");
        },
      }),
    });
    expect(() => reporter.capture(new Error("boom"))).not.toThrow();
    expect(() => reporter.stop()).not.toThrow();
    expect(reporter.enabled).toBe(false);
  });

  it("stays off when the SDK or the hooks fail to start", () => {
    const failingSdk = new ErrorReporter();
    expect(
      failingSdk.start({
        endpoint: "https://eye.example.com",
        key: "k",
        connect: () => {
          throw new Error("sdk init failed");
        },
      }),
    ).toBeNull();
    expect(failingSdk.enabled).toBe(false);

    const failingHooks = new ErrorReporter();
    const { sdk, captured } = client();
    expect(
      failingHooks.start({
        endpoint: "https://eye.example.com",
        key: "k",
        connect: () => sdk,
        attach: () => {
          throw new Error("no global handler");
        },
      }),
    ).toBeNull();
    expect(failingHooks.enabled).toBe(false);
    failingHooks.capture(new Error("dropped"));
    expect(captured).toEqual([]);
  });

  it("stop unhooks, shuts the SDK down and lets it be started again", () => {
    const reporter = new ErrorReporter();
    const first = client();
    const detach = vi.fn();
    reporter.start({ endpoint: "https://eye.example.com", key: "k", connect: () => first.sdk, attach: () => detach });

    reporter.stop();
    expect(detach).toHaveBeenCalledTimes(1);
    expect(first.sdk.destroyed).toBe(1);
    expect(reporter.enabled).toBe(false);
    reporter.capture(new Error("after stop"));
    expect(first.captured).toEqual([]);

    reporter.stop();
    expect(detach).toHaveBeenCalledTimes(1);
    expect(first.sdk.destroyed).toBe(1);

    const second = client();
    expect(reporter.start({ endpoint: "https://eye.example.com", key: "k", connect: () => second.sdk })).toBe(second.sdk);
    reporter.capture(new Error("again"));
    expect(second.captured).toHaveLength(1);
  });
});
