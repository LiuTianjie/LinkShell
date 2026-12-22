import CoreGraphics
import Foundation
import LinkShellScreen
import QuartzCore

/// Orchestrates one active LinkShell Live session inside `LinkShell.app`, wiring `LiveBinaryPipe`,
/// `LivePrivacyGuard`, `LiveAXInspector`, `InputArbiter`, `LiveActionExecutor`, `LivePerceptionTap`,
/// `LiveAudioBridge`, `LiveWindowManager`, and `LiveOverlayWindow` to `Service` and active remote screen transports.
final class LiveSession {
  static let captureNowAxMinInterval: CFTimeInterval = 0.60
  static let ocrFallbackElementThreshold = 14
  static let ocrFallbackMinInterval: CFTimeInterval = 1.5

  let id: String

  private let link: Link
  private let socketPath: String
  private let targetSampleRate: UInt32
  private let liveAudioChannel: Bool
  private let somBadgesEnabled: Bool
  private var display: Display
  private var closed = false

  private var pipe: LiveBinaryPipe?
  private let privacyGuard = LivePrivacyGuard()
  private let axInspector = LiveAXInspector()
  private let windowManager = LiveWindowManager()
  private let menuInspector = LiveMenuInspector()
  private let arbiter: InputArbiter
  private let executor: LiveActionExecutor
  private var perceptionTap: LivePerceptionTap?
  private var audioBridge: LiveAudioBridge?
  private let overlayWindow: LiveOverlayWindow

  private var lastCaptureNowAxAt: CFTimeInterval = -.infinity
  private var captureNowAxInFlight = false
  private let ocrFallbackQueue = DispatchQueue(label: "com.bd.linkshell.live.ocrfallback", qos: .userInitiated)
  private let ocrFallbackLock = NSLock()
  private var lastOcrFallbackAt: CFTimeInterval = -.infinity
  private var lastOcrFallbackDisplayID: CGDirectDisplayID = 0
  private var cachedOcrFallbackElements: [LiveAxElement] = []

  // Internal test hooks (nil in production => uses live tap / AX inspector / binary pipe).
  var captureNowClock: () -> CFTimeInterval = CACurrentMediaTime
  var onCaptureNowFrameOverride: ((Int) -> Void)?
  var onCaptureNowAxOverride: ((CGDirectDisplayID, Bool, @escaping (LiveAXInspector.InspectResult) -> Void) -> Void)?
  var onCaptureNowSendAxOverride: ((LiveAxSnapshot) -> Void)?

  private weak var attachedNativeSender: NativeScreenSender?
  private weak var attachedWebRTCSession: ScreenSession?

  init(
    id: String,
    command: [String: Any],
    link: Link,
    defaultDisplay: Display? = nil
  ) {
    self.id = id
    self.link = link
    self.socketPath = (command["socket"] as? String) ?? ""
    let rawRate = (command["targetSampleRate"] as? NSNumber)?.uint32Value ?? 16_000
    self.targetSampleRate = rawRate > 0 ? rawRate : 16_000
    self.liveAudioChannel = (command["liveAudioChannel"] as? Bool) ?? true
    self.somBadgesEnabled = (command["somBadges"] as? Bool) ?? false

    let initialMode = LiveMode(raw: command["mode"] as? String)
    let initialFence = LiveFence(dictionary: command["fence"] as? [String: Any])
    self.display = Self.resolveDisplay(spec: command["display"], fallback: defaultDisplay)

    self.arbiter = InputArbiter(mode: initialMode, fence: initialFence)
    self.executor = LiveActionExecutor(
      arbiter: arbiter,
      axInspector: axInspector,
      privacyGuard: privacyGuard,
      link: link
    )
    self.overlayWindow = LiveOverlayWindow(displayID: display.id)
  }

  deinit {
    close(emitClosed: false, reason: nil)
  }

  func start(nativeSender: NativeScreenSender?, webRTCSession: ScreenSession?) {
    guard !closed else { return }
    guard !socketPath.isEmpty, let binaryPipe = LiveBinaryPipe(socketPath: socketPath) else {
      emitError(code: "LIVE_PIPE_CONNECT_FAILED", message: "failed to connect live binary socket")
      close(emitClosed: true, reason: "pipe_connect_failed")
      return
    }
    self.pipe = binaryPipe

    let tap = LivePerceptionTap(displayID: display.id, pipe: binaryPipe, privacyGuard: privacyGuard)
    tap.drawSomElementBadges = somBadgesEnabled
    tap.excludedAIWindowIDsProvider = { [weak self] in
      guard let id = self?.overlayWindow.badgeWindowID else { return [] }
      return [id]
    }
    self.perceptionTap = tap
    executor.sampleLumaPatch = { [weak tap] pt in
      tap?.sampleLumaPatch64(atNormalizedPoint: pt)
    }

    let audio = LiveAudioBridge(pipe: binaryPipe, targetSampleRate: targetSampleRate)
    audio.onDownlinkPacket = { [weak self] packet in
      self?.attachedNativeSender?.sendLiveAiAudio(packet)
    }
    audio.onAudioFlush = { [weak self] audioEpoch in
      self?.attachedNativeSender?.sendLiveControl([
        "t": "live.audioFlush",
        "audioEpoch": Int(audioEpoch),
      ])
    }
    self.audioBridge = audio

    binaryPipe.onFrame = { [weak audio] frame in
      audio?.handleHostFrame(frame)
    }
    binaryPipe.onDisconnect = { [weak self] reason in
      DispatchQueue.main.async { [weak self] in
        self?.close(emitClosed: true, reason: reason ?? "pipe_closed")
      }
    }
    binaryPipe.start()

    privacyGuard.onChange = { [weak self] paused, reason in
      DispatchQueue.main.async { [weak self] in
        guard let self, !self.closed else { return }
        var msg: [String: Any] = ["t": "live.privacy", "v": self.id, "paused": paused]
        if let reason { msg["reason"] = reason.rawValue }
        self.link.emit(msg)
      }
    }
    privacyGuard.start(displayID: display.id)

    arbiter.onBargeIn = { [weak self] epoch, reason in
      guard let self else { return }
      if reason == .speechEnd {
        self.audioBridge?.sendSpeechEnd()
        return
      }
      // Only wipe visual overlays immediately on emergency stop; casual mouse/touch barge-in still
      // cancels AI actions & audio via the arbiter/host without flashing away active sketches.
      if reason == .emergencyStop {
        self.overlayWindow.optimisticBargeIn()
        self.attachedNativeSender?.sendLiveControl([
          "t": "live.overlay",
          "epoch": epoch,
          "seq": 0,
          "items": [],
        ])
      }
      self.link.emit([
        "t": "live.bargeIn",
        "v": self.id,
        "epoch": epoch,
        "reason": reason.rawValue,
        "quietMs": self.arbiter.lastBargeInQuietMs,
      ])
    }
    arbiter.start()

    overlayWindow.onBadgeAction = { [weak self] action in
      guard let self, !self.closed else { return }
      switch action {
      case .clearCanvas:
        self.perceptionTap?.requestFreshFrame(delayMs: 90)
      case .pause:
        let nextEpoch = self.arbiter.currentEpoch + 1
        self.arbiter.syncFromHostBargeIn(epoch: nextEpoch, isEmergency: false)
        self.link.emit([
          "t": "live.bargeIn",
          "v": self.id,
          "epoch": nextEpoch,
          "reason": LiveBargeInReason.localKey.rawValue,
        ])
      case .stop:
        self.arbiter.preemptByRemoteInput(reason: .emergencyStop)
      }
    }
    overlayWindow.onWidgetDismiss = { [weak self] widgetId in
      guard let self, !self.closed else { return }
      self.link.emit([
        "t": "live.canvas.dismissed",
        "v": self.id,
        "id": widgetId,
      ])
      self.perceptionTap?.requestFreshFrame(delayMs: 90)
    }
    overlayWindow.open()
    let opening = Self.statusBadge(state: "connecting", activity: "idle", mode: "copilot", privacyReason: nil)
    overlayWindow.setStatus(text: opening.text, colorToken: opening.color, pulsing: false, mood: opening.mood)
    attachNativeSender(nativeSender)
    attachWebRTCSession(webRTCSession)
    tap.start(capturer: matchingActiveCapturer())
    // Warm up the AX snapshot + companion secondary-display overview right away so multi-monitor
    // awareness & `[eN]` SoM tags are ready from Turn 1 without waiting for `peek_display`.
    refreshAxSnapshot(force: true, requestFrameAfter: true)
    tap.captureSecondaryOverviewIfNeeded(force: true)

    link.emit([
      "t": "live.ready",
      "v": id,
      "display": [
        "id": String(display.id),
        "w": Int(display.bounds.width.rounded()),
        "h": Int(display.bounds.height.rounded()),
        "scale": display.scale,
      ],
      "axTrusted": Permissions.trusted(),
      "recording": Permissions.recording(),
      "bargeInEpoch": arbiter.currentEpoch,
      "displayGen": arbiter.displayGeneration,
    ])
  }

