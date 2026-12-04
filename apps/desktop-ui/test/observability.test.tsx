import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LumaEyeClient, LumaEyeConfig } from "@nickname4th/luma-eye";
import {
  captureClientError,
  formatSanitizedCrashSummary,
  initObservability,
  isObservabilityEnabled,
  resetObservabilityForTests,
  scrubTelemetryPayload,
  scrubTelemetryString,
} from "../src/core/observability";
import { ErrorBoundary } from "../src/primitives/ErrorBoundary";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

function createMockClient() {
  const captureError = vi.fn();
  const destroy = vi.fn();
  const client = {
    track: vi.fn(),
    pageview: vi.fn(),
    identify: vi.fn(),
    addBreadcrumb: vi.fn(),
    captureError,
    flushFlightRecorder: vi.fn(),
    log: vi.fn(),
    flush: vi.fn(),
    destroy,
    getRingBufferSnapshot: vi.fn(() => []),
    getActorId: vi.fn(() => "actor-1"),
    getSessionId: vi.fn(() => "session-1"),
  } satisfies LumaEyeClient;
  return { client, captureError, destroy };
}

describe("desktop-ui observability and ErrorBoundary", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    resetObservabilityForTests();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    delete window.__LINKSHELL_CONFIG__;
    resetObservabilityForTests();
    vi.restoreAllMocks();
  });

  it("stays a strict zero-telemetry no-op unless BOTH VITE_LUMA_EYE_URL and VITE_LUMA_EYE_KEY are set", () => {
    const initSdk = vi.fn();

    expect(initObservability({ env: {}, initSdk })).toBeNull();
    expect(
      initObservability({
        env: { VITE_LUMA_EYE_URL: "https://eye.example.com" },
        initSdk,
      }),
    ).toBeNull();
    expect(
      initObservability({
        env: { VITE_LUMA_EYE_KEY: "pk_test_123" },
        initSdk,
      }),
    ).toBeNull();
    expect(
      initObservability({
        env: { VITE_LUMA_EYE_URL: "not-a-url", VITE_LUMA_EYE_KEY: "pk_test_123" },
        initSdk,
      }),
    ).toBeNull();

    expect(initSdk).not.toHaveBeenCalled();
    expect(isObservabilityEnabled()).toBe(false);
    expect(() => captureClientError(new Error("silent no-op"))).not.toThrow();
  });

  it("falls back to window.__LINKSHELL_CONFIG__.observability when build-time env is unset while respecting explicit options.env", () => {
    const { client } = createMockClient();
    const configs: LumaEyeConfig[] = [];
    const initSdk = vi.fn((cfg: LumaEyeConfig) => {
      configs.push(cfg);
      return client;
    });

    // Invalid runtime config stays a zero-telemetry no-op.
    window.__LINKSHELL_CONFIG__ = {
      deployment: "official",
      observability: { endpoint: "ftp://eye.example.com", key: "pk_bad" },
    };
    expect(initObservability({ initSdk })).toBeNull();
    expect(initSdk).not.toHaveBeenCalled();

    // Valid runtime config enables observability when options.env is omitted.
    window.__LINKSHELL_CONFIG__ = {
      deployment: "official",
      observability: {
        endpoint: "https://eye.itool.tech",
        key: "pk_runtime_desktop",
        project: "linkshell-desktop",
      },
    };
    // Explicit options.env override remains isolated from window.__LINKSHELL_CONFIG__.
    expect(initObservability({ env: {}, initSdk })).toBeNull();
    expect(initSdk).not.toHaveBeenCalled();

    const initialized = initObservability({ initSdk });
    expect(initialized).toBe(client);
    expect(isObservabilityEnabled()).toBe(true);
    expect(configs).toHaveLength(1);
    expect(configs[0]).toMatchObject({
      endpoint: "https://eye.itool.tech",
      key: "pk_runtime_desktop",
      project: "linkshell-desktop",
      replay: false,
      autoErrors: false,
      captureConsoleLogs: false,
    });
  });

  it("initializes Luma Eye with replay disabled and scrubs every secret, path, grant, and prompt before capture", () => {
    const { client, captureError } = createMockClient();
    const configs: LumaEyeConfig[] = [];
    const initSdk = vi.fn((cfg: LumaEyeConfig) => {
      configs.push(cfg);
      return client;
    });

    const initialized = initObservability({
      env: {
        VITE_LUMA_EYE_URL: "https://eye.example.com",
        VITE_LUMA_EYE_KEY: "pk_live_example",
        VITE_GIT_SHA: "abc1234",
        MODE: "production",
      },
      initSdk,
    });

    expect(initialized).toBe(client);
    expect(isObservabilityEnabled()).toBe(true);
    expect(configs).toHaveLength(1);
    expect(configs[0]).toMatchObject({
      endpoint: "https://eye.example.com",
      key: "pk_live_example",
      project: "linkshell-desktop",
      release: "abc1234",
      replay: false,
      autoErrors: false,
      captureConsoleLogs: false,
    });

    const grantHex = "a".repeat(64);
    const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyLTEifQ.c2lnbmF0dXJlMTIzNDU2";
    const err = new Error(
      `Failed at /Users/alice/work/repo with Bearer secret-token-999 #desktop=cap_abc123&ticket=tick_456 grant=${grantHex} jwt=${jwt} alice@example.com`,
    );
    captureClientError(err, {
      tags: { surface: "workspace" },
      extra: {
        prompt: "Top secret user prompt content",
        pushToStartToken: "pts-token-secret",
        authorization: "Bearer should-never-leak",
        nested: {
          path: "C:\\Users\\Bob\\Documents\\secret.ts",
          apiKey: "sk-proj-1234567890abcdef",
        },
      },
    });

    expect(captureError).toHaveBeenCalledTimes(1);
    const [reportedErr, reportedCtx] = captureError.mock.calls[0] as [
      Error,
      { extra: Record<string, unknown> },
    ];
    expect(reportedErr.message).not.toContain("/Users/alice");
    expect(reportedErr.message).toContain("~/work/repo");
    expect(reportedErr.message).not.toContain("secret-token-999");
    expect(reportedErr.message).not.toContain("cap_abc123");
    expect(reportedErr.message).not.toContain("tick_456");
    expect(reportedErr.message).not.toContain(grantHex);
    expect(reportedErr.message).not.toContain(jwt);
    expect(reportedErr.message).not.toContain("alice@example.com");
    expect(reportedErr.message).toContain("[redacted]@example.com");

    expect(reportedCtx.extra.prompt).toBe("[redacted]");
    expect(reportedCtx.extra.pushToStartToken).toBe("[redacted]");
    expect(reportedCtx.extra.authorization).toBe("[redacted]");
    expect((reportedCtx.extra.nested as Record<string, unknown>).apiKey).toBe("[redacted]");
    expect((reportedCtx.extra.nested as Record<string, unknown>).path).toBe(
      "~\\Documents\\secret.ts",
    );
  });

  it("handles circular references in scrubTelemetryPayload and formats sanitized crash summaries", () => {
    const obj: Record<string, unknown> = { token: "tok_secret", safe: "/home/dev/project" };
    obj.self = obj;
    const scrubbed = scrubTelemetryPayload(obj);
    expect(scrubbed.token).toBe("[redacted]");
    expect(scrubbed.safe).toBe("~/project");
    expect(scrubbed.self).toBe("[circular]");

    const summary = formatSanitizedCrashSummary(
      new Error("Crash in /Users/alice/app.tsx?desktop=cap_secret&ticket=t_999"),
      "    at Boom (/Users/alice/Boom.tsx:10:2)",
    );
    expect(summary).toContain("LinkShell Crash Summary");
    expect(summary).not.toContain("/Users/alice");
    expect(summary).not.toContain("cap_secret");
    expect(summary).not.toContain("t_999");
    expect(scrubTelemetryString("ghp_1234567890123456789012345")).toBe("[redacted-key]");
  });

  it("ErrorBoundary catches crashes, forwards scrubbed error to Luma Eye, scrubs displayed message, and copies sanitized summary", async () => {
    const { client, captureError } = createMockClient();
    initObservability({
      env: {
        VITE_LUMA_EYE_URL: "https://eye.example.com",
        VITE_LUMA_EYE_KEY: "pk_live_example",
      },
      initSdk: () => client,
    });

    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });

    let shouldThrow = true;
    function CrashingPane() {
      if (shouldThrow) {
        throw new Error("Boom at /Users/alice/app.tsx #desktop=cap_live_secret Bearer abcdef123456");
      }
      return <div id="ok-pane">已恢复</div>;
    }

    act(() => {
      root.render(
        <ErrorBoundary source="root" fallbackTitle="界面遇到意外错误">
          <CrashingPane />
        </ErrorBoundary>,
      );
    });

    expect(errSpy).toHaveBeenCalled();
    expect(captureError).toHaveBeenCalledTimes(1);
    const [reportedErr] = captureError.mock.calls[0] as [Error];
    expect(reportedErr.message).not.toContain("/Users/alice");
    expect(reportedErr.message).not.toContain("cap_live_secret");
    expect(reportedErr.message).not.toContain("abcdef123456");

    const alert = container.querySelector(".ls-error-boundary");
    expect(alert?.textContent).toContain("界面遇到意外错误");
    expect(alert?.textContent).not.toContain("cap_live_secret");
    expect(alert?.textContent).not.toContain("/Users/alice");

    const buttons = Array.from(alert!.querySelectorAll("button"));
    expect(buttons.length).toBeGreaterThanOrEqual(2);
    // Secondary button copies sanitized summary.
    await act(async () => {
      buttons[1]!.click();
      await Promise.resolve();
    });
    expect(writeText).toHaveBeenCalledTimes(1);
    const copiedText = writeText.mock.calls[0]![0] as string;
    expect(copiedText).not.toContain("cap_live_secret");
    expect(copiedText).not.toContain("/Users/alice");

    // Primary button recovers cleanly.
    shouldThrow = false;
    act(() => {
      buttons[0]!.click();
    });
    expect(container.querySelector("#ok-pane")?.textContent).toBe("已恢复");
  });
});
