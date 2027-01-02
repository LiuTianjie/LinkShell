import AppKit
import CoreGraphics
import CoreMedia
import Foundation
import LinkShellScreen
import WebRTC

/// What the host asks for a viewer (`rtc.open`).
struct ScreenRequest {
  let viewer: String
  let iceServers: [RTCIceServer]
  /// Which display (see `Display`).
  let screen: Int
  /// The widest the picture may be; it is never wider than the display.
  let maxWidth: Int
  /// The one frame rate to send at; nil for the app's own choice, which follows what the
  /// network carries (`FrameRate`).
  let fps: Int?
  let maxFps: Int
  let codec: String
  let relayKbps: Int?
  /// The viewer's own screen, when it wants this Mac's desktop at that resolution (`ScreenMatch`).
  let match: ScreenMatch.Wanted?
  let audio: Bool
  let excludesCurrentProcessAudio: Bool

  init(viewer: String, _ message: [String: Any]) {
    self.viewer = viewer
    iceServers = ((message["iceServers"] as? [[String: Any]]) ?? []).compactMap { server in
      let urls = (server["urls"] as? [String]) ?? (server["urls"] as? String).map { [$0] } ?? []
      guard !urls.isEmpty else { return nil }
      return RTCIceServer(urlStrings: urls, username: server["username"] as? String, credential: server["credential"] as? String)
    }
    // What the gateway allows a relayed picture, in kbit/s; older hosts don't say, and the app's own share applies.
    relayKbps = (message["relayKbps"] as? Int).map { min(max($0, 300), 50_000) }
    screen = (message["screen"] as? Int) ?? 0
    maxWidth = min(max((message["maxWidth"] as? Int) ?? Tuning.defaultMaxWidth, Tuning.narrowestPicture), Tuning.widestPicture)
    fps = (message["fps"] as? Int).map { min(max($0, Tuning.fpsRange.lowerBound), Tuning.fpsRange.upperBound) }
    let ceiling = (message["maxFps"] as? Int) ?? Tuning.fullFps
    maxFps = [30, 60, 120].contains(ceiling) ? ceiling : Tuning.fullFps
    codec = (message["codec"] as? String) == "hevc" ? "hevc" : "h264"
    match = ScreenMatch.Wanted(message["match"])
    audio = (message["audio"] as? Bool) ?? false
    excludesCurrentProcessAudio = (message["excludesCurrentProcessAudio"] as? Bool) ?? false
  }
}

/// One viewer watching one display: the capture, the connection that carries it, the channels
/// beside it — the viewer's hands one way, the pointer the other — and the numbers about it.
/// Everything here happens on the main queue.
///
/// The channels:
///
///   input    ordered, reliable       viewer → app   the events of `InputEvent`: what must arrive
///   pointer  unordered, sent once    viewer → app   the same events, for the ones a later one
///                                                   replaces (`move`) or that can be missed (`scroll`)
///   cursor   unordered, sent once    app → viewer   {t:"cursor", x, y, i}: where the pointer is
///   shape    ordered, reliable       app → viewer   {t:"shape", id, png, w, h, hotX, hotY, scale,
///                                                   displayW, displayH}, then {t:"shape", id}
///
/// The pointer's picture has a channel of its own because it is a few kilobytes: more than one
/// packet. On a channel that sends once, one lost packet loses the whole message, and the
/// viewer would then be told by id of a picture it never got.
final class ScreenSession: NSObject, RTCPeerConnectionDelegate, RTCDataChannelDelegate {
  struct Options {
    /// Show the clock strip on the display while it is captured.
    var clock = false
    /// Answer the offer in this process (see `Loopback`), for a test with no viewer.
    var loopback = false
    /// Show something moving on the display while it is captured (see `MotionWindow`).
    var motion = false
  }

  let viewer: String
  var onClose: ((ScreenSession) -> Void)?
  // LinkShell Live hooks (WebRTC fallback parity).
  var onCapturerChanged: (() -> Void)?
  private let liveHookLock = NSLock()
  private var _onLiveBargeIn: ((NativeLiveBargeInReason) -> Void)?
  private var _onLiveMicPacket: ((Data) -> Void)?
  var onLiveBargeIn: ((NativeLiveBargeInReason) -> Void)? {
    get { liveHookLock.lock(); defer { liveHookLock.unlock() }; return _onLiveBargeIn }
    set { liveHookLock.lock(); _onLiveBargeIn = newValue; liveHookLock.unlock() }
  }
  var onLiveMicPacket: ((Data) -> Void)? {
    get { liveHookLock.lock(); defer { liveHookLock.unlock() }; return _onLiveMicPacket }
    set { liveHookLock.lock(); _onLiveMicPacket = newValue; liveHookLock.unlock() }
  }
  var activeCapturer: ScreenCapturer? { capturer }
  var activeDisplayID: CGDirectDisplayID { display.id }

  private static let inputQueueKey = DispatchSpecificKey<UInt8>()

  private let request: ScreenRequest
  private let options: Options
  private let link: Link
  private var display = Display.main
  /// The display made at the viewer's resolution, which the chosen one mirrors meanwhile.
  private var match: ScreenMatch?
  /// The matched display is being made: the displays are between two arrangements, so a
  /// configuration that arrives now is applied once the picture has a display.
  private var matching = false
  private var startTries = 0
  private var heldConfiguration: [String: Any]?
  private var connection: RTCPeerConnection?
  private var peerFactory: RTCPeerConnectionFactory?
  private var transceiver: RTCRtpTransceiver?
  /// Kept here: the capturer's hold on the source is weak, and libwebrtc's own is on the C++
  /// object behind it — let go of this one and the frames go nowhere.
  private var source: RTCVideoSource?
  private var capturer: ScreenCapturer?
  private let inputQueue = DispatchQueue(label: "linkshell.screen.input", qos: .userInteractive)
  private let statsLock = NSLock()
  private var cursorChannel: RTCDataChannel?
  private var shape: RTCDataChannel?
  private var audioChannel: RTCDataChannel?
  private var micChannel: RTCDataChannel?
  private var micReceiver: ScreenMicReceiver?
  private var micAutoSwitch = true
  private var channels: [RTCDataChannel] = []
  private let audioSendLock = NSLock()
  private var _audioSendingEnabled = false
  private var _audioChannelLocked: RTCDataChannel?
  private var _audioEncoderLocked: ScreenAudioEncoder?
  private var _micReceiverLocked: ScreenMicReceiver?
  private var audioEncoder: ScreenAudioEncoder?
  private var audioEnabled: Bool
  private var excludesCurrentProcessAudio: Bool
  /// Messages that came up each channel, for the numbers (protected by `statsLock`).
  private var heard: [String: Int] = [:]
  /// Input control, gate, bounds cache, and 120 Hz cursor reporting live exclusively on `inputQueue`
  /// so 250 Hz pointer/drag/key events post `CGEvent` immediately without contending on `main`.
  private var control: Control?
  private var inputClosed = false
  /// The highest number ("i") on an event applied so far (owned by `inputQueue`).
  private var newestEvent = -1
  private var cursorCount = 0
  /// The pictures of the pointer this viewer has, and the one it is showing.
  private var shapesSent: Set<String> = []
  private var shapeShown: String?
  private var statsTimer: DispatchSourceTimer?
  private var cursorTimer: DispatchSourceTimer?
  private var shapeTimer: DispatchSourceTimer?
  /// Whether a path has ever connected: once it has, a stall is handled by the disconnect
  /// timers, not by restarting ICE.
  private var everConnected = false
  /// How many times ICE has been restarted because the first attempt did not connect in time.
  private var iceRestarts = 0
  private var restartTimer: DispatchSourceTimer?
  private var said = ""
  private var strip: ClockStrip?
  private var motion: MotionWindow?
  private var stripCheck: StripCheck?
  private var loopback: Loopback?
  /// The display is kept on, and was woken, for as long as this viewer watches it.
  private var awake: Awake?
  private var closed = false
  private var configurations = ScreenConfigurationQueue()
  private var appliedConfiguration: ScreenConfiguration?
  private var inputGate = ScreenInputGate()
  private var mainInputGate = ScreenInputGate()
  private var captureGeneration = 0
  private var captureReady = false
  private var captureStarting = false
  private var offerSent = false
  private var pendingLocalCandidates: [RTCIceCandidate] = []
  private var remoteDescriptionSet = false
  private var pendingRemoteCandidates: [RTCIceCandidate] = []
  private var cachedBounds: (id: CGDirectDisplayID, rect: CGRect, at: TimeInterval) = (0, .zero, 0)

