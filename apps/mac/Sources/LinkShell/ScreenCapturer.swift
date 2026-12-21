import CoreMedia
import CoreVideo
import Foundation
import ScreenCaptureKit
import WebRTC

/// The screen as a libwebrtc video capturer: ScreenCaptureKit's frames, as they are (NV12 on an
/// IOSurface, so the hardware encoder takes them without a copy), stamped with the time they
/// were on the display.
final class ScreenCapturer: RTCVideoCapturer, SCStreamOutput, SCStreamDelegate {
  struct Counts {
    /// New pictures from the screen.
    var captured = 0
    /// The last picture, sent again because the screen was still.
    var repeated = 0
    /// The longest libwebrtc went without a picture, new or repeated, in seconds.
    var gap = 0.0
  }

  /// The stream ended by itself (the display went, the permission was taken away).
  var onStop: ((String) -> Void)?
  /// Each new picture and the host time it was displayed, on the capture queue.
  var onPicture: ((CVPixelBuffer, Double) -> Void)?
  /// Native transport capture hook: `(pixelBuffer, stampNs, displayedSec, dirtyRects, isRepeat)`.
  var onDirtyFrame: ((CVPixelBuffer, Int64, Double, [CGRect]?, Bool) -> Void)?
  /// Lightweight multicast observer for LinkShell Live (`(pixelBuffer, nowSec, dirtyRects, isRepeat)`).
  private let liveObserverLock = NSLock()
  private var _liveFrameObserver: ((CVPixelBuffer, Double, [CGRect]?, Bool) -> Void)?
  /// Each captured audio buffer (on `audioQueue`) when audio capture is enabled.
  var onAudio: ((CMSampleBuffer) -> Void)? {
    get { audioLock.lock(); defer { audioLock.unlock() }; return _onAudio }
    set { audioLock.lock(); _onAudio = newValue; audioLock.unlock() }
  }

  private let queue = DispatchQueue(label: "com.bd.linkshell.capture", qos: .userInteractive)
  private let audioQueue = DispatchQueue(label: "com.bd.linkshell.capture.audio", qos: .userInteractive)
  private let audioLock = NSLock()
  private var _onAudio: ((CMSampleBuffer) -> Void)?
  private var _audioActive = false
  private var stream: SCStream?
  private var configuration: SCStreamConfiguration?
  private var fps = 0
  private var chroma444Enabled = false
  private var audioEnabled = false
  private var excludesCurrentProcessAudio = false
  private var audioOutputAdded = false
  private var stopped = false
  private var starting = false
  private var stopping = false
  private var stoppingStream: SCStream?
  private var ended = false
  private var stopCompletions: [(String?) -> Void] = []
  private var timer: DispatchSourceTimer?
  private var last: CVPixelBuffer?
  private var lastSent: Int64 = 0
  private var lastNew: Int64 = 0
  private var counts = Counts()
  private var displayID: CGDirectDisplayID = 0
  private var windowID: CGWindowID = 0
  private var fusionGroupIDs: Set<CGWindowID> = []
  private var lastExcludedPIDs: Set<pid_t> = []
  private var initialRepeatsSent = 0
  private var fusionIdleOverlay = false
  /// Native UDP mode emits only ONE 150 ms post-motion settle repeat (for the single low-QP
  /// still-text refinement frame) and then stays silent at 0 fps until the next real dirty frame.
  private var singleSettleRepeat = false
  private var settleRepeatSentForCurrentFrame = false
  private var filterTimer: DispatchSourceTimer?
  private var privacyObserver: NSObjectProtocol?
  private var privacyRefreshGeneration = 0
  private var updateGeneration = 0

  deinit {
    if let observer = privacyObserver {
      NotificationCenter.default.removeObserver(observer)
    }
  }

  /// Fusion (experimental, `FusionRemote`): which windows go into the picture, re-asked every
  /// two seconds, and a note on each new picture (where the fused windows were in it). Both nil
  /// for ordinary screen sharing, which is then unchanged.
  static var fusionFilter: ((SCDisplay, SCShareableContent) -> SCContentFilter)?
  static var fusionAnnotate: ((CGDirectDisplayID, CVPixelBuffer, UInt64) -> Void)?
  /// Fusion: a note on each new picture of one window group on a virtual display (exact crop + local frame);
  /// returns `false` if the window is no longer on `displayID` so off-display empty buffers are dropped cleanly.
  static var fusionAnnotateWindow: ((CGWindowID, CGDirectDisplayID, CVPixelBuffer, UInt64) -> Bool)?

  private static let contentLock = NSLock()
  private static var cachedContent: (content: SCShareableContent, at: Double)?
  private static var contentQueryRunning = false
  private static var contentWaiters: [(SCShareableContent?, Error?) -> Void] = []
  private static var nextContentWaiters: [(SCShareableContent?, Error?) -> Void] = []

