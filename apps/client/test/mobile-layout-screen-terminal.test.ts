import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import vm from "node:vm";
import { describe, expect, it, vi } from "vitest";
import type { LayoutMetrics } from "../modules/link-layout";

vi.mock("react-native", () => ({
  Alert: { alert: vi.fn() },
  Linking: { openSettings: vi.fn() },
  PermissionsAndroid: { PERMISSIONS: { RECORD_AUDIO: "android.permission.RECORD_AUDIO" }, RESULTS: { GRANTED: "granted" }, check: vi.fn(async () => true), request: vi.fn(async () => "granted") },
  Platform: { OS: "ios", Version: "18.2", isPad: true, select: (obj: Record<string, unknown>) => obj.ios ?? obj.default },
  PixelRatio: { getFontScale: () => 1 },
  Dimensions: { get: () => ({ width: 669, height: 951 }) },
  AppState: { currentState: "active", addEventListener: vi.fn(() => ({ remove: vi.fn() })) },
  Appearance: { getColorScheme: () => "light" },
  DynamicColorIOS: (v: unknown) => v,
  View: "View",
}));

vi.mock("@/lib/storage", () => ({
  default: {
    getItemSync: () => null,
    setItemSync: () => {},
  },
}));
vi.mock("expo-router", () => ({
  Color: { ios: new Proxy({}, { get: (_, prop) => String(prop) }) },
}));
vi.mock("react-native-reanimated", () => ({
  default: { View: "Animated.View" },
  Easing: { out: () => () => 0, cubic: () => 0 },
  ReduceMotion: { System: "system" },
  useAnimatedStyle: () => ({}),
  useSharedValue: () => ({ value: 0 }),
  withTiming: (v: unknown) => v,
}));
vi.mock("expo-blur", () => ({ BlurTargetView: "BlurTargetView", BlurView: "BlurView" }));
vi.mock("expo-router/ui", () => ({ TabList: "TabList", TabSlot: "TabSlot", Tabs: "Tabs", TabTrigger: "TabTrigger" }));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }) }));
vi.mock("@/components/fixed-text", () => ({ Text: "Text" }));
vi.mock("@/components/icon", () => ({ Icon: "Icon" }));
vi.mock("@/lib/haptics", () => ({ haptics: { selection: vi.fn() } }));
vi.mock("@/lib/window-dimensions", () => ({ useAppWindowDimensions: () => ({ width: 412, height: 915, fontScale: 1 }) }));
vi.mock("react-native-webview", () => ({ WebView: "WebView" }));
vi.mock("../src/components/native-screen-pane", () => ({ NativeScreenPane: "NativeScreenPane" }));
vi.mock("../src/components/screen-connection-loading", () => ({
  ScreenConnectionLoading: "ScreenConnectionLoading",
  ScreenConnectionLoadingOverlay: "ScreenConnectionLoadingOverlay",
}));
vi.mock("../modules/link-screen", () => ({ nativeScreenAvailable: false }));
vi.mock("../src/lib/account", () => ({ useAccount: vi.fn() }));
vi.mock("../src/lib/client", () => ({ useClient: vi.fn(), useConnection: vi.fn(), useStreamPath: vi.fn() }));
vi.mock("../src/lib/preview", () => ({ forwardPort: vi.fn() }));
vi.mock("../src/lib/settings", () => ({
  isScreenPacing: vi.fn(),
  isScreenWidth: vi.fn(),
  loadScreenAudio: vi.fn(() => false),
  loadScreenMatch: vi.fn(() => false),
  loadScreenMicAutoSwitch: vi.fn(() => true),
  loadScreenMode: vi.fn(() => "trackpad"),
  loadScreenPacing: vi.fn(() => "low"),
  loadScreenWidth: vi.fn(() => "native"),
  saveScreenAudio: vi.fn(),
  saveScreenMatch: vi.fn(),
  saveScreenMicAutoSwitch: vi.fn(),
  saveScreenMode: vi.fn(),
  saveScreenPacing: vi.fn(),
  saveScreenWidth: vi.fn(),
}));

