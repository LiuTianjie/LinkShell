import { describe, expect, it } from "vitest";
import brandColors from "../src/theme/brand-colors.json";
import type { LiveMemoryState } from "@linkshell/client-core";
import {
  detectMemoryScanCompleted,
  formatLiveBubbleText,
  formatLiveCost,
  formatMemoryScanDoneToast,
  isDivePulsing,
  latestLiveSubtitle,
  liveStateDotColor,
  liveStateLabel,
  recentLiveBubbles,
  shouldShowCompactPillStatus,
  shouldShowLiveEntry,
  shouldShowMemoryPrompt,
} from "../src/lib/live-hud-model";

describe("mobile live HUD helpers", () => {
  it("gates Live entry strictly on host support, active viewer, and non-error state", () => {
    expect(shouldShowLiveEntry({ supported: true, hasViewer: true, failed: false })).toBe(true);
    expect(shouldShowLiveEntry({ supported: false, hasViewer: true, failed: false })).toBe(false);
    expect(shouldShowLiveEntry({ supported: true, hasViewer: false, failed: false })).toBe(false);
    expect(shouldShowLiveEntry({ supported: true, hasViewer: true, failed: true })).toBe(false);
  });

  it("formats cost, pulsing state, and all single-mode Dive status labels cleanly", () => {
    expect(formatLiveCost(undefined)).toBe("$0.00");
    expect(formatLiveCost(0)).toBe("$0.00");
    expect(formatLiveCost(0.0042)).toBe("$0.004");
    expect(formatLiveCost(0.128)).toBe("$0.13");
    expect(liveStateLabel("zh", "connecting")).toBe("连接中");
    expect(liveStateLabel("zh", "paused_privacy", "password_app")).toBe("隐私暂停");
    expect(liveStateLabel("zh", "paused_privacy", "secure_field")).toBe("隐私暂停");
    expect(liveStateLabel("zh", "awaiting_confirm")).toBe("待确认");
    expect(liveStateLabel("zh", "human_override")).toBe("已接管");
    expect(liveStateLabel("zh", "emergency_stop")).toBe("已急停");
    expect(liveStateLabel("zh", "error")).toBe("异常");
    expect(liveStateLabel("zh", "active")).toBe("聆听中");
    expect(liveStateLabel("zh", "active", undefined, "speaking")).toBe("说话中");
    expect(liveStateLabel("zh", "active", undefined, "thinking")).toBe("思考中");
    expect(liveStateLabel("zh", "active", undefined, "acting")).toBe("执行中");
    expect(liveStateLabel("zh", "active", undefined, "listening", { voiceMode: "ptt", talking: false })).toBe("待命中");
    expect(liveStateLabel("zh", "active", undefined, "listening", { voiceMode: "ptt", talking: true })).toBe("聆听中");
    expect(liveStateLabel("zh", "idle")).toBe("未启动");
    expect(liveStateLabel("en", "active", undefined, "thinking")).toBe("Thinking");
    expect(liveStateLabel("ja", "connecting")).toBe("接続中");
    expect(liveStateDotColor("active")).toBe(brandColors.running[1]);
    expect(liveStateDotColor("active", "speaking")).toBe("#54c48c");
    expect(liveStateDotColor("active", "acting")).toBe("#54c48c");
    expect(liveStateDotColor("emergency_stop")).toBe("#f2747b");

    expect(isDivePulsing("connecting")).toBe(true);
    expect(isDivePulsing("active", "listening", { voiceMode: "handsfree", talking: false })).toBe(true);
    expect(isDivePulsing("active", "listening", { voiceMode: "ptt", talking: false })).toBe(false);
    expect(isDivePulsing("active", "listening", { voiceMode: "ptt", talking: true })).toBe(true);
    expect(isDivePulsing("active", "speaking", { voiceMode: "ptt", talking: false })).toBe(true);
    expect(isDivePulsing("human_override")).toBe(false);
  });

  it("picks latest non-action subtitle entry", () => {
    const picked = latestLiveSubtitle([
      { id: "1", role: "assistant", text: "好的，正在查看", final: true, ts: 1 },
      { id: "2", role: "action", text: "click(0.5, 0.5)", final: true, ts: 2 },
    ]);
    expect(picked?.id).toBe("1");
    expect(latestLiveSubtitle([{ id: "2", role: "action", text: "click", final: true, ts: 2 }])).toBeNull();
  });

  it("selects up to 3 recent non-empty conversation/action bubbles and formats role prefixes", () => {
    const transcript = [
      { id: "0", role: "user" as const, text: "旧消息", final: true, ts: 0 },
      { id: "1", role: "user" as const, text: "   ", final: true, ts: 1 },
      { id: "2", role: "user" as const, text: "打开 Chrome", final: true, ts: 2 },
      { id: "3", role: "action" as const, text: "打开 Google Chrome", final: true, ts: 3 },
      { id: "4", role: "assistant" as const, text: "已经帮你打开 Chrome 并移到当前屏了", final: true, ts: 4 },
    ];
    const bubbles = recentLiveBubbles(transcript, 3);
    expect(bubbles.map((b) => b.id)).toEqual(["2", "3", "4"]);
    expect(formatLiveBubbleText("zh", bubbles[0]!)).toBe("你：打开 Chrome");
    expect(formatLiveBubbleText("zh", bubbles[1]!)).toBe("⚡ 打开 Google Chrome");
    expect(formatLiveBubbleText("zh", bubbles[2]!)).toBe("Dive：已经帮你打开 Chrome 并移到当前屏了");
    expect(recentLiveBubbles(transcript, 0)).toEqual([]);
  });

  it("gates compact pill status text and Dive Startup memory prompt/completion toast transitions", () => {
    expect(shouldShowCompactPillStatus("active")).toBe(false);
    expect(shouldShowCompactPillStatus("tutor")).toBe(false);
    expect(shouldShowCompactPillStatus("connecting")).toBe(true);
    expect(shouldShowCompactPillStatus("paused_privacy")).toBe(true);
    expect(shouldShowCompactPillStatus("human_override")).toBe(true);

    const freshPrompt: LiveMemoryState = {
      needsPrompt: true,
      prompted: false,
      optedIn: false,
      includeBookmarks: false,
      scanning: false,
      markdown: "",
      counts: { projects: 0, apps: 0, urls: 0, bookmarks: 0, total: 0 },
    };
    const scanningState: LiveMemoryState = {
      ...freshPrompt,
      needsPrompt: false,
      prompted: true,
      optedIn: true,
      scanning: true,
    };
    const doneState: LiveMemoryState = {
      ...scanningState,
      scanning: false,
      markdown: "# Dive Memory",
      counts: { projects: 5, apps: 9, urls: 4, bookmarks: 0, total: 18 },
      lastScanAt: 1_700_000_000_000,
    };

    expect(shouldShowMemoryPrompt(undefined)).toBe(false);
    expect(shouldShowMemoryPrompt(freshPrompt)).toBe(true);
    expect(shouldShowMemoryPrompt(scanningState)).toBe(false);
    expect(shouldShowMemoryPrompt(doneState)).toBe(false);

    // Cold mount with already-done memory must never flash a stale completion toast
    expect(detectMemoryScanCompleted("zh", undefined, doneState)).toBeNull();
    // Transition scanning -> done produces the formatted completion toast
    expect(detectMemoryScanCompleted("zh", scanningState, doneState)).toBe(
      formatMemoryScanDoneToast("zh", { projects: 5, apps: 9 }),
    );
    expect(formatMemoryScanDoneToast("zh", { projects: 5, apps: 9 })).toBe("已认识你的 5 个项目与 9 个常用软件");
    expect(formatMemoryScanDoneToast("en", { projects: 5, apps: 9 })).toBe("Learned 5 projects and 9 apps you use");
    // Error result suppresses success toast
    expect(detectMemoryScanCompleted("zh", scanningState, { ...doneState, error: "scan failed" })).toBeNull();
    // Subsequent unchanged notification does not re-toast
    expect(detectMemoryScanCompleted("zh", doneState, doneState)).toBeNull();
  });
});
