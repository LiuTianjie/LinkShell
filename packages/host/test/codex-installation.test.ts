import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  compareCodexVersions,
  parsePackageRootFolder,
  parseWindowsAppModelCodexSubkeys,
  windowsDesktopCodexCandidates,
  windowsStoreCodexCandidates,
} from "../src/drivers/codex/installation.js";
import { findCodex } from "../src/drivers/codex/app-server.js";
import { probeAgent } from "../src/process.js";

vi.mock("../src/process.js", async importOriginal => ({
  ...await importOriginal<typeof import("../src/process.js")>(),
  probeAgent: vi.fn(),
}));

describe("Codex desktop installation discovery", () => {
  const temporary: string[] = [];
  afterEach(() => {
    vi.resetAllMocks();
    for (const root of temporary.splice(0)) rmSync(root, { recursive: true, force: true });
  });
  function installation() {
    const root = mkdtempSync(join(tmpdir(), "linkshell-codex-中文 空格-"));
    temporary.push(root);
    const bin = join(root, "OpenAI", "Codex", "bin");
    const old = join(bin, "old", "codex.exe"), latest = join(bin, "latest", "codex.exe");
    for (const directory of ["old", "latest", "ripgrep", "incomplete"]) mkdirSync(join(bin, directory), { recursive: true });
    writeFileSync(old, "fixture"); writeFileSync(latest, "fixture");
    writeFileSync(join(bin, "ripgrep", "rg.exe"), "fixture");
    mkdirSync(join(bin, "incomplete", "codex.exe"));
    utimesSync(old, 1000, 1000); utimesSync(latest, 2000, 2000);

    const programFiles = join(root, "Program Files");
    const storeRoot = join(programFiles, "WindowsApps", "OpenAI.Codex_26.310.1753.0_x64__2p2nqsd0c76g0");
    const storeBin = join(storeRoot, "app", "resources", "codex.exe");
    mkdirSync(join(storeRoot, "app", "resources"), { recursive: true });
    writeFileSync(storeBin, "fixture");
    utimesSync(storeBin, 1500, 1500);

    return {
      root,
      old,
      latest,
      storeRoot,
      storeBin,
      env: { LocalAppData: root, ProgramFiles: programFiles, CODEX_HOME: join(root, "custom-state") },
    };
  }
  it("finds LocalAppData and Microsoft Store WindowsApps executables, newest first, independently of CODEX_HOME", () => {
    const { env, latest, old, storeBin } = installation();
    expect(windowsDesktopCodexCandidates(env)).toEqual([latest, storeBin, old]);
    expect(windowsDesktopCodexCandidates({ LOCALAPPDATA: join(env.LocalAppData, "missing") })).toEqual([]);
    expect(windowsDesktopCodexCandidates({ LOCALAPPDATA: "relative-directory" })).toEqual([]);
  });
  it("discovers Microsoft Store Codex binaries via non-elevated AppModel registry entries", async () => {
    const { storeRoot, storeBin, env } = installation();
    const key = "HKEY_CURRENT_USER\\Software\\Classes\\Local Settings\\Software\\Microsoft\\Windows\\CurrentVersion\\AppModel\\Repository\\Packages\\OpenAI.Codex_26.310.1753.0_x64__2p2nqsd0c76g0";
    const listing = [
      "HKEY_CURRENT_USER\\Software\\Classes\\Local Settings\\Software\\Microsoft\\Windows\\CurrentVersion\\AppModel\\Repository\\Packages\\Microsoft.WindowsTerminal_1.0_x64__8wekyb3d8bbwe",
      key,
      "",
    ].join("\r\n");
    expect(parseWindowsAppModelCodexSubkeys(listing)).toEqual([key]);
    const detail = `\r\n${key}\r\n    PackageRootFolder    REG_SZ    ${storeRoot}\r\n`;
    expect(parsePackageRootFolder(detail)).toBe(storeRoot);
    const query = vi.fn(async (args: string[]) => (args.includes("/v") ? detail : listing));
    expect(await windowsStoreCodexCandidates(env, query)).toEqual([storeBin]);
  });
  it("compares SemVer Codex versions including prereleases", () => {
    expect(compareCodexVersions("0.177.4", "0.167.0-alpha.4.1")).toBeGreaterThan(0);
    expect(compareCodexVersions("0.177.4", "0.177.4-alpha.1")).toBeGreaterThan(0);
    expect(compareCodexVersions("0.177.4-alpha.10", "0.177.4-alpha.4")).toBeGreaterThan(0);
    expect(compareCodexVersions("0.177.4-alpha.4.1", "0.177.4-alpha.4")).toBeGreaterThan(0);
    expect(compareCodexVersions("v0.177.4+build.1", "0.177.4")).toBe(0);
    expect(compareCodexVersions("0.163.0", "0.177.4")).toBeLessThan(0);
  });
  it("preserves an explicitly selected command and never falls back from it", async () => {
    const { env } = installation();
    vi.mocked(probeAgent).mockRejectedValue(new Error("missing"));
    expect(await findCodex("custom-codex", env)).toBeUndefined();
    expect(probeAgent).toHaveBeenCalledTimes(1);
    expect(probeAgent).toHaveBeenCalledWith("custom-codex", ["--version"], { env, timeout: 10_000 });
  });
  it("picks the newest version across PATH and bundled desktop installs (including Store)", async () => {
    const { env, latest, storeBin } = installation();
    vi.mocked(probeAgent).mockImplementation(async (cmd) => {
      if (cmd === "codex") return { stdout: "codex-cli 0.167.0-alpha.4.1\n", stderr: "" };
      if (cmd === latest) return { stdout: "codex-cli 0.167.0-alpha.4.1\n", stderr: "" };
      if (cmd === storeBin) return { stdout: "codex-cli 0.177.4\r\n", stderr: "" };
      throw new Error("ENOENT");
    });
    expect(await findCodex(undefined, env, [latest, storeBin])).toEqual({ command: storeBin, version: "0.177.4" });
  });
  it("prefers PATH when versions are tied or PATH is newer", async () => {
    const { env, storeBin } = installation();
    vi.mocked(probeAgent).mockImplementation(async (cmd) => {
      if (cmd === "codex") return { stdout: "codex-cli 0.177.4\n", stderr: "" };
      if (cmd === storeBin) return { stdout: "codex-cli 0.177.4\n", stderr: "" };
      throw new Error("ENOENT");
    });
    expect(await findCodex(undefined, env, [storeBin])).toEqual({ command: "codex", version: "0.177.4" });
  });
  it("falls back when PATH and an unusable Store binary fail to execute", async () => {
    const { env, old, storeBin } = installation();
    vi.mocked(probeAgent).mockImplementation(async (cmd) => {
      if (cmd === old) return { stdout: "codex-cli 0.163.0\r\n", stderr: "" };
      throw new Error("EACCES");
    });
    expect(await findCodex(undefined, env, [storeBin, old])).toEqual({ command: old, version: "0.163.0" });
    expect(vi.mocked(probeAgent).mock.calls.every(call => call[2]?.env === env)).toBe(true);
  });
  it("reports unavailable when no installation works", async () => {
    const { env, storeBin, old } = installation();
    vi.mocked(probeAgent).mockRejectedValue(new Error("unavailable"));
    expect(await findCodex(undefined, env, [storeBin, old])).toBeUndefined();
  });
});
