import AppKit
import Foundation

/// What the app does for the host over its socket (`--connect`): says what it may do, lends its
/// hands to any number of viewers, sends one of them a display as a video track, and encodes a
/// display for the host to send on itself.
///
///   → status | displays
///   → open {v, screen} | close {v} | an input event {v, …}        a viewer's hands (`Control`)
///   → rtc.open {v, screen, iceServers, …} | rtc.configure | rtc.audio | rtc.answer | rtc.ice | rtc.close (`ScreenSession`)
///   → stream.open {v, screen, socket, width, fps, bitrate, …} | stream.set | stream.key | stream.close   (`StreamSession`)
///   ← status, trusted, displays, ready, cursor, posted, rtc.*, stream.*, log
///
/// Everything here happens on the main queue.
final class Service {
  private let link: Link
  private let options: ScreenSession.Options
  private var controls: [String: Control] = [:]
  private var session: ScreenSession?
  private var nativeSession: NativeScreenSender?
  private var liveSession: LiveSession?
  private var streams: [String: StreamSession] = [:]
  private var previews: [String: ComputerPreview] = [:]
  private var watch: Watch?

  init(link: Link, options: ScreenSession.Options) {
    self.link = link
    self.options = options
  }

  func start() {
    VirtualMicManager.shared.recoverOrphanedDefaultInputOnLaunch()
    link.emit(status())
    if !Launch.dryRun {
      Engine.warmSender()
    }
    watch = Watch(link: link) { [unowned self] in Array(controls.values) }
    link.read(each: { [unowned self] command in handle(command) }, end: { [unowned self] in
      // The host went: nothing stays pressed, the keyboard is the user's own again, and the app
      // goes too. Synchronously drain session input queues and close active streams before exit(0)
      // so held keys/buttons and ScreenMatch/SCStream resources are always torn down cleanly.
      for control in controls.values { control.releaseAll() }
      controls.removeAll()
      liveSession?.close(emitClosed: false, reason: "host_eof")
      liveSession = nil
      session?.onClose = nil
      session?.close(drainInput: true)
      session = nil
      nativeSession?.onClose = nil
      nativeSession?.close(drainInput: true)
      nativeSession = nil
      for stream in streams.values { stream.close() }
      streams.removeAll()
      VirtualMicManager.shared.restoreDefaultInputIfNeeded()
      for preview in previews.values { preview.close() }
      previews.removeAll()
      ScreenPrivacy.shared.viewerDisconnected(remainingViewers: 0)
      InputSource.restoreNow()
      watch?.cancel()
      exit(0)
    })
  }

  private var activeViewers: Int {
    var ids = Set(controls.keys)
    if let viewer = session?.viewer { ids.insert(viewer) }
    if let viewer = nativeSession?.viewer { ids.insert(viewer) }
    ids.formUnion(streams.keys)
    return ids.count
  }

  private func status() -> [String: Any] {
    var status = Permissions.status()
    status["preview"] = true
    status["videoReconfigure"] = true
    status["nativeTransport"] = true
    status["chroma444"] = VideoCompressor.supportsHardware444()
    status["privacy"] = true
    status["audio"] = true
    status["mic"] = true
    status["micInstalled"] = VirtualMicManager.shared.isDriverLoaded()
    status["live"] = true
    // Input may name physical keys held and let go, and the middle button (`Control.physical`).
    status["keys"] = true
    if options.clock { status["clock"] = ClockStrip.timing }
    return status
  }

