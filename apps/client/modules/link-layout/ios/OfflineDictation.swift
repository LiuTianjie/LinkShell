import AVFoundation
import Foundation
import LinkDictation

/// One sink per recording. The audio render thread only resamples and queues PCM.
/// Stop seals the tap before the background drain so a late buffer cannot race finish.
final class OfflineDictation: @unchecked Sendable {
  let id: String
  private let handle: OpaquePointer
  private var converter: AVAudioConverter?
  private let output: AVAudioPCMBuffer
  private let lock = NSLock()
  private var closed = false
  private var failed = false
  private var lastMeter = 0.0
  private var observers: [NSObjectProtocol] = []
  private let event: (String, [String: Any]) -> Void

  private static var directory: URL? {
    FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first?
      .appendingPathComponent("LinkDictation", isDirectory: true)
  }

  static func asset(_ name: String, action: Int) -> Int {
    let manager = FileManager.default
    guard var folder = directory,
          let cache = manager.urls(for: .cachesDirectory, in: .userDomainMask).first else { return -1 }
    if action == 1 {
      do {
        try manager.createDirectory(at: folder, withIntermediateDirectories: true)
        var policy = URLResourceValues()
        policy.isExcludedFromBackup = true
        try folder.setResourceValues(policy)
      } catch { return -1 }
    }
    return Int(ls_dictation_asset(folder.path, cache.path, name, Int32(clamping: action)))
  }

  static var failure: String {
    appText(zh: "本地听写中断，请检查麦克风后重试", en: "Offline dictation stopped. Check the microphone and retry.", ja: "音声入力が中断されました。マイクを確認してください")
  }