const { isTransientMetricsCompatible, resolveLayoutMetrics } = await import("../src/lib/use-layout-geometry");
const { workspaceLayout } = await import("../src/lib/workspace-layout");
const { sheetBottom } = await import("../src/lib/sheet-bottom");
const { fixedHeaderFontSize } = await import("../src/components/headers");
const { advanceScreenConnectStage, screenAppStateAction } = await import("../src/lib/screen-session");
const {
  chunkRawTerminalData,
  encodeTerminalKeySequence,
  terminalKeyNameFromInput,
} = await import("../src/lib/terminal-paste");
const { floatingTabsHorizontalInsets, FLOATING_TABS_MAX_WIDTH } = await import("../src/components/floating-tabs");
const { WEBRTC_SCRIPT } = await import("../../../packages/host/src/screen-viewer/webrtc-script");

const CLIENT_ROOT = resolve(__dirname, "..");

describe("Duo transient layout metrics preservation", () => {
  const halfFoldedPortrait: LayoutMetrics = {
    revision: "1:669x869",
    width: 669,
    height: 869,
    insets: { top: 0, right: 0, bottom: 34, left: 0 },
    occlusions: [],
    divisions: [{ x: 0, y: 372.5, width: 669, height: 40, active: true }],
  };

  it("preserves last matched horizontal hinge briefly during same-orientation height shift", () => {
    const shiftedFrame = { width: 669, height: 951 };
    expect(isTransientMetricsCompatible(halfFoldedPortrait, shiftedFrame)).toBe(true);
    const held = resolveLayoutMetrics(halfFoldedPortrait, shiftedFrame, "2:669x951", true);
    expect(held.pending).toBe(true);
    expect(held.metrics?.divisions).toEqual(halfFoldedPortrait.divisions);
    const layout = workspaceLayout(shiftedFrame.width, 1, held.metrics?.divisions, shiftedFrame.height);
    expect(layout.folded).toBe(true);
    expect(layout.axis).toBe("column");
    // Chat/detail pane constrained below horizontal hinge (`before + gap`).
    expect(layout.before + layout.gap).toBe(412.5);
  });

  it("drops stale metrics immediately on grace expiry, orientation flip, or fold to cover screen", () => {
    expect(resolveLayoutMetrics(halfFoldedPortrait, { width: 669, height: 951 }, "2:669x951", false)).toEqual({
      metrics: null,
      pending: false,
    });
    // Orientation flip: portrait -> landscape must never retain portrait hinge.
    expect(resolveLayoutMetrics(halfFoldedPortrait, { width: 951, height: 669 }, "2:951x669", true)).toEqual({
      metrics: null,
      pending: false,
    });
    // Physical fold from inner display (669px) to cover screen (390px) exceeds delta threshold.
    expect(resolveLayoutMetrics(halfFoldedPortrait, { width: 390, height: 844 }, "2:390x844", true)).toEqual({
      metrics: null,
      pending: false,
    });
  });

  it("returns exact matched metrics with pending=false once native revision catches up", () => {
    const exact = resolveLayoutMetrics(halfFoldedPortrait, { width: 669, height: 869 }, "1:669x869", true);
    expect(exact).toEqual({ metrics: halfFoldedPortrait, pending: false });
  });
});