  private var bytes = Rate()
  private var encodeTime = Rate()
  private var quantizers = Rate()
  private var encodedFrames = Rate()
  private var sendDelay = Rate()
  private var packetsSent = Rate()
  private var size = (width: 0, height: 0)
  /// The frame rate in force, why it last changed, and what changes it (nothing, when the host
  /// named the rate).
  private var frameRate: Int
  private var frameRateReason: String?
  private var steps: FrameRate?
  /// The most the track may send for now, in bits a second, where that is not the frame rate's
  /// ceiling: the second after the rate went up (`change`).
  private var eased: Int?
  /// The floor under the bandwidth estimate while the video is on the local network.
  private var lanFloor = LanFloor()
  private var roundTrips = Rate()
  private var roundTripCount = Rate()
  /// The path last written to the log, so a viewer's log says which one its video took.
  private var pathSaid: String?
  /// The chosen pair goes through a TURN relay: the picture is held to the relay's share, and the host
  /// is told, since it ends a relayed picture no one uses.
  private var relayed = false
  /// When the host was last told someone used the picture: the channels carrying it bypass the host.
  private var activitySaid: TimeInterval = 0
  /// Local addresses on a virtual interface (container bridges and the like): a host candidate
  /// on one of these reaches no phone, so it is not offered. Read once, when the session starts.
  private var virtualAddresses: Set<String> = []
  /// Host candidates dropped for being on a virtual interface, for the log.
  private var droppedCandidates = 0

  init(request: ScreenRequest, options: Options, link: Link) {
    self.request = request
    self.options = options
    self.link = link
    viewer = request.viewer
    frameRate = request.fps ?? Tuning.fullFps
    audioEnabled = request.audio
    excludesCurrentProcessAudio = request.excludesCurrentProcessAudio
    super.init()
    inputQueue.setSpecific(key: Self.inputQueueKey, value: 1)
  }

  // MARK: Life

