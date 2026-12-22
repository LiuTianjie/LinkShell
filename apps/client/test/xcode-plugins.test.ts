import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

interface PbxRef {
  value: string;
  comment?: string;
}
interface PbxCopyFilesPhase {
  isa: "PBXCopyFilesBuildPhase";
  name: string;
  dstSubfolderSpec: number;
  dstPath: string;
  files: PbxRef[];
}
interface PbxNativeTarget {
  isa: "PBXNativeTarget";
  name: string;
  productType?: string;
  productReference?: string;
  buildConfigurationList: string;
  buildPhases: PbxRef[];
  dependencies: PbxRef[];
}
interface PbxBuildFile {
  isa: "PBXBuildFile";
  fileRef: string;
  settings?: Record<string, unknown>;
}
interface PbxBuildConfig {
  isa: "XCBuildConfiguration";
  name: string;
  buildSettings: Record<string, string>;
}
interface PbxConfigList {
  isa: "XCConfigurationList";
  buildConfigurations: PbxRef[];
}
interface PbxTargetDependency {
  isa?: "PBXTargetDependency";
  target?: string;
}
interface PbxProjectObjects {
  PBXProject: Record<string, { isa: string; mainGroup: string; attributes?: { TargetAttributes?: Record<string, unknown> }; targets: PbxRef[] }>;
  PBXNativeTarget: Record<string, PbxNativeTarget>;
  XCConfigurationList: Record<string, PbxConfigList>;
  XCBuildConfiguration: Record<string, PbxBuildConfig>;
  PBXGroup: Record<string, { isa: string; children: PbxRef[] }>;
  PBXBuildFile: Record<string, PbxBuildFile>;
  PBXFileReference: Record<string, unknown>;
  PBXCopyFilesBuildPhase?: Record<string, PbxCopyFilesPhase>;
  PBXTargetDependency?: Record<string, PbxTargetDependency>;
}
interface XcodeProjectLike {
  hash: { project: { rootObject: string; objects: PbxProjectObjects } };
  writeSync(): string;
}
interface PluginConfigLike {
  version: string;
  scheme?: string;
  ios: { bundleIdentifier: string; buildNumber: string; appleTeamId?: string };
  modRequest: { platformProjectRoot: string };
}

const require = createRequire(import.meta.url);
const pluginRequire = createRequire(require.resolve("expo/config-plugins"));
const xcode = pluginRequire("xcode") as { project: (filePath: string) => XcodeProjectLike };

const {
  configureLiveActivityProject,
  applyLiveActivityAppDelegate,
} = require("../plugins/with-live-activity.js") as {
  configureLiveActivityProject: (proj: XcodeProjectLike, config: PluginConfigLike) => XcodeProjectLike;
  applyLiveActivityAppDelegate: (src: string) => string;
};

const { configureWatchProject } = require("../plugins/with-apple-watch.js") as {
  configureWatchProject: (proj: XcodeProjectLike, config: PluginConfigLike) => XcodeProjectLike;
};

const {
  findMainAppTarget,
  findCopyFilesPhase,
  stripQuotes,
} = require("../plugins/xcode-helpers.js") as {
  findMainAppTarget: (proj: XcodeProjectLike, bundleId?: string) => { uuid: string; target: PbxNativeTarget };
  findCopyFilesPhase: (proj: XcodeProjectLike, targetId: string, phaseName: string) => { uuid: string; phase: PbxCopyFilesPhase } | null;
  stripQuotes: (value: unknown) => string;
};

/**
 * Builds a synthetic Xcode project where an unrelated helper target appears FIRST
 * in `PBXProject.targets` BEFORE the real main iOS application target, proving that
 * neither plugin relies on fragile `proj.getFirstTarget()` ordering.
 */
