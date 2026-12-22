import ExpoModulesCore
import UIKit

public class LinkScreenModule: Module {
  public func definition() -> ModuleDefinition {
    Name("LinkScreen")
    View(LinkScreenView.self) {
      Events("onState")
      Prop("url") { (view: LinkScreenView, value: String) in view.setURL(value) }
      Prop("maxFps") { (view: LinkScreenView, value: Int) in view.setMaxFps(value) }
      Prop("active", true) { (view: LinkScreenView, value: Bool) in view.setActive(value) }
      Prop("audio", false) { (view: LinkScreenView, value: Bool) in view.setAudio(value) }
      Prop("mic", false) { (view: LinkScreenView, value: Bool) in view.setMicEnabled(value) }
      Prop("micMode", "handsfree") { (view: LinkScreenView, value: String) in view.setMicMode(value) }
      Prop("micTalking", false) { (view: LinkScreenView, value: Bool) in view.setMicTalking(value) }
      Prop("micAutoSwitch", true) { (view: LinkScreenView, value: Bool) in view.setMicAutoSwitch(value) }
      Prop("micInstallToken", 0) { (view: LinkScreenView, value: Int) in view.setMicInstallToken(value) }
      Prop("liveVoice", false) { (view: LinkScreenView, value: Bool) in view.setLiveVoice(value) }
      Prop("liveMode", "tutor") { (view: LinkScreenView, value: String) in view.setLiveMode(value) }
      Prop("liveVoiceMode", "handsfree") { (view: LinkScreenView, value: String) in view.setLiveVoiceMode(value) }
      Prop("liveTalking", false) { (view: LinkScreenView, value: Bool) in view.setLiveTalking(value) }
      Prop("liveBargeInToken", 0) { (view: LinkScreenView, value: Int) in view.setLiveBargeInToken(value) }
      Prop("liveSpeechEndToken", 0) { (view: LinkScreenView, value: Int) in view.setLiveSpeechEndToken(value) }
      Prop("liveOverlayEpoch", 0) { (view: LinkScreenView, value: Int) in view.setLiveOverlayEpoch(value) }
    }
  }
}

/// React Native mounts the existing viewer WebView as our child. WebKit sends control
/// messages straight to this receiver; React Native never transports frames or pointer moves.
final class LinkScreenView: ExpoView, UIGestureRecognizerDelegate {
  // The host's words, kept as they are: the app compares them (`lib/screen-session.tsx`) and shows them in its own language.
  private static let screenTakenMessage = "屏幕画面被另一台设备接手了"
  private static let screenIdleMessage = "长时间没有操作，画面已断开"

  let onState = EventDispatcher()
  private var renderer: ScreenMetalView?
  private var liveOverlayView: LiveOverlayView?
  private var connection: ScreenConnection?
  private var liveVoice = false
  private var liveMode = "tutor"
  private var liveVoiceMode = "handsfree"
  private var liveTalking = false
  private var liveBargeInToken = 0
  private var liveSpeechEndToken = 0
  private var liveOverlayEpoch = 0
  private var lastLayoutBoundsSize: CGSize = .zero
  private var url = ""
  private var maxFps = 120
  private var active = true
  private var audio = false
  private var audioAvailable = false
  private var micEnabled = false
  private var micMode = "handsfree"
  private var micTalking = false
  private var micAutoSwitch = true
  private var micInstallToken = 0
  private var micAvailable = false
  private var micStatus: [String: Any]?
  private var lastEmittedMicLevel: Double?
  private var nativePath: String?
  private var nativeRelayed: Bool?
  private var lastPictureSize: CGSize?
  private var applicationActive = true
  private var applicationBackgrounded = false
  private var paused = false
  private var deferredFailure: String?
  private var backgroundTaskId: UIBackgroundTaskIdentifier = .invalid
  private var capabilitiesReceived = false
  private var connectedRate = 0
  private var supportsConfiguration = false
  private var supportsPause = false
  private var supportsPhysicalKeys = false
  private var remoteControlActive = false
  private var webInputActive = false
  private var webPanelOpen = false
  private var hardwareKeysReported = false
  private var heldPhysicalCodes: Set<String> = []
  private var repeatDelayWork: DispatchWorkItem?
  private var repeatTimer: Timer?
  private var repeatingUsage: Int?
  private var scrollRemainderX = 0.0
  private var scrollRemainderY = 0.0
  private var indirectScrollRecognizer: UIPanGestureRecognizer?
  private var secondaryClickRecognizer: UITapGestureRecognizer?
  private var controlsReady = false
  private var pendingMessages: [[String: Any]] = []
  private var pendingCursorMessage: [String: Any]?
  private var pendingMicOffSync = false
  private var latestStats: [String: Any]?
  private var pictureRect: CGRect?
  private var attachment: DispatchWorkItem?
  private var attachmentStarted = 0.0
  private var observers: [NSObjectProtocol] = []
  private lazy var controls = ScreenControlsBridge { [weak self] message in self?.control(message) }

  private var isBackgrounded: Bool {
    applicationBackgrounded || UIApplication.shared.applicationState == .background
  }

  private var acceptsInput: Bool {
    active && (applicationActive || UIApplication.shared.applicationState == .active) && !isBackgrounded
  }

  private var acceptsHardwareKeyboard: Bool {
    acceptsInput && remoteControlActive && !webInputActive && connection != nil
  }