  /// Single-flight `SCShareableContent` coalescer so concurrent streams and filter refreshes
  /// never pile up XPC requests inside macOS `replayd`. A `maxAge == 0` caller that arrives while
  /// an earlier query is already in flight joins the next wave so it never gets a snapshot taken
  /// before its newly created window existed!
  static func fetchShareableContent(maxAge: Double = 0.08, completion: @escaping (SCShareableContent?, Error?) -> Void) {
    let now = CACurrentMediaTime()
    contentLock.lock()
    if maxAge > 0, let cached = cachedContent, now - cached.at <= maxAge {
      let val = cached.content
      contentLock.unlock()
      completion(val, nil)
      return
    }
    if contentQueryRunning {
      if maxAge <= 0 {
        nextContentWaiters.append(completion)
      } else {
        contentWaiters.append(completion)
      }
      contentLock.unlock()
      return
    }
    contentQueryRunning = true
    contentWaiters.append(completion)
    contentLock.unlock()
    runContentQuery()
  }

  private static func runContentQuery() {
    SCShareableContent.getExcludingDesktopWindows(false, onScreenWindowsOnly: false) { content, error in
      contentLock.lock()
      if let content {
        cachedContent = (content, CACurrentMediaTime())
      }
      let waiters = contentWaiters
      contentWaiters = nextContentWaiters
      nextContentWaiters.removeAll()
      let runAgain = !contentWaiters.isEmpty
      if !runAgain { contentQueryRunning = false }
      contentLock.unlock()
      for w in waiters { w(content, error) }
      if runAgain { runContentQuery() }
    }
  }

  /// Pre-warms `SCShareableContent` during display listing when Screen Recording is already granted
  /// so the immediately following `rtc.open` skips a 40-120 ms `replayd` XPC round-trip.
  static func warmShareableContent() {
    guard !Launch.dryRun, CGPreflightScreenCaptureAccess() else { return }
    fetchShareableContent(maxAge: 1.5) { _, _ in }
  }

  func start(display: Display, width: Int, height: Int, fps: Int, audio: Bool = false, excludesCurrentProcessAudio: Bool = false, allowCachedContent: Bool = false, chroma444: Bool = false, singleSettleRepeat: Bool = false, done: @escaping (String?) -> Void) {
    queue.async {
      guard !self.stopped else { return done("the capture was stopped") }
      self.fps = fps
      self.chroma444Enabled = chroma444
      self.singleSettleRepeat = singleSettleRepeat
      self.settleRepeatSentForCurrentFrame = false
      self.audioEnabled = audio
      self.excludesCurrentProcessAudio = excludesCurrentProcessAudio
      self.setAudioActive(audio)
      self.displayID = display.id
      self.starting = true
      let handleContent: (SCShareableContent?, Error?) -> Void = { content, error in
        self.queue.async {
          guard !self.stopped else {
            self.starting = false
            self.finishStopping()
            return done("the capture was stopped")
          }
          guard let target = content?.displays.first(where: { $0.displayID == display.id }) else {
            self.starting = false
            return done(error?.localizedDescription ?? "display \(display.id) can't be captured")
          }
          let configuration = SCStreamConfiguration()
          configuration.width = width
          configuration.height = height
          configuration.minimumFrameInterval = Self.interval(fps: self.fps)
          // Full-chroma BGRA IOSurface feeds hardware HEVC Main44410 without 4:2:0 subsampling loss;
          // standard 4:2:0 uses NV12 IOSurface directly.
          configuration.pixelFormat = self.chroma444Enabled ? kCVPixelFormatType_32BGRA : kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange
          if !self.chroma444Enabled {
            configuration.colorMatrix = CGDisplayStream.yCbCrMatrix_ITU_R_709_2
          }
          configuration.colorSpaceName = CGColorSpace.sRGB
          configuration.queueDepth = self.hasLiveFrameObserver ? max(Tuning.captureQueueDepth, 7) : Tuning.captureQueueDepth
          // The pointer goes to the viewer by itself (the `cursor` channel) and is drawn there.
          configuration.showsCursor = false
          configuration.scalesToFit = true
          configuration.capturesAudio = self.audioEnabled
          configuration.sampleRate = ScreenAudioConstants.sampleRate
          configuration.channelCount = ScreenAudioConstants.channels
          configuration.excludesCurrentProcessAudio = self.excludesCurrentProcessAudio

          // Everything on the display except local overlays (privacy curtains, Live overlay, clock strip).
          let excludedIDsWanted = CaptureExclusionRegistry.shared.allWindowIDs()
          let excluded = excludedIDsWanted.isEmpty ? [] : (content?.windows.filter { excludedIDsWanted.contains($0.windowID) } ?? [])
          let filter = content.flatMap { content in Self.fusionFilter?(target, content) } ?? SCContentFilter(display: target, excludingWindows: excluded)
          let stream = SCStream(filter: filter, configuration: configuration, delegate: self)
          do {
            try stream.addStreamOutput(self, type: .screen, sampleHandlerQueue: self.queue)
            self.audioOutputAdded = false
            if self.audioEnabled {
              try stream.addStreamOutput(self, type: .audio, sampleHandlerQueue: self.audioQueue)
              self.audioOutputAdded = true
            }
          } catch {
            self.starting = false
            return done(error.localizedDescription)
          }
          self.stream = stream
          stream.startCapture { error in
            self.queue.async {
              guard self.stream === stream else {
                // Stop superseded stream if it finished starting after being replaced.
                if error == nil {
                  stream.stopCapture { _ in }
                }
                self.finishStopping()
                return done(error?.localizedDescription ?? "the capture stopped while starting")
              }
              self.starting = false
              if let error {
                self.stream = nil
                self.audioOutputAdded = false
                self.finishStopping()
                return done(error.localizedDescription)
              }
              // Stopped while it was starting: it must not be left running.
              guard !self.stopped else {
                self.stopStream()
                return done("the capture was stopped")
              }
              self.configuration = configuration
              // Settings changed while the stream was starting.
              let expectedPixelFormat: OSType = self.chroma444Enabled
                ? kCVPixelFormatType_32BGRA
                : kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange
              if configuration.minimumFrameInterval != Self.interval(fps: self.fps)
                || configuration.pixelFormat != expectedPixelFormat
                || configuration.capturesAudio != self.audioEnabled
                || configuration.excludesCurrentProcessAudio != self.excludesCurrentProcessAudio {
                self.update(done: { _ in })
              }
              self.startRepeating()
              if Self.fusionFilter != nil {
                self.startFilterRefresh(display: target)
              } else {
                self.installPrivacyObserverIfNeeded()
                // If excluded windows changed while starting or haven't surfaced in replayd yet,
                // hot-update the running SCContentFilter right away.
                let latestExcluded = CaptureExclusionRegistry.shared.allWindowIDs()
                let excludedIDs = Set(excluded.map(\.windowID))
                if !excludedIDs.isEmpty {
                  CaptureExclusionRegistry.shared.noteFilterApplied(excludedIDs)
                }
                if latestExcluded != excludedIDs {
                  self.refreshPrivacyFilter(attempt: 0)
                }
              }
              done(nil)
            }
          }
        }
      }
      if allowCachedContent {
        let excludedIDs = CaptureExclusionRegistry.shared.allWindowIDs()
        Self.fetchShareableContent(maxAge: 2.0) { content, error in
          let hasDisplay = content?.displays.contains(where: { $0.displayID == display.id }) == true
          let hasExcluded = excludedIDs.isEmpty || (content.map { snapshot in
            excludedIDs.isSubset(of: Set(snapshot.windows.map(\.windowID)))
          } ?? false)
          if hasDisplay && hasExcluded {
            handleContent(content, error)
          } else {
            Self.fetchShareableContent(maxAge: 0, completion: handleContent)
          }
        }
      } else {
        Self.fetchShareableContent(maxAge: 0, completion: handleContent)
      }
    }
  }

