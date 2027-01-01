import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  hasHostFeature,
  isHostOutdated,
  resolveSubmissionId,
  type FileReadResult,
  type PendingSubmission,
} from "@linkshell/client-core";
import { HOST_PROTOCOL, type MachineInfo, type SessionConfigOption, type WorktreeEntry } from "@linkshell/wire";
import {
  isRisky,
  isToggle,
  modelChipLabel,
  optionLabel,
  valueHint,
  valueLabel,
} from "@/lib/labels";

// Lightweight RN/Expo mocks so we can directly unit-test exported pure helpers from screen/component modules.
vi.mock("react-native-webview", () => ({ WebView: "WebView" }));
vi.mock("react-native-safe-area-context", () => ({ SafeAreaProvider: "SafeAreaProvider", SafeAreaView: "SafeAreaView" }));
vi.mock("expo-web-browser", () => ({
  WebBrowserPresentationStyle: { PAGE_SHEET: "pageSheet" },
  openBrowserAsync: vi.fn(),
}));
vi.mock("expo-clipboard", () => ({ setStringAsync: vi.fn() }));
vi.mock("expo-image", () => ({ Image: "Image" }));
vi.mock("expo-router", () => ({
  Stack: { Screen: "Screen" },
  router: { push: vi.fn(), back: vi.fn(), setParams: vi.fn() },
  useIsFocused: () => true,
  useLocalSearchParams: () => ({}),
}));
vi.mock("react-native", () => ({
  ActivityIndicator: "ActivityIndicator",
  Alert: { alert: vi.fn() },
  FlatList: "FlatList",
  Platform: { OS: "ios" },
  Pressable: "Pressable",
  ScrollView: "ScrollView",
  StyleSheet: { hairlineWidth: 0.5, create: <T>(s: T) => s },
  View: "View",
}));
vi.mock("react-native-reanimated", () => ({
  default: { View: "Animated.View", Text: "Animated.Text" },
  cubicBezier: () => ({}),
}));
vi.mock("@/lib/storage", () => ({
  default: { getItemSync: () => null, setItemSync: vi.fn(), removeItemSync: vi.fn() },
}));
vi.mock("@/components/fixed-text", () => ({ Text: "Text", TextInput: "TextInput" }));
vi.mock("@/components/adaptive-page", () => ({ usePageInsets: () => ({ top: 0, bottom: 0 }) }));
vi.mock("@/components/page-header", () => ({ TabAction: "TabAction", TabHeading: "TabHeading" }));
vi.mock("@/components/app-menu", () => ({ AppMenu: "AppMenu" }));
vi.mock("@/components/acp-file-editor", () => ({ AcpFileEditor: "AcpFileEditor" }));
vi.mock("@/components/file-save-actions", () => ({ useFileSave: () => ({ busy: false, items: [], save: vi.fn(), strip: null }) }));
vi.mock("@/components/icon", () => ({ Icon: "Icon" }));
vi.mock("@/components/text-prompt-modal", () => ({ TextPromptModal: "TextPromptModal" }));
vi.mock("@/lib/content-width", () => ({ ContentWidth: "ContentWidth", useContentWidth: () => 390 }));
vi.mock("@/components/header-actions", () => ({ HeaderActions: "HeaderActions", useHeaderTitleWidth: () => 200 }));
vi.mock("@/components/scrollable-state", () => ({ ScrollableState: "ScrollableState" }));
vi.mock("@/components/markdown", () => ({ Markdown: "Markdown" }));
vi.mock("@/components/mermaid-block", () => ({ MermaidBlock: "MermaidBlock" }));
vi.mock("@/components/state-views", () => ({
  EmptyState: "EmptyState",
  LoadingState: "LoadingState",
  WaitingForComputer: "WaitingForComputer",
  unreachable: () => false,
}));
vi.mock("@/components/branch-tag", () => ({ BranchTag: "BranchTag" }));
vi.mock("@/components/session-row", () => ({ SessionRow: "SessionRow" }));
vi.mock("@/components/terminal-row", () => ({ TerminalRow: "TerminalRow" }));
vi.mock("@/components/floating-tabs", () => ({ useFloatingTabInset: () => 0 }));
// The project page draws the tabs' in-page heading; neither it nor the tab chrome loads without React Native.
vi.mock("@/components/page-header", () => ({ TabAction: "TabAction", TabHeading: "TabHeading" }));
vi.mock("@/lib/use-nav-chrome", () => ({ useNavChrome: () => ({ inlineControls: true }) }));
vi.mock("@/lib/terminals", () => ({ useTerminals: () => ({ terminals: [] }) }));
vi.mock("@/lib/client", () => ({
  useActions: () => ({}),
  useClient: () => undefined,
  useConnection: () => ({ computer: { key: "k" }, link: { call: vi.fn() } }),
  useConnectionRecovering: () => false,
  useConnectionStatus: () => "online",
}));
vi.mock("@/lib/computers", () => ({
  listComputers: () => [],
  retryComputerDiscovery: vi.fn(),
  useComputerDiscovery: () => "idle",
  useComputers: () => ({}),
}));
vi.mock("@/lib/haptics", () => ({ haptics: { selection: vi.fn(), success: vi.fn(), error: vi.fn() } }));
vi.mock("@/lib/image-clipboard", () => ({ copyImageUriToClipboard: vi.fn() }));
vi.mock("@/lib/links", () => ({ LinkBase: "LinkBase" }));
vi.mock("@/lib/use-nav-chrome", () => ({ useNavChrome: () => ({ bottomInset: 0 }) }));
vi.mock("@/lib/use-now", () => ({ useNow: () => 0 }));
vi.mock("@/components/timeline/attachments", () => ({ Attachments: "Attachments", LinkChip: "LinkChip" }));
vi.mock("@/components/timeline/tool-call", () => ({ GLYPH: 16 }));
vi.mock("@/components/timeline/agent-inbox", () => ({ AgentInbox: "AgentInbox" }));
vi.mock("@/components/timeline/context", () => ({
  useTimelineFork: () => undefined,
  useTimelineQuestions: () => undefined,
  useTimelineSide: () => undefined,
  useTimelineWaiting: () => new Set(),
}));
vi.mock("@/theme/colors", () => ({
  colors: {
    label: "#fff",
    secondaryLabel: "#aaa",
    tertiaryLabel: "#666",
    accent: "#09f",
    waiting: "#fa0",
    danger: "#f00",
    ok: "#0c0",
    separator: "#333",
    card: "#111",
    plain: "#000",
    code: "#000",
    codeText: "#eee",
    fill: "#222",
    inset: "#181818",
    userBubble: "#222",
    accentFill: "#09f",
    onAccent: "#fff",
    accentSoft: "#024",
    dangerSoft: "#400",
    background: "#000",
  },
  palette: {
    light: { label: "#101014", code: "#f1f1f6", codeBorder: "#ccc", codeText: "#2a2b35" },
    dark: { label: "#f3f3f6", code: "#1c1c22", codeBorder: "#333", codeText: "#e4e4ec" },
  },
}));
vi.mock("@/theme/type", () => ({
  mono: "Menlo",
  listLayout: { icon: 22, gap: 12 },
  radius: { card: 12, control: 8, chip: 8 },
  type: { subhead: {}, footnote: {}, caption: {}, headline: {}, chat: {} },
}));