describe("sheetBottom safe-area handling", () => {
  it("reserves safe-area bottom inset on iOS 16–18 even for floating sheets", () => {
    expect(sheetBottom(34, { platformOS: "ios", iosMajorVersion: 16, floating: true })).toBe(50);
    expect(sheetBottom(34, { platformOS: "ios", iosMajorVersion: 17, floating: true })).toBe(50);
    expect(sheetBottom(34, { platformOS: "ios", iosMajorVersion: 18, floating: true })).toBe(50);
  });

  it("reserves safe-area bottom inset on iOS 26+ when sheet can reach full-height detent 1", () => {
    expect(sheetBottom(34, { platformOS: "ios", iosMajorVersion: 26, fullHeight: true })).toBe(50);
    expect(sheetBottom(34, { platformOS: "ios", iosMajorVersion: 26, floating: true, fullHeight: true })).toBe(50);
    expect(sheetBottom(34, { platformOS: "ios", iosMajorVersion: 26 })).toBe(50);
  });

  it("uses compact 8pt bottom padding only for floating compact sheets on iOS 26+", () => {
    expect(sheetBottom(34, { platformOS: "ios", iosMajorVersion: 26, floating: true })).toBe(8);
    expect(sheetBottom(0, { platformOS: "ios", iosMajorVersion: 27, floating: true })).toBe(8);
  });

  it("always reserves bottom inset on Android", () => {
    expect(sheetBottom(24, { platformOS: "android", floating: true })).toBe(40);
    expect(sheetBottom(0, { platformOS: "android" })).toBe(16);
  });
});

describe("Android header font scaling consistency", () => {
  it("normalizes Android sp header sizes to match fixed-text unscaled dp typography", () => {
    expect(fixedHeaderFontSize(22, 1)).toBe(22);
    expect(fixedHeaderFontSize(22, 1.3)).toBe(17);
    expect(fixedHeaderFontSize(22, 1.5)).toBe(15);
    expect(fixedHeaderFontSize(20, 2.0)).toBe(12);
    expect(fixedHeaderFontSize(20, Number.NaN)).toBe(20);
  });
});

describe("ScreenSessionProvider AppState lifecycle & connecting UX invariants", () => {
  it("keeps live screen uninterrupted on transient inactive states and pauses instead of resetting on background", () => {
    expect(screenAppStateAction("active")).toBe("resume");
    expect(screenAppStateAction("inactive")).toBe("keep");
    expect(screenAppStateAction("extension")).toBe("keep");
    expect(screenAppStateAction("unknown")).toBe("keep");
    expect(screenAppStateAction("background")).toBe("pause");
  });

  it("keeps iOS and Android LinkScreenView connected across transient overlays and brief background switches", () => {
    const iosModule = readFileSync(resolve(CLIENT_ROOT, "modules/link-screen/ios/LinkScreenModule.swift"), "utf8");
    expect(iosModule).toContain("willEnterForegroundNotification");
    expect(iosModule).toContain("beginBackgroundTask(withName: \"LinkShellScreenKeepAlive\")");
    expect(iosModule).not.toContain("pauseForInactive");
    expect(iosModule).not.toMatch(/didEnterBackgroundNotification[\s\S]{0,160}self\?\.disconnect\(\)/);

    const androidView = readFileSync(
      resolve(CLIENT_ROOT, "modules/link-screen/android/src/main/java/expo/modules/linkscreen/LinkScreenView.kt"),
      "utf8",
    );
    expect(androidView).toContain("pauseSession(disconnectIfUnsupported = false");
    expect(androidView).not.toMatch(/fun setApplicationActive[\s\S]{0,180}disconnect\(\)/);
  });

  it("advances connecting stage strictly monotonically so users never see backwards jumps", () => {
    expect(advanceScreenConnectStage("connecting", "connecting")).toBe("connecting");
    expect(advanceScreenConnectStage("connecting", "receiving")).toBe("receiving");
    expect(advanceScreenConnectStage("receiving", "connecting")).toBe("receiving");
    expect(advanceScreenConnectStage("receiving", "live")).toBe("live");
    expect(advanceScreenConnectStage("live", "connecting")).toBe("live");
    expect(advanceScreenConnectStage("live", "receiving")).toBe("live");
  });

  it("never stalls 3 seconds on bulk stream setup and keeps exit/back always reachable while connecting", () => {
    const sessionSource = readFileSync(resolve(CLIENT_ROOT, "src/lib/screen-session.tsx"), "utf8");
    const screenSource = readFileSync(resolve(CLIENT_ROOT, "src/screens/screen-screen.tsx"), "utf8");
    const loadingSource = readFileSync(resolve(CLIENT_ROOT, "src/components/screen-connection-loading.tsx"), "utf8");
    expect(sessionSource).not.toMatch(/setTimeout\(start,\s*3000\)/);
    expect(screenSource).toContain("resolveScreenHeaderInset");
    expect(screenSource).toContain("screenGestureEnabled");
    expect(screenSource).toContain("nativeLoading: true");
    expect(screenSource).not.toContain("ScreenConnectionLoading");
    expect(sessionSource).toContain("ScreenConnectionLoadingOverlay");
    expect(sessionSource).not.toContain("<ScreenConnectionLoading key={snapshot.generation}");
    expect(loadingSource).toContain("onCancel");
    expect(loadingSource).not.toContain("transitionProperty");
  });
});