  /// Fusion: captures a root window AND its child/auxiliary windows (such as Electron traffic-light
  /// titlebar widgets, sheets, and popovers) on `display` at 1:1 coordinates and fixed display
  /// resolution (`excludingApplications: content.applications, exceptingWindows: group`, refreshed
  /// whenever apps launch), preserving native red/yellow/green traffic lights without macOS's
  /// per-window sharing pill while staying isolated from other apps and other root windows.
  func start(fusionDisplay display: Display, rootWindow id: CGWindowID, windowIDs: Set<CGWindowID>, width: Int, height: Int, fps: Int, done: @escaping (String?) -> Void) {
    queue.async {
      guard !self.stopped else { return done("the capture was stopped") }
      self.fps = fps
      self.displayID = display.id
      self.windowID = id
      self.fusionGroupIDs = windowIDs
      self.startFusionGroupStream(displayID: display.id, width: width, height: height, done: done)
    }
  }

  private func startFusionGroupStream(displayID: CGDirectDisplayID, width: Int, height: Int, done: @escaping (String?) -> Void) {
    starting = true
    Self.fetchShareableContent(maxAge: 0) { content, error in
      self.queue.async {
        guard !self.stopped else { self.starting = false; self.finishStopping(); return done("the capture was stopped") }
        guard let content, let target = content.displays.first(where: { $0.displayID == displayID }) else {
          self.starting = false
          return done(error?.localizedDescription ?? "display \(displayID) can't be captured")
        }
        let configuration = SCStreamConfiguration()
        configuration.width = width
        configuration.height = height
        configuration.minimumFrameInterval = Self.interval(fps: self.fps)
        configuration.pixelFormat = kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange
        configuration.colorMatrix = CGDisplayStream.yCbCrMatrix_ITU_R_709_2
        configuration.colorSpaceName = CGColorSpace.sRGB
        configuration.queueDepth = Tuning.captureQueueDepth
        configuration.showsCursor = false
        configuration.scalesToFit = true
        if #available(macOS 14.0, *) { configuration.ignoreShadowsDisplay = true }
        if #available(macOS 14.2, *) { configuration.includeChildWindows = true }
        let group = content.windows.filter { self.fusionGroupIDs.contains($0.windowID) }
        self.lastExcludedPIDs = Set(content.applications.map(\.processID))
        let filter = SCContentFilter(display: target, excludingApplications: content.applications, exceptingWindows: group)
        if #available(macOS 14.2, *) { filter.includeMenuBar = false }
        let stream = SCStream(filter: filter, configuration: configuration, delegate: self)
        do { try stream.addStreamOutput(self, type: .screen, sampleHandlerQueue: self.queue) } catch {
          self.starting = false
          return done(error.localizedDescription)
        }
        self.stream = stream
        stream.startCapture { error in
          self.queue.async {
            guard self.stream === stream else {
              // Prevent leaking a superseded Fusion SCStream whose start callback arrived late.
              if error == nil {
                stream.stopCapture { _ in }
              }
              self.finishStopping()
              return done(error?.localizedDescription ?? "the capture stopped while starting")
            }
            self.starting = false
            if let error { self.stream = nil; self.finishStopping(); return done(error.localizedDescription) }
            guard !self.stopped else { self.stopStream(); return done("the capture was stopped") }
            self.configuration = configuration
            if self.timer == nil { self.startRepeating() }
            if !group.contains(where: { $0.windowID == self.windowID }) {
              self.retryMissingRootWindowFilter(attempt: 0)
            }
            done(nil)
          }
        }
      }
    }
  }