  init?(id: String, language: String, hints: String, processing: String,
        event: @escaping (String, [String: Any]) -> Void) {
    guard let mono = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: 16000, channels: 1, interleaved: false),
          let output = AVAudioPCMBuffer(pcmFormat: mono, frameCapacity: 4096),
          let root = Self.directory?.path,
          let handle = ls_dictation_new(root, language, hints) else { return nil }
    self.id = id
    self.handle = handle
    self.processing = processing
    self.output = output
    self.event = event
  }

  deinit { ls_dictation_free(handle) }

  // All audio session and graph mutations happen on main. The tap and final
  // drain share only the converter/handle, protected by lock and generation.
  private enum Path { case automatic, voice, basic, shared }
  private let session = AVAudioSession.sharedInstance()
  private let processing: String
  private var engine: AVAudioEngine?
  private var path: Path = .basic
  private var generation = 0
  private var originalInput: AVAudioSessionPortDescription?
  private var changedInput = false
  private var changedEcho = false
  private var playback = false
  private var restarts = 0
  private var ready: ((Bool) -> Void)?

  func start(playback: Bool, duplex: Bool, ready: @escaping (Bool) -> Void) -> Bool {
    self.ready = ready
    originalInput = session.preferredInput
    self.playback = playback || session.isOtherAudioPlaying
    let first: Path = duplex ? .shared : processing == "compat" ? .basic : processing == "voice" ? .voice : .automatic
    return attach(first)
  }

  private func configure(_ requested: Path) throws {
    if requested == .shared { return } // link-screen owns the active voice processor.
    if requested == .basic {
      try session.setCategory(.playAndRecord, mode: .default, options: [.defaultToSpeaker])
      try session.setActive(true)
      return
    }
    try session.setCategory(.playAndRecord, mode: requested == .voice ? .voiceChat : .default,
                            options: [.defaultToSpeaker, .allowBluetoothHFP, .duckOthers])
    if #available(iOS 18.2, *), requested == .automatic,
       session.isEchoCancelledInputAvailable, !session.prefersEchoCancelledInput {
      do {
        try session.setPrefersEchoCancelledInput(true)
        changedEcho = true
      } catch { /* Check what the active route actually provides below. */ }
    }
    try session.setActive(true)
    if originalInput == nil, session.currentRoute.inputs.first?.portType == .builtInMic,
       let external = session.availableInputs?.first(where: {
         [.headsetMic, .usbAudio, .bluetoothHFP, .carAudio].contains($0.portType)
       }) {
      do {
        try session.setPreferredInput(external)
        changedInput = true
      } catch { /* The system-selected input remains usable. */ }
    }
  }

  private func attach(_ requested: Path) -> Bool {
    path = requested
    do {
      try configure(requested)
      let speaker = session.currentRoute.outputs.contains { $0.portType == .builtInSpeaker }
      let builtIn = session.currentRoute.inputs.first?.portType == .builtInMic
      var echo = false
      if #available(iOS 18.2, *) { echo = session.isEchoCancelledInputEnabled }
      if requested == .automatic && playback && speaker && builtIn && !echo {
        resetPreferences()
        return attach(.voice)
      }
      guard session.isInputAvailable else { throw CocoaError(.featureUnsupported) }
      let graph = AVAudioEngine()
      let node = graph.inputNode
      if requested == .voice { try node.setVoiceProcessingEnabled(true) }
      let hardware = node.inputFormat(forBus: 0)
      let format = node.outputFormat(forBus: 0)
      guard hardware.sampleRate > 0, hardware.channelCount > 0,
            format.sampleRate > 0, format.channelCount > 0,
            let next = AVAudioConverter(from: format, to: output.format) else { throw CocoaError(.featureUnsupported) }
      next.primeMethod = .none
      lock.lock()
      converter = next
      lastMeter = 0
      let token = generation
      lock.unlock()
      engine = graph
      node.installTap(onBus: 0, bufferSize: 1024, format: nil) { [weak self] buffer, _ in
        self?.push(buffer, token: token)
      }
      graph.prepare()
      try graph.start()
      observe(graph)
      return true
    } catch {
      detach()
      return requested != .basic && requested != .shared && attach(.basic)
    }
  }

  private func resetPreferences() {
    if changedInput { try? session.setPreferredInput(originalInput) }
    if #available(iOS 18.2, *), changedEcho { try? session.setPrefersEchoCancelledInput(false) }
    changedInput = false
    changedEcho = false
  }

  private func detach() {
    observers.forEach { NotificationCenter.default.removeObserver($0) }
    observers.removeAll()
    lock.lock()
    generation += 1
    lock.unlock()
    if let graph = engine {
      engine = nil
      graph.stop()
      graph.inputNode.removeTap(onBus: 0)
      if path == .voice { try? graph.inputNode.setVoiceProcessingEnabled(false) }
    }
    resetPreferences()
  }

  private func observe(_ graph: AVAudioEngine) {
    let center = NotificationCenter.default
    for name in [AVAudioSession.interruptionNotification, AVAudioSession.mediaServicesWereLostNotification] {
      observers.append(center.addObserver(forName: name, object: nil, queue: nil) { [weak self] n in
        if n.name == AVAudioSession.interruptionNotification,
           n.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt != AVAudioSession.InterruptionType.began.rawValue { return }
        DispatchQueue.main.async { self?.interrupt() }
      })
    }
    let input = session.currentRoute.inputs.first?.uid
    for name in [Notification.Name.AVAudioEngineConfigurationChange, AVAudioSession.routeChangeNotification] {
      let object: AnyObject? = name == AVAudioSession.routeChangeNotification ? nil : graph
      observers.append(center.addObserver(forName: name, object: object, queue: nil) { [weak self, weak graph] _ in
        DispatchQueue.main.async { [weak self, weak graph] in
          guard let self, let graph, self.engine === graph else { return }
          if !graph.isRunning || self.session.currentRoute.inputs.first?.uid != input {
            self.reconnect()
          }
        }
      })
    }
    checkFrames(graph)
  }

  private func checkFrames(_ graph: AVAudioEngine) {
    DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) { [weak self, weak graph] in
      guard let self, let graph, self.engine === graph else { return }
      self.lock.lock()
      let stalled = ProcessInfo.processInfo.systemUptime - self.lastMeter > 1.2
      self.lock.unlock()
      if stalled { self.reconnect(basic: true) } else { self.checkFrames(graph) }
    }
  }

  private func reconnect(basic: Bool = false) {
    guard restarts < 3, path != .shared, !(basic && path == .basic) else { interrupt(); return }
    restarts += 1
    detach()
    lock.lock()
    if !failed { convert(nil) }
    let valid = !failed
    lock.unlock()
    let next: Path = basic || path == .basic ? .basic : processing == "voice" ? .voice : .automatic
    if valid && !attach(next) { interrupt() }
  }

  private func interrupt() {
    lock.lock()
    defer { lock.unlock() }
    if !closed { fail() }
  }

  private func fail() {
    if failed { return }
    failed = true
    let message = Self.failure
    DispatchQueue.main.async { [event, id] in event("onSpeechError", ["id": id, "message": message]) }
  }

  private func push(_ buffer: AVAudioPCMBuffer, token: Int) {
    lock.lock()
    defer { lock.unlock() }
    guard token == generation, !closed, !failed else { return }
    guard buffer.format == converter?.inputFormat else {
      DispatchQueue.main.async { [weak self] in
        guard let self, self.engine != nil, self.generation == token else { return }
        self.reconnect()
      }
      return
    }
    convert(buffer)
  }

  private func convert(_ buffer: AVAudioPCMBuffer?) {
    guard let converter else { return }
    var input = buffer
    while true {
      output.frameLength = 0
      var error: NSError?
      let status = converter.convert(to: output, error: &error) { _, flag in
        if let next = input {
          input = nil
          flag.pointee = .haveData
          return next
        }
        flag.pointee = buffer == nil ? .endOfStream : .noDataNow
        return nil
      }
      if status == .error { fail(); return }
      let count = Int(output.frameLength)
      guard count > 0, let samples = output.floatChannelData?[0] else { return }
      let state = ls_dictation_push(handle, samples, count, 16000)
      if state < 0 { fail(); return }
      if !closed {
        if state > 0, let ptr = ls_dictation_text(handle) {
          let text = String(cString: ptr)
          DispatchQueue.main.async { [event, id] in
            event("onSpeechResult", ["id": id, "text": text, "isFinal": false])
          }
        }
        let now = ProcessInfo.processInfo.systemUptime
        if now - lastMeter >= 0.075 {
          if lastMeter == 0 {
            DispatchQueue.main.async { [weak self] in
              self?.ready?(true)
              self?.ready = nil
            }
          }
          lastMeter = now
          var power: Float = 0
          for i in 0..<count { power += samples[i] * samples[i] }
          let db = 10 * log10(max(1e-10, Double(power) / Double(count)))
          DispatchQueue.main.async { [event, id] in
            event("onSpeechLevel", ["id": id, "db": db, "level": max(0.05, min(1, (db + 52) / 46))])
          }
        }
      }
      if status != .haveData { return }
    }
  }

  func close() {
    ready?(false)
    ready = nil
    detach()
    lock.lock()
    closed = true
    lock.unlock()
  }

  func finish() -> String? {
    lock.lock()
    if !failed { convert(nil) }
    let valid = !failed
    lock.unlock()
    guard valid, ls_dictation_finish(handle) > 0, let text = ls_dictation_text(handle) else { return nil }
    return String(cString: text)
  }
}
