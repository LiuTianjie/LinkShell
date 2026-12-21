import { existsSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import {
  findClosestMacApps,
  listInstalledMacAppEntries,
  listInstalledMacApps,
  resetMacAppResolverCache,
  resolveMacAppName,
  resolveMacAppTarget,
  type MacAppDiscoveryDeps,
} from "../src/live/app-resolver.js";
import { executeSystemSkill, isReadOnlySystemSkill } from "../src/live/system-skills.js";

function makeFakeFsDeps(tree: Record<string, string[]>, options?: {
  plists?: Record<string, string>;
  binaryPlists?: Record<string, Record<string, unknown>>;
  spotlight?: string[];
  homeDir?: string;
}): MacAppDiscoveryDeps {
  const dirs = new Set(Object.keys(tree));
  const plists = options?.plists ?? {};
  const binaryPlists = options?.binaryPlists ?? {};
  return {
    platform: "darwin",
    homeDir: options?.homeDir ?? "/Users/tester",
    readDir: (dir) => tree[dir] ?? [],
    isDirectory: (p) => dirs.has(p),
    pathExists: (p) => p in plists || p in binaryPlists || dirs.has(p) || p === "/System/Library/CoreServices/Finder.app",
    readFileUtf8: (p) => plists[p],
    readPlistJson: (p) => binaryPlists[p],
    spotlightSearch: () => options?.spotlight ?? [],
    now: () => 1_700_000_000_000,
  };
}

describe("app-resolver — macOS discovery, aliases, fuzzy & Spotlight resolution", () => {
  it("resolves ASR typos like Ghosty -> Ghostty via alias and Levenshtein fuzzy matching", () => {
    const installed = ["Ghostty", "Google Chrome", "Antigravity", "Obsidian", "Gemini", "Terminal"];

    expect(resolveMacAppName("Ghosty", installed)).toBe("Ghostty");
    expect(resolveMacAppTarget("Ghosty", installed)).toMatchObject({ name: "Ghostty", matchedBy: "alias" });

    // Not in alias table — pure Levenshtein edit distance (dist <= 2, sim >= 0.72).
    expect(resolveMacAppTarget("Ghotty", installed)).toMatchObject({ name: "Ghostty", matchedBy: "fuzzy" });
    expect(resolveMacAppTarget("Obesidian", installed)).toMatchObject({ name: "Obsidian", matchedBy: "fuzzy" });
    expect(resolveMacAppTarget("Antigravty", installed)).toMatchObject({ name: "Antigravity", matchedBy: "fuzzy" });

    // Unrelated short/distant strings must not falsely fuzzy-match.
    expect(resolveMacAppTarget("ZzzNoSuchApp", installed)).toMatchObject({ name: "ZzzNoSuchApp", matchedBy: "raw" });
  });

  it("resolves bilingual Chinese <-> English macOS built-in and popular app names", () => {
    const installed = [
      "Finder",
      "Terminal",
      "System Settings",
      "Notes",
      "Safari",
      "Google Chrome",
      "WeChat",
      "Lark",
      "TencentMeeting",
      "Xcodes",
      "Xcode-27.1.0-Release.Candidate",
    ];

    expect(resolveMacAppName("终端", installed)).toBe("Terminal");
    expect(resolveMacAppName("访达", installed)).toBe("Finder");
    expect(resolveMacAppName("系统设置", installed)).toBe("System Settings");
    expect(resolveMacAppName("备忘录", installed)).toBe("Notes");
    expect(resolveMacAppName("Safari浏览器", installed)).toBe("Safari");
    expect(resolveMacAppName("谷歌浏览器", installed)).toBe("Google Chrome");
    expect(resolveMacAppName("微信", installed)).toBe("WeChat");
    expect(resolveMacAppName("飞书", installed)).toBe("Lark");
    expect(resolveMacAppName("腾讯会议", installed)).toBe("TencentMeeting");
    // Versioned Xcode bundle (word-boundary `-`) beats non-boundary `Xcodes`.
    expect(resolveMacAppName("Xcode", installed)).toBe("Xcode-27.1.0-Release.Candidate");
  });

  it("scans standard dirs, Chrome/Edge/Brave PWAs, one-level subdirs, skips LinkShell shims, and enriches bundleId", () => {
    resetMacAppResolverCache();
    const deps = makeFakeFsDeps(
      {
        "/Applications": ["Ghostty.app", "JetBrains", "Google Chrome.app"],
        "/Applications/JetBrains": ["WebStorm.app"],
        "/System/Applications/Utilities": ["Terminal.app"],
        "/Users/tester/Applications": ["CustomTool.app", "LinkShell", "Chrome Apps.localized"],
        "/Users/tester/Applications/Chrome Apps.localized": ["Gemini.app"],
        "/Users/tester/Applications/Edge Apps.localized": ["Linear PWA.app"],
        "/Users/tester/Applications/Brave Browser Apps.localized": ["Figma Web.app"],
        "/Users/tester/Applications/LinkShell": ["RemoteMac"],
      },
      {
        plists: {
          "/Applications/Ghostty.app/Contents/Info.plist": `
            <plist><dict>
              <key>CFBundleIdentifier</key><string>com.mitchellh.ghostty</string>
              <key>CFBundleName</key><string>Ghostty</string>
            </dict></plist>
          `,
          "/Users/tester/Applications/Chrome Apps.localized/Gemini.app/Contents/Info.plist": `
            <plist><dict>
              <key>CFBundleIdentifier</key><string>com.google.Chrome.app.gemini123</string>
              <key>CFBundleDisplayName</key><string>Gemini</string>
            </dict></plist>
          `,
        },
        binaryPlists: {
          "/System/Applications/Utilities/Terminal.app/Contents/Info.plist": {
            CFBundleIdentifier: "com.apple.Terminal",
            CFBundleName: "Terminal",
          },
        },
      },
    );

    const names = listInstalledMacApps(true, deps);
    expect(names).toEqual(
      expect.arrayContaining([
        "Ghostty",
        "Google Chrome",
        "Terminal",
        "CustomTool",
        "Gemini",
        "Linear PWA",
        "Figma Web",
        "WebStorm",
        "Finder",
      ]),
    );
    expect(names).not.toContain("RemoteMac");

    const ghostty = resolveMacAppTarget("Ghosty", undefined, deps);
    expect(ghostty).toEqual({
      name: "Ghostty",
      path: "/Applications/Ghostty.app",
      bundleId: "com.mitchellh.ghostty",
      matchedBy: "alias",
    });

    const gemini = resolveMacAppTarget("Gemini", undefined, deps);
    expect(gemini).toEqual({
      name: "Gemini",
      path: "/Users/tester/Applications/Chrome Apps.localized/Gemini.app",
      bundleId: "com.google.Chrome.app.gemini123",
      matchedBy: "alias",
    });

    // Binary plist lazily enriched via plutil json fallback.
    const terminal = resolveMacAppTarget("终端", undefined, deps);
    expect(terminal).toEqual({
      name: "Terminal",
      path: "/System/Applications/Utilities/Terminal.app",
      bundleId: "com.apple.Terminal",
      matchedBy: "alias",
    });

    const webstorm = resolveMacAppTarget("webstorm", undefined, deps);
    expect(webstorm).toEqual({
      name: "WebStorm",
      path: "/Applications/JetBrains/WebStorm.app",
      matchedBy: "exact",
    });
  });

  it("falls back to Spotlight mdfind while excluding nested Contents/build/LinkShell bundles", () => {
    const deps = makeFakeFsDeps(
      {
        "/Applications": ["Ghostty.app"],
      },
      {
        plists: {
          "/opt/homebrew/Caskroom/raycast/Raycast.app/Contents/Info.plist": `
            <plist><dict>
              <key>CFBundleIdentifier</key><string>com.raycast.macos</string>
            </dict></plist>
          `,
        },
        spotlight: [
          "/Applications/Ghostty.app/Contents/Helpers/Helper.app",
          "/Users/tester/Applications/LinkShell/Mini/Raycast · Mini.app",
          "/Users/tester/project/node_modules/foo/Raycast.app",
          "/opt/homebrew/Caskroom/raycast/Raycast.app",
        ],
      },
    );

    const resolved = resolveMacAppTarget("Raycast", undefined, deps);
    expect(resolved).toEqual({
      name: "Raycast",
      path: "/opt/homebrew/Caskroom/raycast/Raycast.app",
      bundleId: "com.raycast.macos",
      matchedBy: "spotlight",
    });
  });

  it("ranks closest apps accurately for typo & alias recovery", () => {
    const installed = ["Ghostty", "Google Chrome", "Antigravity", "AirPoise", "Gemini", "Visual Studio Code"];
    expect(findClosestMacApps("Ghosty", installed, 3)[0]).toBe("Ghostty");
    expect(findClosestMacApps("谷歌", installed, 3)[0]).toBe("Google Chrome");
    expect(findClosestMacApps("vs code", installed, 3)[0]).toBe("Visual Studio Code");
  });

  it("discovers real apps on this Mac cleanly when running on darwin", () => {
    if (process.platform !== "darwin") return;
    resetMacAppResolverCache();
    const entries = listInstalledMacAppEntries(true);
    expect(entries.length).toBeGreaterThan(5);
    if (existsSync("/Applications/Ghostty.app")) {
      const target = resolveMacAppTarget("Ghosty");
      expect(target.name).toBe("Ghostty");
      expect(target.path).toBe("/Applications/Ghostty.app");
      expect(target.bundleId).toBe("com.mitchellh.ghostty");
    }
    if (existsSync("/Applications/Gemini.app")) {
      const target = resolveMacAppTarget("Gemini");
      expect(target.name).toBe("Gemini");
      expect(target.path).toBe("/Applications/Gemini.app");
      expect(target.bundleId).toBe("com.google.GeminiMacOS");
    }
  });
});

describe("system-skills — extended everyday macOS actions", () => {
  it("marks running_apps and dock_apps as read-only and reveal_in_finder as mutating", () => {
    expect(isReadOnlySystemSkill({ action: "running_apps" })).toBe(true);
    expect(isReadOnlySystemSkill({ action: "dock_apps" })).toBe(true);
    expect(isReadOnlySystemSkill({ action: "reveal_in_finder", path: "~/Downloads" })).toBe(false);
  });

  it("handles reveal_in_finder for files (-R) vs folders (direct open) and missing paths", async () => {
    const execOpen = vi.fn(async () => undefined);

    const fileRes = await executeSystemSkill(
      { action: "reveal_in_finder", path: "/tmp/demo.txt" },
      {
        platform: "darwin",
        execOpen,
        statPath: () => ({ exists: true, isDirectory: false }),
      },
    );
    expect(fileRes).toMatchObject({ ok: true, action: "reveal_in_finder", path: "/tmp/demo.txt", revealed: true });
    expect(execOpen).toHaveBeenCalledWith(["-R", "/tmp/demo.txt"], 3000);

    const dirRes = await executeSystemSkill(
      { action: "reveal_in_finder", path: "/tmp" },
      {
        platform: "darwin",
        execOpen,
        statPath: () => ({ exists: true, isDirectory: true }),
      },
    );
    expect(dirRes).toMatchObject({ ok: true, action: "reveal_in_finder", path: "/tmp", revealed: false });
    expect(execOpen).toHaveBeenLastCalledWith(["/tmp"], 3000);

    const missingRes = await executeSystemSkill(
      { action: "reveal_in_finder", path: "/nonexistent/nope" },
      {
        platform: "darwin",
        execOpen,
        statPath: () => ({ exists: false, isDirectory: false }),
      },
    );
    expect(missingRes.ok).toBe(false);
  });

  it("handles running_apps and dock_apps via JXA runners", async () => {
    const execOsa = vi
      .fn()
      .mockResolvedValueOnce({
        stdout: JSON.stringify({
          apps: [
            { name: "Ghostty", bundleId: "com.mitchellh.ghostty", pid: 123, active: true, hidden: false, path: "/Applications/Ghostty.app" },
            { name: "Gemini", bundleId: "com.google.GeminiMacOS", pid: 456, active: false, hidden: false, path: "/Applications/Gemini.app" },
          ],
          count: 2,
        }),
        stderr: "",
      })
      .mockResolvedValueOnce({
        stdout: JSON.stringify({
          dockApps: [
            { name: "Google Chrome", path: "/Applications/Google Chrome.app", bundleId: "com.google.Chrome" },
            { name: "Ghostty", path: "/Applications/Ghostty.app", bundleId: "com.mitchellh.ghostty" },
          ],
          count: 2,
        }),
        stderr: "",
      });

    const running = await executeSystemSkill({ action: "running_apps" }, { platform: "darwin", execOsa });
    expect(running.ok).toBe(true);
    expect(running.apps).toHaveLength(2);
    expect(running.apps?.[0]).toMatchObject({ name: "Ghostty", active: true });

    const dock = await executeSystemSkill({ action: "dock_apps" }, { platform: "darwin", execOsa });
    expect(dock.ok).toBe(true);
    expect(dock.dockApps).toHaveLength(2);
    expect(dock.dockApps?.[0]?.name).toBe("Google Chrome");
  });
});
