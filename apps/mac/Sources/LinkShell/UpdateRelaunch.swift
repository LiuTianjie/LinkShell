import Darwin
import Foundation

/// Sparkle monitors one instance of the bundle. If it picked the screen helper, closing
/// the stream can finish installation before Electron has even requested a relaunch.
/// Stay out of LaunchServices (no NSApplication) and let the new desktop own all recovery.
struct UpdateRelaunch {
  let bundle: String
  let home: String
  let since: Date

  private struct Marker: Decodable {
    let app: String
    let createdAt: String
    let targetVersion: String
    let attempts: Int
  }

  private struct Manifest: Decodable {
    let version: String
  }

  private func read<T: Decodable>(_ type: T.Type, _ path: String) -> T? {
    guard let data = try? Data(contentsOf: URL(fileURLWithPath: path)) else { return nil }
    return try? JSONDecoder().decode(type, from: data)
  }

  var pendingVersion: String? {
    guard let marker = read(Marker.self, home + "/desktop-update.json"),
          marker.app == bundle, marker.attempts == 0, !marker.targetVersion.isEmpty else { return nil }
    let format = ISO8601DateFormatter()
    format.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    guard let created = format.date(from: marker.createdAt),
          created >= since, abs(created.timeIntervalSinceNow) < 180 else { return nil }
    return marker.targetVersion
  }

  // Bundle.main caches the old Info.plist across Sparkle's atomic exchange.
  var installedVersion: String? {
    read(Manifest.self, bundle + "/Contents/Resources/standalone.json")?.version
  }

  func waitForExit(of owner: pid_t) {
    guard owner > 1 else { return }
    let deadline = ProcessInfo.processInfo.systemUptime + 120
    while kill(owner, 0) == 0 || errno != ESRCH {
      guard ProcessInfo.processInfo.systemUptime < deadline else { return }
      Thread.sleep(forTimeInterval: 0.25)
    }
    guard let version = pendingVersion else { return }
    while installedVersion != version {
      guard ProcessInfo.processInfo.systemUptime < deadline, pendingVersion == version else { return }
      Thread.sleep(forTimeInterval: 0.5)
    }
    // A normal launch claims the marker by bumping attempts. Electron's per-home
    // single-instance lock arbitrates a simultaneous launch on a slower machine.
    Thread.sleep(forTimeInterval: 5)
    guard pendingVersion == version, installedVersion == version else { return }
    let open = Process()
    open.executableURL = URL(fileURLWithPath: "/usr/bin/open")
    open.arguments = ["-n", "-g", "-a", bundle, "--args", "--dashboard", "--home", home]
    do { try open.run() } catch { return }
    open.waitUntilExit()
  }

  /// Older desktops may respawn --menubar from the *new* bundle during shutdown.
  /// Only a socket created before the marker belongs to the outgoing desktop.
  static func handleLegacyMenuBar(socket: String) {
    let file = URL(fileURLWithPath: socket)
    guard let match = file.lastPathComponent.wholeMatch(of: #/linkshell-menubar-([0-9]+)-[0-9a-f]+\.sock/#),
          let owner = pid_t(match.1),
          let created = try? file.resourceValues(forKeys: [.creationDateKey]).creationDate else { return }
    let home = Launch.value(after: "--home") ?? NSHomeDirectory() + "/.linkshell"
    let watch = UpdateRelaunch(bundle: Bundle.main.bundlePath, home: home, since: created)
    guard let version = watch.pendingVersion, watch.installedVersion == version else { return }
    watch.waitForExit(of: owner)
    exit(0)
  }
}