  private func handle(_ command: [String: Any]) {
    guard let kind = command["t"] as? String else { return }
    switch kind {
    case "status": return link.emit(status())
    case "displays":
      link.emit(["t": "displays", "list": Display.list()])
      ScreenCapturer.warmShareableContent()
      return
    case "privacy", "screen.privacy":
      var response = ScreenPrivacy.shared.apply(
        curtain: command["curtain"] as? Bool,
        lockOnDisconnect: command["lockOnDisconnect"] as? Bool
      )
      response["t"] = "privacy"
      if let id = command["v"] as? String { response["v"] = id }
      if let requestId = command["requestId"] { response["requestId"] = requestId }
      return link.emit(response)
    case "lock", "screen.lock":
      ScreenPrivacy.shared.lockNow()
      return link.emit(["t": "locked", "ok": true])
    case "lock.state", "screen.lockState":
      let locked = Launch.dryRun ? false : ScreenPrivacy.isScreenLocked()
      let trusted = Permissions.trusted()
      var response: [String: Any] = [
        "t": "lock.state",
        "locked": locked,
        "canUnlock": trusted,
        "platform": "darwin",
      ]
      if !trusted { response["reason"] = "accessibility_required" }
      if let requestId = command["requestId"] { response["requestId"] = requestId }
      return link.emit(response)
    case "unlock.desktop", "screen.unlockDesktop":
      let requestId = command["requestId"]
      guard let password = command["password"] as? String, !password.isEmpty else {
        var response: [String: Any] = ["t": "unlock.desktop", "ok": false, "unlocked": false, "reason": "failed"]
        if let requestId { response["requestId"] = requestId }
        return link.emit(response)
      }
      ScreenPrivacy.unlockDesktop(password: password) { [weak self] result in
        var response = result
        response["t"] = "unlock.desktop"
        if let requestId { response["requestId"] = requestId }
        self?.link.emit(response)
      }
      return
    case "clipboard.read":
      let text = Launch.dryRun ? "" : (NSPasteboard.general.string(forType: .string) ?? "")
      var response: [String: Any] = ["t": "clipboard", "text": text]
      if let id = command["v"] as? String { response["v"] = id }
      return link.emit(response)
    case "clipboard.write":
      let text = (command["text"] as? String) ?? ""
      if !Launch.dryRun {
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(text, forType: .string)
      }
      var response: [String: Any] = ["t": "clipboard.written", "ok": true]
      if let id = command["v"] as? String { response["v"] = id }
      return link.emit(response)
    case "mic.status":
      if let id = command["v"] as? String, let watchedSession = watched(by: id) {
        watchedSession.broadcastMicStatus()
      } else if let id = command["v"] as? String, let watchedNativeSession = watchedNative(by: id) {
        watchedNativeSession.broadcastMicStatus()
      } else {
        var response = VirtualMicManager.shared.statusDictionary(active: false, autoSwitch: true)
        response["t"] = "mic.status"
        if let id = command["v"] as? String { response["v"] = id }
        link.emit(response)
      }
      return
    case "mic.install":
      let id = command["v"] as? String
      var pending = VirtualMicManager.shared.statusDictionary(active: false, autoSwitch: true)
      pending["t"] = "mic.status"
      pending["installing"] = true
      if let id { pending["v"] = id }
      link.emit(pending)
      VirtualMicManager.shared.installDriver { [weak self] result in
        guard let self else { return }
        let errText: String?
        switch result {
        case .success: errText = nil
        case .failure(let err): errText = err.localizedDescription
        }
        if let id, let watchedSession = self.watched(by: id) {
          watchedSession.broadcastMicStatus(error: errText)
        } else if let id, let watchedNativeSession = self.watchedNative(by: id) {
          watchedNativeSession.broadcastMicStatus(error: errText)
        } else {
          var done = VirtualMicManager.shared.statusDictionary(active: false, autoSwitch: true, error: errText)
          done["t"] = "mic.status"
          if let id { done["v"] = id }
          self.link.emit(done)
        }
      }
      return
    case "mic.uninstall":
      let id = command["v"] as? String
      VirtualMicManager.shared.uninstallDriver { [weak self] result in
        guard let self else { return }
        let errText: String?
        switch result {
        case .success: errText = nil
        case .failure(let err): errText = err.localizedDescription
        }
        var done = VirtualMicManager.shared.statusDictionary(active: false, autoSwitch: true, error: errText)
        done["t"] = "mic.status"
        if let id { done["v"] = id }
        self.link.emit(done)
      }
      return
    default: break
    }
    guard let id = command["v"] as? String else { return }
    switch kind {
    case "preview.open":
      previews.removeValue(forKey: id)?.close()
      guard previews.count < 8, let preview = ComputerPreview(viewer: id, command: command, link: link) else {
        return link.emit(["t": "preview.paused", "v": id, "error": "无法识别预览窗口"])
      }
      previews[id] = preview
      preview.start()
    case "preview.close":
      previews.removeValue(forKey: id)?.close()
    case "open":
      controls[id]?.releaseAll()
      let control = Control(id: id, link: link, screen: (command["screen"] as? Int) ?? 0)
      controls[id] = control
      control.ready()
    case "close":
      controls.removeValue(forKey: id)?.releaseAll()
      ScreenPrivacy.shared.viewerDisconnected(remainingViewers: activeViewers)
    case "live.open":
      liveSession?.close(emitClosed: true, reason: "replaced")
      let activeDisplay: Display? = (nativeSession?.activeDisplayID ?? session?.activeDisplayID)
        .flatMap { activeID in Display.all.first(where: { $0.id == activeID }) }
      let opened = LiveSession(id: id, command: command, link: link, defaultDisplay: activeDisplay)
      liveSession = opened
      opened.start(nativeSender: nativeSession, webRTCSession: session)
    case "live.close":
      if liveSession?.id == id {
        liveSession?.close(emitClosed: true, reason: "closed")
        liveSession = nil
      }
    case let t where t.hasPrefix("live."):
      if liveSession?.id == id {
        liveSession?.handle(command)
      }
    case "rtc.open":
      // One viewer of the video track at a time: the latest wins.
      // Clear `onClose` on replaced sessions so switching/fallback doesn't trip `viewerDisconnected(0)`.
      nativeSession?.onClose = nil
      nativeSession?.close()
      nativeSession = nil
      session?.onClose = nil
      session?.close()
      let opened = ScreenSession(request: ScreenRequest(viewer: id, command), options: options, link: link)
      opened.onClose = { [weak self] ended in
        guard let self, self.session === ended else { return }
        self.session = nil
        self.liveSession?.attachWebRTCSession(nil)
        ScreenPrivacy.shared.viewerDisconnected(remainingViewers: self.activeViewers)
      }
      session = opened
      liveSession?.attachNativeSender(nil)
      liveSession?.attachWebRTCSession(opened)
      opened.start()
    case "native.open":
      session?.onClose = nil
      session?.close()
      session = nil
      nativeSession?.onClose = nil
      nativeSession?.close()
      let opened = NativeScreenSender(viewer: id, command: command, link: link)
      opened.onClose = { [weak self] ended in
        guard let self, self.nativeSession === ended else { return }
        self.nativeSession = nil
        self.liveSession?.attachNativeSender(nil)
        ScreenPrivacy.shared.viewerDisconnected(remainingViewers: self.activeViewers)
      }
      nativeSession = opened
      liveSession?.attachWebRTCSession(nil)
      liveSession?.attachNativeSender(opened)
      opened.start()
    case "native.answer":
      if let answer = command["answer"] as? String { watchedNative(by: id)?.acceptAnswer(answer) }
    case "native.candidate":
      if let candidate = command["candidate"] as? String { watchedNative(by: id)?.addRemoteCandidate(candidate) }
    case "native.reprobe":
      watchedNative(by: id)?.reprobeDirect()
    case "native.configure":
      watchedNative(by: id)?.configure(command)
    case "native.audio":
      if let number = command["enabled"] as? NSNumber, CFGetTypeID(number) == CFBooleanGetTypeID() {
        let excludes = (command["excludesCurrentProcessAudio"] as? NSNumber)
          .flatMap { CFGetTypeID($0) == CFBooleanGetTypeID() ? $0.boolValue : nil }
        watchedNative(by: id)?.setAudio(number.boolValue, excludesCurrentProcessAudio: excludes)
      }
    case "native.mic":
      if let number = command["enabled"] as? NSNumber, CFGetTypeID(number) == CFBooleanGetTypeID() {
        let autoSwitch = (command["autoSwitch"] as? NSNumber)
          .flatMap { CFGetTypeID($0) == CFBooleanGetTypeID() ? $0.boolValue : nil }
        watchedNative(by: id)?.setMic(number.boolValue, autoSwitch: autoSwitch)
      }
    case "native.close":
      if let current = watchedNative(by: id) {
        current.onClose = nil
        nativeSession = nil
        liveSession?.attachNativeSender(nil)
        current.close()
      }
      ScreenPrivacy.shared.viewerDisconnected(remainingViewers: activeViewers)
    case "rtc.answer":
      if let sdp = command["sdp"] as? String { watched(by: id)?.answer(sdp) }
    case "rtc.ice":
      watched(by: id)?.candidate(command)
    case "rtc.reprobe":
      watched(by: id)?.reprobeDirect()
    case "rtc.configure":
      watched(by: id)?.configure(command)
    case "rtc.audio":
      if let number = command["enabled"] as? NSNumber, CFGetTypeID(number) == CFBooleanGetTypeID() {
        let excludes = (command["excludesCurrentProcessAudio"] as? NSNumber)
          .flatMap { CFGetTypeID($0) == CFBooleanGetTypeID() ? $0.boolValue : nil }
        watched(by: id)?.setAudio(number.boolValue, excludesCurrentProcessAudio: excludes)
      }
    case "rtc.mic":
      if let number = command["enabled"] as? NSNumber, CFGetTypeID(number) == CFBooleanGetTypeID() {
        let autoSwitch = (command["autoSwitch"] as? NSNumber)
          .flatMap { CFGetTypeID($0) == CFBooleanGetTypeID() ? $0.boolValue : nil }
        if let watchedSession = watched(by: id) {
          watchedSession.setMic(number.boolValue, autoSwitch: autoSwitch)
        } else {
          watchedNative(by: id)?.setMic(number.boolValue, autoSwitch: autoSwitch)
        }
      }
    case "rtc.close":
      if let current = watched(by: id) {
        current.onClose = nil
        session = nil
        liveSession?.attachWebRTCSession(nil)
        current.close()
      }
      ScreenPrivacy.shared.viewerDisconnected(remainingViewers: activeViewers)
    case "rtc.loopback.send":
      guard let events = command["events"] as? [Any], let channel = command["channel"] as? String else { return }
      watched(by: id)?.sendFromLoopback(events, on: channel)
    case "rtc.loopback.limit":
      watched(by: id)?.limitFromLoopback(command["bitrate"] as? Int)
    case "rtc.loopback.ice":
      watched(by: id)?.candidateForLoopback(command)
    case "stream.open":
      // One stream an id; streams of different ids run side by side.
      streams.removeValue(forKey: id)?.close()
      guard let request = StreamRequest(viewer: id, command) else { return link.emit(["t": "stream.ended", "v": id, "error": "not a stream: no socket"]) }
      let stream = StreamSession(request: request, options: options, link: link) { [weak self] ended in
        guard let self else { return }
        if self.streams[id] === ended {
          self.streams[id] = nil
          ScreenPrivacy.shared.viewerDisconnected(remainingViewers: self.activeViewers)
        }
      }
      streams[id] = stream
      stream.start()
    case "stream.set":
      streams[id]?.set(command)
    case "stream.key":
      streams[id]?.key()
    case "stream.close":
      streams.removeValue(forKey: id)?.close()
      ScreenPrivacy.shared.viewerDisconnected(remainingViewers: activeViewers)
    default:
      controls[id]?.handle(command)
    }
  }

  /// The session, if it is this viewer's: what is said to one since replaced is dropped.
  private func watched(by id: String) -> ScreenSession? {
    session?.viewer == id ? session : nil
  }

  private func watchedNative(by id: String) -> NativeScreenSender? {
    nativeSession?.viewer == id ? nativeSession : nil
  }
}