function createShuffledProject(tmpDir: string, bundleId: string): XcodeProjectLike {
  const proj = xcode.project(path.join(tmpDir, "project.pbxproj"));
  proj.hash = {
    project: {
      rootObject: "PROJECT",
      objects: {
        PBXProject: {
          PROJECT: {
            isa: "PBXProject",
            mainGroup: "MAIN",
            attributes: { TargetAttributes: {} },
            targets: [
              { value: "HELPER_FIRST", comment: "SomeOtherTarget" },
              { value: "MAIN_APP", comment: "LinkShell" },
            ],
          },
        },
        PBXNativeTarget: {
          HELPER_FIRST: {
            isa: "PBXNativeTarget",
            name: '"SomeOtherTarget"',
            productType: '"com.apple.product-type.bundle.unit-test"',
            buildConfigurationList: "CFG_LIST_HELPER",
            buildPhases: [],
            dependencies: [],
          },
          MAIN_APP: {
            isa: "PBXNativeTarget",
            name: '"LinkShell"',
            productType: '"com.apple.product-type.application"',
            buildConfigurationList: "CFG_LIST_MAIN",
            buildPhases: [],
            dependencies: [],
          },
        },
        XCConfigurationList: {
          CFG_LIST_HELPER: {
            isa: "XCConfigurationList",
            buildConfigurations: [{ value: "BC_HELPER_DBG" }],
          },
          CFG_LIST_MAIN: {
            isa: "XCConfigurationList",
            buildConfigurations: [{ value: "BC_MAIN_DBG" }, { value: "BC_MAIN_REL" }],
          },
        },
        XCBuildConfiguration: {
          BC_HELPER_DBG: {
            isa: "XCBuildConfiguration",
            name: "Debug",
            buildSettings: { PRODUCT_BUNDLE_IDENTIFIER: `"${bundleId}.Tests"` },
          },
          BC_MAIN_DBG: {
            isa: "XCBuildConfiguration",
            name: "Debug",
            buildSettings: { PRODUCT_BUNDLE_IDENTIFIER: `"${bundleId}"`, SDKROOT: "iphoneos" },
          },
          BC_MAIN_REL: {
            isa: "XCBuildConfiguration",
            name: "Release",
            buildSettings: { PRODUCT_BUNDLE_IDENTIFIER: `"${bundleId}"`, SDKROOT: "iphoneos" },
          },
        },
        PBXGroup: { MAIN: { isa: "PBXGroup", children: [] } },
        PBXBuildFile: {},
        PBXFileReference: {},
      },
    },
  };
  return proj;
}

function copyPhasesForTarget(proj: XcodeProjectLike, targetId: string): PbxCopyFilesPhase[] {
  const objects = proj.hash.project.objects;
  const target = objects.PBXNativeTarget[targetId]!;
  return (target.buildPhases || [])
    .map((entry) => objects.PBXCopyFilesBuildPhase?.[entry.value])
    .filter((phase): phase is PbxCopyFilesPhase => Boolean(phase));
}

function embeddedFileRefs(proj: XcodeProjectLike, phase: PbxCopyFilesPhase): (string | undefined)[] {
  const buildFiles = proj.hash.project.objects.PBXBuildFile;
  return (phase.files || []).map((entry) => buildFiles[entry.value]?.fileRef);
}