  /// `replayd` can lag WindowServer by tens of milliseconds on a brand-new `CGWindowID`: refresh
  /// `exceptingWindows` until the root window appears so the stream never stays empty.
  private func retryMissingRootWindowFilter(attempt: Int) {
    let delays: [Double] = [0.08, 0.2, 0.5, 1.2]
    guard attempt < delays.count else { return }
    queue.asyncAfter(deadline: .now() + delays[attempt]) { [weak self] in
      guard let self, !self.stopped, self.windowID != 0, self.stream != nil else { return }
      let displayID = self.displayID
      Self.fetchShareableContent(maxAge: 0) { content, _ in
        self.queue.async {
          guard !self.stopped, let content, let stream = self.stream,
                let target = content.displays.first(where: { $0.displayID == displayID }) else { return }
          let group = content.windows.filter { self.fusionGroupIDs.contains($0.windowID) }
          self.lastExcludedPIDs = Set(content.applications.map(\.processID))
          let filter = SCContentFilter(display: target, excludingApplications: content.applications, exceptingWindows: group)
          if #available(macOS 14.2, *) { filter.includeMenuBar = false }
          stream.updateContentFilter(filter) { _ in }
          if !group.contains(where: { $0.windowID == self.windowID }) {
            self.retryMissingRootWindowFilter(attempt: attempt + 1)
          }
        }
      }
    }
  }

  /// Updates the captured window group in-place without restarting `SCStream` or `VTCompressionSession`.
  func updateFusionWindowGroup(_ windowIDs: Set<CGWindowID>) {
    queue.async {
      guard !self.stopped, windowIDs != self.fusionGroupIDs else { return }
      self.fusionGroupIDs = windowIDs
      let displayID = self.displayID
      guard displayID != 0, self.stream != nil else { return }
      Self.fetchShareableContent(maxAge: 0) { content, _ in
        self.queue.async {
          guard !self.stopped, let content, let stream = self.stream,
                let target = content.displays.first(where: { $0.displayID == displayID }) else { return }
          let group = content.windows.filter { self.fusionGroupIDs.contains($0.windowID) }
          self.lastExcludedPIDs = Set(content.applications.map(\.processID))
          let filter = SCContentFilter(display: target, excludingApplications: content.applications, exceptingWindows: group)
          if #available(macOS 14.2, *) { filter.includeMenuBar = false }
          stream.updateContentFilter(filter) { _ in }
        }
      }
    }
  }

  /// Refreshes `excludingApplications` immediately when a new app launches on the remote Mac so its
  /// windows never appear inside an existing window stream.
  func refreshFusionGroupApps() {
    queue.async {
      let displayID = self.displayID
      guard !self.stopped, displayID != 0, self.windowID != 0, self.stream != nil else { return }
      Self.fetchShareableContent(maxAge: 0.12) { content, _ in
        self.queue.async {
          guard !self.stopped, let content, let stream = self.stream,
                let target = content.displays.first(where: { $0.displayID == displayID }) else { return }
          let pids = Set(content.applications.map(\.processID))
          guard pids != self.lastExcludedPIDs else { return }
          self.lastExcludedPIDs = pids
          let group = content.windows.filter { self.fusionGroupIDs.contains($0.windowID) }
          let filter = SCContentFilter(display: target, excludingApplications: content.applications, exceptingWindows: group)
          if #available(macOS 14.2, *) { filter.includeMenuBar = false }
          stream.updateContentFilter(filter) { _ in }
        }
      }
    }
  }

