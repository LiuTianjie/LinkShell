import Darwin
import Foundation

/// The desktop window: Electron, packaged inside LinkShell.app (Contents/MacOS/LinkShell Desktop
/// and its framework and helpers in Contents/Frameworks). This executable stays the bundle's
/// CFBundleExecutable because installed hosts run it directly (`--status`, a screen's input,
/// `--connect`); when it is opened to show the window, it replaces itself with Electron, so the
/// window is the same process, bundle id and signature the system already knows.
enum DesktopShell {
  static var executable: String { Bundle.main.bundlePath + "/Contents/MacOS/LinkShell Desktop" }

  /// True when `bundlePath` is a standalone Applications bundle (`/Applications/LinkShell.app` or `~/Applications/LinkShell.app`).
  static func isStandaloneApplicationsBundle(_ bundlePath: String, homeDirectory: String = NSHomeDirectory()) -> Bool {
    let normalized = URL(fileURLWithPath: bundlePath).standardizedFileURL.path
    let systemApp = "/Applications/LinkShell.app"
    let userApp = URL(fileURLWithPath: homeDirectory).appendingPathComponent("Applications/LinkShell.app").standardizedFileURL.path
    return normalized == systemApp || normalized == userApp
  }

  /// Path to the CLI-unpacked helper bundle (`<home>/LinkShell.app`) retired during standalone clean-takeover.
  static func unpackedHelperBundlePath(home: String) -> String {
    URL(fileURLWithPath: home).appendingPathComponent("LinkShell.app").standardizedFileURL.path
  }

  /// Ensures `LINKSHELL_APP_BUNDLE` is stamped onto the process environment when launching standalone Electron,
  /// preventing dual-bundle fallback to `~/.linkshell/LinkShell.app`.
  static func environmentForExec(bundlePath: String, standaloneManifestExists: Bool, baseEnv: [String: String]) -> [String: String] {
    var env = baseEnv
    if standaloneManifestExists {
      env["LINKSHELL_APP_BUNDLE"] = bundlePath
    }
    return env
  }

  /// Returns only when there is no Electron in this bundle (a CLI-managed helper build): the
  /// caller then shows the native dashboard as before.
  static func exec() {
    let path = executable
    guard access(path, X_OK) == 0 else { return }
    let bundlePath = Bundle.main.bundlePath
    let hasManifest = FileManager.default.fileExists(atPath: bundlePath + "/Contents/Resources/standalone.json")
    if hasManifest {
      setenv("LINKSHELL_APP_BUNDLE", bundlePath, 1)
    }
    // Electron reads its own switches; ours are passed on for its main process to read.
    let arguments = [path] + Launch.arguments
    var argv = arguments.map { strdup($0) }
    argv.append(nil)
    execv(path, argv)
    FileHandle.standardError.write(Data("LinkShell Desktop could not start: \(String(cString: strerror(errno)))\n".utf8))
  }
}