  override var canBecomeFirstResponder: Bool {
    acceptsInput && remoteControlActive && !webInputActive
  }

  override func resignFirstResponder() -> Bool {
    releaseHardwareKeys()
    return super.resignFirstResponder()
  }

  required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
    let appState = UIApplication.shared.applicationState
    applicationActive = appState == .active
    applicationBackgrounded = appState == .background
    clipsToBounds = true
    backgroundColor = .black
    let center = NotificationCenter.default
    // Transient inactive overlays (Notification Center, Control Center, App Switcher peek, Face ID)
    // only gate remote input while keeping rendering and native UDP transport live. Backgrounding
    // pauses Metal and capture while holding a short background task so brief app switches stay connected.
    observers.append(center.addObserver(forName: UIApplication.willResignActiveNotification, object: nil, queue: .main) { [weak self] _ in
      self?.applicationActive = false
      self?.releaseHardwareKeys()
    })
    observers.append(center.addObserver(forName: UIApplication.didEnterBackgroundNotification, object: nil, queue: .main) { [weak self] _ in
      self?.handleEnterBackground()
    })
    observers.append(center.addObserver(forName: UIApplication.willEnterForegroundNotification, object: nil, queue: .main) { [weak self] _ in
      self?.handleEnterForeground()
    })
    observers.append(center.addObserver(forName: UIApplication.didBecomeActiveNotification, object: nil, queue: .main) { [weak self] _ in
      self?.handleBecomeActive()
    })
    for name in [ProcessInfo.thermalStateDidChangeNotification, Notification.Name.NSProcessInfoPowerStateDidChange] {
      observers.append(center.addObserver(forName: name, object: nil, queue: .main) { [weak self] _ in
        guard let self, let renderer = self.renderer, renderer.requestedFps != self.receiverRate else { return }
        self.updateReceiverRate()
      })
    }
    installIndirectPointerGestures()
  }

  /// Captures iPadOS mouse wheel / Universal Control trackpad scroll and secondary (right) click
  /// natively, because WKWebView with `scrollEnabled = false` drops or swallows `wheel` and
  /// `button === 2` pointer events on iPadOS.
  private func installIndirectPointerGestures() {
    let scroll = UIPanGestureRecognizer(target: self, action: #selector(handleIndirectScroll(_:)))
    scroll.allowedScrollTypesMask = [.continuous, .discrete]
    scroll.allowedTouchTypes = []
    scroll.cancelsTouchesInView = false
    scroll.delaysTouchesBegan = false
    scroll.delegate = self
    addGestureRecognizer(scroll)
    indirectScrollRecognizer = scroll

    let secondary = UITapGestureRecognizer(target: self, action: #selector(handleSecondaryClick(_:)))
    secondary.buttonMaskRequired = .secondary
    secondary.allowedTouchTypes = [NSNumber(value: UITouch.TouchType.indirectPointer.rawValue)]
    secondary.cancelsTouchesInView = true
    secondary.delaysTouchesBegan = false
    secondary.delegate = self
    addGestureRecognizer(secondary)
    secondaryClickRecognizer = secondary
  }

  private func remotePoint(for location: CGPoint) -> (x: Double, y: Double)? {
    guard let rect = pictureRect else { return nil }
    return ScreenHardwareKeys.normalizedPoint(
      x: Double(location.x),
      y: Double(location.y),
      rectX: Double(rect.minX),
      rectY: Double(rect.minY),
      rectWidth: Double(rect.width),
      rectHeight: Double(rect.height)
    )
  }

  @objc private func handleIndirectScroll(_ gesture: UIPanGestureRecognizer) {
    guard acceptsInput, remoteControlActive, !webPanelOpen, connection != nil else {
      scrollRemainderX = 0
      scrollRemainderY = 0
      return
    }
    switch gesture.state {
    case .began:
      scrollRemainderX = 0
      scrollRemainderY = 0
      if let point = remotePoint(for: gesture.location(in: self)) {
        if liveVoice && liveMode == "copilot" {
      connection?.sendLiveBargeIn(reason: LiveBargeInReason.touchOrMouse.rawValue)
    }
    connection?.hardwareInput(["t": "move", "x": point.x, "y": point.y], replaceable: false)
      }
      if !webInputActive { syncHardwareKeyboardFocus() }
    case .changed:
      let delta = gesture.translation(in: self)
      gesture.setTranslation(.zero, in: self)
      if let step = ScreenHardwareKeys.consumeScrollDelta(
        deltaX: Double(delta.x),
        deltaY: Double(delta.y),
        remainderX: &scrollRemainderX,
        remainderY: &scrollRemainderY
      ) {
        var payload: [String: Any] = ["t": "scroll", "dx": step.dx, "dy": step.dy]
        let modifiers = modifierNames(from: gesture.modifierFlags)
        if !modifiers.isEmpty { payload["m"] = modifiers }
        connection?.hardwareInput(payload, replaceable: true)
      }
    case .ended, .cancelled, .failed:
      scrollRemainderX = 0
      scrollRemainderY = 0
    default:
      break
    }
  }

  @objc private func handleSecondaryClick(_ gesture: UITapGestureRecognizer) {
    guard gesture.state == .ended, acceptsInput, remoteControlActive, !webPanelOpen, connection != nil else { return }
    guard let point = remotePoint(for: gesture.location(in: self)) else { return }
    if !webInputActive { syncHardwareKeyboardFocus(force: true) }
    let modifiers = modifierNames(from: gesture.modifierFlags)
    var downPayload: [String: Any] = ["t": "down", "b": "right", "n": 1]
    var upPayload: [String: Any] = ["t": "up", "b": "right", "n": 1]
    if !modifiers.isEmpty {
      downPayload["m"] = modifiers
      upPayload["m"] = modifiers
    }
    if liveVoice && liveMode == "copilot" {
      connection?.sendLiveBargeIn(reason: LiveBargeInReason.touchOrMouse.rawValue)
    }
    connection?.hardwareInput(["t": "move", "x": point.x, "y": point.y], replaceable: false)
    connection?.hardwareInput(downPayload, replaceable: false)
    connection?.hardwareInput(upPayload, replaceable: false)
  }

  func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer, shouldReceive touch: UITouch) -> Bool {
    if gestureRecognizer === indirectScrollRecognizer {
      return false
    }
    if gestureRecognizer === secondaryClickRecognizer {
      return acceptsInput && remoteControlActive && !webPanelOpen && touch.type == .indirectPointer
    }
    return true
  }

  func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer, shouldReceive event: UIEvent) -> Bool {
    if gestureRecognizer === indirectScrollRecognizer {
      return acceptsInput && remoteControlActive && !webPanelOpen && event.type == .scroll
    }
    if gestureRecognizer === secondaryClickRecognizer {
      return acceptsInput && remoteControlActive && !webPanelOpen && event.buttonMask.contains(.secondary)
    }
    return true
  }

  func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer, shouldRecognizeSimultaneouslyWith otherGestureRecognizer: UIGestureRecognizer) -> Bool {
    gestureRecognizer === indirectScrollRecognizer || gestureRecognizer === secondaryClickRecognizer
  }

  deinit {
    cancelHardwareRepeat()
    let taskId = backgroundTaskId
    backgroundTaskId = .invalid
    if taskId != .invalid { UIApplication.shared.endBackgroundTask(taskId) }
    attachment?.cancel()
    for observer in observers { NotificationCenter.default.removeObserver(observer) }
    controls.detach()
    connection?.stop()
    renderer?.stop()
  }

  func setURL(_ value: String) {
    guard url != value else { return }
    disconnect()
    controls.detach()
    url = value
    controls.expectedURL = URL(string: value)
    controlsReady = false
    remoteControlActive = false
    webInputActive = false
    webPanelOpen = false
    hardwareKeysReported = false
    scrollRemainderX = 0
    scrollRemainderY = 0
    pendingMessages.removeAll()
    pendingCursorMessage = nil
    pendingMicOffSync = false
    latestStats = nil
    pictureRect = nil
    audioAvailable = false
    micAvailable = false
    micStatus = nil
    lastEmittedMicLevel = nil
    nativePath = nil
    nativeRelayed = nil
    lastPictureSize = nil
    attachmentStarted = CACurrentMediaTime()
    attachControls()
    // Start native UDP signaling immediately in parallel with WebView HTML/JS load.
    connect()
  }

  func setAudio(_ value: Bool) {
    guard audio != value else { return }
    audio = value
    connection?.setAudio(value)
  }

  func setMicEnabled(_ value: Bool) {
    guard micEnabled != value else { return }
    micEnabled = value
    if value {
      pendingMicOffSync = false
    } else {
      lastEmittedMicLevel = nil
    }
    syncMicToConnection()
  }

  func setMicMode(_ value: String) {
    let normalized = value == "ptt" ? "ptt" : "handsfree"
    guard micMode != normalized else { return }
    micMode = normalized
    syncMicToConnection()
  }

  func setMicTalking(_ value: Bool) {
    guard micTalking != value else { return }
    micTalking = value
    syncMicToConnection()
  }

  func setLiveVoice(_ value: Bool) {
    guard liveVoice != value else { return }
    liveVoice = value
    if !value {
      liveOverlayView?.reset()
    }
    syncLiveVoiceToConnection()
  }

  func setLiveMode(_ value: String) {
    let normalized = value == "copilot" ? "copilot" : "tutor"
    liveMode = normalized
  }

  func setLiveVoiceMode(_ value: String) {
    let normalized = value == "ptt" ? "ptt" : "handsfree"
    guard liveVoiceMode != normalized else { return }
    liveVoiceMode = normalized
    syncLiveVoiceToConnection()
  }

  func setLiveTalking(_ value: Bool) {
    guard liveTalking != value else { return }
    liveTalking = value
    syncLiveVoiceToConnection()
  }

  func setLiveBargeInToken(_ value: Int) {
    guard value != liveBargeInToken else { return }
    liveBargeInToken = value
    if value > 0 {
      triggerInstantLiveBargeIn(reason: LiveBargeInReason.emergencyStop.rawValue)
    }
  }

  func setLiveSpeechEndToken(_ value: Int) {
    guard value != liveSpeechEndToken else { return }
    liveSpeechEndToken = value
    if value > 0 {
      connection?.sendLiveBargeIn(reason: LiveBargeInReason.speechEnd.rawValue)
    }
  }

  func setLiveOverlayEpoch(_ value: Int) {
    guard value != liveOverlayEpoch else { return }
    liveOverlayEpoch = value
    liveOverlayView?.setMinimumEpoch(value)
  }

  private func syncLiveVoiceToConnection() {
    connection?.setLiveVoice(enabled: liveVoice, mode: liveVoiceMode, talking: liveTalking)
  }

  private func triggerInstantLiveBargeIn(reason: UInt8) {
    liveOverlayView?.optimisticDim()
    connection?.sendLiveBargeIn(reason: reason)
  }

  func setMicAutoSwitch(_ value: Bool) {
    guard micAutoSwitch != value else { return }
    micAutoSwitch = value
    syncMicToConnection()
  }

  func setMicInstallToken(_ value: Int) {
    guard value > 0, value != micInstallToken else { return }
    micInstallToken = value
    connection?.installMic()
  }

  private func syncMicToConnection() {
    connection?.setMic(enabled: micEnabled, mode: micMode, talking: micTalking, autoSwitch: micAutoSwitch)
  }

  private func handleNativeMicDisabled() {
    let wasEnabled = micEnabled || micTalking || lastEmittedMicLevel != nil
    micEnabled = false
    micTalking = false
    lastEmittedMicLevel = nil
    guard wasEnabled else { return }
    if controlsReady {
      pendingMicOffSync = false
      controls.syncMicDisabled(autoSwitch: micAutoSwitch)
    } else {
      pendingMicOffSync = true
    }
    var payload: [String: Any] = [
      "state": lastPictureSize != nil ? "ready" : "receiving",
      "micEnabled": false,
      "micLevel": 0.0,
    ]
    if let micStatus {
      payload["micStatus"] = micStatus
    }
    onState(payload)
  }

  private func emitReadyState(extra: [String: Any] = [:]) {
    guard active else { return }
    var payload: [String: Any] = [
      "state": lastPictureSize != nil ? "ready" : "receiving",
      "maxFps": receiverRate,
      "audioAvailable": audioAvailable,
      "micAvailable": micAvailable,
    ]
    if let size = lastPictureSize {
      payload["width"] = size.width
      payload["height"] = size.height
    }
    if let micStatus {
      payload["micStatus"] = micStatus
    }
    if let nativePath {
      payload["path"] = nativePath
    }
    if let nativeRelayed {
      payload["relayed"] = nativeRelayed
    }
    for (k, v) in extra { payload[k] = v }
    onState(payload)
  }

  func setMaxFps(_ value: Int) {
    guard [60, 120].contains(value), maxFps != value else { return }
    maxFps = value
    updateReceiverRate()
  }

  func setActive(_ value: Bool) {
    guard active != value else { return }
    active = value
    if !value {
      pauseSession(disconnectIfUnsupported: !isBackgrounded)
    } else {
      if UIApplication.shared.applicationState != .background {
        applicationBackgrounded = false
        endBackgroundKeepAlive()
      }
      resumeOrConnect()
    }
  }

  private func handleEnterBackground() {
    applicationBackgrounded = true
    applicationActive = false
    releaseHardwareKeys()
    if connection != nil { beginBackgroundKeepAlive() }
    pauseSession(disconnectIfUnsupported: false)
  }

  private func handleEnterForeground() {
    endBackgroundKeepAlive()
    applicationBackgrounded = false
    resumeOrConnect()
    syncHardwareKeyboardFocus()
  }

  private func handleBecomeActive() {
    endBackgroundKeepAlive()
    applicationActive = true
    applicationBackgrounded = false
    resumeOrConnect()
    syncHardwareKeyboardFocus()
  }

  private func pauseSession(disconnectIfUnsupported: Bool) {
    releaseHardwareKeys()
    if isFirstResponder { _ = resignFirstResponder() }
    if micEnabled || micTalking {
      handleNativeMicDisabled()
    }
    if disconnectIfUnsupported && !supportsPause {
      disconnect()
      return
    }
    guard !paused else { return }
    paused = true
    connection?.setActive(false)
    renderer?.pause()
    if supportsPause {
      controls.session(["active": false, "maxFps": receiverRate])
    }
  }

  private func resumeOrConnect() {
    guard active, !isBackgrounded, window != nil else { return }
    if let failure = deferredFailure {
      deferredFailure = nil
      onState(["state": "failed", "message": failure])
      return
    }
    if let connection {
      guard paused else { return }
      paused = false
      connection.setActive(true)
      if micEnabled {
        syncMicToConnection()
      }
      renderer?.start(fps: receiverRate)
      if supportsPause {
        controls.session(["active": true, "maxFps": receiverRate])
      }
      syncHardwareKeyboardFocus()
    } else {
      paused = false
      connect()
      syncHardwareKeyboardFocus()
    }
  }

  private func beginBackgroundKeepAlive() {
    guard backgroundTaskId == .invalid else { return }
    backgroundTaskId = UIApplication.shared.beginBackgroundTask(withName: "LinkShellScreenKeepAlive") { [weak self] in
      DispatchQueue.main.async { self?.endBackgroundKeepAlive() }
    }
  }

  private func endBackgroundKeepAlive() {
    guard backgroundTaskId != .invalid else { return }
    let taskId = backgroundTaskId
    backgroundTaskId = .invalid
    UIApplication.shared.endBackgroundTask(taskId)
  }

  private func updateReceiverRate() {
    guard connection != nil else { return }
    let desiredRate = receiverRate
    if active && !isBackgrounded && !paused { renderer?.start(fps: desiredRate) }
    // Wait for host capability negotiation before deciding whether rate changes need a reconnect.
    guard capabilitiesReceived else { return }
    guard supportsConfiguration else {
      if desiredRate != connectedRate {
        disconnect()
        connect()
      }
      return
    }
    connectedRate = desiredRate
    controls.session(["maxFps": desiredRate])
  }

  override func didMoveToWindow() {
    super.didMoveToWindow()
    if window == nil {
      releaseHardwareKeys()
      attachment?.cancel(); attachment = nil
      controls.detach()
      if isBackgrounded || (!active && supportsPause) { renderer?.pause() }
      else { disconnect() }
    } else {
      attachmentStarted = CACurrentMediaTime()
      attachControls()
      if connection == nil { connect() }
      else { resumeOrConnect() }
      syncHardwareKeyboardFocus()
    }
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    if lastLayoutBoundsSize != .zero && lastLayoutBoundsSize != bounds.size {
      let flipped = (lastLayoutBoundsSize.width > lastLayoutBoundsSize.height) != (bounds.width > bounds.height)
      if flipped {
        pictureRect = nil
        renderer?.externalContentRect = nil
        liveOverlayView?.setVideoRect(nil)
      }
    }
    lastLayoutBoundsSize = bounds.size
    if let renderer {
      renderer.frame = bounds
      sendSubviewToBack(renderer)
    }
    if let liveOverlayView {
      liveOverlayView.frame = bounds
      if let renderer {
        insertSubview(liveOverlayView, aboveSubview: renderer)
      }
    }
    attachControls()
  }

  private func attachControls() {
    guard window != nil, !url.isEmpty else { return }
    if controls.attach(in: self), controlsReady {
      attachment?.cancel(); attachment = nil
      return
    }
    guard attachment == nil else { return }
    if CACurrentMediaTime() - attachmentStarted > 5 {
      if active { onState(["state": "failed", "message": screenText(zh: "屏幕控制界面未能加载", en: "The screen controls didn't load", ja: "画面操作の UI を読み込めませんでした")]) }
      return
    }
    let next = DispatchWorkItem { [weak self] in
      self?.attachment = nil
      self?.attachControls()
    }
    attachment = next
    DispatchQueue.main.asyncAfter(deadline: .now() + 0.05, execute: next)
  }

  private var receiverRate: Int {
    let screen = window?.screen ?? UIScreen.main
    let constrained = ProcessInfo.processInfo.isLowPowerModeEnabled || ProcessInfo.processInfo.thermalState == .serious || ProcessInfo.processInfo.thermalState == .critical
    return min(maxFps, !constrained && screen.maximumFramesPerSecond >= 120 ? 120 : 60)
  }

  private func connect() {
    guard active, !isBackgrounded, window != nil, connection == nil, !url.isEmpty else { return }
    paused = false
    deferredFailure = nil
    // Connection info can ask for lightweight native UDP stats; normal playback still has
    // neither decoder instrumentation nor drawable presentation callbacks.
    let diagnostics = URLComponents(string: url)?.queryItems?.contains { $0.name == "diagnostics" && $0.value == "1" } == true
    let metrics = ScreenMetrics(enabled: diagnostics)
    let renderer = ScreenMetalView(metrics: metrics)
    self.renderer = renderer
    renderer.frame = bounds
    renderer.externalContentRect = pictureRect
    renderer.showsPointer = false
    insertSubview(renderer, at: 0)
    let overlay = liveOverlayView ?? LiveOverlayView(frame: bounds)
    overlay.frame = bounds
    overlay.setVideoRect(pictureRect)
    overlay.setMinimumEpoch(liveOverlayEpoch)
    self.liveOverlayView = overlay
    insertSubview(overlay, aboveSubview: renderer)
    let initialRate = receiverRate
    connectedRate = initialRate
    capabilitiesReceived = false
    guard let connection = ScreenConnection(url: url, maxFps: initialRate, renderer: renderer, metrics: metrics, audio: audio) else {
      renderer.removeFromSuperview(); self.renderer = nil
      onState(["state": "failed", "message": screenText(zh: "屏幕地址无效，请重新连接", en: "Invalid screen address. Reconnect", ja: "画面のアドレスが無効です。再接続してください")])
      return
    }
    self.connection = connection
    connection.onReceiving = { [weak self, weak connection] in
      DispatchQueue.main.async {
        guard let self, let connection, self.connection === connection, self.active, self.lastPictureSize == nil else { return }
        self.onState(["state": "receiving", "maxFps": self.receiverRate])
      }
    }
    connection.onAudioAvailable = { [weak self, weak connection] available in
      DispatchQueue.main.async {
        guard let self, let connection, self.connection === connection, self.audioAvailable != available else { return }
        self.audioAvailable = available
        if self.lastPictureSize != nil {
          self.emitReadyState()
        }
      }
    }
    connection.onMicAvailable = { [weak self, weak connection] available in
      DispatchQueue.main.async {
        guard let self, let connection, self.connection === connection, self.micAvailable != available else { return }
        self.micAvailable = available
        self.emitReadyState()
      }
    }
    connection.onMicStatus = { [weak self, weak connection] status in
      DispatchQueue.main.async {
        guard let self, let connection, self.connection === connection else { return }
        self.micStatus = status
        self.emitReadyState()
      }
    }
    connection.onMicLevel = { [weak self, weak connection] level in
      DispatchQueue.main.async {
        guard let self, let connection, self.connection === connection, self.active else { return }
        // Emit only lightweight level deltas (without micStatus dict) and suppress repeated silence.
        guard self.lastEmittedMicLevel != level else { return }
        self.lastEmittedMicLevel = level
        self.onState([
          "state": self.lastPictureSize != nil ? "ready" : "receiving",
          "micLevel": level,
        ])
      }
    }
    connection.onMicPermissionDenied = { [weak self, weak connection] in
      DispatchQueue.main.async {
        guard let self, let connection, self.connection === connection else { return }
        self.micEnabled = false
        self.micTalking = false
        self.emitReadyState(extra: ["micPermission": "denied"])
      }
    }
    connection.onMicDisabled = { [weak self, weak connection] in
      DispatchQueue.main.async {
        guard let self, let connection, self.connection === connection else { return }
        self.handleNativeMicDisabled()
      }
    }
    connection.onPathChanged = { [weak self, weak connection] path, relayed in
      DispatchQueue.main.async {
        guard let self, let connection, self.connection === connection else { return }
        let raw = path.rawValue
        guard self.nativePath != raw || self.nativeRelayed != relayed else { return }
        self.nativePath = raw
        self.nativeRelayed = relayed
        self.emitReadyState()
      }
    }
    renderer.onPicture = { [weak self, weak connection] size in
      guard let self, let connection, self.connection === connection else { return }
      connection.pictureArrived()
      self.lastPictureSize = size
      if self.controlsReady {
        self.controls.call("picture", ["width": size.width, "height": size.height])
      }
      self.emitReadyState()
    }
    renderer.onFailure = { [weak self, weak connection] message in
      guard let self, let connection, self.connection === connection else { return }
      let wasBackgrounded = self.isBackgrounded
      self.disconnect()
      if wasBackgrounded { return }
      if self.active { self.onState(["state": "failed", "message": message]) }
    }
    connection.onFailure = { [weak self, weak connection] message in
      DispatchQueue.main.async {
        guard let self, let connection, self.connection === connection else { return }
        let wasBackgrounded = self.isBackgrounded
        self.disconnect()
        if wasBackgrounded {
          if message == Self.screenTakenMessage || message == Self.screenIdleMessage {
            self.deferredFailure = message
          }
          return
        }
        if self.active { self.onState(["state": "failed", "message": message]) }
      }
    }
    connection.onLiveOverlayMessage = { [weak self, weak connection] message in
      DispatchQueue.main.async {
        guard let self, let connection, self.connection === connection else { return }
        self.liveOverlayView?.applyOverlayMessage(message)
      }
    }
    connection.onLiveAudioFlush = { [weak self, weak connection] _ in
      DispatchQueue.main.async {
        guard let self, let connection, self.connection === connection else { return }
        // Audio flush only cuts AI speech (already handled in ScreenConnection); preserve active sketches.
      }
    }
    connection.onLiveVoiceMessage = { [weak self, weak connection] message in
      DispatchQueue.main.async {
        guard let self, let connection, self.connection === connection else { return }
        if let active = message["active"] as? Bool {
          self.liveVoice = active
          if !active {
            self.liveTalking = false
            self.liveOverlayView?.reset()
          }
        }
        // Never overwrite `self.liveVoiceMode` from Mac's default `"handsfree"` hint: React Native
        // owns the user's explicit PTT vs handsfree choice.
        self.syncLiveVoiceToConnection()
      }
    }
    if liveVoice {
      syncLiveVoiceToConnection()
    }
    connection.onMessage = { [weak self, weak connection] message in
      DispatchQueue.main.async {
        guard let self, let connection, self.connection === connection else { return }
        if let session = message["session"] as? [String: Any], session["t"] as? String == "capabilities", session["version"] as? Int == 1 {
          self.capabilitiesReceived = true
          self.supportsConfiguration = session["configure"] as? Bool == true
          self.supportsPause = self.supportsConfiguration && session["pause"] as? Bool == true
          self.supportsPhysicalKeys = session["keys"] as? Bool == true
          let desiredRate = self.receiverRate
          if desiredRate != self.connectedRate {
            if self.supportsConfiguration {
              self.connectedRate = desiredRate
              if self.active && !self.isBackgrounded && !self.paused { self.renderer?.start(fps: desiredRate) }
              if self.controlsReady {
                self.controls.session(["maxFps": desiredRate])
              }
            } else {
              self.disconnect()
              self.connect()
              return
            }
          }
        }
        if self.controlsReady {
          self.controls.call("message", message)
        } else if message["t"] as? String == "cursor" {
          // Keep only the latest cursor sample so 120Hz cursor updates never evict critical
          // session/control/mic/privacy messages before WebView readiness.
          self.pendingCursorMessage = message
        } else {
          if self.pendingMessages.count >= 128,
             let dropIdx = self.pendingMessages.firstIndex(where: {
               $0["session"] == nil && $0["control"] == nil && $0["mic"] == nil && $0["privacy"] == nil
             }) {
            self.pendingMessages.remove(at: dropIdx)
          }
          if self.pendingMessages.count < 128 {
            self.pendingMessages.append(message)
          }
        }
      }
    }
    connection.onStats = { [weak self, weak connection] stats in
      DispatchQueue.main.async {
        guard let self, let connection, self.connection === connection else { return }
        self.latestStats = stats
        if self.controlsReady {
          self.controls.call("stats", stats)
        }
      }
    }
    renderer.start(fps: receiverRate)
    onState(["state": "connecting", "maxFps": receiverRate])
    connection.start()
    if micEnabled {
      syncMicToConnection()
    }
    if controlsReady {
      controls.call("connecting", [:])
      controls.session(["active": active, "maxFps": receiverRate])
    }
  }

  private func disconnect() {
    releaseHardwareKeys()
    if isFirstResponder { _ = resignFirstResponder() }
    endBackgroundKeepAlive()
    paused = false
    deferredFailure = nil
    connection?.stop(); connection = nil
    capabilitiesReceived = false; connectedRate = 0
    supportsConfiguration = false; supportsPause = false; supportsPhysicalKeys = false
    audioAvailable = false; micAvailable = false; micStatus = nil; lastEmittedMicLevel = nil; nativePath = nil; nativeRelayed = nil; lastPictureSize = nil
    pendingMessages.removeAll(); pendingCursorMessage = nil; pendingMicOffSync = false; latestStats = nil
    renderer?.stop(); renderer?.removeFromSuperview(); renderer = nil
    liveOverlayView?.reset(); liveOverlayView?.removeFromSuperview(); liveOverlayView = nil
  }

  /// Claims UIKit first responder without conforming to `UIKeyInput`/`UITextInput`, so hardware
  /// keyboards (Apple Universal Control, Magic Keyboard, Bluetooth) type directly into the remote
  /// desktop while touch-only iPads/iPhones never pop up the software keyboard.
  private func syncHardwareKeyboardFocus(force: Bool = false) {
    if acceptsInput && remoteControlActive && !webInputActive && window != nil {
      if force || !isFirstResponder {
        _ = becomeFirstResponder()
      }
    } else {
      releaseHardwareKeys()
      if isFirstResponder {
        _ = resignFirstResponder()
      }
    }
  }

  private func cancelHardwareRepeat() {
    repeatDelayWork?.cancel()
    repeatDelayWork = nil
    repeatTimer?.invalidate()
    repeatTimer = nil
    repeatingUsage = nil
  }

  private func releaseHardwareKeys() {
    cancelHardwareRepeat()
    guard !heldPhysicalCodes.isEmpty else { return }
    let codes = heldPhysicalCodes
    heldPhysicalCodes.removeAll()
    for code in codes {
      connection?.hardwareInput(["t": "keyup", "c": code])
    }
  }

  private func scheduleHardwareRepeat(usage: Int, payload: [String: Any]) {
    cancelHardwareRepeat()
    repeatingUsage = usage
    let work = DispatchWorkItem { [weak self] in
      guard let self, self.repeatingUsage == usage, self.acceptsHardwareKeyboard else { return }
      self.connection?.hardwareInput(payload)
      self.repeatTimer = Timer.scheduledTimer(withTimeInterval: 0.05, repeats: true) { [weak self] _ in
        guard let self, self.repeatingUsage == usage, self.acceptsHardwareKeyboard else {
          self?.cancelHardwareRepeat()
          return
        }
        self.connection?.hardwareInput(payload)
      }
    }
    repeatDelayWork = work
    DispatchQueue.main.asyncAfter(deadline: .now() + 0.4, execute: work)
  }

  private func modifierNames(from flags: UIKeyModifierFlags) -> [String] {
    var names: [String] = []
    if flags.contains(.command) { names.append("cmd") }
    if flags.contains(.control) { names.append("ctrl") }
    if flags.contains(.alternate) { names.append("alt") }
    if flags.contains(.shift) { names.append("shift") }
    return names
  }

  override func pressesBegan(_ presses: Set<UIPress>, with event: UIPressesEvent?) {
    guard acceptsHardwareKeyboard, hardwareKeysReported || isFirstResponder else {
      super.pressesBegan(presses, with: event)
      return
    }
    if liveVoice && liveMode == "copilot" && !presses.isEmpty {
      connection?.sendLiveBargeIn(reason: LiveBargeInReason.keyboard.rawValue)
    }
    var unhandled = Set<UIPress>()
    for press in presses {
      guard let key = press.key else {
        unhandled.insert(press)
        continue
      }
      let usage = Int(key.keyCode.rawValue)
      if supportsPhysicalKeys, let code = ScreenHardwareKeys.w3cCode(forUsage: usage) {
        let isRepeat = heldPhysicalCodes.contains(code)
        heldPhysicalCodes.insert(code)
        var payload: [String: Any] = ["t": "keydown", "c": code]
        if isRepeat { payload["r"] = true }
        connection?.hardwareInput(payload)
        if !ScreenHardwareKeys.isModifier(code: code) {
          scheduleHardwareRepeat(usage: usage, payload: ["t": "keydown", "c": code, "r": true])
        }
      } else if let fallback = ScreenHardwareKeys.fallbackEvent(
        usage: usage,
        characters: key.characters,
        charactersIgnoringModifiers: key.charactersIgnoringModifiers,
        modifiers: modifierNames(from: key.modifierFlags)
      ) {
        connection?.hardwareInput(fallback)
        scheduleHardwareRepeat(usage: usage, payload: fallback)
      } else if ScreenHardwareKeys.w3cCode(forUsage: usage).map(ScreenHardwareKeys.isModifier(code:)) == true {
        // Modifier press on a non-physical-key host: consume cleanly without invoking system focus UI.
        continue
      } else {
        unhandled.insert(press)
      }
    }
    if !unhandled.isEmpty {
      super.pressesBegan(unhandled, with: event)
    }
  }

  override func pressesEnded(_ presses: Set<UIPress>, with event: UIPressesEvent?) {
    handleHardwarePressEnd(presses, with: event, cancelled: false)
  }

  override func pressesCancelled(_ presses: Set<UIPress>, with event: UIPressesEvent?) {
    handleHardwarePressEnd(presses, with: event, cancelled: true)
  }

  private func handleHardwarePressEnd(_ presses: Set<UIPress>, with event: UIPressesEvent?, cancelled: Bool) {
    if liveVoice && liveMode == "copilot" && !presses.isEmpty {
      connection?.sendLiveBargeIn(reason: LiveBargeInReason.keyboard.rawValue)
    }
    var unhandled = Set<UIPress>()
    for press in presses {
      guard let key = press.key else {
        unhandled.insert(press)
        continue
      }
      let usage = Int(key.keyCode.rawValue)
      if repeatingUsage == usage {
        cancelHardwareRepeat()
      }
      if let code = ScreenHardwareKeys.w3cCode(forUsage: usage), heldPhysicalCodes.remove(code) != nil {
        connection?.hardwareInput(["t": "keyup", "c": code])
      } else if !acceptsHardwareKeyboard || !(hardwareKeysReported || isFirstResponder) {
        unhandled.insert(press)
      }
    }
    if !unhandled.isEmpty {
      if cancelled { super.pressesCancelled(unhandled, with: event) }
      else { super.pressesEnded(unhandled, with: event) }
    }
  }

  private func control(_ message: [String: Any]) {
    switch message["kind"] as? String {
    case "ready":
      guard message["version"] as? Int == 1 else { return }
      controlsReady = true
      attachment?.cancel(); attachment = nil
      if connection == nil {
        connect()
      } else {
        // Replay any early capabilities/control/cursor/picture events received while WebView booted.
        if lastPictureSize == nil {
          controls.call("connecting", [:])
        }
        controls.session(["active": active, "maxFps": receiverRate])
        let buffered = pendingMessages
        pendingMessages.removeAll()
        for item in buffered { controls.call("message", item) }
        if let cursorMsg = pendingCursorMessage {
          pendingCursorMessage = nil
          controls.call("message", cursorMsg)
        }
        if pendingMicOffSync {
          pendingMicOffSync = false
          controls.syncMicDisabled(autoSwitch: micAutoSwitch)
        }
        if let size = lastPictureSize {
          controls.call("picture", ["width": size.width, "height": size.height])
        }
        if let stats = latestStats {
          controls.call("stats", stats)
        }
      }
    case "frame":
      guard let rect = message["rect"] as? [String: Double],
            let x = rect["x"], let y = rect["y"], let width = rect["w"], let height = rect["h"],
            [x, y, width, height].allSatisfy({ $0.isFinite && abs($0) < 100_000 }), width > 0, height > 0 else { return }
      pictureRect = CGRect(x: x, y: y, width: width, height: height)
      renderer?.externalContentRect = pictureRect
      liveOverlayView?.setVideoRect(pictureRect)
    case "input":
      guard acceptsInput, let input = message["message"] as? [String: Any],
            let kind = input["t"] as? String,
            ["move", "scroll", "down", "up", "key", "text", "keydown", "keyup", "prompt"].contains(kind) else { return }
      if liveVoice && liveMode == "copilot" {
        if kind == "down" {
          connection?.sendLiveBargeIn(reason: LiveBargeInReason.touchOrMouse.rawValue)
        } else if kind == "keydown" || kind == "key" || kind == "text" {
          connection?.sendLiveBargeIn(reason: LiveBargeInReason.keyboard.rawValue)
        }
      }
      connection?.input(input, replaceable: message["replaceable"] as? Bool == true && ["move", "scroll"].contains(kind))
    case "hardwareKeys":
      hardwareKeysReported = true
      if let controlling = message["controlling"] as? Bool {
        remoteControlActive = controlling
      }
      if let webInputFocused = message["webInputFocused"] as? Bool {
        webInputActive = webInputFocused
      }
      if let panelOpen = message["panelOpen"] as? Bool {
        webPanelOpen = panelOpen
      }
      syncHardwareKeyboardFocus(force: message["focus"] as? Bool == true)
    case "signal":
      guard let signal = message["message"] as? [String: Any] else { return }
      switch signal["t"] as? String {
      case "screen.configure": connection?.configure(signal, maxFps: receiverRate)
      case "audio": if let enabled = signal["enabled"] as? Bool { setAudio(enabled) }
      case "mic":
        if let enabled = signal["enabled"] as? Bool {
          var changed = false
          if let auto = signal["autoSwitch"] as? Bool, micAutoSwitch != auto {
            micAutoSwitch = auto
            changed = true
          }
          if micEnabled != enabled {
            micEnabled = enabled
            if !enabled { lastEmittedMicLevel = nil }
            changed = true
          }
          if changed { syncMicToConnection() }
        }
      case "mic.install": connection?.installMic()
      case "control":
        if acceptsInput {
          connection?.requestControl(signal)
          if !hardwareKeysReported {
            remoteControlActive = true
            syncHardwareKeyboardFocus()
          }
        }
      case "prompt": if acceptsInput { connection?.input(signal) }
      case "activity": if acceptsInput { connection?.activity() }
      case "clipboard.read", "clipboard.write": if acceptsInput { connection?.clipboard(signal) }
      case "screen.privacy": if acceptsInput { connection?.privacy(signal) }
      default: break
      }
    case "stats": connection?.requestStats()
    default: break
    }
  }
}