  /// Moves a window-group capture to another virtual display (e.g. 1x ↔ 2x cross-screen drag) on the same WebRTC track.
  func switchFusionDisplay(display: Display, windowIDs: Set<CGWindowID>, width: Int, height: Int) {
    queue.async {
      guard !self.stopped else { return }
      self.fusionGroupIDs = windowIDs
      guard display.id != self.displayID else { return }
      self.displayID = display.id
      self.last = nil
      self.initialRepeatsSent = 0
      let previous = self.stream
      self.stream = nil
      self.configuration = nil
      previous?.stopCapture { _ in }
      self.startFusionGroupStream(displayID: display.id, width: width, height: height) { _ in }
    }
  }

  /// Re-sends the latest captured frame once WebRTC connects or finishes answering, so an idle
  /// overlay (`d0`) or still window that captured its initial frame before ICE connected delivers
  /// a picture right away instead of going silent.
  func resendLatest() {
    queue.async {
      guard !self.stopped else { return }
      self.initialRepeatsSent = 0
      guard let last = self.last else { return }
      let now = HostClock.nanoseconds()
      if self.windowID == 0 {
        Self.fusionAnnotate?(self.displayID, last, mach_absolute_time())
      }
      self.counts.repeated += 1
      self.send(last, at: now, now: now, displayed: Double(now) / 1e9, dirtyRects: [], isRepeat: true)
    }
  }

  /// Prompts an immediate filter refresh on a display-overlay stream when popups appear or close.
  func refreshDisplayFilterNow(idle: Bool = false) {
    queue.async {
      self.fusionIdleOverlay = idle
      let displayID = self.displayID
      guard !self.stopped, displayID != 0, self.windowID == 0, Self.fusionFilter != nil else { return }
      Self.fetchShareableContent(maxAge: 0) { content, _ in
        self.queue.async {
          guard !self.stopped, let content, let stream = self.stream, let make = Self.fusionFilter,
                let target = content.displays.first(where: { $0.displayID == displayID }) else { return }
          stream.updateContentFilter(make(target, content)) { _ in }
        }
      }
    }
  }

  /// Another frame rate, with the capture running: no picture is missed for it. `done` hears
  /// why not, when the capture would not take it (it then goes on at the rate it had).
  func setRate(_ fps: Int, done: @escaping (String?) -> Void) {
    queue.async {
      guard !self.stopped else { return done("the capture was stopped") }
      self.fps = fps
      // Not started yet: the rate it starts with.
      guard self.stream != nil, self.configuration != nil else { return done(nil) }
      self.update(done: done)
    }
  }

  /// Dynamically switches capture pixel format between full-chroma `32BGRA` (for HEVC 4:4:4)
  /// and native `420v` NV12 (for 4:2:0) in-place without recreating `SCStream`.
  func setChroma444(_ enabled: Bool, done: @escaping (String?) -> Void = { _ in }) {
    queue.async {
      guard !self.stopped else { return done("the capture was stopped") }
      guard self.chroma444Enabled != enabled else { return done(nil) }
      self.chroma444Enabled = enabled
      // Never replay a pre-switch pixel-format buffer (`420v` <-> `32BGRA`) into the recreated VT compressor.
      self.last = nil
      guard self.stream != nil, self.configuration != nil else { return done(nil) }
      self.update(done: done)
    }
  }

  /// Dynamically toggle system audio capture without recreating the capture stream when running.
  func setAudio(_ enabled: Bool, excludesCurrentProcessAudio: Bool? = nil, done: @escaping (String?) -> Void = { _ in }) {
    queue.async {
      guard !self.stopped else { return done("the capture was stopped") }
      self.audioEnabled = enabled
      if let excludesCurrentProcessAudio {
        self.excludesCurrentProcessAudio = excludesCurrentProcessAudio
      }
      self.setAudioActive(enabled)
      guard self.stream != nil, self.configuration != nil else { return done(nil) }
      self.update(done: done)
    }
  }

  /// Dynamically attaches or detaches LinkShell Live's multicast frame observer and elastically
  /// bumps `SCStreamConfiguration.queueDepth` (`5 -> 7`) so 120 Hz senders are never starved.
  func setLiveFrameObserver(_ observer: ((CVPixelBuffer, Double, [CGRect]?, Bool) -> Void)?) {
    liveObserverLock.lock()
    let hadObserver = _liveFrameObserver != nil
    _liveFrameObserver = observer
    let hasObserver = observer != nil
    liveObserverLock.unlock()
    guard hadObserver != hasObserver else { return }
    queue.async { [weak self] in
      guard let self, !self.stopped, self.stream != nil, self.configuration != nil else { return }
      self.update(done: { _ in })
    }
  }

  /// Borrows the most recently captured `CVPixelBuffer` for on-demand ROI zoom / settle refinement.
  func snapshotLastFrame(_ completion: @escaping (CVPixelBuffer?) -> Void) {
    queue.async { [weak self] in
      completion(self?.last)
    }
  }

  private var hasLiveFrameObserver: Bool {
    liveObserverLock.lock()
    defer { liveObserverLock.unlock() }
    return _liveFrameObserver != nil
  }