describe("WebRTC screen viewer ICE restart patience timer", () => {
  it("clears prior patience timer on ICE restart and never kills a connected stream at t=25s", async () => {
    vi.useFakeTimers();
    try {
      const sent: unknown[] = [];
      const appMessages: unknown[] = [];
      let currentPc: FakePeerConnection | null = null;

      class FakePeerConnection {
        connectionState = "new";
        iceConnectionState = "new";
        iceGatheringState = "new";
        localDescription: { sdp: string } | null = null;
        onicecandidate: ((e: unknown) => void) | null = null;
        ontrack: ((e: unknown) => void) | null = null;
        ondatachannel: ((e: unknown) => void) | null = null;
        oniceconnectionstatechange: (() => void) | null = null;
        onconnectionstatechange: (() => void) | null = null;

        constructor() {
          // eslint-disable-next-line @typescript-eslint/no-this-alias
          currentPc = this;
        }
        async setRemoteDescription() {}
        async createAnswer() {
          return { type: "answer", sdp: "v=0-answer" };
        }
        async setLocalDescription(desc: { sdp: string }) {
          this.localDescription = desc;
        }
        async addIceCandidate() {}
        async getStats() {
          return new Map();
        }
        close() {
          this.connectionState = "closed";
        }
      }

      const sandbox: Record<string, unknown> = {
        query: new URLSearchParams("patience=25"),
        pacing: "low",
        nativePicture: false,
        wantVideo: true,
        relayFallback: true,
        windowsHost: false,
        sessionError: "",
        sessionPhase: "",
        loading: { phase: "ready", set: vi.fn() },
        content: { w: 1920, h: 1080 },
        video: {
          srcObject: null,
          readyState: 4,
          videoWidth: 1920,
          videoHeight: 1080,
          classList: { add: vi.fn(), remove: vi.fn(), toggle: vi.fn() },
          addEventListener: vi.fn(),
          play: () => Promise.resolve(),
        },
        gpu: { width: 0, height: 0, classList: { add: vi.fn(), remove: vi.fn(), toggle: vi.fn() } },
        canvas: { classList: { toggle: vi.fn() } },
        pointer: { classList: { remove: vi.fn() } },
        session: { active: () => true },
        window: {},
        navigator: {},
        performance: { now: () => Date.now() },
        RTCPeerConnection: FakePeerConnection,
        MediaStream: class {},
        setTimeout,
        clearTimeout,
        addEventListener: vi.fn(),
        send: (msg: unknown) => sent.push(msg),
        tellApp: (msg: unknown) => appMessages.push(msg),
        showProgress: vi.fn(),
        say: vi.fn(),
        hint: vi.fn(),
        layout: vi.fn(),
        refresh: vi.fn(),
        unseeable: vi.fn(),
        told: vi.fn(),
        withoutPlayoutDelay: (sdp: string) => sdp,
      };

      const ctx = vm.createContext(sandbox);
      vm.runInContext(WEBRTC_SCRIPT, ctx);

      const signal = sandbox.signal as (msg: Record<string, unknown>) => void;
      signal({ t: "config", iceServers: [] });
      signal({ t: "offer", sdp: "v=0-initial" });
      await vi.advanceTimersByTimeAsync(100);

      // Initial connection succeeds.
      currentPc!.connectionState = "connected";
      currentPc!.iceConnectionState = "connected";
      currentPc!.onconnectionstatechange?.();

      // Trigger an ICE restart offer while already `mine.up === true`.
      signal({ t: "offer", sdp: "v=0-ice-restart" });
      await vi.advanceTimersByTimeAsync(100);

      // Connection completes ICE restart.
      currentPc!.connectionState = "connected";
      currentPc!.iceConnectionState = "connected";
      currentPc!.onconnectionstatechange?.();

      // Advance well past 25s: stream must remain alive with zero fallback/giveUp!
      await vi.advanceTimersByTimeAsync(35_000);
      expect(appMessages).toEqual([]);
      expect(sent.some((m) => (m as { t?: string }).t === "rtc.failed")).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("Terminal key modifiers & bracketed paste chunking", () => {
  it("preserves bracketed paste escape framing in chunkRawTerminalData without splitting surrogate pairs", () => {
    const framed = `\x1b[200~${"🚀".repeat(12)}\x1b[201~`;
    const chunks = chunkRawTerminalData(framed, 16);
    expect(chunks.join("")).toBe(framed);
    expect(chunks[0]?.startsWith("\x1b[200~")).toBe(true);
    expect(chunks[chunks.length - 1]?.endsWith("\x1b[201~")).toBe(true);
    for (const chunk of chunks) {
      expect(/[\uD800-\uDBFF]$/.test(chunk)).toBe(false);
    }
  });

  it("maps raw VT backspace and arrow inputs cleanly for armed Cmd and Alt modifiers", () => {
    expect(terminalKeyNameFromInput("\x7f")).toBe("backspace");
    expect(terminalKeyNameFromInput("\x1b[D")).toBe("left");
    expect(terminalKeyNameFromInput("\x1b[C")).toBe("right");
    expect(terminalKeyNameFromInput("\x1bOD")).toBe("left");
    expect(terminalKeyNameFromInput("\x1bOC")).toBe("right");

    // Armed Cmd + raw keyboard backspace/arrows
    expect(encodeTerminalKeySequence("\x7f", { cmd: true })).toBe("\x15");
    expect(encodeTerminalKeySequence("\x1b[D", { cmd: true })).toBe("\x01");
    expect(encodeTerminalKeySequence("\x1b[C", { cmd: true })).toBe("\x05");

    // Armed Alt + arrows / page keys / backspace
    expect(encodeTerminalKeySequence("left", { alt: true })).toBe("\x1b[1;3D");
    expect(encodeTerminalKeySequence("right", { alt: true })).toBe("\x1b[1;3C");
    expect(encodeTerminalKeySequence("up", { alt: true })).toBe("\x1b[1;3A");
    expect(encodeTerminalKeySequence("down", { alt: true })).toBe("\x1b[1;3B");
    expect(encodeTerminalKeySequence("pageUp", { alt: true })).toBe("\x1b[5;3~");
    expect(encodeTerminalKeySequence("backspace", { alt: true })).toBe("\x1b\x7f");
    expect(encodeTerminalKeySequence("\x7f", { alt: true })).toBe("\x1b\x7f");
    expect(encodeTerminalKeySequence("\x1b[D", { alt: true })).toBe("\x1b[1;3D");
    expect(encodeTerminalKeySequence("left", { ctrl: true, alt: true })).toBe("\x1b[1;7D");
  });
});

describe("Mobile layout & navigation invariants", () => {
  it("never wraps root Stack in a scheme-keyed Fragment that wipes navigation state on Android theme toggle", () => {
    const source = readFileSync(resolve(CLIENT_ROOT, "src/app/_layout.tsx"), "utf8");
    expect(source).not.toMatch(/<Fragment\s+key=/);
  });

  it("does not wrap fitToContents form sheets in flex: 1 AdaptivePage containers", () => {
    const portsRoute = readFileSync(resolve(CLIENT_ROOT, "src/app/ports.tsx"), "utf8");
    const settingsRoute = readFileSync(resolve(CLIENT_ROOT, "src/app/session/[id]/settings.tsx"), "utf8");
    expect(portsRoute).not.toContain("adaptiveScreen(");
    expect(settingsRoute).not.toContain("adaptiveScreen(");
  });

  it("supports all orientations on every Modal component", () => {
    const modalFiles = [
      "src/components/app-menu.tsx",
      "src/components/session-outline-sheet.tsx",
      "src/components/terminal/snippet-bar.tsx",
      "src/components/text-prompt-modal.tsx",
      "src/screens/changes-screen.tsx",
      "src/components/timeline/attachments.tsx",
      "src/components/computer-use-preview.tsx",
    ];
    for (const rel of modalFiles) {
      const content = readFileSync(resolve(CLIENT_ROOT, rel), "utf8");
      expect(content, `${rel} must specify supportedOrientations`).toContain("supportedOrientations=");
    }
  });

  it("overrides root light headerStyle on the remote screen with a transparent dark iOS navigation bar", () => {
    const layout = readFileSync(resolve(CLIENT_ROOT, "src/app/_layout.tsx"), "utf8");
    const screen = readFileSync(resolve(CLIENT_ROOT, "src/screens/screen-screen.tsx"), "utf8");
    for (const [label, source] of [["_layout.tsx", layout], ["screen-screen.tsx", screen]] as const) {
      expect(source, `${label} must override headerStyle for screen`).toContain(
        'headerStyle: { backgroundColor: Platform.OS === "ios" ? "transparent" : "#000000" }',
      );
      expect(source, `${label} must set dark black contentStyle for screen`).toContain(
        'contentStyle: { backgroundColor: "#000000" }',
      );
      expect(source, `${label} must force dark navigationBar style on iOS`).toContain(
        'experimental_userInterfaceStyle: "dark"',
      );
    }
  });

  it("caps Android FloatingTabs capsule width on wide phone landscape and tablets", () => {
    // Narrow portrait phones keep 24dp side margins.
    expect(floatingTabsHorizontalInsets(360, 0, 0)).toEqual({ left: 24, right: 24 });
    expect(floatingTabsHorizontalInsets(412, 0, 0)).toEqual({ left: 24, right: 24 });

    // Android phone landscape (800dp with 36dp cutout on left) centers a 420dp capsule inside safe bounds.
    const phoneLandscape = floatingTabsHorizontalInsets(800, 36, 0);
    expect(800 - phoneLandscape.left - phoneLandscape.right).toBe(FLOATING_TABS_MAX_WIDTH);
    expect(phoneLandscape.left).toBeGreaterThanOrEqual(48);
    expect(phoneLandscape.right).toBeGreaterThanOrEqual(24);

    // Android tablet (1280dp) centers a 420dp capsule.
    const tablet = floatingTabsHorizontalInsets(1280, 0, 0);
    expect(tablet).toEqual({ left: 430, right: 430 });
    expect(1280 - tablet.left - tablet.right).toBe(FLOATING_TABS_MAX_WIDTH);
  });

  it("preserves HomeWorkspace iPad threePane, narrow <680pt stability, compact landscape, and promptProgress reactivity", () => {
    const homeSource = readFileSync(resolve(CLIENT_ROOT, "src/screens/home-screen.tsx"), "utf8");
    // Prompt progress updates must return a new tuple reference when signature changes.
    expect(homeSource).toContain("frozenLiveRef.current = { views: state.views, promptProgress: state.promptProgress };");
    // SessionContent must not be wrapped in PadPaneGlide.
    expect(homeSource).not.toMatch(/<PadPaneGlide[^>]*>\s*<SessionContent/);
    // HomeWorkspace uses padTabs (plus compactLandscapeSplit for single-row More/Outline/Subagents/MCP header) so <680pt never flashes double headers.
    expect(homeSource).toContain("const showUnifiedPaneHeader = (padTabs || compactLandscapeSplit) &&");
    expect(homeSource).toContain("headerShown: !padTabs && !effectiveInlineControls");
    // iPad threePane passed into usePadTerminalTabs and guarded before collapsing sidebar.
    expect(homeSource).toContain("threePane,");
    expect(homeSource).toContain("if (allowEmbeddedTerminal && !threePane && !showTools) setSidebarCollapsed(true);");
    // iPad mini 6 rotation closes embedded terminal/files panels cleanly and gates sidebarTerminals on allowEmbeddedTerminal.
    expect(homeSource).toContain('if (!allowEmbeddedTerminal && (tool === "terminal" || tool === "files"))');
    expect(homeSource).toContain("allowEmbeddedTerminal ? terminals.filter((entry) => !entry.sessionId) : terminals");
    // Android short landscape split hides FloatingTabs when a session is open.
    expect(homeSource).toContain("hideAndroidTabsForCompactSplit");
    // Unfolded iPhone Duo landscape shares iPad's resizable right-side tool pane and embedded terminal/files tabs.
    expect(homeSource).toContain('const duoLandscapeSplit = sideToolbar && split && axis === "row" && !folded;');
    expect(homeSource).toContain('const allowEmbeddedTerminal = (padRail || duoLandscapeSplit) && split && axis === "row";');
    expect(homeSource).toContain('const allowToolResize = (padRail || duoLandscapeSplit) && split && axis === "row" && !folded;');
    expect(homeSource).toContain("onOpenTerminal={allowEmbeddedTerminal ? padTerminals.openTerminal : undefined}");
    expect(homeSource).toContain("onOpenFiles={allowEmbeddedTerminal ? openFiles : undefined}");

    const workspaceSource = readFileSync(resolve(CLIENT_ROOT, "src/components/session-workspace.tsx"), "utf8");
    expect(workspaceSource).toContain('const allowEmbeddedTools = (padRail || sideToolbar) && split && axis === "row" && !folded;');
    expect(workspaceSource).toContain("<PadPaneResizer");
    expect(workspaceSource).toContain("allowTerminal={allowEmbeddedTools}");
    expect(workspaceSource).toContain("allowFiles={allowEmbeddedTools}");

    const terminalSource = readFileSync(resolve(CLIENT_ROOT, "src/screens/terminal-screen.tsx"), "utf8");
    expect(terminalSource).toContain("useIPadKeyboard(embedded && active && embeddedFocused, embedded)");
  });

  it("keeps preferences independent of computer discovery and deduplicates native mic sync", () => {
    const accountSource = readFileSync(resolve(CLIENT_ROOT, "src/screens/account-screen.tsx"), "utf8");
    expect(accountSource).not.toContain("useComputers");
    expect(accountSource).toContain("<PreferencesSection />");
    expect(accountSource).toContain("onChange={setTheme}");
    expect(accountSource).toContain("backgroundColor: colors.background");
    expect(accountSource).not.toContain("colors.plain");

    const projectsSource = readFileSync(resolve(CLIENT_ROOT, "src/screens/projects-screen.tsx"), "utf8");
    expect(projectsSource).toContain('t("nav.projects")');
    expect(projectsSource).toContain("Math.max(1, fontScale)");
    expect(projectsSource).toContain("paddingBottom: 32 + (autoInset ? 0 : chrome.bottomInset)");

    const iosScreen = readFileSync(resolve(CLIENT_ROOT, "modules/link-screen/ios/LinkScreenModule.swift"), "utf8");
    expect(iosScreen).toMatch(/case "mic":[\s\S]{0,420}if changed \{ syncMicToConnection\(\) \}/);

    const androidScreen = readFileSync(
      resolve(CLIENT_ROOT, "modules/link-screen/android/src/main/java/expo/modules/linkscreen/LinkScreenView.kt"),
      "utf8",
    );
    expect(androidScreen).toMatch(/"mic" ->[\s\S]{0,700}if \(changed\) syncMicToConnection\(\)/);
  });
});