  func start() {
    // Asking ScreenCaptureKit without the permission makes the system ask the user: don't.
    guard Permissions.recording() else { return fail(Permissions.notRecording) }
    guard let chosen = Display.at(request.screen) else {
      // A viewer that comes as another leaves, on a Mac with no screen: the display made for the
      // one that left is on its way out and the system's stand-in is not back yet.
      if request.screen == 0, startTries < 20 {
        startTries += 1
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.15) { [weak self] in
          guard let self, !self.closed else { return }
          self.start()
        }
        return
      }
      return fail("there is no display \(request.screen)")
    }
    if let wanted = request.match, let size = ScreenMatch.size(for: wanted, watching: chosen.bounds.size) {
      let link = self.link
      matching = true
      // Overlap PeerConnection creation, SDP offer and ICE gathering with virtual-display setup
      // so the WebRTC transport connects while ScreenMatch arranges the desktop.
      prepareConnection(for: chosen)
      ScreenMatch.begin(watching: chosen.id, size: size, hz: Double(request.maxFps), log: { link.log($0) }) { [weak self] match in
        guard let self, !self.closed else { match?.end(); return }
        self.match = match
        self.matching = false
        // Unmatched, the display is looked up again: on a Mac with no screen it has a new number.
        guard let display = match == nil ? Display.at(self.request.screen) : self.shown(chosen) else {
          return self.fail("there is no display \(self.request.screen)")
        }
        self.startCapture(on: display)
        if let held = self.heldConfiguration { self.heldConfiguration = nil; self.configure(held) }
      }
      return
    }
    prepareConnection(for: chosen)
    startCapture(on: chosen)
  }

  /// The display the picture is of: the one matched to the viewer, for the display that mirrors it.
  private func shown(_ display: Display) -> Display {
    guard let match, match.physical == display.id, match.displayID != 0 else { return display }
    return Display(id: match.displayID)
  }

  /// Refresh rate of `display`, preserving `ScreenMatch`'s requested refresh rate when `NSScreen`
  /// hasn't caught up with a newly created virtual display yet.
  private func displayRefreshRate(for display: Display) -> Int {
    let overrideHz = (match?.displayID == display.id) ? (match?.refreshRate ?? 0) : 0
    return max(display.refreshRate, overrideHz)
  }

  private func displayBounds(for id: CGDirectDisplayID) -> CGRect {
    let now = ProcessInfo.processInfo.systemUptime
    if cachedBounds.id == id, now - cachedBounds.at < 0.5, cachedBounds.rect.width > 1, cachedBounds.rect.height > 1 {
      return cachedBounds.rect
    }
    let rect = CGDisplayBounds(id)
    cachedBounds = (id, rect, now)
    return rect
  }

  private func prepareConnection(for initialDisplay: Display) {
    self.display = initialDisplay
    awake = Awake()
    size = initialDisplay.pictureSize(maxWidth: request.maxWidth)
    if request.fps == nil {
      frameRate = Tuning.fullRate(viewer: request.maxFps, display: displayRefreshRate(for: initialDisplay))
      if frameRate > 30 {
        steps = FrameRate(full: frameRate, reduced: frameRate > 60 ? 60 : 30, lowest: 30)
      }
    }

    // A retained connection may later move to a 120 Hz display or raise its receiver ceiling.
    let factory = Engine.screenFactory(maximumFrameRate: Tuning.fpsRange.upperBound)
    peerFactory = factory
    virtualAddresses = Networks.virtualAddresses()
    let configuration = RTCConfiguration()
    configuration.sdpSemantics = .unifiedPlan
    configuration.iceServers = request.iceServers
    configuration.bundlePolicy = .maxBundle
    configuration.rtcpMuxPolicy = .require
    // A phone changes network (Wi-Fi to cellular) without the connection being made again.
    configuration.continualGatheringPolicy = .gatherContinually
    // Link-local interfaces (awdl, llw, 169.254, fe80) reach no phone: not worth a candidate pair.
    configuration.disableLinkLocalNetworks = true
    configuration.shouldPruneTurnPorts = true
    configuration.shouldPresumeWritableWhenFullyRelayed = false
    configuration.iceCandidatePoolSize = 0
    configuration.rtcpVideoReportIntervalMs = 200
    configuration.enableDscp = true
    if let certificate = Engine.certificate {
      configuration.certificate = certificate
    }
    let constraints = RTCMediaConstraints(mandatoryConstraints: nil, optionalConstraints: nil)
    guard let connection = factory.peerConnection(with: configuration, constraints: constraints, delegate: self) else {
      return fail("the peer connection could not be made")
    }
    self.connection = connection

    // The picture.
    let source = factory.videoSource(forScreenCast: true)
    self.source = source
    let track = factory.videoTrack(with: source, trackId: "screen")
    let encoding = RTCRtpEncodingParameters()
    apply(to: encoding)
    let sending = RTCRtpTransceiverInit()
    sending.direction = .sendOnly
    sending.streamIds = ["screen"]
    sending.sendEncodings = [encoding]
    guard let transceiver = connection.addTransceiver(with: track, init: sending) else { return fail("the video could not be added") }
    self.transceiver = transceiver

    let capabilities = factory.rtpSenderCapabilities(forKind: kRTCMediaStreamTrackKindVideo).codecs
    let preferred = Codecs.preferences(request.codec, from: capabilities)
    if !preferred.found { link.log("\(request.codec) can't be encoded by this build of libwebrtc: offering H.264") }
    do {
      try transceiver.setCodecPreferences(preferred.codecs, error: ())
    } catch {
      link.log("codec preferences were not taken: \(error.localizedDescription)")
    }

    setParameters { $0.degradationPreference = NSNumber(value: Tuning.degradation.rawValue) }
    let hasTurn = request.iceServers.contains { server in
      server.urlStrings.contains { url in
        let lower = url.lowercased()
        return lower.hasPrefix("turn:") || lower.hasPrefix("turns:")
      }
    }
    let initialBitrate = hasTurn
      ? min(Tuning.startBitrate, max(1_500_000, (request.relayKbps ?? Tuning.relayKbps) * 1000))
      : Tuning.startBitrate
    _ = connection.setBweMinBitrateBps(nil, currentBitrateBps: NSNumber(value: initialBitrate), maxBitrateBps: nil)

    // The channels beside it.
    let reliable = RTCDataChannelConfiguration()
    let lossy = RTCDataChannelConfiguration()
    lossy.isOrdered = false
    lossy.maxRetransmits = 0
    for (label, delivery) in [("input", reliable), ("pointer", lossy), ("cursor", lossy), ("shape", reliable), ("audio", lossy), ("mic", lossy)] {
      guard let channel = connection.dataChannel(forLabel: label, configuration: delivery) else { continue }
      channel.delegate = self
      channels.append(channel)
      if label == "cursor" {
        inputQueue.async { [weak self] in
          guard let self, !self.inputClosed else { return }
          self.cursorChannel = channel
        }
      }
      if label == "shape" { shape = channel }
      if label == "audio" {
        audioChannel = channel
        audioSendLock.lock()
        _audioChannelLocked = channel
        audioSendLock.unlock()
      }
      if label == "mic" {
        micChannel = channel
      }
    }
    let receiver = ScreenMicReceiver(manager: .shared, outputEnabled: !options.loopback, log: { [weak self] msg in
      self?.link.log(msg)
    })
    receiver.onStatusChanged = { [weak self] status in
      guard let self, !self.closed else { return }
      self.emitMicStatus(status)
    }
    micReceiver = receiver
    audioSendLock.lock()
    _micReceiverLocked = receiver
    audioSendLock.unlock()
    emitMicStatus(receiver.currentStatus())

    if options.loopback {
      loopback = Loopback(viewer: viewer, link: link, readClock: options.clock) { [weak self] candidate in
        guard let self else { return }
        if Launch.has("--loopback-network") {
          self.link.emit(["t": "rtc.loopback.ice", "v": self.viewer, "candidate": candidate.sdp, "sdpMid": candidate.sdpMid ?? NSNull(), "sdpMLineIndex": Int(candidate.sdpMLineIndex)])
        } else {
          self.connection?.add(candidate) { _ in }
        }
      }
    }

    offer()
    startTimers()
  }

  private func startCapture(on display: Display) {
    guard !closed, let source else { return }
    self.display = display
    let initialBounds = CGDisplayBounds(display.id)
    let initialBoundsAt = ProcessInfo.processInfo.systemUptime
    Keys.warmLayout()
    appliedConfiguration = ScreenConfiguration(requestId: 0, screen: request.screen, maxWidth: request.maxWidth, maxFps: request.maxFps, paused: false)
    size = display.pictureSize(maxWidth: request.maxWidth)
    if request.fps == nil {
      frameRate = Tuning.fullRate(viewer: request.maxFps, display: displayRefreshRate(for: display))
      steps = frameRate > 30 ? FrameRate(full: frameRate, reduced: frameRate > 60 ? 60 : 30, lowest: 30) : nil
    }
    setParameters()
    if connection?.connectionState == .connected {
      // Detect path / TURN relay cap immediately if ICE finished while ScreenMatch was arranging.
      probeConnectedPath()
    }
    // The viewer's hands are on the display it is shown, wherever that display is moved to.
    let displayID = display.id
    inputQueue.async { [weak self] in
      guard let self, !self.inputClosed else { return }
      self.cachedBounds = (displayID, initialBounds, initialBoundsAt)
      self.control = Control(
        id: self.viewer,
        link: self.link,
        bounds: { [weak self] in self?.displayBounds(for: displayID) ?? CGDisplayBounds(displayID) },
        everyPosition: { [weak self] x, y in self?.sendCursor(x, y) }
      )
    }

    let capturer = ScreenCapturer(delegate: source)
    self.capturer = capturer
    onCapturerChanged?()
    captureStarting = true
    captureReady = false

    if options.clock, let screen = display.screen {
      let strip = ClockStrip(screen: screen)
      strip.show()
      self.strip = strip
      let check = StripCheck()
      stripCheck = check
      capturer.onPicture = { buffer, displayed in check.add(buffer, displayed: displayed) }
    }
    if options.motion, let screen = display.screen {
      motion = MotionWindow(screen: screen)
      motion?.show()
    }

    capturer.onStop = { [weak self, weak capturer] reason in
      DispatchQueue.main.async {
        guard let self, let capturer, self.capturer === capturer else { return }
        self.fail("the capture stopped: \(reason)")
      }
    }
    let rate = steps.map { "\($0.full) fps, \($0.reduced) while that is not carried" } ?? "\(frameRate) fps"
    if audioEnabled { attachAudio(to: capturer) }
    capturer.start(
      display: display,
      width: size.width,
      height: size.height,
      fps: frameRate,
      audio: audioEnabled,
      excludesCurrentProcessAudio: excludesCurrentProcessAudio,
      allowCachedContent: match == nil
    ) { [weak self] error in
      DispatchQueue.main.async {
        guard let self, !self.closed, self.capturer === capturer, !self.configurations.busy else { return }
        self.captureStarting = false
        if let error { return self.fail("the screen could not be captured: \(error)") }
        self.captureReady = true
        self.link.log("capturing display \(display.id) (\(display.pixelWidth)×\(display.pixelHeight)) as \(self.size.width)×\(self.size.height) at \(rate)")
        self.inputQueue.async { [weak self] in self?.control?.reportAfresh() }
        self.reportShape()
        if self.connection?.connectionState == .connected {
          if !self.mainInputGate.suspended { capturer.resendLatest() }
          self.probeConnectedPath()
        }
      }
    }
  }

  func close(drainInput: Bool = false) {
    guard !closed else { return }
    closed = true
    let closeCallback = onClose
    onClose = nil
    match?.end()
    match = nil
    // Still being made for this viewer: it must not come up after the viewer has gone.
    if matching { ScreenMatch.current?.end() }
    captureGeneration += 1
    configurations.cancel()
    mainInputGate.suspended = true
    awake = nil
    statsTimer?.cancel()
    statsTimer = nil
    shapeTimer?.cancel()
    shapeTimer = nil
    restartTimer?.cancel()
    restartTimer = nil
    pendingLocalCandidates.removeAll()
    pendingRemoteCandidates.removeAll()
    offerSent = false
    remoteDescriptionSet = false
    // The viewer left: nothing stays pressed. When the host disconnects (`drainInput: true`),
    // drain synchronously on `inputQueue` before `exit(0)` so held keys/buttons are always released.
    let cleanupInput = { [self] in
      self.inputClosed = true
      self.inputGate.suspended = true
      self.cursorTimer?.cancel()
      self.cursorTimer = nil
      self.control?.releaseAll()
      self.control = nil
      self.cursorChannel = nil
    }
    if drainInput {
      if DispatchQueue.getSpecific(key: Self.inputQueueKey) != nil {
        cleanupInput()
      } else {
        inputQueue.sync(execute: cleanupInput)
      }
    } else {
      inputQueue.async { [weak self] in
        guard let self else { return }
        self.inputClosed = true
        self.inputGate.suspended = true
        self.cursorTimer?.cancel()
        self.cursorTimer = nil
        self.control?.releaseAll()
        self.control = nil
        self.cursorChannel = nil
      }
    }
    audioSendLock.lock()
    _audioSendingEnabled = false
    _audioChannelLocked = nil
    _audioEncoderLocked = nil
    _micReceiverLocked = nil
    audioSendLock.unlock()
    audioEncoder?.onPacket = nil
    audioEncoder = nil
    micReceiver?.onStatusChanged = nil
    micReceiver?.stop()
    micReceiver = nil
    capturer?.stop()
    source = nil
    strip?.hide()
    motion?.hide()
    loopback?.close()
    channels.forEach { $0.delegate = nil }
    connection?.delegate = nil
    connection?.close()
    connection = nil
    channels.removeAll()
    shape = nil
    audioChannel = nil
    micChannel = nil
    transceiver = nil
    capturer = nil
    loopback = nil
    peerFactory = nil
    closeCallback?(self)
  }

  /// Dynamically toggles system audio capture and `"audio"` DataChannel transmission without recreating the PeerConnection.
  func setAudio(_ enabled: Bool, excludesCurrentProcessAudio: Bool? = nil) {
    guard !closed else { return }
    audioEnabled = enabled
    if let excludesCurrentProcessAudio {
      self.excludesCurrentProcessAudio = excludesCurrentProcessAudio
    }
    if enabled {
      if let capturer { attachAudio(to: capturer) }
      else {
        audioSendLock.lock()
        _audioSendingEnabled = true
        audioSendLock.unlock()
      }
    } else {
      audioSendLock.lock()
      _audioSendingEnabled = false
      _audioEncoderLocked?.reset()
      audioSendLock.unlock()
    }
    capturer?.setAudio(enabled, excludesCurrentProcessAudio: self.excludesCurrentProcessAudio) { [weak self] error in
      if let error {
        DispatchQueue.main.async {
          self?.link.log("audio toggle failed: \(error)")
        }
      }
    }
  }

  /// Enables or disables virtual microphone passthrough for this viewer without renegotiating WebRTC.
  func setMic(_ enabled: Bool, autoSwitch: Bool? = nil) {
    guard !closed else { return }
    if let autoSwitch { micAutoSwitch = autoSwitch }
    micReceiver?.setEnabled(enabled, autoSwitch: micAutoSwitch)
  }

  /// Pushes fresh virtual microphone driver/routing status (e.g. after driver installation completes).
  func broadcastMicStatus(error: String? = nil) {
    guard !closed else { return }
    var status = micReceiver?.currentStatus() ?? VirtualMicManager.shared.statusDictionary(active: false, autoSwitch: micAutoSwitch)
    if let error, !error.isEmpty { status["error"] = error }
    emitMicStatus(status)
  }

  private func emitMicStatus(_ status: [String: Any]) {
    var payload = status
    payload["t"] = "mic.status"
    payload["v"] = viewer
    link.emit(payload)
  }

  private func attachAudio(to capturer: ScreenCapturer) {
    let encoder: ScreenAudioEncoder
    if let existing = audioEncoder {
      existing.reset()
      encoder = existing
    } else {
      encoder = ScreenAudioEncoder(preferOpus: true)
      audioEncoder = encoder
    }
    encoder.onPacket = { [weak self] packet in
      self?.sendAudioPacket(packet)
    }
    audioSendLock.lock()
    _audioEncoderLocked = encoder
    _audioSendingEnabled = true
    audioSendLock.unlock()
    capturer.onAudio = { [weak self] sampleBuffer in
      self?.handleCapturedAudio(sampleBuffer)
    }
  }

  private func handleCapturedAudio(_ sampleBuffer: CMSampleBuffer) {
    audioSendLock.lock()
    let active = _audioSendingEnabled
    let encoder = _audioEncoderLocked
    audioSendLock.unlock()
    guard active, let encoder else { return }
    encoder.append(sampleBuffer: sampleBuffer)
  }

  private func sendAudioPacket(_ packet: Data) {
    audioSendLock.lock()
    let active = _audioSendingEnabled
    let channel = _audioChannelLocked
    audioSendLock.unlock()
    guard active, let channel, channel.readyState == .open else { return }
    guard channel.bufferedAmount < 262_144 else { return }
    channel.sendData(RTCDataBuffer(data: packet, isBinary: true))
  }

  /// Replaces only the capture. The negotiated track, channels and ICE path remain in place.
  func configure(_ message: [String: Any]) {
    guard !closed else { return }
    if matching { heldConfiguration = message; return }
    guard let configuration = ScreenConfiguration(message, defaultMaxFps: appliedConfiguration?.maxFps ?? request.maxFps),
          Display.at(configuration.screen) != nil else {
      link.emit(["t": "rtc.configure.error", "v": viewer, "requestId": message["requestId"] ?? NSNull(), "message": "屏幕配置无效，或所选显示器已断开"])
      return
    }
    if !configurations.busy, (captureReady || captureStarting), !mainInputGate.suspended, let appliedConfiguration,
       configuration.sameStream(as: appliedConfiguration), let target = Display.at(configuration.screen).map(shown),
       target.id == display.id, target.pictureSize(maxWidth: configuration.maxWidth) == size {
      // Same capture stream (even if `maxFps` settled from initial 120 -> 60 on a 60 Hz display or
      // the user toggled 30/60/120 fps): update frame rate in-place without tearing down SCStream.
      if configuration.maxFps != appliedConfiguration.maxFps {
        let nextRate = request.fps ?? Tuning.fullRate(viewer: configuration.maxFps, display: displayRefreshRate(for: display))
        // Always refresh `steps` so a lowered maxFps cap cannot probe back above the new limit.
        steps = request.fps == nil && nextRate > 30 ? FrameRate(full: nextRate, reduced: nextRate > 60 ? 60 : 30, lowest: 30) : nil
        if nextRate != frameRate {
          frameRate = nextRate
          eased = nil
          capturer?.setRate(frameRate) { _ in }
          setParameters()
        }
      }
      mainInputGate.apply(configuration)
      inputQueue.async { [weak self] in
        guard let self, !self.inputClosed else { return }
        self.control?.releaseAll()
        self.inputGate.apply(configuration)
      }
      self.appliedConfiguration = configuration
      configured(configuration)
      return
    }
    configurations.enqueue(configuration)
    mainInputGate.suspended = true
    inputQueue.async { [weak self] in
      guard let self, !self.inputClosed else { return }
      self.inputGate.suspended = true
      self.control?.releaseAll()
    }
    if configuration.paused {
      awake = nil
      micReceiver?.setEnabled(false)
    }
    // Cancel an in-flight start now; waiting for its callback could begin recording after pause.
    if configurations.busy { capturer?.stop() }
    applyNextConfiguration()
  }

  private func applyNextConfiguration() {
    guard !closed, let work = configurations.begin() else { return }
    captureGeneration += 1
    captureReady = false
    captureStarting = false
    let previous = capturer
    capturer = nil
    onCapturerChanged?()
    previous?.onStop = nil
    previous?.onPicture = nil
    previous?.onAudio = nil
    strip?.hide(); strip = nil
    motion?.hide(); motion = nil
    stripCheck = nil
    let stopped: (String?) -> Void = { [weak self] error in
      DispatchQueue.main.async {
        guard let self, !self.closed else { return }
        if let error {
          self.capturer = previous
          self.finishConfiguration(work, error: "屏幕捕获未能暂停：\(error)")
          return
        }
        guard self.configurations.isCurrent(work) else {
          self.configurations.finish(work)
          self.applyNextConfiguration()
          return
        }
        self.beginCapture(work)
      }
    }
    if let previous { previous.stop(done: stopped) } else { stopped(nil) }
  }

  private func beginCapture(_ work: ScreenConfigurationQueue.Work) {
    let configuration = work.configuration
    guard let display = Display.at(configuration.screen).map(shown), let source else {
      return finishConfiguration(work, error: "所选显示器已断开")
    }
    self.display = display
    let nextBounds = CGDisplayBounds(display.id)
    let nextBoundsAt = ProcessInfo.processInfo.systemUptime
    Keys.warmLayout()
    size = display.pictureSize(maxWidth: configuration.maxWidth)
    frameRate = request.fps ?? Tuning.fullRate(viewer: configuration.maxFps, display: displayRefreshRate(for: display))
    steps = request.fps == nil && frameRate > 30 ? FrameRate(full: frameRate, reduced: frameRate > 60 ? 60 : 30, lowest: 30) : nil
    frameRateReason = nil
    eased = nil
    bytes = Rate(); encodeTime = Rate(); quantizers = Rate(); encodedFrames = Rate()
    sendDelay = Rate(); packetsSent = Rate()
    setParameters()
    // Control caches its bounds as well as its display lookup; recreate both together on `inputQueue`.
    let displayID = display.id
    inputQueue.async { [weak self] in
      guard let self, !self.inputClosed else { return }
      self.newestEvent = -1
      self.cachedBounds = (displayID, nextBounds, nextBoundsAt)
      self.control = Control(
        id: self.viewer,
        link: self.link,
        bounds: { [weak self] in self?.displayBounds(for: displayID) ?? CGDisplayBounds(displayID) },
        everyPosition: { [weak self] x, y in self?.sendCursor(x, y) }
      )
    }
    shapesSent.removeAll()
    shapeShown = nil
    if configuration.paused {
      awake = nil
      finishConfiguration(work)
      return
    }
    guard Permissions.recording() else { return finishConfiguration(work, error: "电脑还没有允许 LinkShell 录制屏幕") }
    awake = Awake()
    let capturer = ScreenCapturer(delegate: source)
    self.capturer = capturer
    onCapturerChanged?()
    captureStarting = true
    let generation = captureGeneration
    if options.clock, let screen = display.screen {
      let strip = ClockStrip(screen: screen)
      strip.show()
      self.strip = strip
      let check = StripCheck()
      stripCheck = check
      capturer.onPicture = { buffer, displayed in check.add(buffer, displayed: displayed) }
    }
    if options.motion, let screen = display.screen {
      motion = MotionWindow(screen: screen)
      motion?.show()
    }
    capturer.onStop = { [weak self, weak capturer] reason in
      DispatchQueue.main.async {
        guard let self, let capturer, !self.closed, self.captureGeneration == generation, self.capturer === capturer else { return }
        if self.configurations.busy { self.finishConfiguration(work, error: "屏幕捕获已停止：\(reason)") }
        else { self.fail("the capture stopped: \(reason)") }
      }
    }
    if audioEnabled {
      attachAudio(to: capturer)
    } else {
      audioSendLock.lock()
      _audioSendingEnabled = false
      audioSendLock.unlock()
    }
    capturer.start(
      display: display,
      width: size.width,
      height: size.height,
      fps: frameRate,
      audio: audioEnabled,
      excludesCurrentProcessAudio: excludesCurrentProcessAudio
    ) { [weak self, weak capturer] error in
      DispatchQueue.main.async {
        guard let self, let capturer, !self.closed, self.captureGeneration == generation, self.capturer === capturer else { return }
        self.finishConfiguration(work, error: error.map { "屏幕捕获失败：\($0)" })
      }
    }
  }

  private func finishConfiguration(_ work: ScreenConfigurationQueue.Work, error: String? = nil) {
    if configurations.isCurrent(work) {
      captureStarting = false
      if let error {
        awake = nil
        link.emit(["t": "rtc.configure.error", "v": viewer, "requestId": work.configuration.requestId, "message": error])
      } else {
        appliedConfiguration = work.configuration
        captureReady = !work.configuration.paused
        mainInputGate.apply(work.configuration)
        let applied = work.configuration
        inputQueue.async { [weak self] in
          guard let self, !self.inputClosed else { return }
          self.inputGate.apply(applied)
          self.control?.reportAfresh()
        }
        reportShape()
        configured(work.configuration)
      }
    }
    configurations.finish(work)
    applyNextConfiguration()
  }

  private func configured(_ configuration: ScreenConfiguration) {
    var message: [String: Any] = ["t": "rtc.configured", "v": viewer, "requestId": configuration.requestId,
                                  "screen": configuration.screen, "width": size.width, "height": size.height,
                                  "maxFps": configuration.maxFps, "paused": configuration.paused]
    if let generation = mainInputGate.generation { message["generation"] = generation }
    if options.loopback {
      let bounds = CGDisplayBounds(display.id)
      message["controlBounds"] = ["x": bounds.minX, "y": bounds.minY, "width": bounds.width, "height": bounds.height]
    }
    link.emit(message)
  }

  // MARK: Signalling

  func answer(_ sdp: String) {
    connection?.setRemoteDescription(RTCSessionDescription(type: .answer, sdp: sdp)) { [weak self] error in
      DispatchQueue.main.async {
        guard let self, !self.closed else { return }
        if let error { return self.fail("the answer was not taken: \(error.localizedDescription)") }
        self.remoteDescriptionSet = true
        if !self.pendingRemoteCandidates.isEmpty {
          let queued = self.pendingRemoteCandidates
          self.pendingRemoteCandidates.removeAll()
          for candidate in queued {
            self.connection?.add(candidate) { [weak self] error in
              if let error { self?.link.log("a candidate was not taken: \(error.localizedDescription)") }
            }
          }
        }
        self.describe()
      }
    }
  }

  func candidate(_ message: [String: Any]) {
    guard let sdp = message["candidate"] as? String, !sdp.isEmpty else { return }
    let candidate = RTCIceCandidate(sdp: sdp, sdpMLineIndex: Int32((message["sdpMLineIndex"] as? Int) ?? 0), sdpMid: message["sdpMid"] as? String)
    // Buffer remote ICE candidates arriving before `setRemoteDescription(answer)` completes (common
    // with `iceCandidatePoolSize > 0` on receivers) so pooled LAN host pairs are never dropped.
    if remoteDescriptionSet, let connection {
      connection.add(candidate) { [weak self] error in
        if let error { self?.link.log("a candidate was not taken: \(error.localizedDescription)") }
      }
    } else if pendingRemoteCandidates.count < 128 {
      pendingRemoteCandidates.append(candidate)
    }
  }

  /// A network tool supplies candidates for its local UDP proxy instead of the direct path.
  func candidateForLoopback(_ message: [String: Any]) {
    guard options.loopback, Launch.has("--loopback-network"), let sdp = message["candidate"] as? String else { return }
    loopback?.add(RTCIceCandidate(sdp: sdp, sdpMLineIndex: Int32((message["sdpMLineIndex"] as? Int) ?? 0), sdpMid: message["sdpMid"] as? String))
  }

  /// Waits for the first attempt to connect; if it hasn't by `iceRestartAfter`, restarts ICE and
  /// re-offers, up to `iceRestartLimit` times. A stall often clears on a fresh gathering (the
  /// browser viewer reconnected within seconds after the old 25 s give-up), and this spares the
  /// viewer that wait. Once a path connects the timer is cancelled; it never runs under loopback.
  private func scheduleRestart() {
    guard !options.loopback, iceRestarts < Tuning.iceRestartLimit else { return }
    restartTimer?.cancel()
    let timer = DispatchSource.makeTimerSource(queue: .main)
    timer.schedule(deadline: .now() + Tuning.iceRestartAfter)
    timer.setEventHandler { [weak self] in
      guard let self, !self.closed, !self.everConnected, let connection = self.connection else { return }
      self.iceRestarts += 1
      self.remoteDescriptionSet = false
      self.link.log("no path yet after \(Int(Tuning.iceRestartAfter)) s: restarting ICE (attempt \(self.iceRestarts))")
      connection.restartIce()
      self.offer()
    }
    timer.resume()
    restartTimer = timer
  }

  /// Triggers an in-place ICE restart offer when the viewer verified a better direct route while
  /// this WebRTC session was riding TURN, keeping the live media track running during renegotiation.
  func reprobeDirect() {
    guard !closed, !options.loopback, everConnected, remoteDescriptionSet, let connection,
          connection.signalingState == .stable else { return }
    remoteDescriptionSet = false
    link.log("reprobing direct WebRTC path via ICE restart")
    connection.restartIce()
    offer()
  }

  private func offer() {
    guard let connection else { return }
    offerSent = false
    let isRenegotiation = everConnected
    scheduleRestart()
    let constraints = RTCMediaConstraints(mandatoryConstraints: nil, optionalConstraints: nil)
    connection.offer(for: constraints) { [weak self] description, error in
      guard let description else {
        DispatchQueue.main.async {
          guard let self, !self.closed else { return }
          if isRenegotiation {
            self.remoteDescriptionSet = true
            self.link.log("ICE-restart offer skipped: \(error?.localizedDescription ?? "unknown")")
            return
          }
          self.fail("no offer: \(error?.localizedDescription ?? "unknown")")
        }
        return
      }
      connection.setLocalDescription(description) { error in
        DispatchQueue.main.async {
          guard let self, !self.closed else { return }
          if let error {
            if isRenegotiation {
              self.remoteDescriptionSet = true
              self.link.log("ICE-restart local description skipped: \(error.localizedDescription)")
              return
            }
            return self.fail("the offer was not set: \(error.localizedDescription)")
          }
          self.link.emit(["t": "rtc.offer", "v": self.viewer, "sdp": description.sdp])
          self.offerSent = true
          if !self.pendingLocalCandidates.isEmpty {
            let queued = self.pendingLocalCandidates
            self.pendingLocalCandidates.removeAll()
            for candidate in queued { self.emitLocalCandidate(candidate) }
          }
          self.loopback?.answer(description.sdp) { [weak self] sdp in self?.answer(sdp) }
        }
      }
    }
  }

  private func emitLocalCandidate(_ candidate: RTCIceCandidate) {
    link.emit(["t": "rtc.ice", "v": viewer, "candidate": candidate.sdp, "sdpMid": candidate.sdpMid ?? NSNull(), "sdpMLineIndex": Int(candidate.sdpMLineIndex)])
    if !Launch.has("--loopback-network") { loopback?.add(candidate) }
  }

  /// What was agreed, for the log: the things that decide latency and can't be seen in the numbers.
  private func describe() {
    guard let transceiver else { return }
    let extensions = transceiver.negotiatedHeaderExtensions.filter { $0.direction != .stopped }.map(\.uri)
    let playout = extensions.contains { $0.hasSuffix("playout-delay") }
    let parameters = transceiver.sender.parameters
    let codec = parameters.codecs.first
    let encoding = parameters.encodings.first
    let degradation = parameters.degradationPreference.flatMap { RTCDegradationPreference(rawValue: $0.intValue) }
    link.log(
      "agreed: \(codec?.name ?? "?") \(codec?.parameters["profile-level-id"] as? String ?? ""), playout-delay extension \(playout ? "kept" : "dropped by the answer")"
        + (Engine.playoutDelay ? "" : " (not sent: --no-playout-delay)")
        + ", max \(encoding?.maxBitrateBps?.intValue ?? 0) bit/s, max \(encoding?.maxFramerate?.intValue ?? 0) fps, degradation \(degradation.map(Self.name) ?? "default")"
    )
  }

  /// The most the track may send now: the frame rate's ceiling (or the eased one), and no more than
  /// the relay's share while it goes through one.
  private var ceiling: Int {
    let base = eased ?? Tuning.maxBitrate(width: size.width, height: size.height, fps: frameRate)
    return relayed ? min(base, (request.relayKbps ?? Tuning.relayKbps) * 1000) : base
  }

  private func apply(to encoding: RTCRtpEncodingParameters) {
    encoding.maxBitrateBps = NSNumber(value: ceiling)
    encoding.maxFramerate = NSNumber(value: frameRate)
    encoding.networkPriority = Tuning.networkPriority
  }

  /// The sender's parameters as they should now be, with whatever else `also` wants of them.
  private func setParameters(_ also: (RTCRtpParameters) -> Void = { _ in }) {
    guard let sender = transceiver?.sender else { return }
    let parameters = sender.parameters
    parameters.encodings.forEach(apply(to:))
    also(parameters)
    sender.parameters = parameters
  }

  /// Another frame rate, and the ceiling that goes with it, from the next frame on: the capture
  /// goes on, the encoder stays as it is, and nothing is negotiated. `sending`: the bits a
  /// second it sends.
  private func change(to rate: Int, because reason: String, sending: Double?) {
    link.log("frame rate \(frameRate) → \(rate): \(reason)")
    let lower = rate < frameRate
    frameRate = rate
    frameRateReason = reason
    if lower {
      eased = nil
    } else {
      // The higher rate starts on half of what the lower one was sending, for a second. The
      // encoder is told the frame rate libwebrtc has counted over the last second, so for that
      // second it gives each of twice the frames a share meant for half as many, and what it
      // makes over the rate waits to be sent: 0.3 s behind for two seconds, measured.
      eased = max(Int((sending ?? 0) * Tuning.frameRateEase), Tuning.frameRateEaseFloor)
    }
    setParameters()
    capturer?.setRate(rate) { [weak self] error in
      // libwebrtc holds the track to the rate whatever the capture gives it.
      if let error { self?.link.log("the capture kept its frame rate: \(error)") }
    }
  }

  private func fail(_ message: String) {
    guard !closed else { return }
    link.emit(["t": "rtc.error", "v": viewer, "message": message])
    close()
  }

  // MARK: RTCPeerConnectionDelegate (on libwebrtc's signalling thread)

  func peerConnection(_ peerConnection: RTCPeerConnection, didChange newState: RTCIceConnectionState) {
    let connection = peerConnection.connectionState
    DispatchQueue.main.async { self.state(ice: newState, connection: connection) }
  }

  func peerConnection(_ peerConnection: RTCPeerConnection, didChange newState: RTCPeerConnectionState) {
    let ice = peerConnection.iceConnectionState
    DispatchQueue.main.async { self.state(ice: ice, connection: newState) }
  }

  func peerConnection(_ peerConnection: RTCPeerConnection, didGenerate candidate: RTCIceCandidate) {
    DispatchQueue.main.async {
      guard !self.closed else { return }
      // A host candidate on a container bridge or other virtual interface is not sent: the phone
      // can't reach it, and pairing against it only slows the check. srflx and the real LAN stay.
      if Networks.isUselessHost(candidate.sdp, virtual: self.virtualAddresses) {
        self.droppedCandidates += 1
        return
      }
      // Pooled ICE candidates can fire during `setLocalDescription` before `rtc.offer` is emitted.
      if self.offerSent {
        self.emitLocalCandidate(candidate)
      } else if self.pendingLocalCandidates.count < 128 {
        self.pendingLocalCandidates.append(candidate)
      }
    }
  }

  func peerConnection(
    _ peerConnection: RTCPeerConnection,
    didChangeLocalCandidate local: RTCIceCandidate,
    remoteCandidate remote: RTCIceCandidate,
    lastReceivedMs lastDataReceivedMs: Int32,
    changeReason reason: String
  ) {
    DispatchQueue.main.async { [weak self] in
      guard let self, !self.closed else { return }
      // Re-probe path/TURN relay state immediately when ICE promotes a pair (never touches LanFloor).
      self.probeConnectedPath()
    }
  }

  func peerConnection(_ peerConnection: RTCPeerConnection, didChange stateChanged: RTCSignalingState) {}
  func peerConnection(_ peerConnection: RTCPeerConnection, didAdd stream: RTCMediaStream) {}
  func peerConnection(_ peerConnection: RTCPeerConnection, didRemove stream: RTCMediaStream) {}
  func peerConnectionShouldNegotiate(_ peerConnection: RTCPeerConnection) {}
  func peerConnection(_ peerConnection: RTCPeerConnection, didChange newState: RTCIceGatheringState) {
    guard newState == .complete else { return }
    DispatchQueue.main.async {
      guard !self.closed else { return }
      let dropped = self.droppedCandidates
      if dropped > 0 { self.link.log("gathering done: \(dropped) host candidate\(dropped == 1 ? "" : "s") on a virtual interface not offered") }
    }
  }

  /// Which STUN server a candidate could not be gathered from, so a slow or missing srflx has a
  /// reason in the log (701: the server could not be reached at all).
  func peerConnection(_ peerConnection: RTCPeerConnection, didFailToGatherIceCandidate event: RTCIceCandidateErrorEvent) {
    let url = event.url, code = event.errorCode, text = event.errorText
    DispatchQueue.main.async {
      guard !self.closed else { return }
      self.link.log("STUN \(url) did not answer: \(code) \(text)")
    }
  }
  func peerConnection(_ peerConnection: RTCPeerConnection, didRemove candidates: [RTCIceCandidate]) {}
  func peerConnection(_ peerConnection: RTCPeerConnection, didOpen dataChannel: RTCDataChannel) {}

  /// On every change of either state, and only then.
  private func state(ice: RTCIceConnectionState, connection: RTCPeerConnectionState) {
    guard !closed else { return }
    let now = Self.name(ice) + "/" + Self.name(connection)
    guard now != said else { return }
    said = now
    link.emit(["t": "rtc.state", "v": viewer, "ice": Self.name(ice), "connection": Self.name(connection)])
    // A path is up: no more restarting, and immediately push the latest captured frame so a static
    // screen renders at once instead of waiting for the idle repeat interval.
    if connection == .connected {
      everConnected = true
      restartTimer?.cancel()
      restartTimer = nil
      if !mainInputGate.suspended { capturer?.resendLatest() }
      probeConnectedPath()
    }
    // A viewer that can't be heard can't let go of what it holds.
    if [.disconnected, .failed, .closed].contains(connection) {
      inputQueue.async { [weak self] in self?.control?.releaseAll() }
    }
  }

  /// Queries the nominated ICE candidate pair immediately on connect strictly for path logging
  /// and TURN relay capping — NEVER feeds `LanFloor.judge()`, which belongs solely to the 1 Hz
  /// `reportStats()` timer with real `sendDelayMs` and 1-second RTT deltas.
  private func probeConnectedPath() {
    guard !closed, !matching, !mainInputGate.suspended, let connection else { return }
    let generation = captureGeneration
    connection.statistics { [weak self] report in
      DispatchQueue.main.async {
        guard let self, !self.closed, !self.matching, !self.mainInputGate.suspended,
              self.captureGeneration == generation,
              connection.connectionState == .connected else { return }
        let reader = StatsReader(report: report)
        self.updateConnectedPath(reader: reader, pair: reader.pair)
      }
    }
  }

  // MARK: RTCDataChannelDelegate

  func dataChannelDidChangeState(_ dataChannel: RTCDataChannel) {
    let label = dataChannel.label
    let open = dataChannel.readyState == .open
    let closedNow = dataChannel.readyState == .closed
    guard open || closedNow else { return }
    DispatchQueue.main.async { [weak self] in
      guard let self, !self.closed else { return }
      self.link.log("channel \(label) is \(open ? "open" : "closed")")
      // Where the pointer is and what it looks like, as soon as there is somewhere to say it.
      if open, label == "cursor" {
        self.inputQueue.async { [weak self] in self?.control?.reportAfresh() }
      }
      if open, label == "shape" {
        self.shapeShown = nil
        self.reportShape()
      }
      if open, label == "mic" {
        self.broadcastMicStatus()
      }
      if closedNow, label == "mic" {
        self.micReceiver?.setEnabled(false)
      }
      if closedNow, label == "input" {
        self.inputQueue.async { [weak self] in self?.control?.releaseAll() }
      }
    }
  }

  func dataChannel(_ dataChannel: RTCDataChannel, didReceiveMessageWith buffer: RTCDataBuffer) {
    let label = dataChannel.label
    if label == "mic" {
      guard buffer.isBinary,
            buffer.data.count >= ScreenAudioConstants.headerBytes,
            buffer.data.count <= ScreenAudioConstants.maxPacketBytes else { return }
      // Route incoming 50 Hz mic packets directly into `ScreenMicReceiver` and tap Live mic uplink.
      if let liveMic = onLiveMicPacket {
        liveMic(buffer.data)
      }
      audioSendLock.lock()
      let receiver = _micReceiverLocked
      audioSendLock.unlock()
      guard let receiver else { return }
      recordHeard(label)
      used()
      receiver.enqueue(buffer.data)
      return
    }
    guard label == "input" || label == "pointer" else { return }
    let event = buffer.isBinary ? nil : InputEvent(json: buffer.data)
    if let event, event.kind == "down" || event.kind == "up" || event.kind == "scroll" {
      onLiveBargeIn?(.touchOrMouse)
    } else if let event, event.kind == "key" || event.kind == "keydown" || event.kind == "text" {
      onLiveBargeIn?(.keyboard)
    }
    inputQueue.async {
      guard !self.inputClosed else { return }
      self.recordHeard(label)
      self.used()
      if let event { self.apply(event, replaceable: label == "pointer") }
    }
  }

  private func recordHeard(_ label: String) {
    statsLock.lock()
    heard[label, default: 0] += 1
    statsLock.unlock()
  }

  private func snapshotHeard() -> [String: Int] {
    statsLock.lock()
    let copy = heard
    statsLock.unlock()
    return copy
  }

  /// Someone uses the picture: said to the host at most every 15 s, which is all an idle limit of minutes needs.
  private func used() {
    let now = ProcessInfo.processInfo.systemUptime
    statsLock.lock()
    let shouldEmit = now - activitySaid >= 15
    if shouldEmit { activitySaid = now }
    statsLock.unlock()
    if shouldEmit { link.emit(["t": "rtc.activity", "v": viewer]) }
  }

  // MARK: The viewer's hands

  /// What the viewer sent, done as the host's own viewers' events are (`Control`).
  ///
  /// The two channels don't keep time with each other, and `pointer` doesn't keep its own order.
  /// A `move` that arrives late — after a `down` sent after it, or after a newer `move` — would
  /// drag from the place of the press to somewhere the finger had already left, or leave the
  /// pointer behind. A viewer that numbers its events ("i", one count over both channels) has
  /// such a `move` dropped: one from `pointer` older than the newest event applied. Everything
  /// on `input` is done, in the order it was sent. Without numbers nothing is dropped.
  private func apply(_ event: InputEvent, replaceable: Bool) {
    guard inputGate.accepts(event) else { return }
    if let number = event.number {
      if replaceable, event.kind == "move", number < newestEvent { return }
      newestEvent = max(newestEvent, number)
    }
    if let move = event.move {
      control?.handleMove(x: move.x, y: move.y)
    } else {
      control?.handle(event.command)
    }
  }

  // MARK: Pointer and numbers

  private func startTimers() {
    inputQueue.async { [weak self] in
      guard let self, !self.inputClosed, self.cursorTimer == nil else { return }
      let cursorTimer = DispatchSource.makeTimerSource(queue: self.inputQueue)
      cursorTimer.schedule(deadline: .now(), repeating: 1 / Tuning.cursorRate, leeway: .milliseconds(1))
      cursorTimer.setEventHandler { [weak self] in
        guard let self, !self.inputClosed, !self.inputGate.suspended else { return }
        self.control?.report()
      }
      cursorTimer.resume()
      self.cursorTimer = cursorTimer
    }

    let shapeTimer = DispatchSource.makeTimerSource(queue: .main)
    shapeTimer.schedule(deadline: .now(), repeating: 1 / Tuning.shapeRate, leeway: .milliseconds(20))
    shapeTimer.setEventHandler { [weak self] in self?.reportShape() }
    shapeTimer.resume()
    self.shapeTimer = shapeTimer

    let statsTimer = DispatchSource.makeTimerSource(queue: .main)
    statsTimer.schedule(deadline: .now() + Tuning.statsInterval, repeating: Tuning.statsInterval)
    statsTimer.setEventHandler { [weak self] in self?.reportStats() }
    statsTimer.resume()
    self.statsTimer = statsTimer
  }

  /// Locale-independent cursor echo JSON formatter (`"cursor"` DataChannel at 120 Hz).
  static func cursorJSON(x: Double, y: Double, sequence: Int) -> String {
    "{\"t\":\"cursor\",\"x\":\(DesktopMediaPipe.formatUnitFraction(x)),\"y\":\(DesktopMediaPipe.formatUnitFraction(y)),\"i\":\(sequence)}"
  }

  /// Where the pointer is, as fractions of the display. Numbered, because the channel doesn't
  /// keep order: the viewer drops one older than the last it drew. Runs on `inputQueue`.
  private func sendCursor(_ x: Double, _ y: Double) {
    guard let cursorChannel, cursorChannel.readyState == .open else { return }
    cursorCount += 1
    let message = Self.cursorJSON(x: x, y: y, sequence: cursorCount)
    cursorChannel.sendData(RTCDataBuffer(data: Data(message.utf8), isBinary: false))
  }

  /// What the pointer looks like, when that has changed: the picture the first time this viewer
  /// meets it, its id alone after that.
  private func reportShape() {
    guard !mainInputGate.suspended else { return }
    guard let shape, shape.readyState == .open, let now = PointerShape.current(), now.id != shapeShown else { return }
    shapeShown = now.id
    var message: [String: Any] = ["t": "shape", "id": now.id]
    if shapesSent.insert(now.id).inserted {
      let bounds = CGDisplayBounds(display.id)
      message["png"] = now.png.base64EncodedString()
      message["w"] = now.width
      message["h"] = now.height
      message["hotX"] = now.hotX
      message["hotY"] = now.hotY
      message["scale"] = now.scale
      // The display in the same points, so that the viewer can draw the pointer as large as it is here.
      message["displayW"] = Double(bounds.width)
      message["displayH"] = Double(bounds.height)
    }
    guard let data = try? JSONSerialization.data(withJSONObject: message) else { return }
    shape.sendData(RTCDataBuffer(data: data, isBinary: false))
  }

  /// `--loopback` only: has the viewer inside the app send these events up one of its channels.
  func sendFromLoopback(_ events: [Any], on label: String) {
    loopback?.send(events, on: label)
  }

  /// `--loopback` only: holds the bandwidth estimate to so many bits a second, as a narrow
  /// network does (without its loss and delay); nil lets it go.
  func limitFromLoopback(_ bitrate: Int?) {
    guard options.loopback else { return }
    _ = connection?.setBweMinBitrateBps(nil, currentBitrateBps: nil, maxBitrateBps: bitrate.map { NSNumber(value: $0) })
  }

  private func reportStats() {
    guard !mainInputGate.suspended, let connection, let capturer else { return }
    let generation = captureGeneration
    let captured = capturer.takeCounts()
    let strip = stripCheck?.take()
    FrameTrace.mark("stats")
    connection.statistics { [weak self] report in
      FrameTrace.mark("statsDone")
      DispatchQueue.main.async {
        guard let self, !self.closed, !self.mainInputGate.suspended, self.captureGeneration == generation else { return }
        let reader = StatsReader(report: report)
        let outbound = reader.first("outbound-rtp", kind: "video")
        let remote = reader.first("remote-inbound-rtp", kind: "video")
        let codec = reader.linked(outbound, "codecId")
        let pair = reader.pair
        let time = (outbound?.timestamp_us ?? report.timestamp_us) / 1e6
        let number = StatsReader.number
        let text = StatsReader.text
        let frames = self.encodedFrames.step(number(outbound, "framesEncoded"))
        let seconds = self.encodeTime.step(number(outbound, "totalEncodeTime"))
        let qp = self.quantizers.step(number(outbound, "qpSum"))
        let round = number(remote, "roundTripTime") ?? number(pair, "currentRoundTripTime")
        // The name libwebrtc was given when the encoder was made, unless its own has taken over since.
        let named = text(outbound, "encoderImplementation")
        let encoder = named == LowLatencyH264Encoder.name && LowLatencyH264Encoder.tookOver.withLock({ $0 }) ? "VideoToolbox" : named
        let waited = self.sendDelay.step(number(outbound, "totalPacketSendDelay"))
        let packets = self.packetsSent.step(number(outbound, "packetsSent"))
        let sendDelayMs = packets.flatMap { count in waited.flatMap { count > 0 && $0 >= 0 ? $0 / count * 1000 : nil } }
        let bitrate = self.bytes.per(second: number(outbound, "bytesSent"), at: time).map { ($0 * 8).rounded() }
        let second = FrameRate.Second(
          captured: Double(captured.captured),
          encoded: number(outbound, "framesPerSecond"),
          sentShare: number(outbound, "frameWidth").flatMap { width in number(outbound, "frameHeight").map { width * $0 / Double(self.size.width * self.size.height) } },
          limitation: text(outbound, "qualityLimitationReason"),
          available: number(pair, "availableOutgoingBitrate"),
          sendDelayMs: sendDelayMs
        )
        self.link.emit([
          "t": "rtc.stats",
          "v": self.viewer,
          "bitrate": json(bitrate),
          "fps": json(second.encoded),
          "frameRate": self.frameRate,
          "frameRateReason": json(self.frameRateReason),
          "width": json(number(outbound, "frameWidth")),
          "height": json(number(outbound, "frameHeight")),
          "encoder": json(encoder),
          "codec": json(text(codec, "mimeType").map { $0.replacingOccurrences(of: "video/", with: "") }),
          "keyFrames": json(number(outbound, "keyFramesEncoded")),
          "qualityLimitation": json(second.limitation),
          "rttMs": json(round.map { $0 * 1000 }),
          "availableOutgoing": json(second.available),
          "packetsLost": json(number(remote, "packetsLost")),
          "nack": json(number(outbound, "nackCount")),
          "pli": json(number(outbound, "pliCount")),
          "captureFps": captured.captured,
          "repeated": captured.repeated,
          "gapMs": (captured.gap * 1000).rounded(),
          "fmtp": json(text(codec, "sdpFmtpLine")),
          "hardware": (outbound?.values["powerEfficientEncoder"] as? NSNumber)?.boolValue ?? NSNull(),
          "targetBitrate": json(number(outbound, "targetBitrate")),
          "encodeMs": json(frames.flatMap { count in seconds.flatMap { count > 0 ? $0 / count * 1000 : nil } }),
          "qp": json(frames.flatMap { count in qp.flatMap { count > 0 && $0 >= 0 ? $0 / count : nil } }),
          // How long a packet waited to be sent, between the encoder and the network.
          "sendDelayMs": json(sendDelayMs),
          "hugeFrames": json(number(outbound, "hugeFramesSent")),
          "heard": self.snapshotHeard(),
          // With --clock: the strip as captured, against the time the capture says it was displayed.
          "clock": strip ?? NSNull(),
        ])
        // What a change of rate left to be undone.
        if self.eased != nil {
          self.eased = nil
          self.setParameters()
        }
        // Only a connection that is up says anything about a rate: while one is being made, or
        // is lost, no frame is sent at any.
        guard connection.connectionState == .connected else { return }
        self.holdFloor(reader: reader, pair: pair, remote: remote, sendDelayMs: sendDelayMs)
        switch self.steps?.judge(second) {
        case .down(let reason), .up(let reason):
          if let rate = self.steps?.current { self.change(to: rate, because: reason, sending: bitrate) }
        case .keep, nil:
          break
        }
      }
    }
  }

  /// Updates nominated ICE path logging and TURN relay bitrate cap without touching `LanFloor`.
  @discardableResult
  private func updateConnectedPath(reader: StatsReader, pair: RTCStatistics?) -> (near: LanFloor.Endpoint?, far: LanFloor.Endpoint?) {
    func endpoint(_ key: String) -> LanFloor.Endpoint? {
      guard let candidate = reader.linked(pair, key), let type = StatsReader.text(candidate, "candidateType") else { return nil }
      return LanFloor.Endpoint(type: type, address: StatsReader.text(candidate, "address") ?? StatsReader.text(candidate, "ip") ?? "")
    }
    let near = endpoint("localCandidateId"), far = endpoint("remoteCandidateId")
    if let near, let far {
      let path = LanFloor.describe(local: near, remote: far)
      if path != pathSaid {
        pathSaid = path
        link.log("the video goes \(path)")
      }
      let through = near.type == "relay" || far.type == "relay"
      if through != relayed {
        relayed = through
        link.emit(["t": "rtc.path", "v": viewer, "relayed": through])
        if through { link.log("held to \(ceiling / 1000) kbit/s while the video goes through a relay") }
        setParameters()
      }
    }
    return (near, far)
  }

  /// The estimate's floor on the local network (`LanFloor`), judged strictly at 1 Hz from
  /// `reportStats()` with real `sendDelayMs` and real 1-second RTT deltas.
  private func holdFloor(reader: StatsReader, pair: RTCStatistics?, remote: RTCStatistics?, sendDelayMs: Double?) {
    let total = roundTrips.step(StatsReader.number(pair, "totalRoundTripTime"))
    let count = roundTripCount.step(StatsReader.number(pair, "responsesReceived"))
    let rttMs = total.flatMap { seconds in count.flatMap { $0 > 0 && seconds >= 0 ? seconds / $0 * 1000 : nil } }
      ?? StatsReader.number(pair, "currentRoundTripTime").map { $0 * 1000 }
    let (near, far) = updateConnectedPath(reader: reader, pair: pair)
    let second = LanFloor.Second(local: near, remote: far,
                                 rttMs: rttMs, fractionLost: StatsReader.number(remote, "fractionLost"), sendDelayMs: sendDelayMs)
    switch lanFloor.judge(second, ceiling: ceiling, at: ProcessInfo.processInfo.systemUptime) {
    case .apply(let floor):
      link.log("bandwidth estimate held at \(floor / 1000) kbit/s or more: the video is on the local network")
      _ = connection?.setBweMinBitrateBps(NSNumber(value: floor), currentBitrateBps: nil, maxBitrateBps: nil)
    case .lift(let reason):
      link.log("bandwidth estimate floor lifted: \(reason)")
      _ = connection?.setBweMinBitrateBps(NSNumber(value: 0), currentBitrateBps: nil, maxBitrateBps: nil)
    case .keep:
      break
    }
  }

  // MARK: Names, as a browser spells them

  static func name(_ state: RTCIceConnectionState) -> String {
    switch state {
    case .new: return "new"
    case .checking: return "checking"
    case .connected: return "connected"
    case .completed: return "completed"
    case .failed: return "failed"
    case .disconnected: return "disconnected"
    case .closed: return "closed"
    default: return "unknown"
    }
  }

  static func name(_ state: RTCPeerConnectionState) -> String {
    switch state {
    case .new: return "new"
    case .connecting: return "connecting"
    case .connected: return "connected"
    case .disconnected: return "disconnected"
    case .failed: return "failed"
    case .closed: return "closed"
    @unknown default: return "unknown"
    }
  }

  static func name(_ preference: RTCDegradationPreference) -> String {
    switch preference {
    case .maintainFramerate: return "maintain-framerate"
    case .maintainResolution: return "maintain-resolution"
    case .balanced: return "balanced"
    default: return "none"
    }
  }
}