  /// For good: a capturer is started once.
  func stop(done: @escaping (String?) -> Void = { _ in }) {
    liveObserverLock.lock()
    _liveFrameObserver = nil
    liveObserverLock.unlock()
    queue.async {
      self.stopCompletions.append(done)
      self.stopped = true
      self.setAudioActive(false)
      self.onAudio = nil
      self.timer?.cancel()
      self.timer = nil
      self.filterTimer?.cancel()
      self.filterTimer = nil
      if let observer = self.privacyObserver {
        NotificationCenter.default.removeObserver(observer)
        self.privacyObserver = nil
      }
      self.privacyRefreshGeneration &+= 1
      self.last = nil
      // A new display must wait for an in-flight start and its subsequent stop to finish.
      guard !self.starting else { return }
      self.stopStream()
    }
  }

  private func stopStream() {
    guard !stopping else { return }
    guard let stream else { return finishStopping() }
    if audioOutputAdded {
      try? stream.removeStreamOutput(self, type: .audio)
      audioOutputAdded = false
    }
    self.stream = nil
    stopping = true
    stoppingStream = stream
    stream.stopCapture { error in
      self.queue.async {
        self.stopping = false
        self.stoppingStream = nil
        // didStopWithError can win the race with stopCapture's completion (display unplugged).
        let failure = self.ended ? nil : error
        // Keep ownership after a failed stop, so a later request can retry without overlap.
        if failure != nil { self.stream = stream }
        self.finishStopping(error: failure?.localizedDescription)
      }
    }
  }

  private func finishStopping(error: String? = nil) {
    guard stopped, !starting, !stopping, stream == nil || error != nil else { return }
    let completions = stopCompletions
    stopCompletions.removeAll()
    completions.forEach { $0(error) }
  }

  /// What happened since this was last asked.
  func takeCounts() -> Counts {
    queue.sync {
      defer { counts = Counts() }
      return counts
    }
  }

  // MARK: SCStreamOutput

  func stream(_ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer, of type: SCStreamOutputType) {
    if type == .audio {
      audioLock.lock()
      let active = _audioActive
      let callback = _onAudio
      audioLock.unlock()
      guard active, sampleBuffer.isValid else { return }
      callback?(sampleBuffer)
      return
    }
    guard type == .screen, self.stream === stream, !stopped, sampleBuffer.isValid else { return }
    let attachments = (CMSampleBufferGetSampleAttachmentsArray(sampleBuffer, createIfNecessary: false) as? [[SCStreamFrameInfo: Any]])?.first
    let status = (attachments?[.status] as? Int).flatMap(SCFrameStatus.init(rawValue:))
    // Only a complete frame is a new picture; the rest say that nothing changed. The first one
    // goes out whatever it is called: a still screen may not give another.
    guard let buffer = CMSampleBufferGetImageBuffer(sampleBuffer), status == .complete || last == nil else { return }
    let presented = CMSampleBufferGetPresentationTimeStamp(sampleBuffer)
    let now = HostClock.nanoseconds()
    let stamp = presented.isNumeric ? Int64(CMTimeGetSeconds(presented) * 1e9) : now
    let nowMach = mach_absolute_time()
    let shown = (attachments?[.displayTime] as? UInt64) ?? nowMach
    if windowID != 0 {
      // Use the sample buffer's actual capture PTS (`CMClockConvertHostTimeToSystemUnits`) rather than
      // `SCStreamFrameInfo.displayTime` (which is +16..33ms in the future for target vsync scanout),
      // preventing pre-move pixel buffers from matching post-move window coordinates!
      var captureMach = nowMach
      if presented.isNumeric {
        let ptsMach = CMClockConvertHostTimeToSystemUnits(presented)
        if ptsMach > 0, ptsMach <= nowMach &+ 2_400_000 { captureMach = ptsMach }
      }
      if Self.fusionAnnotateWindow?(windowID, displayID, buffer, captureMach) == false {
        return
      }
    } else {
      Self.fusionAnnotate?(displayID, buffer, shown)
    }
    last = buffer
    lastNew = now
    settleRepeatSentForCurrentFrame = false
    counts.captured += 1
    FrameTrace.mark("captured")
    let displayed = (attachments?[.displayTime] as? UInt64).map { HostClock.seconds(mach: $0) } ?? Double(stamp) / 1e9
    let needDirtyRects = (onDirtyFrame != nil) || hasLiveFrameObserver
    let dirtyRects = needDirtyRects ? DirtyRegionTracker.extractDirtyRects(from: attachments) : nil
    send(buffer, at: stamp, now: now, displayed: displayed, dirtyRects: dirtyRects, isRepeat: false)
    if let onPicture {
      onPicture(buffer, displayed)
    }
  }

  // MARK: SCStreamDelegate

  func stream(_ stream: SCStream, didStopWithError error: Error) {
    queue.async {
      guard self.stream === stream || self.stoppingStream === stream else { return }
      self.ended = true
      self.stream = nil
      self.audioOutputAdded = false
      self.setAudioActive(false)
      self.timer?.cancel()
      self.timer = nil
      if !self.stopped { self.onStop?(error.localizedDescription) }
      self.finishStopping()
    }
  }

  // MARK: Private