describe("Xcode prebuild plugins hardening (Live Activity + Apple Watch)", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each([
    ["LiveActivity -> AppleWatch", ["live-activity", "apple-watch"] as const],
    ["AppleWatch -> LiveActivity", ["apple-watch", "live-activity"] as const],
  ])("produces identical valid target graph in order %s and is strictly idempotent on double-run", (_label, order) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "linkshell-xcode-plugins-"));
    try {
      const bundleId = "com.bd.linkshell";
      const proj = createShuffledProject(tmp, bundleId);
      const config: PluginConfigLike = {
        version: "2.4.0",
        scheme: "linkshell",
        ios: { bundleIdentifier: bundleId, buildNumber: "20400", appleTeamId: "TEAM123456" },
        modRequest: { platformProjectRoot: tmp },
      };

      const runOrder = () => {
        for (const step of order) {
          if (step === "live-activity") configureLiveActivityProject(proj, config);
          else configureWatchProject(proj, config);
        }
      };

      // Pass 1
      runOrder();
      const afterFirstPass = proj.writeSync();

      // Pass 2 (double-run idempotency)
      runOrder();
      const afterSecondPass = proj.writeSync();
      expect(afterSecondPass).toBe(afterFirstPass);

      const objects = proj.hash.project.objects;
      // Main target resolution MUST pick MAIN_APP even though HELPER_FIRST came first and LinkShellWatch was added.
      expect(findMainAppTarget(proj, bundleId).uuid).toBe("MAIN_APP");
      // HELPER_FIRST must NEVER be polluted with stray CopyFiles phases or dependencies.
      expect(copyPhasesForTarget(proj, "HELPER_FIRST")).toEqual([]);
      expect(objects.PBXNativeTarget.HELPER_FIRST!.dependencies).toEqual([]);

      const targets = Object.entries(objects.PBXNativeTarget)
        .filter(([, value]) => typeof value === "object" && value?.isa === "PBXNativeTarget")
        .map(([uuid, value]) => ({ uuid, target: value }));

      const liveActivity = targets.find((t) => stripQuotes(t.target.name) === "LinkShellLiveActivity");
      const watchApp = targets.find((t) => stripQuotes(t.target.name) === "LinkShellWatch");
      const watchWidgets = targets.find((t) => stripQuotes(t.target.name) === "LinkShellWatchWidgets");
      expect(liveActivity).toBeDefined();
      expect(watchApp).toBeDefined();
      expect(watchWidgets).toBeDefined();
      expect(targets).toHaveLength(5); // HELPER_FIRST + MAIN_APP + LiveActivity + Watch + WatchWidgets

      // Verify MAIN_APP has exactly 2 CopyFiles phases: Embed Foundation Extensions + Embed Watch Content.
      const mainCopyPhases = copyPhasesForTarget(proj, "MAIN_APP");
      expect(mainCopyPhases.map((p) => stripQuotes(p.name)).sort()).toEqual([
        "Embed Foundation Extensions",
        "Embed Watch Content",
      ]);

      const embedExt = findCopyFilesPhase(proj, "MAIN_APP", "Embed Foundation Extensions");
      expect(embedExt).not.toBeNull();
      expect(embedExt!.phase.dstSubfolderSpec).toBe(13);
      expect(embeddedFileRefs(proj, embedExt!.phase)).toEqual([liveActivity!.target.productReference]);

      const embedWatch = findCopyFilesPhase(proj, "MAIN_APP", "Embed Watch Content");
      expect(embedWatch).not.toBeNull();
      expect(embedWatch!.phase.dstSubfolderSpec).toBe(16);
      expect(embeddedFileRefs(proj, embedWatch!.phase)).toEqual([watchApp!.target.productReference]);

      // Verify WatchWidgets is embedded inside WatchApp (NOT MAIN_APP).
      const embedWatchWidgets = findCopyFilesPhase(proj, watchApp!.uuid, "Embed Watch Widgets");
      expect(embedWatchWidgets).not.toBeNull();
      expect(embeddedFileRefs(proj, embedWatchWidgets!.phase)).toEqual([watchWidgets!.target.productReference]);

      // Verify zero duplicate dependencies on MAIN_APP and WatchApp.
      const mainDepTargets = objects.PBXNativeTarget.MAIN_APP!.dependencies.map(
        (d) => objects.PBXTargetDependency?.[d.value]?.target,
      );
      expect(mainDepTargets.sort()).toEqual([liveActivity!.uuid, watchApp!.uuid].sort());

      const watchDepTargets = objects.PBXNativeTarget[watchApp!.uuid]!.dependencies.map(
        (d) => objects.PBXTargetDependency?.[d.value]?.target,
      );
      expect(watchDepTargets).toEqual([watchWidgets!.uuid]);

      // Every target that draws its own words compiles its language file.
      const sources = (uuid: string) => {
        const all = objects as unknown as Record<string, Record<string, { files?: { value: string }[]; fileRef?: string; path?: string; buildPhases?: { value: string }[] }>>;
        return (all.PBXNativeTarget![uuid]!.buildPhases ?? [])
          .flatMap(({ value }) => all.PBXSourcesBuildPhase?.[value]?.files ?? [])
          .map((file) => stripQuotes(all.PBXFileReference![all.PBXBuildFile![file.value]!.fileRef!]!.path ?? ""));
      };
      expect(sources(liveActivity!.uuid)).toEqual(expect.arrayContaining(["AppLanguage.swift", "LinkShellLiveActivity.swift"]));
      expect(sources(watchApp!.uuid)).toContain("WatchLanguage.swift");
      expect(sources(watchWidgets!.uuid)).toEqual(expect.arrayContaining(["WatchLanguage.swift", "WatchModels.swift", "WatchComplications.swift"]));

      // Verify configurable DEVELOPMENT_TEAM applied to all extension/watch targets.
      for (const entry of [liveActivity!, watchApp!, watchWidgets!]) {
        const list = objects.XCConfigurationList[entry.target.buildConfigurationList]!;
        for (const cfg of list.buildConfigurations) {
          expect(objects.XCBuildConfiguration[cfg.value]!.buildSettings.DEVELOPMENT_TEAM).toBe("TEAM123456");
        }
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("reuses pre-existing unquoted PBXCopyFilesBuildPhase names without creating duplicates and honors APPLE_TEAM_ID env fallback", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "linkshell-xcode-unquoted-"));
    try {
      vi.stubEnv("APPLE_TEAM_ID", "ENVTEAM999");
      const bundleId = "com.bd.linkshell";
      const proj = createShuffledProject(tmp, bundleId);
      // Pre-seed an UNQUOTED phase name (as emitted by some Xcode/CocoaPods edits).
      proj.hash.project.objects.PBXCopyFilesBuildPhase = {
        PRE_EXIST_PHASE: {
          isa: "PBXCopyFilesBuildPhase",
          name: "Embed Foundation Extensions",
          dstSubfolderSpec: 13,
          dstPath: '""',
          files: [],
        },
      };
      proj.hash.project.objects.PBXNativeTarget.MAIN_APP!.buildPhases.push({
        value: "PRE_EXIST_PHASE",
        comment: "Embed Foundation Extensions",
      });

      const config: PluginConfigLike = {
        version: "2.4.0",
        ios: { bundleIdentifier: bundleId, buildNumber: "1" },
        modRequest: { platformProjectRoot: tmp },
      };
      configureLiveActivityProject(proj, config);
      configureWatchProject(proj, config);

      const mainCopyPhases = copyPhasesForTarget(proj, "MAIN_APP");
      const extPhases = mainCopyPhases.filter((p) => stripQuotes(p.name) === "Embed Foundation Extensions");
      expect(extPhases).toHaveLength(1);

      const objects = proj.hash.project.objects;
      const liveTarget = Object.values(objects.PBXNativeTarget).find(
        (t) => typeof t === "object" && t?.isa === "PBXNativeTarget" && stripQuotes(t.name) === "LinkShellLiveActivity",
      )!;
      const list = objects.XCConfigurationList[liveTarget.buildConfigurationList]!;
      expect(objects.XCBuildConfiguration[list.buildConfigurations[0]!.value]!.buildSettings.DEVELOPMENT_TEAM).toBe(
        "ENVTEAM999",
      );
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("keeps AppDelegate.swift intact and idempotent across repeated plugin runs", () => {
    const original = `import Expo
import UIKit

@UIApplicationMain
public class AppDelegate: ExpoAppDelegate {
  public override func application(
    _ application: UIApplication,
    didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
  ) -> Bool {
    return super.application(application, didFinishLaunchingWithOptions: launchOptions)
  }
}
`;
    const once = applyLiveActivityAppDelegate(original);
    const twice = applyLiveActivityAppDelegate(once);
    expect(twice).toBe(once);
    expect(once.match(/LocalApprovalNotifications\.shared\.install\(\)/g)).toHaveLength(1);
    expect(once.match(/internal import LinkLayout/g)).toHaveLength(1);
    expect(once).toContain("return launched");
  });

  it.skipIf(process.platform !== "darwin")(
    "Swift LiveActivityModel workloadKey suppresses running subtitle ticks while un-suppressing new approval requestIds and tracks createdAt metadata",
    () => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "linkshell-la-model-"));
      const iosDir = path.resolve(import.meta.dirname, "../modules/link-layout/ios");
      try {
        const model = fs.readFileSync(path.join(iosDir, "LiveActivityModel.swift"), "utf8");
        const action = fs.readFileSync(path.join(iosDir, "LiveActivityAction.swift"), "utf8");
        // Build a macOS-runnable harness (stripping only `import ActivityKit` and `ActivityAttributes` conformance).
        const runnableModel = model
          .replace("import ActivityKit\n", "")
          .replace("@available(iOS 16.2, *)\npublic struct LinkShellAttentionAttributes: ActivityAttributes", "public struct LinkShellAttentionAttributes");
        fs.writeFileSync(path.join(tmp, "Model.swift"), runnableModel);
        fs.writeFileSync(path.join(tmp, "Action.swift"), action);
        fs.writeFileSync(
          path.join(tmp, "main.swift"),
          String.raw`import Foundation

let runningTask = LiveActivityTask(id: "s1", kind: "session", phase: "running", title: "Build", subtitle: "Step 1", project: "App", agent: "codex")
let runningA = LinkShellAttentionAttributes.ContentState(
  phase: "running", title: "Build", subtitle: "Step 1", project: "App", agent: "codex",
  agents: ["codex"], actions: nil, hasMoreActions: false, tasks: [runningTask],
  noticeId: "notice-old", selectionVersion: nil, remotePending: nil,
  waitingCount: 0, runningCount: 1, failedCount: 0, deepLink: "linkshell:///session/s1"
)
var runningB = runningA
runningB.subtitle = "Step 2"
runningB.noticeId = "notice-other"
precondition(runningA.workloadKey == runningB.workloadKey, "dismissed running card must stay suppressed across subtitle ticks")

let waitingTask = LiveActivityTask(id: "s1", kind: "session", phase: "waiting_for_approval", title: "Build", subtitle: "Allow?", project: "App", agent: "codex")
let action1 = LiveActivityAction(id: "r1:allow", label: "允许", role: "allow", kind: "permission", computerKey: "c1", sessionId: "s1", requestId: "req-1", optionId: "allow", questionId: nil)
let action2 = LiveActivityAction(id: "r2:allow", label: "允许", role: "allow", kind: "permission", computerKey: "c1", sessionId: "s1", requestId: "req-2", optionId: "allow", questionId: nil)

let wait1 = LinkShellAttentionAttributes.ContentState(
  phase: "waiting_for_approval", title: "Build", subtitle: "Allow 1?", project: "App", agent: "codex",
  agents: ["codex"], actions: [action1], hasMoreActions: false, tasks: [waitingTask],
  noticeId: nil, selectionVersion: nil, remotePending: nil,
  waitingCount: 1, runningCount: 0, failedCount: 0, deepLink: "linkshell:///session/s1"
)
var wait2 = wait1
wait2.actions = [action2]
precondition(wait1.workloadKey != runningA.workloadKey, "waiting approval must un-suppress dismissed running card")
precondition(wait1.workloadKey != wait2.workloadKey, "new approval requestId on same session must un-suppress dismissed waiting card")

let id = "test-meta-\(UUID().uuidString)"
let t0 = LiveActivityMetadata.recordIfMissing(activityID: id, now: 1700000000)
let t1 = LiveActivityMetadata.recordIfMissing(activityID: id, now: 1700099999)
precondition(t0 == 1700000000 && t1 == 1700000000 && LiveActivityMetadata.createdAt(activityID: id) == 1700000000)
LiveActivityMetadata.clear(activityID: id)
precondition(LiveActivityMetadata.createdAt(activityID: id) == nil)
print("live-activity-model passed")
`,
        );
        const binary = path.join(tmp, "model-check");
        execFileSync("xcrun", ["swiftc", path.join(tmp, "Model.swift"), path.join(tmp, "Action.swift"), path.join(tmp, "main.swift"), "-o", binary], {
          stdio: "pipe",
        });
        expect(execFileSync(binary, { encoding: "utf8" })).toContain("live-activity-model passed");
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    },
    30_000,
  );
});