const { mergeFilePreviewChunk } = await import("../src/screens/file-screen");
const { worktreeEntryPresentation } = await import("../src/screens/project-detail-screen");
const { permissionResultDisplay } = await import("../src/components/timeline/items");

const CLIENT_ROOT = resolve(import.meta.dirname, "..");

describe("Mobile thick-core contracts", () => {
  it("delegates config labels to client-core with zh/en/ja localization and resolved default model chips", () => {
    const modelOption: SessionConfigOption = {
      id: "model",
      name: "Model",
      category: "model",
      current: "default",
      values: [
        { value: "default", name: "Default", description: "Sonnet 4.6" },
        { value: "claude-opus-4-6", name: "claude-opus-4-6", group: "Anthropic" },
      ],
    };
    const effortOption: SessionConfigOption = {
      id: "effort",
      name: "Effort",
      category: "effort",
      current: "xhigh",
      values: [
        { value: "minimal", name: "Minimal" },
        { value: "low", name: "Low", description: "Fast responses with lighter reasoning" },
        { value: "xhigh", name: "Extra High" },
        { value: "max", name: "Max" },
      ],
    };
    const claudeMode: SessionConfigOption = {
      id: "mode",
      name: "Mode",
      category: "mode",
      current: "auto",
      values: [
        { value: "default", name: "Default" },
        { value: "auto", name: "Auto" },
        { value: "yolo", name: "YOLO" },
      ],
    };
    const codexPerms: SessionConfigOption = {
      id: "permissions",
      name: "Permissions",
      category: "mode",
      current: "auto",
      values: [{ value: "auto", name: "Auto" }],
    };

    expect(optionLabel(effortOption, "zh")).toBe("推理强度");
    expect(optionLabel(effortOption, "en")).toBe("Reasoning Effort");
    expect(optionLabel(effortOption, "ja")).toBe("推論強度");

    expect(valueLabel(effortOption, "minimal", "zh")).toBe("最低");
    expect(valueLabel(effortOption, "xhigh", "zh")).toBe("超高");
    expect(valueLabel(effortOption, "max", "zh")).toBe("最高");
    expect(valueLabel(effortOption, "xhigh", "en")).toBe("Extra High");
    expect(valueHint(effortOption, "low", "zh")).toBe("回复快，思考较浅");

    expect(valueLabel(claudeMode, "auto", "zh")).toBe("自动判断");
    expect(valueLabel(codexPerms, "auto", "zh")).toBe("自动");

    expect(modelChipLabel(modelOption, "zh")).toBe("Sonnet 4.6");
    expect(valueLabel(modelOption, "default", "en")).toBe("Default · Sonnet 4.6");
    expect(valueLabel(modelOption, "claude-opus-4-6", "en")).toContain("Anthropic · ");

    expect(isRisky("yolo")).toBe(true);
    expect(isRisky("bypassPermissions")).toBe(true);
    expect(isRisky("full-access")).toBe(true);
    expect(isRisky("auto")).toBe(false);
    expect(
      isToggle({
        id: "fast",
        name: "Fast",
        category: "other",
        current: "off",
        values: [
          { value: "on", name: "On" },
          { value: "off", name: "Off" },
        ],
      }),
    ).toBe(true);
  });

  it("gates host capabilities and outdated banner on HOST_PROTOCOL = 5 via client-core", () => {
    const baseMachine: MachineInfo = {
      machineId: "m-1",
      hostname: "Mac",
      platform: "darwin",
      hostVersion: "0.10.135",
      home: "/Users/dev",
      agents: [],
      protocol: 4,
    };

    expect(HOST_PROTOCOL).toBe(5);
    expect(isHostOutdated(baseMachine)).toBe(true);
    expect(isHostOutdated({ ...baseMachine, locked: true })).toBe(false);
    expect(isHostOutdated({ ...baseMachine, protocol: 5 })).toBe(false);

    expect(hasHostFeature(baseMachine, "machineMetrics")).toBe(true);
    expect(hasHostFeature(baseMachine, "fileManage")).toBe(true);
    expect(hasHostFeature(baseMachine, "worktreeTriState")).toBe(false);
    expect(
      hasHostFeature(
        { ...baseMachine, protocol: 5, capabilities: { machineMetrics: false, fileManage: true, worktreeTriState: true } },
        "machineMetrics",
      ),
    ).toBe(false);
    expect(
      hasHostFeature(
        { ...baseMachine, protocol: 5, capabilities: { worktreeTriState: true } },
        "worktreeTriState",
      ),
    ).toBe(true);
  });

  it("renders worktree tri-state including unknown/protected state cleanly (H2)", () => {
    const base: WorktreeEntry = {
      path: "/Users/dev/.linkshell/worktrees/w1",
      branch: "linkshell/fix",
      source: "/Users/dev/repo",
      createdAt: 1,
      sessions: [],
      dirty: true,
      ahead: 0,
    };

    const unknown = worktreeEntryPresentation({
      ...base,
      state: "unknown",
      stateReason: "git status exited 128",
    }, true, "zh");
    expect(unknown).toEqual({
      state: "unknown",
      label: "Git 状态未知（已保护）· git status exited 128",
      warning: true,
    });

    const clean = worktreeEntryPresentation({ ...base, dirty: false, state: "clean" }, true, "zh");
    expect(clean).toEqual({ state: "clean", label: "工作区干净", warning: false });

    const dirty = worktreeEntryPresentation({ ...base, dirty: true, ahead: 2, state: "dirty" }, true, "zh");
    expect(dirty).toEqual({ state: "dirty", label: "有未提交改动 · 领先 2 个提交", warning: false });
    expect(worktreeEntryPresentation({ ...base, dirty: true, ahead: 1, state: "dirty" }, true, "en").label).toBe("Uncommitted changes · 1 commit ahead");

    // Legacy host without `entry.state` falls back to `dirty`/`ahead`.
    const legacyClean = worktreeEntryPresentation({ ...base, dirty: false, ahead: 0 }, false, "zh");
    expect(legacyClean).toEqual({ state: "clean", label: "", warning: false });
  });

  it("rejects mixed-version paginated file chunks via appendFileChunk (F1)", () => {
    const part1: FileReadResult = {
      path: "/repo/app.ts",
      size: 200,
      modifiedAt: 1000,
      kind: "text",
      text: "line1\n",
      truncated: true,
      nextOffset: 6,
    };
    const part2Same: FileReadResult = {
      path: "/repo/app.ts",
      size: 200,
      modifiedAt: 1000,
      kind: "text",
      text: "line2\n",
      truncated: false,
    };
    const part2ChangedTime: FileReadResult = {
      ...part2Same,
      modifiedAt: 2000,
    };
    const part2ChangedSize: FileReadResult = {
      ...part2Same,
      size: 250,
    };
    const part2StalledCursor: FileReadResult = {
      ...part2Same,
      truncated: true,
      nextOffset: 6,
    };

    const ok = mergeFilePreviewChunk(part1, part2Same, 6);
    expect(ok.status).toBe("appended");
    if (ok.status === "appended") {
      expect(ok.file.text).toBe("line1\nline2\n");
      expect(ok.file.truncated).toBe(false);
    }

    expect(mergeFilePreviewChunk(part1, part2ChangedTime, 6)).toEqual({ status: "changed" });
    expect(mergeFilePreviewChunk(part1, part2ChangedSize, 6)).toEqual({ status: "changed" });
    expect(mergeFilePreviewChunk(part1, part2StalledCursor, 6)).toEqual({ status: "changed" });
  });

  it("displays tri-state approval outcomes and never shows allowed/checkmark for closed_unknown (U2)", () => {
    const allowed = permissionResultDisplay({ outcome: "allowed", allowed: true }, "zh");
    expect(allowed).toEqual({
      outcome: "allowed",
      label: "已允许",
      sf: "checkmark.shield.fill",
      md: "verified_user",
    });

    const denied = permissionResultDisplay({ outcome: "denied", allowed: false }, "zh");
    expect(denied).toEqual({
      outcome: "denied",
      label: "已拒绝",
      sf: "xmark.shield.fill",
      md: "gpp_bad",
    });

    const closed = permissionResultDisplay({ outcome: "closed_unknown" }, "zh");
    expect(closed).toEqual({
      outcome: "closed_unknown",
      label: "已关闭（未执行）",
      sf: "minus.circle",
      md: "do_not_disturb_on",
    });
    expect(closed.label).not.toContain("已允许");
    expect(closed.sf).not.toContain("checkmark");

    // Legacy snapshot where host restarted without setting `allowed` or `outcome` -> closed_unknown!
    const legacyUnknown = permissionResultDisplay({ allowed: undefined, outcome: undefined }, "zh");
    expect(legacyUnknown.outcome).toBe("closed_unknown");
    expect(legacyUnknown.label).toBe("已关闭（未执行）");
    expect(legacyUnknown.sf).not.toContain("checkmark");
    expect(permissionResultDisplay({ outcome: "denied", allowed: false }, "en").label).toBe("Denied");
    expect(permissionResultDisplay({ outcome: "closed_unknown" }, "ja").label).toBe("終了（未実行）");
  });

  it("reuses clientMessageId on unedited retry, mints a new ID on edit (U1), and preserves tier-based handoff detection", () => {
    let seq = 0;
    const mint = () => `msg-${++seq}`;
    const blocks = [{ type: "text" as const, text: "run tests" }];

    const first = resolveSubmissionId(undefined, blocks, mint, 100);
    expect(first.reused).toBe(false);
    expect(first.submission.clientMessageId).toBe("msg-1");

    const pending: PendingSubmission = first.submission;
    const retry = resolveSubmissionId(pending, blocks, mint, 200);
    expect(retry.reused).toBe(true);
    expect(retry.submission.clientMessageId).toBe("msg-1");

    const edited = resolveSubmissionId(pending, [{ type: "text", text: "run unit tests" }], mint, 300);
    expect(edited.reused).toBe(false);
    expect(edited.submission.clientMessageId).toBe("msg-2");
    expect(edited.supersededClientMessageId).toBe("msg-1");

    // Verify composer preserves tier-based handoff detection (`tier === "handoff" && driver === "desktop"`).
    const composerSrc = readFileSync(resolve(CLIENT_ROOT, "src/components/composer.tsx"), "utf8");
    expect(composerSrc).toContain('tier === "handoff" && driver === "desktop"');
  });

  it("preserves #Lstart-Lend line ranges in mobile fileTarget and openFile navigation params", async () => {
    const { router } = await import("expo-router");
    const actualLinks = await vi.importActual<typeof import("../src/lib/links")>("../src/lib/links");
    const parsed = actualLinks.fileTarget("file:///repo/infer.py#L42-L58");
    expect(parsed).toEqual({ path: "/repo/infer.py", line: 42, endLine: 58 });

    actualLinks.openFile(parsed!);
    expect(router.push).toHaveBeenCalledWith({
      pathname: "/file",
      params: { path: "/repo/infer.py", line: "42", endLine: "58" },
    });
  });
});