  private func setAudioActive(_ active: Bool) {
    audioLock.lock()
    _audioActive = active
    audioLock.unlock()
  }

  private static func interval(fps: Int) -> CMTime {
    CMTime(value: 1000, timescale: CMTimeScale(Double(fps) * 1000 * Tuning.captureRateSlack))
  }

  private func installPrivacyObserverIfNeeded() {
    guard privacyObserver == nil else { return }
    privacyObserver = NotificationCenter.default.addObserver(
      forName: CaptureExclusionRegistry.didChangeNotification,
      object: CaptureExclusionRegistry.shared,
      queue: nil
    ) { [weak self] _ in
      self?.queue.async { [weak self] in
        self?.refreshPrivacyFilter(attempt: 0)
      }
    }
  }

  /// Hot-updates the active `SCStream`'s `SCContentFilter` whenever excluded windows (privacy curtain,
  /// Live overlay) are shown, hidden, or recreated across display changes. Retries briefly if `replayd`
  /// hasn't published a brand-new `CGWindowID` yet.
  private func refreshPrivacyFilter(attempt: Int) {
    guard !stopped, windowID == 0, Self.fusionFilter == nil, stream != nil, displayID != 0 else { return }
    if attempt == 0 {
      privacyRefreshGeneration &+= 1
    }
    let gen = privacyRefreshGeneration
    let targetDisplayID = displayID
    Self.fetchShareableContent(maxAge: 0) { [weak self] content, _ in
      self?.queue.async { [weak self] in
        guard let self, !self.stopped, self.privacyRefreshGeneration == gen,
              self.windowID == 0, Self.fusionFilter == nil,
              let stream = self.stream, let content,
              let target = content.displays.first(where: { $0.displayID == targetDisplayID }) else { return }
        let excludedWanted = CaptureExclusionRegistry.shared.allWindowIDs()
        let excluded = excludedWanted.isEmpty ? [] : content.windows.filter { excludedWanted.contains($0.windowID) }
        let foundIDs = Set(excluded.map(\.windowID))
        let filter = SCContentFilter(display: target, excludingWindows: excluded)
        stream.updateContentFilter(filter) { error in
          if error == nil {
            CaptureExclusionRegistry.shared.noteFilterApplied(foundIDs)
          }
        }

        let delays: [Double] = [0.06, 0.15, 0.35]
        if !excludedWanted.isEmpty, !excludedWanted.isSubset(of: foundIDs), attempt < delays.count {
          self.queue.asyncAfter(deadline: .now() + delays[attempt]) { [weak self] in
            guard let self, !self.stopped, self.privacyRefreshGeneration == gen else { return }
            self.refreshPrivacyFilter(attempt: attempt + 1)
          }
        }
      }
    }
  }

  private func makeUpdatedConfiguration(from base: SCStreamConfiguration) -> SCStreamConfiguration {
    let next = SCStreamConfiguration()
    next.width = base.width
    next.height = base.height
    next.minimumFrameInterval = Self.interval(fps: fps)
    let nextPixelFormat: OSType = chroma444Enabled
      ? kCVPixelFormatType_32BGRA
      : kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange
    next.pixelFormat = nextPixelFormat
    if !chroma444Enabled {
      next.colorMatrix = CGDisplayStream.yCbCrMatrix_ITU_R_709_2
    }
    next.colorSpaceName = base.colorSpaceName
    next.queueDepth = hasLiveFrameObserver ? max(Tuning.captureQueueDepth, 7) : Tuning.captureQueueDepth
    next.showsCursor = base.showsCursor
    next.scalesToFit = base.scalesToFit
    if #available(macOS 14.0, *) { next.ignoreShadowsDisplay = base.ignoreShadowsDisplay }
    if #available(macOS 14.2, *) { next.includeChildWindows = base.includeChildWindows }
    next.capturesAudio = audioEnabled
    next.sampleRate = ScreenAudioConstants.sampleRate
    next.channelCount = ScreenAudioConstants.channels
    next.excludesCurrentProcessAudio = excludesCurrentProcessAudio
    return next
  }

  private func update(done: @escaping (String?) -> Void) {
    guard let stream, let currentConfig = configuration else { return done(nil) }
    var addedAudioNow = false
    if audioEnabled, !audioOutputAdded {
      do {
        try stream.addStreamOutput(self, type: .audio, sampleHandlerQueue: audioQueue)
        audioOutputAdded = true
        addedAudioNow = true
      } catch {
        return done(error.localizedDescription)
      }
    }
    // Build a fresh SCStreamConfiguration snapshot instead of mutating `self.configuration`
    // in place so concurrent calls never race and failed updates never leave poisoned state.
    let nextConfig = makeUpdatedConfiguration(from: currentConfig)
    updateGeneration &+= 1
    let gen = updateGeneration
    stream.updateConfiguration(nextConfig) { [weak self] error in
      guard let self else {
        done(error?.localizedDescription)
        return
      }
      self.queue.async {
        guard self.stream === stream else {
          done(error?.localizedDescription)
          return
        }
        if let error {
          if self.updateGeneration == gen, let stable = self.configuration {
            self.chroma444Enabled = (stable.pixelFormat == kCVPixelFormatType_32BGRA)
            self.audioEnabled = stable.capturesAudio
            self.excludesCurrentProcessAudio = stable.excludesCurrentProcessAudio
            self.setAudioActive(stable.capturesAudio)
            if addedAudioNow && !stable.capturesAudio && self.audioOutputAdded {
              try? stream.removeStreamOutput(self, type: .audio)
              self.audioOutputAdded = false
            }
          }
          done(error.localizedDescription)
          return
        }
        if self.updateGeneration == gen {
          self.configuration = nextConfig
          if !self.audioEnabled && self.audioOutputAdded {
            try? stream.removeStreamOutput(self, type: .audio)
            self.audioOutputAdded = false
          }
        }
        done(nil)
      }
    }
  }