  // MARK: - Command Dispatch

  func handle(_ command: [String: Any]) {
    guard !closed, let kind = command["t"] as? String else { return }
    switch kind {
    case "live.mode":
      let nextMode = LiveMode(raw: command["mode"] as? String)
      arbiter.mode = nextMode
      if nextMode == .tutor {
        overlayWindow.clear()
      }

    case "live.bargeIn":
      let epoch = (command["epoch"] as? NSNumber)?.intValue ?? (arbiter.currentEpoch + 1)
      let reason = (command["reason"] as? String) ?? "remote_input"
      let isEmergency = (reason == "emergency_stop" || reason == "stop")
      arbiter.syncFromHostBargeIn(epoch: epoch, isEmergency: isEmergency)
      if isEmergency {
        overlayWindow.optimisticBargeIn()
      }

    case "live.fence":
      arbiter.fence = LiveFence(dictionary: command["fence"] as? [String: Any])

    case "live.steering":
      if let rev = (command["steeringRev"] as? NSNumber)?.intValue {
        arbiter.updateSteeringRevision(rev)
      }

    case "live.ax":
      let reqId = (command["reqId"] as? String) ?? ""
      let force = (command["force"] as? Bool) ?? false
      let targetDisplayID = display.id
      axInspector.inspectAsync(displayID: targetDisplayID, force: force) { [weak self] result in
        guard let self else { return }
        let emitResult: (LiveAxSnapshot?) -> Void = { [weak self] finalSnapshot in
          DispatchQueue.main.async { [weak self] in
            guard let self, !self.closed else { return }
            var msg: [String: Any] = ["t": "live.ax.result", "v": self.id, "reqId": reqId]
            if result.unchanged {
              msg["unchanged"] = true
            } else {
              msg["unchanged"] = false
              if let snapshot = finalSnapshot {
                msg["snapshot"] = snapshot.toDictionary()
                self.perceptionTap?.updateAxOverlay(snapshot: snapshot)
              }
            }
            self.link.emit(msg)
          }
        }
        if !result.unchanged, let snapshot = result.snapshot {
          self.enrichSnapshotWithOcrFallbackIfNeeded(snapshot, displayID: targetDisplayID, completion: emitResult)
        } else {
          emitResult(nil)
        }
      }

    case "live.captureNow":
      let forceAx = (command["forceAx"] as? Bool) ?? false
      let skipAx = (command["skipAx"] as? Bool) ?? false
      handleCaptureNow(forceAx: forceAx, skipAx: skipAx)

    case "live.workspace":
      let reqId = (command["reqId"] as? String) ?? ""
      let activeID = display.id
      windowManager.listWorkspace(activeDisplayID: activeID) { [weak self] res in
        DispatchQueue.main.async { [weak self] in
          guard let self, !self.closed else { return }
          var msg: [String: Any] = [
            "t": "live.workspace.result",
            "v": self.id,
            "reqId": reqId,
            "ok": res.ok,
            "displays": res.displays.map { $0.toDictionary() },
            "windows": res.windows.map { $0.toDictionary() },
          ]
          if let front = res.frontApp { msg["frontApp"] = front.toDictionary() }
          if let err = res.error { msg["error"] = err }
          self.link.emit(msg)
        }
      }

    case "live.peekDisplay":
      let reqId = (command["reqId"] as? String) ?? ""
      let spec = command["display"] as? String
      let activeID = display.id
      let displays = Display.all
      let names = LiveWindowManager.snapshotDisplayNames()
      guard let target = LiveWindowManager.resolveDisplayTarget(
        spec: spec,
        activeDisplayID: activeID,
        displays: displays,
        screenNames: names
      ) else {
        link.emit([
          "t": "live.peekDisplay.result",
          "v": id,
          "reqId": reqId,
          "ok": false,
          "error": "no connected display found",
        ])
        return
      }
      let targetName = LiveWindowManager.displayLabel(for: target, screenNames: names)
      let isCurrent = target.id == activeID
      let banner = isCurrent
        ? "ACTIVE: Display \(target.id) · \(targetName)"
        : "PEEK: Display \(target.id) · \(targetName) (非当前观看屏, 仅查看内容)"
      let targetInfo: [String: Any] = [
        "id": String(target.id),
        "name": targetName,
        "w": Int(target.bounds.width.rounded()),
        "h": Int(target.bounds.height.rounded()),
        "active": isCurrent,
        "builtin": CGDisplayIsBuiltin(target.id) != 0,
      ]
      // Run workspace listing and display frame capture in parallel so peek_display never stalls
      // sequentially, and always emit a result even when `perceptionTap` is nil.
      let group = DispatchGroup()
      let stateLock = NSLock()
      var matchingWindows: [[String: Any]] = []
      var delivered = false

      group.enter()
      windowManager.listWorkspace(activeDisplayID: activeID) { ws in
        let wins = ws.windows
          .filter { $0.displayId == String(target.id) && !$0.minimized }
          .map { $0.toDictionary() }
        stateLock.lock()
        matchingWindows = wins
        stateLock.unlock()
        group.leave()
      }

      if let tap = perceptionTap {
        group.enter()
        tap.captureDisplayPeek(reqId: reqId, targetDisplayID: target.id, label: banner) { ok in
          stateLock.lock()
          delivered = ok
          stateLock.unlock()
          group.leave()
        }
      }

      group.notify(queue: .main) { [weak self] in
        guard let self, !self.closed else { return }
        stateLock.lock()
        let finalWindows = matchingWindows
        let finalDelivered = delivered
        stateLock.unlock()
        var resultMsg: [String: Any] = [
          "t": "live.peekDisplay.result",
          "v": self.id,
          "reqId": reqId,
          "ok": finalDelivered,
          "display": targetInfo,
          "windows": finalWindows,
          "frameDelivered": finalDelivered,
        ]
        if !finalDelivered {
          resultMsg["error"] = "failed to capture display snapshot"
        }
        self.link.emit(resultMsg)
      }

    case "live.window":
      let reqId = (command["reqId"] as? String) ?? ""
      let rawAction = (command["action"] as? String) ?? ""
      let appQuery = command["app"] as? String
      let rawBundleId = (command["bundleId"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
      let bundleId = (rawBundleId?.isEmpty == false) ? rawBundleId : nil
      guard let action = LiveWindowAction(rawValue: rawAction) else {
        link.emit([
          "t": "live.window.result",
          "v": id,
          "reqId": reqId,
          "ok": false,
          "error": "unsupported window action '\(rawAction)'",
        ])
        return
      }
      let targetDisplayID = display.id
      let targetVisibleFrame = LiveWindowLayout.visibleFrameInCG(for: targetDisplayID)
      let currentFence = arbiter.fence
      let preScreenDigest = perceptionTap?.sampleFullFrameDigest()
      windowManager.manageWindow(
        action: action,
        appQuery: appQuery,
        bundleId: bundleId,
        displayID: targetDisplayID,
        targetVisibleFrame: targetVisibleFrame,
        fence: currentFence,
        privacyGuard: privacyGuard
      ) { [weak self] res in
        let worldState = LiveMenuInspector.readWorldStateSummary()
        DispatchQueue.main.async { [weak self] in
          guard let self, !self.closed else { return }
          var msg: [String: Any] = [
            "t": "live.window.result",
            "v": self.id,
            "reqId": reqId,
            "ok": res.ok,
          ]
          worldState.apply(to: &msg)
          if let app = res.app { msg["app"] = app }
          if let moved = res.movedToDisplay { msg["movedToDisplay"] = moved }
          if let onActive = res.onActiveDisplay { msg["onActiveDisplay"] = onActive }
          if let isFullScreen = res.isFullScreen { msg["isFullScreen"] = isFullScreen }
          if let err = res.error { msg["error"] = err }
          if let pre = preScreenDigest, let post = self.perceptionTap?.sampleFullFrameDigest() {
            let diff = (LivePixelDiff.meanAbsDiff(pre, post) * 100.0).rounded() / 100.0
            msg["screenDiff"] = diff
            msg["screenChanged"] = diff >= LivePixelDiff.fullScreenChangeThreshold
          }
          self.link.emit(msg)
          if res.ok {
            // Refresh AX after window move/focus so `[eN]` SoM tags reflect the newly focused app immediately.
            self.refreshAxSnapshot(force: true, requestFrameAfter: true)
            let frameDelay = (action == .fullscreen || action == .exitFullscreen) ? 420 : 120
            self.perceptionTap?.requestFreshFrame(delayMs: frameDelay)
          }
        }
      }

    case "live.menu":
      let reqId = (command["reqId"] as? String) ?? ""
      let menuAction = (command["action"] as? String)?.lowercased() ?? "list"
      let appQuery = command["app"] as? String
      let rawBundleId = (command["bundleId"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
      let bundleId = (rawBundleId?.isEmpty == false) ? rawBundleId : nil
      let query = (command["query"] as? String) ?? ""
      let repeatCount = (command["repeat"] as? NSNumber)?.intValue ?? 1
      if menuAction == "trigger" {
        let preScreenDigest = perceptionTap?.sampleFullFrameDigest()
        let tapRef = perceptionTap
        menuInspector.triggerMenu(appQuery: appQuery, bundleId: bundleId, query: query, repeatCount: repeatCount) { [weak self] res in
          if res.ok { usleep(110_000) }
          let worldState = LiveMenuInspector.readWorldStateSummary()
          let postDigest = tapRef?.sampleFullFrameDigest()
          DispatchQueue.main.async { [weak self] in
            guard let self, !self.closed else { return }
            var msg: [String: Any] = [
              "t": "live.menu.result",
              "v": self.id,
              "reqId": reqId,
              "ok": res.ok,
              "action": "trigger",
              "triggeredCount": res.triggeredCount,
            ]
            worldState.apply(to: &msg)
            if let app = res.app { msg["app"] = app }
            if let bundle = res.bundle { msg["bundle"] = bundle }
            if let matched = res.matchedPath { msg["matchedPath"] = matched }
            if let sc = res.shortcut { msg["shortcut"] = sc }
            if !res.suggestions.isEmpty { msg["suggestions"] = res.suggestions }
            if let err = res.error { msg["error"] = err }
            if let pre = preScreenDigest, let post = postDigest {
              let diff = (LivePixelDiff.meanAbsDiff(pre, post) * 100.0).rounded() / 100.0
              msg["screenDiff"] = diff
              msg["screenChanged"] = diff >= LivePixelDiff.fullScreenChangeThreshold
            }
            self.link.emit(msg)
            if res.ok {
              self.refreshAxSnapshot(force: true, requestFrameAfter: true)
              let isFs = (res.matchedPath ?? "").lowercased().contains("full") || (res.matchedPath ?? "").contains("全屏")
              self.perceptionTap?.requestFreshFrame(delayMs: isFs ? 420 : 120)
            }
          }
        }
      } else {
        menuInspector.listMenus(appQuery: appQuery, bundleId: bundleId, query: query.isEmpty ? nil : query) { [weak self] res in
          DispatchQueue.main.async { [weak self] in
            guard let self, !self.closed else { return }
            var msg: [String: Any] = [
              "t": "live.menu.result",
              "v": self.id,
              "reqId": reqId,
              "ok": res.ok,
              "action": "list",
              "items": res.items,
              "totalFound": res.totalFound,
            ]
            if let app = res.app { msg["app"] = app }
            if let bundle = res.bundle { msg["bundle"] = bundle }
            if let err = res.error { msg["error"] = err }
            self.link.emit(msg)
          }
        }
      }

    case "live.roi":
      let reqId = (command["reqId"] as? String) ?? ""
      if let rawRect = command["rect"] as? [NSNumber], rawRect.count == 4 {
        perceptionTap?.captureROI(reqId: reqId, rect: rawRect.map(\.doubleValue))
      }

    case "live.exec":
      let reqId = (command["reqId"] as? String) ?? ""
      let epoch = (command["epoch"] as? NSNumber)?.intValue ?? -1
      let expectedDisplayGen = (command["displayGen"] as? NSNumber)?.intValue
      let expectedSteeringRev = (command["steeringRev"] as? NSNumber)?.intValue
      let rawActions = (command["actions"] as? [[String: Any]]) ?? []
      let actions = rawActions.compactMap(LiveAction.parse)
      let verifyAxMs = (command["verifyAxMs"] as? NSNumber)?.intValue
      let targetDisplayID = display.id
      let preScreenDigest = perceptionTap?.sampleFullFrameDigest()
      let tapRef = perceptionTap
      executor.execute(
        epoch: epoch,
        actions: actions,
        verifyAxMs: verifyAxMs,
        displayID: targetDisplayID,
        expectedDisplayGen: expectedDisplayGen,
        expectedSteeringRev: expectedSteeringRev
      ) { [weak self] result in
        let worldState = LiveMenuInspector.readWorldStateSummary()
        let postScreenDigest = tapRef?.sampleFullFrameDigest()
        DispatchQueue.main.async { [weak self] in
          guard let self, !self.closed else { return }
          var msg: [String: Any] = [
            "t": "live.exec.result",
            "v": self.id,
            "reqId": reqId,
            "ok": result.ok,
            "epoch": result.epoch,
            "completed": result.completed,
            "dispatched": result.dispatched,
            "execMs": result.execMs,
            "displayGen": self.arbiter.displayGeneration,
          ]
          worldState.apply(to: &msg)
          if let reason = result.abortedReason { msg["abortedReason"] = reason.rawValue }
          if let error = result.error { msg["error"] = error }
          if let visualChanged = result.visualChanged { msg["visualChanged"] = visualChanged }
          if let visualDiff = result.visualDiff { msg["visualDiff"] = visualDiff }
          var screenChangedFlag: Bool?
          if let pre = preScreenDigest, let post = postScreenDigest {
            let sDiff = (LivePixelDiff.meanAbsDiff(pre, post) * 100.0).rounded() / 100.0
            msg["screenDiff"] = sDiff
            screenChangedFlag = (result.visualChanged == true) || (sDiff >= LivePixelDiff.fullScreenChangeThreshold)
            msg["screenChanged"] = screenChangedFlag!
          }
          if let effect = result.effectObserved ?? screenChangedFlag {
            msg["effectObserved"] = effect || (screenChangedFlag == true)
          }
          if let clickedPoint = result.clickedPoint {
            msg["clickedPoint"] = clickedPoint
            if clickedPoint.count == 2 {
              self.perceptionTap?.recordLastClick(
                point: CGPoint(x: clickedPoint[0], y: clickedPoint[1]),
                displayID: targetDisplayID
              )
            }
          }
          if let hit = result.hitElement { msg["hitElement"] = hit.toDictionary() }
          let finishEmit: (LiveAxSnapshot?) -> Void = { [weak self] finalPostAx in
            guard let self, !self.closed else { return }
            if let finalPostAx {
              msg["postAx"] = finalPostAx.toDictionary()
              self.perceptionTap?.updateAxOverlay(snapshot: finalPostAx)
            }
            self.link.emit(msg)
            if result.ok && result.completed > 0 {
              self.perceptionTap?.requestFreshFrame(delayMs: 110)
            }
          }
          if let postAx = result.postAx, postAx.elements.count <= Self.ocrFallbackElementThreshold {
            let invalidateCache = (result.visualChanged == true) || (screenChangedFlag == true)
            self.enrichSnapshotWithOcrFallbackIfNeeded(
              postAx,
              displayID: targetDisplayID,
              forceRefresh: invalidateCache
            ) { enriched in
              DispatchQueue.main.async { finishEmit(enriched) }
            }
          } else {
            finishEmit(result.postAx)
          }
        }
      }

    case "live.clickText":
      let reqId = (command["reqId"] as? String) ?? ""
      let epoch = (command["epoch"] as? NSNumber)?.intValue ?? -1
      let expectedDisplayGen = (command["displayGen"] as? NSNumber)?.intValue
      let expectedSteeringRev = (command["steeringRev"] as? NSNumber)?.intValue
      let query = (command["text"] as? String) ?? ""
      let button = (command["button"] as? String) ?? "left"
      let clicks = (command["clicks"] as? NSNumber)?.intValue ?? 1
      let verifyAxMs = (command["verifyAxMs"] as? NSNumber)?.intValue
      let maxDist = (command["maxDist"] as? NSNumber)?.doubleValue
      let nearPt: CGPoint? = {
        guard let arr = command["near"] as? [NSNumber], arr.count == 2 else { return nil }
        return CGPoint(x: arr[0].doubleValue, y: arr[1].doubleValue)
      }()
      let targetDisplayID = display.id
      let tapRef = perceptionTap
      let activeWinRect = axInspector.latestWindowRect(for: targetDisplayID)
      executor.executeClickText(
        epoch: epoch,
        query: query,
        near: nearPt,
        maxDist: maxDist,
        button: button,
        clicks: clicks,
        verifyAxMs: verifyAxMs,
        displayID: targetDisplayID,
        expectedDisplayGen: expectedDisplayGen,
        expectedSteeringRev: expectedSteeringRev,
        ocrLookup: { q, near in
          tapRef?.recognizeTextInCurrentFrame(query: q, near: near, windowRect: activeWinRect) ?? LivePerceptionTap.OCRSearchResult(best: nil, nearby: [])
        }
      ) { [weak self] res in
        DispatchQueue.main.async { [weak self] in
          guard let self, !self.closed else { return }
          let r = res.exec
          var msg: [String: Any] = [
            "t": "live.clickText.result",
            "v": self.id,
            "reqId": reqId,
            "ok": r.ok,
            "epoch": r.epoch,
            "completed": r.completed,
            "dispatched": r.dispatched,
            "execMs": r.execMs,
            "displayGen": self.arbiter.displayGeneration,
          ]
          if let effect = r.effectObserved { msg["effectObserved"] = effect }
          if let reason = r.abortedReason { msg["abortedReason"] = reason.rawValue }
          if let error = r.error { msg["error"] = error }
          if let visualChanged = r.visualChanged { msg["visualChanged"] = visualChanged }
          if let visualDiff = r.visualDiff { msg["visualDiff"] = visualDiff }
          if let clickedPoint = r.clickedPoint {
            msg["clickedPoint"] = clickedPoint
            if clickedPoint.count == 2 {
              self.perceptionTap?.recordLastClick(
                point: CGPoint(x: clickedPoint[0], y: clickedPoint[1]),
                displayID: targetDisplayID
              )
            }
          }
          if let hit = r.hitElement { msg["hitElement"] = hit.toDictionary() }
          if let matchedBy = res.matchedBy { msg["matchedBy"] = matchedBy }
          if let matchedText = res.matchedText { msg["matchedText"] = matchedText }
          if !res.nearbyText.isEmpty { msg["nearbyText"] = res.nearbyText }
          let finishClickTextEmit: (LiveAxSnapshot?) -> Void = { [weak self] finalPostAx in
            guard let self, !self.closed else { return }
            if let finalPostAx {
              msg["postAx"] = finalPostAx.toDictionary()
              self.perceptionTap?.updateAxOverlay(snapshot: finalPostAx)
            }
            self.link.emit(msg)
            if r.ok && r.completed > 0 {
              self.perceptionTap?.requestFreshFrame(delayMs: 110)
            }
          }
          if let postAx = r.postAx, postAx.elements.count <= Self.ocrFallbackElementThreshold {
            self.enrichSnapshotWithOcrFallbackIfNeeded(
              postAx,
              displayID: targetDisplayID,
              forceRefresh: r.visualChanged == true
            ) { enriched in
              DispatchQueue.main.async { finishClickTextEmit(enriched) }
            }
          } else {
            finishClickTextEmit(r.postAx)
          }
        }
      }

    case "live.canvas":
      handleCanvasCommand(command)

    case "live.overlay":
      let epoch = (command["epoch"] as? NSNumber)?.intValue ?? arbiter.currentEpoch
      let seq = (command["seq"] as? NSNumber)?.intValue ?? 0
      let items = (command["items"] as? [[String: Any]]) ?? []
      // Rendered directly in the captured Mac desktop window so remote video carries the exact
      // same vector artwork with zero duplicate layer flicker or desync.
      overlayWindow.apply(epoch: epoch, seq: seq, items: items)
      let hasSvg = items.contains { ($0["k"] as? String) == "svg" }
      let hasDrawable = items.contains { raw in
        guard let k = raw["k"] as? String else { return false }
        return k == "path" || k == "box" || k == "arrow"
      }
      if hasSvg {
        perceptionTap?.requestFreshFrame(delayMs: 180)
      } else if hasDrawable {
        perceptionTap?.requestFreshFrame(delayMs: 90)
      }

    case "live.status":
      let state = (command["state"] as? String) ?? "idle"
      let activity = (command["activity"] as? String) ?? "idle"
      let mode = (command["mode"] as? String) ?? "copilot"
      let privacyReason = command["privacyReason"] as? String
      let badge = Self.statusBadge(state: state, activity: activity, mode: mode, privacyReason: privacyReason)
      overlayWindow.setStatus(text: badge.text, colorToken: badge.color, pulsing: badge.pulsing, mood: badge.mood)

    case "live.speech":
      // Reserved hook for local visual indicator when AI is speaking.
      break

    default:
      break
    }
  }

  // MARK: - Remote Screen Session Attachment

  func attachNativeSender(_ sender: NativeScreenSender?) {
    guard !closed else { return }
    if attachedNativeSender === sender { return }
    detachNativeSender()
    attachedNativeSender = sender
    guard let sender else {
      refreshCapturerAttachment()
      return
    }
    sender.onLiveBargeIn = { [weak self] reason in
      self?.arbiter.preemptByRemoteInput(reason: reason)
    }
    sender.onLiveMicPacket = { [weak self] data in
      self?.audioBridge?.handleClientMicPacket(data)
    }
    sender.onCapturerChanged = { [weak self] in
      DispatchQueue.main.async { [weak self] in
        self?.refreshCapturerAttachment()
      }
    }
    sender.onLiveTransportConnected = { [weak self] in
      DispatchQueue.main.async { [weak self] in
        self?.sendVoiceHintToViewer(active: true)
      }
    }
    sendVoiceHintToViewer(active: true)
    refreshCapturerAttachment()
  }

  func attachWebRTCSession(_ session: ScreenSession?) {
    guard !closed else { return }
    if attachedWebRTCSession === session { return }
    detachWebRTCSession()
    attachedWebRTCSession = session
    guard let session else {
      refreshCapturerAttachment()
      return
    }
    session.onLiveBargeIn = { [weak self] reason in
      self?.arbiter.preemptByRemoteInput(reason: reason)
    }
    session.onLiveMicPacket = { [weak self] data in
      self?.audioBridge?.handleClientMicPacket(data)
    }
    session.onCapturerChanged = { [weak self] in
      DispatchQueue.main.async { [weak self] in
        self?.refreshCapturerAttachment()
      }
    }
    refreshCapturerAttachment()
  }

  func close(emitClosed: Bool = true, reason: String? = nil) {
    guard !closed else { return }
    closed = true

    sendVoiceHintToViewer(active: false)
    attachedNativeSender?.sendLiveControl([
      "t": "live.overlay",
      "epoch": arbiter.currentEpoch + 1,
      "seq": 0,
      "items": [],
    ])
    detachNativeSender()
    detachWebRTCSession()

    arbiter.onBargeIn = nil
    arbiter.stop()
    privacyGuard.onChange = nil
    privacyGuard.stop()
    executor.sampleLumaPatch = nil
    resetOcrFallbackCache()
    perceptionTap?.stop()
    perceptionTap = nil
    audioBridge?.onDownlinkPacket = nil
    audioBridge?.onAudioFlush = nil
    audioBridge?.reset()
    audioBridge = nil
    overlayWindow.onBadgeAction = nil
    overlayWindow.onWidgetDismiss = nil
    overlayWindow.close()
    pipe?.onFrame = nil
    pipe?.onDisconnect = nil
    pipe?.close()
    pipe = nil

    if emitClosed {
      var msg: [String: Any] = ["t": "live.closed", "v": id]
      if let reason { msg["reason"] = reason }
      link.emit(msg)
    }
  }

  // MARK: - Helpers

  private func handleCanvasCommand(_ command: [String: Any]) {
    let reqId = (command["reqId"] as? String) ?? ""
    let action = ((command["action"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    let rawId = ((command["id"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    let objId = rawId.isEmpty ? "obj_\(Int(Date().timeIntervalSince1970 * 1000))" : rawId
    let ttlMs = (command["ttl"] as? NSNumber)?.intValue ?? 0

    func reply(_ payload: [String: Any]) {
      var msg = payload
      msg["t"] = "live.canvas.result"
      msg["v"] = self.id
      msg["reqId"] = reqId
      self.link.emit(msg)
    }

    switch action {
    case "clear":
      overlayWindow.clearCanvas()
      perceptionTap?.requestFreshFrame(delayMs: 110)
      reply(["ok": true, "cleared": true])

    case "remove":
      let removed = overlayWindow.removeCanvasObject(id: objId)
      if removed { perceptionTap?.requestFreshFrame(delayMs: 110) }
      reply(["ok": removed, "id": objId, "removed": removed])

    case "move":
      let rectOpt: CGRect? = {
        guard let rawRect = command["rect"] as? [NSNumber], rawRect.count == 4 else { return nil }
        return CGRect(
          x: rawRect[0].doubleValue,
          y: rawRect[1].doubleValue,
          width: rawRect[2].doubleValue,
          height: rawRect[3].doubleValue
        )
      }()
      let x = (command["x"] as? NSNumber)?.doubleValue
      let y = (command["y"] as? NSNumber)?.doubleValue
      let w = (command["w"] as? NSNumber)?.doubleValue
      let h = (command["h"] as? NSNumber)?.doubleValue
      guard rectOpt != nil || x != nil || y != nil || w != nil || h != nil else {
        reply(["ok": false, "id": rawId.isEmpty ? objId : rawId, "error": "move requires rect:[x,y,w,h] or normalized x/y/w/h"])
        return
      }
      let moveRes = overlayWindow.moveCanvasObjectReturningRect(id: rawId, rect: rectOpt, x: x, y: y, w: w, h: h)
      if moveRes.moved { perceptionTap?.requestFreshFrame(delayMs: 180) }
      let resolvedMoveId = rawId.isEmpty ? (overlayWindow.inspectCanvasSvg(id: "").id ?? objId) : rawId
      var moveReply: [String: Any] = ["ok": moveRes.moved, "id": resolvedMoveId, "moved": moveRes.moved]
      if let rect = moveRes.rect {
        moveReply["rect"] = rect
      }
      reply(moveReply)

    case "patch_svg":
      let rectOpt: CGRect? = {
        if let rawRect = command["rect"] as? [NSNumber], rawRect.count == 4 {
          return CGRect(x: rawRect[0].doubleValue, y: rawRect[1].doubleValue, width: rawRect[2].doubleValue, height: rawRect[3].doubleValue)
        }
        if let x = (command["x"] as? NSNumber)?.doubleValue, let y = (command["y"] as? NSNumber)?.doubleValue {
          return CGRect(x: x, y: y, width: (command["w"] as? NSNumber)?.doubleValue ?? 0.25, height: (command["h"] as? NSNumber)?.doubleValue ?? 0.25)
        }
        return nil
      }()
      let findStr = command["find"] as? String
      let replaceStr = command["replace"] as? String
      let appendStr = command["append"] as? String
      let res = overlayWindow.patchCanvasSvg(id: rawId, find: findStr, replace: replaceStr, append: appendStr, rect: rectOpt)
      if res.ok { perceptionTap?.requestFreshFrame(delayMs: 180) }
      let inspectedAfterPatch = overlayWindow.inspectCanvasSvg(id: rawId)
      let resolvedId = rawId.isEmpty ? (inspectedAfterPatch.id ?? objId) : rawId
      var payload: [String: Any] = [
        "ok": res.ok,
        "id": resolvedId,
        "kind": "svg",
        "patched": res.ok,
        "matchedCount": res.matchedCount,
      ]
      if let rect = inspectedAfterPatch.rect {
        payload["rect"] = rect
      }
      if !res.ok {
        payload["error"] = res.error ?? "no matching SVG object or invalid patch"
        payload["elementSummary"] = res.elementSummary
      }
      reply(payload)

    case "get_svg":
      let info = overlayWindow.inspectCanvasSvg(id: rawId)
      var payload: [String: Any] = [
        "ok": info.ok,
        "elementSummary": info.elementSummary,
      ]
      if let resolvedId = info.id ?? (rawId.isEmpty ? nil : rawId) {
        payload["id"] = resolvedId
      }
      if let rect = info.rect {
        payload["rect"] = rect
      }
      if let rawSvg = info.rawSvg {
        payload["rawSvg"] = rawSvg
      }
      if !info.ok {
        payload["error"] = rawId.isEmpty ? "no active SVG object found" : "no matching SVG object '\(rawId)'"
      }
      reply(payload)

    case "upsert_card":
      var cardCommand = command
      if rawId.isEmpty { cardCommand["id"] = objId }
      guard let spec = LiveCanvasWidgetManager.WidgetSpec.parse(cardCommand) else {
        reply(["ok": false, "error": "invalid card payload"])
        return
      }
      let cardRect = overlayWindow.upsertCanvasWidgetReturningRect(spec)
      perceptionTap?.requestFreshFrame(delayMs: 180)
      var cardReply: [String: Any] = ["ok": true, "id": spec.id, "kind": spec.widget, "interactive": true]
      if let cardRect {
        cardReply["rect"] = cardRect
      }
      reply(cardReply)

    case "svg":
      let rawSvg = (command["svg"] as? String) ?? ""
      let svgRect: CGRect = {
        if let rawRect = command["rect"] as? [NSNumber], rawRect.count == 4 {
          let x = min(0.98, max(0.0, rawRect[0].doubleValue))
          let y = min(0.98, max(0.0, rawRect[1].doubleValue))
          let w = min(1.0 - x, max(0.04, rawRect[2].doubleValue))
          let h = min(1.0 - y, max(0.04, rawRect[3].doubleValue))
          return CGRect(x: x, y: y, width: w, height: h)
        }
        if let xNum = command["x"] as? NSNumber, let yNum = command["y"] as? NSNumber {
          let x = min(0.98, max(0.0, xNum.doubleValue))
          let y = min(0.98, max(0.0, yNum.doubleValue))
          let w = min(1.0 - x, max(0.04, (command["w"] as? NSNumber)?.doubleValue ?? 0.25))
          let h = min(1.0 - y, max(0.04, (command["h"] as? NSNumber)?.doubleValue ?? 0.25))
          return CGRect(x: x, y: y, width: w, height: h)
        }
        // Tasteful centered artwork box instead of accidental full-screen `[0,0,1,1]`.
        return CGRect(x: 0.35, y: 0.30, width: 0.30, height: 0.36)
      }()
      let ok = overlayWindow.upsertCanvasSvg(id: objId, rawSvg: rawSvg, rect: svgRect, ttlMs: ttlMs)
      if ok { perceptionTap?.requestFreshFrame(delayMs: 180) }
      reply(ok ? ["ok": true, "id": objId, "kind": "svg", "rect": [svgRect.minX, svgRect.minY, svgRect.width, svgRect.height]] : ["ok": false, "id": objId, "error": "invalid or sanitized SVG"])

    case "annotate":
      guard let rawRect = command["rect"] as? [NSNumber], rawRect.count == 4 else {
        reply(["ok": false, "id": objId, "error": "annotate requires rect:[x,y,w,h] in [0,1]"])
        return
      }
      let rect = CGRect(
        x: rawRect[0].doubleValue,
        y: rawRect[1].doubleValue,
        width: rawRect[2].doubleValue,
        height: rawRect[3].doubleValue
      )
      let style = (command["style"] as? String) ?? "circle"
      let color = (command["color"] as? String) ?? "warn"
      let label = command["label"] as? String
      let ok = overlayWindow.upsertHighlight(id: objId, rect: rect, style: style, color: color, label: label, ttlMs: ttlMs)
      if ok { perceptionTap?.requestFreshFrame(delayMs: 160) }
      reply(["ok": ok, "id": objId, "kind": "highlight", "rect": rawRect.map(\.doubleValue)])

    case "highlight_text":
      let query = ((command["text"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
      guard !query.isEmpty else {
        reply(["ok": false, "id": objId, "error": "highlight_text requires non-empty text"])
        return
      }
      let style = (command["style"] as? String) ?? "circle"
      let color = (command["color"] as? String) ?? "warn"
      let label = command["label"] as? String
      let nearPt: CGPoint? = {
        guard let arr = command["near"] as? [NSNumber], arr.count == 2 else { return nil }
        return CGPoint(x: arr[0].doubleValue, y: arr[1].doubleValue)
      }()
      let targetDisplayID = display.id
      let tapRef = perceptionTap
      DispatchQueue.global(qos: .userInitiated).async { [weak self] in
        guard let self, !self.closed else { return }
        // Stage 1: Fast native AX bounding rect; Stage 2: Apple Vision OCR substring bounding box!
        let axSearch = self.axInspector.findBestElement(query: query, near: nearPt, displayID: targetDisplayID)
        var resolvedRect: CGRect?
        var matchedBy: String?
        var matchedText: String?
        var nearby: [[String: Any]] = []

        if let m = axSearch.match, m.bounds.width > 0.002, m.bounds.height > 0.002 {
          resolvedRect = m.bounds
          matchedBy = "ax"
          matchedText = m.matchedText
        } else if let ocr = tapRef?.recognizeTextInCurrentFrame(query: query, near: nearPt) {
          if let best = ocr.best {
            resolvedRect = best.bounds
            matchedBy = "ocr"
            matchedText = best.text
          } else {
            nearby = ocr.nearby.map {
              [
                "text": String($0.text.prefix(48)),
                "x": (Double($0.center.x) * 1000.0).rounded() / 1000.0,
                "y": (Double($0.center.y) * 1000.0).rounded() / 1000.0,
              ]
            }
          }
        }

        DispatchQueue.main.async { [weak self] in
          guard let self, !self.closed else { return }
          guard let rect = resolvedRect else {
            var miss: [String: Any] = [
              "ok": false,
              "id": objId,
              "error": "text '\(query)' not found on active display via AX or OCR",
            ]
            if !nearby.isEmpty { miss["nearbyText"] = nearby }
            reply(miss)
            return
          }

          let ok = self.overlayWindow.upsertHighlight(id: objId, rect: rect, style: style, color: color, label: label, ttlMs: ttlMs)
          if ok { self.perceptionTap?.requestFreshFrame(delayMs: 160) }
          reply([
            "ok": ok,
            "id": objId,
            "kind": "highlight",
            "matchedBy": matchedBy ?? "ocr",
            "matchedText": matchedText ?? query,
            "rect": [
              (Double(rect.minX) * 1000.0).rounded() / 1000.0,
              (Double(rect.minY) * 1000.0).rounded() / 1000.0,
              (Double(rect.width) * 1000.0).rounded() / 1000.0,
              (Double(rect.height) * 1000.0).rounded() / 1000.0,
            ],
          ])
        }
      }

    default:
      reply(["ok": false, "error": "unknown live.canvas action '\(action)'"])
    }
  }

  private func resetOcrFallbackCache() {
    ocrFallbackLock.lock()
    lastOcrFallbackAt = -.infinity
    lastOcrFallbackDisplayID = 0
    cachedOcrFallbackElements.removeAll()
    ocrFallbackLock.unlock()
  }

  /// For sparse/zero-AX apps (e.g. WeChat, Ghostty, Blender, Figma), runs off-main Vision OCR
  /// (throttled to at most once per `1.5s`) and merges `o1..o24` fallback elements into the AX
  /// snapshot BEFORE sending `0x05` and updating SoM overlay badges.
  private func enrichSnapshotWithOcrFallbackIfNeeded(
    _ snapshot: LiveAxSnapshot,
    displayID targetDisplayID: CGDirectDisplayID,
    forceRefresh: Bool = false,
    completion: @escaping (LiveAxSnapshot) -> Void
  ) {
    guard snapshot.elements.count <= Self.ocrFallbackElementThreshold,
          !Launch.dryRun,
          let tap = perceptionTap,
          tap.hasLiveFrameSource else {
      completion(snapshot)
      return
    }

    func buildEnriched(with ocrElements: [LiveAxElement]) -> LiveAxSnapshot {
      guard !ocrElements.isEmpty else { return snapshot }
      let merged = LivePerceptionTap.mergeOcrFallbackElements(
        axElements: snapshot.elements,
        ocrElements: ocrElements,
        maxTotal: 44
      )
      guard merged.count > snapshot.elements.count else { return snapshot }
      axInspector.registerOcrFallbackElements(
        merged,
        forSeq: snapshot.seq,
        displayID: targetDisplayID,
        bundleId: snapshot.frontApp.bundle
      )
      let enrichedHash = AXCore.computeSnapshotHash(
        frontBundle: snapshot.frontApp.bundle,
        frontTitle: snapshot.frontApp.title,
        windowRect: snapshot.windowRect,
        sparse: snapshot.sparse,
        elements: merged
      )
      return LiveAxSnapshot(
        seq: snapshot.seq,
        tsMs: snapshot.tsMs,
        display: snapshot.display,
        frontApp: snapshot.frontApp,
        windowRect: snapshot.windowRect,
        sparse: snapshot.sparse,
        hash: enrichedHash,
        elements: merged
      )
    }

    let now = CACurrentMediaTime()
    ocrFallbackLock.lock()
    let throttled = !forceRefresh
      && (lastOcrFallbackDisplayID == targetDisplayID)
      && (now - lastOcrFallbackAt < Self.ocrFallbackMinInterval)
      && !cachedOcrFallbackElements.isEmpty
    let cached = throttled ? cachedOcrFallbackElements : []
    if !throttled {
      lastOcrFallbackAt = now
      lastOcrFallbackDisplayID = targetDisplayID
    }
    ocrFallbackLock.unlock()

    if throttled {
      completion(buildEnriched(with: cached))
      return
    }

    let targetWindowRect = snapshot.windowRect
    ocrFallbackQueue.async { [weak self] in
      guard let self, !self.closed else { return }
      // Strictly clip Vision OCR to the active window rect (e.g. WeChat on the left 40% of a 2K display)
      // so 100% of `o1..o32` tags land inside the active app at native DPI instead of being wasted on
      // background apps (like Antigravity) peeking out behind it!
      let ocrElements = tap.extractVisibleTextElements(maxItems: 32, windowRect: targetWindowRect)
      self.ocrFallbackLock.lock()
      if self.lastOcrFallbackDisplayID == targetDisplayID {
        self.cachedOcrFallbackElements = ocrElements
      }
      self.ocrFallbackLock.unlock()
      completion(buildEnriched(with: ocrElements))
    }
  }

  private func refreshAxSnapshot(force: Bool, requestFrameAfter: Bool) {
    let targetDisplayID = display.id
    let currentPipe = pipe
    axInspector.inspectAsync(displayID: targetDisplayID, force: force) { [weak self] result in
      guard let self, !result.unchanged, let snapshot = result.snapshot else { return }
      self.enrichSnapshotWithOcrFallbackIfNeeded(snapshot, displayID: targetDisplayID) { [weak self] enriched in
        DispatchQueue.main.async { [weak self] in
          guard let self, !self.closed else { return }
          currentPipe?.sendAxSnapshot(enriched)
          self.perceptionTap?.updateAxOverlay(snapshot: enriched)
          if requestFrameAfter {
            self.perceptionTap?.requestFreshFrame(delayMs: 0)
          }
        }
      }
    }
  }

  private func handleCaptureNow(forceAx: Bool, skipAx: Bool = false) {
    if let overrideFrame = onCaptureNowFrameOverride {
      overrideFrame(0)
    } else {
      perceptionTap?.requestFreshFrame(delayMs: 0)
    }
    guard !skipAx else { return }

    let now = captureNowClock()
    guard !captureNowAxInFlight, forceAx || (now - lastCaptureNowAxAt >= Self.captureNowAxMinInterval) else {
      return
    }
    lastCaptureNowAxAt = now
    captureNowAxInFlight = true
    let targetDisplayID = display.id
    let currentPipe = pipe
    let clearFlag: () -> Void = { [weak self] in
      self?.captureNowAxInFlight = false
    }
    let finish: (LiveAXInspector.InspectResult) -> Void = { [weak self] result in
      guard let self else { return }
      if !result.unchanged, let snapshot = result.snapshot {
        self.enrichSnapshotWithOcrFallbackIfNeeded(snapshot, displayID: targetDisplayID) { [weak self] enriched in
          guard let self else { return }
          if !self.closed {
            if let overrideSend = self.onCaptureNowSendAxOverride {
              overrideSend(enriched)
            } else {
              currentPipe?.sendAxSnapshot(enriched)
            }
            self.perceptionTap?.updateAxOverlay(snapshot: enriched)
            if self.onCaptureNowFrameOverride == nil {
              self.perceptionTap?.requestFreshFrame(delayMs: 0)
            }
          }
          if Thread.isMainThread { clearFlag() } else { DispatchQueue.main.async(execute: clearFlag) }
        }
        return
      }
      if Thread.isMainThread { clearFlag() } else { DispatchQueue.main.async(execute: clearFlag) }
    }
    if let overrideAx = onCaptureNowAxOverride {
      overrideAx(targetDisplayID, forceAx, finish)
    } else {
      axInspector.inspectAsync(displayID: targetDisplayID, force: forceAx, completion: finish)
    }
  }

  private func detachNativeSender() {
    guard let prev = attachedNativeSender else { return }
    prev.onLiveBargeIn = nil
    prev.onLiveMicPacket = nil
    prev.onCapturerChanged = nil
    prev.onLiveTransportConnected = nil
    attachedNativeSender = nil
  }

  private func detachWebRTCSession() {
    guard let prev = attachedWebRTCSession else { return }
    prev.onLiveBargeIn = nil
    prev.onLiveMicPacket = nil
    prev.onCapturerChanged = nil
    attachedWebRTCSession = nil
  }

  private func sendVoiceHintToViewer(active: Bool) {
    guard liveAudioChannel else { return }
    attachedNativeSender?.sendLiveControl([
      "t": "live.voice",
      "active": active,
      "mode": "handsfree",
    ])
  }

  private func matchingActiveCapturer() -> ScreenCapturer? {
    if let native = attachedNativeSender,
       let cap = native.activeCapturer,
       native.activeDisplayID == display.id {
      return cap
    }
    if let rtc = attachedWebRTCSession,
       let cap = rtc.activeCapturer,
       rtc.activeDisplayID == display.id {
      return cap
    }
    return nil
  }

  private func refreshCapturerAttachment() {
    guard !closed, let tap = perceptionTap else { return }
    // Always keep the Dive overlay canvas, draggable badge, privacy guard, AX target, and
    // perception tap aligned with whichever display the active remote screen stream is capturing.
    if let activeID = attachedNativeSender?.activeDisplayID ?? attachedWebRTCSession?.activeDisplayID,
       activeID != display.id,
       let nextDisplay = Display.all.first(where: { $0.id == activeID }) {
      display = nextDisplay
      resetOcrFallbackCache()
      let nextGen = arbiter.bumpDisplayGeneration()
      privacyGuard.setDisplayID(nextDisplay.id)
      overlayWindow.setDisplay(nextDisplay.id)
      tap.setDisplay(nextDisplay.id, displayGen: nextGen, capturer: matchingActiveCapturer())
      refreshAxSnapshot(force: true, requestFrameAfter: true)
      let names = LiveWindowManager.snapshotDisplayNames()
      link.emit([
        "t": "live.displayChanged",
        "v": id,
        "displayGen": nextGen,
        "display": [
          "id": String(nextDisplay.id),
          "name": LiveWindowManager.displayLabel(for: nextDisplay, screenNames: names),
          "w": Int(nextDisplay.bounds.width.rounded()),
          "h": Int(nextDisplay.bounds.height.rounded()),
          "builtin": CGDisplayIsBuiltin(nextDisplay.id) != 0,
        ],
      ])
      return
    }
    if let cap = matchingActiveCapturer() {
      tap.attach(capturer: cap)
    } else {
      tap.detachCapturer()
    }
  }

  private func emitError(code: String, message: String) {
    link.emit(["t": "live.error", "v": id, "code": code, "message": message])
  }

  /// The badge drawn on the shared screen. The words follow the system language (terms from the
  /// workspace's `live-copy.ts`); the orb's face follows `mood`, never the words.
  static func statusBadge(
    state: String,
    activity: String,
    mode _: String,
    privacyReason: String?,
    language: NativeLanguage = .preferred()
  ) -> (text: String?, color: String, pulsing: Bool, mood: DiveStatusMood) {
    func badge(_ zh: String, _ en: String, _ ja: String) -> String { "Dive · " + language.pick(zh: zh, en: en, ja: ja) }
    switch state {
    case "idle":
      return (nil, "accent", false, .neutral)
    case "connecting":
      return (badge("连接中", "Connecting", "接続中"), "accent", true, .connecting)
    case "awaiting_confirm":
      return (badge("待确认", "Confirm", "確認待ち"), "warn", true, .neutral)
    case "paused_privacy":
      return (privacyReason == "password_app"
        ? badge("隐私暂停", "Privacy paused", "プライバシー一時停止")
        : badge("已暂停", "Paused", "一時停止中"), "warn", false, .resting)
    case "human_override":
      return (badge("已接管", "Override", "手動操作中"), "warn", false, .neutral)
    case "emergency_stop":
      return (badge("已急停", "Stopped", "緊急停止"), "danger", false, .alert)
    case "error":
      return (badge("异常", "Error", "エラー"), "danger", false, .alert)
    case "active", "tutor":
      switch activity {
      case "speaking": return (badge("说话中", "Speaking", "発話中"), "ok", true, .speaking)
      case "thinking": return (badge("思考中", "Thinking", "思考中"), "accent", true, .thinking)
      case "acting":   return (badge("执行中", "Acting", "実行中"), "ok", true, .acting)
      default:         return (badge("聆听中", "Listening", "聴取中"), "accent", false, .neutral)
      }
    default:
      return (badge("运行中", "Running", "稼働中"), "accent", false, .neutral)
    }
  }

  static func resolveDisplay(spec: Any?, fallback: Display?, displays: [Display] = Display.all) -> Display {
    let parsedNum: Int? = {
      if let str = spec as? String {
        let trimmed = str.trimmingCharacters(in: .whitespacesAndNewlines)
        return Int(trimmed)
      }
      if let num = spec as? NSNumber { return num.intValue }
      return nil
    }()

    if let num = parsedNum, num >= 0 {
      let byIndex = num < displays.count ? displays[num] : nil
      let byId = displays.first(where: { $0.id == CGDirectDisplayID(num) })
      // Mobile/Web remote screen callers pass 0-based screen indices ("0", "1", ...), which can
      // collide with macOS `CGDirectDisplayID == 1` on multi-monitor Macs (e.g. MacBook built-in
      // id=1 at index 0 + external 2K id=4 at index 1). Prefer the active captured stream when it
      // matches either interpretation, then prefer valid 0-based screen index over raw display ID!
      if let fallback {
        if let byIndex, byIndex.id == fallback.id { return byIndex }
        if let byId, byId.id == fallback.id { return byId }
      }
      if let byIndex { return byIndex }
      if let byId { return byId }
    }
    return fallback ?? displays.first ?? Display.main
  }
}
