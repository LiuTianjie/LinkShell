import AppKit
import CoreGraphics
import Foundation
let args = CommandLine.arguments
let path = URL(fileURLWithPath:args[1]).resolvingSymlinksInPath().path
let apps = NSWorkspace.shared.runningApplications.filter { $0.bundleURL?.resolvingSymlinksInPath().path == path }
if args.count == 4, let pid = Int32(args[3]), let target = apps.first(where: { $0.processIdentifier == pid && $0.activationPolicy == .regular }) {
 if args[2] == "close-window" {
  guard CGPreflightPostEventAccess() else { exit(5) }
  if !target.isActive {
    guard target.activate(options: [.activateIgnoringOtherApps]) else { exit(6) }
    let until = Date().addingTimeInterval(2)
    while !target.isActive && Date() < until { RunLoop.current.run(until: Date().addingTimeInterval(0.05)) }
  }
  guard target.isActive else { exit(6) }
  for (key,down,flags):(CGKeyCode,Bool,CGEventFlags) in [(55,true,.maskCommand),(13,true,.maskCommand),(13,false,.maskCommand),(55,false,[])] {
    let e=CGEvent(keyboardEventSource: CGEventSource(stateID:.hidSystemState),virtualKey:key,keyDown:down); e?.flags=flags; e?.postToPid(pid); usleep(70000)
  }
 } else if args[2] == "quit" { _ = target.terminate() }
} else {
 let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly,.excludeDesktopElements],kCGNullWindowID) as? [[String:Any]] ?? []
 let rows:[[String:Any]] = apps.map { app in ["pid":app.processIdentifier,"policy":app.activationPolicy.rawValue,"active":app.isActive,"windows":windows.filter{ ($0[kCGWindowOwnerPID as String] as? Int32)==app.processIdentifier && ($0[kCGWindowLayer as String] as? Int)==0 }.compactMap{ $0[kCGWindowNumber as String] as? Int }] }
 print(String(data: try JSONSerialization.data(withJSONObject: rows),encoding:.utf8)!)
}