  private func send(_ buffer: CVPixelBuffer, at stamp: Int64, now: Int64, displayed: Double? = nil, dirtyRects: [CGRect]? = nil, isRepeat: Bool = false) {
    if lastSent != 0 { counts.gap = max(counts.gap, Double(now - lastSent) / 1e9) }
    lastSent = now
    if let onDirtyFrame {
      // Always pass monotonic `HostClock.nanoseconds()` seconds (never future VSync `displayTime`)
      // so `DirtyRegionTracker` compares real frames and `singleSettleRepeat` on the exact same clock.
      onDirtyFrame(buffer, stamp, Double(now) / 1e9, dirtyRects, isRepeat)
    }
    liveObserverLock.lock()
    let liveObserver = _liveFrameObserver
    liveObserverLock.unlock()
    if let liveObserver {
      liveObserver(buffer, Double(now) / 1e9, dirtyRects, isRepeat)
    }
    if let delegate {
      let frame = RTCVideoFrame(buffer: RTCCVPixelBuffer(pixelBuffer: buffer), rotation: ._0, timeStampNs: stamp)
      delegate.capturer(self, didCapture: frame)
    }
  }

  /// Fused apps come and go: the filter follows them without restarting the stream.
  private func startFilterRefresh(display: SCDisplay) {
    let timer = DispatchSource.makeTimerSource(queue: queue)
    timer.schedule(deadline: .now() + 2, repeating: 2)
    timer.setEventHandler { [weak self] in
      guard let self, !self.stopped, !self.fusionIdleOverlay else { return }
      Self.fetchShareableContent(maxAge: 0.25) { content, _ in
        guard let content, let make = Self.fusionFilter else { return }
        self.queue.async {
          guard let stream = self.stream, !self.stopped,
                let target = content.displays.first(where: { $0.displayID == display.displayID }) else { return }
          stream.updateContentFilter(make(target, content)) { _ in }
        }
      }
    }
    timer.resume()
    filterTimer = timer
  }

  private func startRepeating() {
    let timer = DispatchSource.makeTimerSource(queue: queue)
    let step = Tuning.settleRepeatInterval / 2
    timer.schedule(deadline: .now() + step, repeating: step, leeway: .milliseconds(5))
    timer.setEventHandler { [weak self] in
      guard let self, let last = self.last else { return }
      let now = HostClock.nanoseconds()
      let interval: Double
      if self.singleSettleRepeat {
        guard !self.settleRepeatSentForCurrentFrame else { return }
        guard Double(now - self.lastNew) / 1e9 >= 0.15 else { return }
        self.settleRepeatSentForCurrentFrame = true
        self.initialRepeatsSent &+= 1
        if self.windowID == 0 {
          let shown = mach_absolute_time()
          Self.fusionAnnotate?(self.displayID, last, shown)
        }
        self.counts.repeated += 1
        self.send(last, at: now, now: now, displayed: Double(now) / 1e9, dirtyRects: [], isRepeat: true)
        return
      }
      if self.fusionIdleOverlay {
        // Send only the first 2 frames so WebRTC `receivedPicture` turns true immediately, then
        // stay completely silent until a popup menu opens so idle overlay streams cost 0% GPU/encoder!
        guard self.initialRepeatsSent < 2 else { return }
        interval = Tuning.settleRepeatInterval
      } else {
        let settling = Double(now - self.lastNew) / 1e9 < Tuning.settleWindow
        interval = settling ? Tuning.settleRepeatInterval : Tuning.idleRepeatInterval
      }
      guard Double(now - self.lastSent) / 1e9 >= interval else { return }
      self.initialRepeatsSent &+= 1
      // Per-window buffers (`windowID != 0`) keep the exact `FusionMetadata` attached when `last`
      // was captured so repeating a still frame never mixes old pixels with newer window coordinates!
      if self.windowID == 0 {
        let shown = mach_absolute_time()
        Self.fusionAnnotate?(self.displayID, last, shown)
      }
      self.counts.repeated += 1
      self.send(last, at: now, now: now, displayed: Double(now) / 1e9, dirtyRects: [], isRepeat: true)
    }
    timer.resume()
    self.timer = timer
  }
}
