import AVFoundation
import AudioToolbox
import CoreAudio
import Foundation
import os

/// Constants shared with `apps/mac/Driver/LinkShellMic/LinkShellMicDriver.cpp`.
enum ScreenMicConstants {
  static let driverBundleName = "LinkShellMic.driver"
  static let installedDriverPath = "/Library/Audio/Plug-Ins/HAL/LinkShellMic.driver"
  static let inputDeviceUID = "com.bd.linkshell.mic.input"
  static let feederDeviceUID = "com.bd.linkshell.mic.feeder"
  static let deviceName = "LinkShell Microphone"
  static let telemetrySelector: AudioObjectPropertySelector = 0x6C73_6D73 // 'lsms'
  static let savedDefaultInputKey = "linkshell.mic.savedDefaultInputUID"
}

struct VirtualMicTelemetry: Equatable {
  let version: Int
  let inputClients: Int
  let feederRunning: Bool
  let ringLevel: Int
}

enum VirtualMicError: LocalizedError {
  case bundledDriverMissing
  case installCanceled
  case installFailed(String)
  case driverNotLoaded
  case feederStartFailed(OSStatus)

  var errorDescription: String? {
    switch self {
    case .bundledDriverMissing:
      return "未找到内置的 LinkShellMic.driver，请更新或重新安装 LinkShell"
    case .installCanceled:
      return "已取消安装虚拟麦克风驱动"
    case .installFailed(let detail):
      return "虚拟麦克风驱动安装失败：\(detail)"
    case .driverNotLoaded:
      return "电脑尚未安装 LinkShell 虚拟麦克风驱动"
    case .feederStartFailed(let status):
      return "无法启动虚拟麦克风音频通道（CoreAudio 错误 \(status)）"
    }
  }
}

/// Manages detection, one-time privileged installation, and crash-safe default-input switching
/// for the `LinkShellMic.driver` CoreAudio HAL plugin.
final class VirtualMicManager {
  static let shared = VirtualMicManager()

  private let stateLock = NSLock()
  private var installing = false
  private var installCompletions: [(Result<Void, Error>) -> Void] = []
  private var savedDefaultInputUID: String?

  private init() {}

  var isInstalling: Bool {
    stateLock.lock()
    defer { stateLock.unlock() }
    return installing
  }

  /// Resolves a CoreAudio device ID by UID — works for both public and `IsHidden = 1` devices.
  func findDeviceID(uid: String) -> AudioDeviceID? {
    var deviceID = AudioDeviceID(kAudioObjectUnknown)
    var address = AudioObjectPropertyAddress(
      mSelector: kAudioHardwarePropertyTranslateUIDToDevice,
      mScope: kAudioObjectPropertyScopeGlobal,
      mElement: kAudioObjectPropertyElementMain
    )
    var cfUID: CFString = uid as CFString
    var size = UInt32(MemoryLayout<AudioDeviceID>.size)
    let status = withUnsafePointer(to: &cfUID) { uidPtr in
      AudioObjectGetPropertyData(
        AudioObjectID(kAudioObjectSystemObject),
        &address,
        UInt32(MemoryLayout<CFString>.size),
        uidPtr,
        &size,
        &deviceID
      )
    }
    guard status == noErr, deviceID != kAudioObjectUnknown else { return nil }
    return deviceID
  }

  func inputDeviceID() -> AudioDeviceID? {
    findDeviceID(uid: ScreenMicConstants.inputDeviceUID)
  }

  func feederDeviceID() -> AudioDeviceID? {
    findDeviceID(uid: ScreenMicConstants.feederDeviceUID)
  }

  func isDriverLoaded() -> Bool {
    inputDeviceID() != nil && feederDeviceID() != nil
  }

  func isDriverBundleInstalled() -> Bool {
    FileManager.default.isExecutableFile(
      atPath: ScreenMicConstants.installedDriverPath + "/Contents/MacOS/LinkShellMic"
    )
  }

  func bundledDriverPath() -> String? {
    let candidates: [String?] = [
      Bundle.main.resourceURL?.appendingPathComponent(ScreenMicConstants.driverBundleName).path,
      Bundle.main.bundleURL.appendingPathComponent("Contents/Resources/\(ScreenMicConstants.driverBundleName)").path,
      ProcessInfo.processInfo.environment["LINKSHELL_MIC_DRIVER"],
    ]
    for case let path? in candidates {
      if FileManager.default.isExecutableFile(atPath: path + "/Contents/MacOS/LinkShellMic") {
        return path
      }
    }
    return nil
  }

  func telemetry() -> VirtualMicTelemetry? {
    guard let deviceID = inputDeviceID() else { return nil }
    var address = AudioObjectPropertyAddress(
      mSelector: ScreenMicConstants.telemetrySelector,
      mScope: kAudioObjectPropertyScopeGlobal,
      mElement: kAudioObjectPropertyElementMain
    )
    guard AudioObjectHasProperty(deviceID, &address) else { return nil }
    var cfDict: Unmanaged<CFDictionary>?
    var size = UInt32(MemoryLayout<Unmanaged<CFDictionary>?>.size)
    let status = AudioObjectGetPropertyData(deviceID, &address, 0, nil, &size, &cfDict)
    guard status == noErr, let dict = cfDict?.takeRetainedValue() as? [String: Any] else { return nil }
    return VirtualMicTelemetry(
      version: (dict["version"] as? NSNumber)?.intValue ?? 0,
      inputClients: (dict["inputClients"] as? NSNumber)?.intValue ?? 0,
      feederRunning: ((dict["feederRunning"] as? NSNumber)?.intValue ?? 0) != 0,
      ringLevel: (dict["ringLevel"] as? NSNumber)?.intValue ?? 0
    )
  }

  func statusDictionary(active: Bool, autoSwitch: Bool, error: String? = nil) -> [String: Any] {
    let loaded = isDriverLoaded()
    let telem = loaded ? telemetry() : nil
    var payload: [String: Any] = [
      "supported": true,
      "installed": loaded,
      "installing": isInstalling,
      "active": active && loaded,
      "autoSwitch": autoSwitch,
      "deviceName": ScreenMicConstants.deviceName,
      "inputClients": telem?.inputClients ?? 0,
    ]
    if let error, !error.isEmpty {
      payload["error"] = error
    }
    return payload
  }

  // MARK: Default Input Auto-Switch & Crash-Safe Restore

  func defaultInputDeviceID() -> AudioDeviceID? {
    var deviceID = AudioDeviceID(kAudioObjectUnknown)
    var address = AudioObjectPropertyAddress(
      mSelector: kAudioHardwarePropertyDefaultInputDevice,
      mScope: kAudioObjectPropertyScopeGlobal,
      mElement: kAudioObjectPropertyElementMain
    )
    var size = UInt32(MemoryLayout<AudioDeviceID>.size)
    let status = AudioObjectGetPropertyData(
      AudioObjectID(kAudioObjectSystemObject),
      &address,
      0,
      nil,
      &size,
      &deviceID
    )
    guard status == noErr, deviceID != kAudioObjectUnknown else { return nil }
    return deviceID
  }

  func deviceUID(for deviceID: AudioDeviceID) -> String? {
    var address = AudioObjectPropertyAddress(
      mSelector: kAudioDevicePropertyDeviceUID,
      mScope: kAudioObjectPropertyScopeGlobal,
      mElement: kAudioObjectPropertyElementMain
    )
    var cfUID: Unmanaged<CFString>?
    var size = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
    let status = AudioObjectGetPropertyData(deviceID, &address, 0, nil, &size, &cfUID)
    guard status == noErr, let uid = cfUID?.takeRetainedValue() else { return nil }
    return uid as String
  }

  @discardableResult
  private func setDefaultInputDevice(_ deviceID: AudioDeviceID) -> Bool {
    var mutableID = deviceID
    var address = AudioObjectPropertyAddress(
      mSelector: kAudioHardwarePropertyDefaultInputDevice,
      mScope: kAudioObjectPropertyScopeGlobal,
      mElement: kAudioObjectPropertyElementMain
    )
    let status = AudioObjectSetPropertyData(
      AudioObjectID(kAudioObjectSystemObject),
      &address,
      0,
      nil,
      UInt32(MemoryLayout<AudioDeviceID>.size),
      &mutableID
    )
    return status == noErr
  }

  /// Switches macOS default input to LinkShell Microphone and persists the previous default UID
  /// so even an unexpected process crash restores the user's original microphone on next launch.
  @discardableResult
  func switchToVirtualMicIfNeeded() -> Bool {
    guard let virtualID = inputDeviceID() else { return false }
    if let currentID = defaultInputDeviceID(), let currentUID = deviceUID(for: currentID) {
      if currentUID == ScreenMicConstants.inputDeviceUID {
        return true
      }
      stateLock.lock()
      if savedDefaultInputUID == nil {
        savedDefaultInputUID = currentUID
      }
      stateLock.unlock()
      UserDefaults.standard.set(currentUID, forKey: ScreenMicConstants.savedDefaultInputKey)
    }
    return setDefaultInputDevice(virtualID)
  }

  /// Restores the saved default input device only if LinkShell Microphone is still the system default
  /// (never overriding a microphone the user manually chose mid-session).
  func restoreDefaultInputIfNeeded() {
    stateLock.lock()
    let previousUID = savedDefaultInputUID ?? UserDefaults.standard.string(forKey: ScreenMicConstants.savedDefaultInputKey)
    savedDefaultInputUID = nil
    stateLock.unlock()
    UserDefaults.standard.removeObject(forKey: ScreenMicConstants.savedDefaultInputKey)

    guard let previousUID, !previousUID.isEmpty, previousUID != ScreenMicConstants.inputDeviceUID else {
      return
    }
    guard let currentID = defaultInputDeviceID(),
          deviceUID(for: currentID) == ScreenMicConstants.inputDeviceUID else {
      return
    }
    if let previousID = findDeviceID(uid: previousUID) {
      _ = setDefaultInputDevice(previousID)
    }
  }

  func recoverOrphanedDefaultInputOnLaunch() {
    guard UserDefaults.standard.string(forKey: ScreenMicConstants.savedDefaultInputKey) != nil else {
      return
    }
    restoreDefaultInputIfNeeded()
  }

  // MARK: Privileged One-Time Install / Uninstall

  func installDriver(completion: @escaping (Result<Void, Error>) -> Void) {
    if isDriverLoaded() {
      completion(.success(()))
      return
    }
    guard let sourcePath = bundledDriverPath() else {
      completion(.failure(VirtualMicError.bundledDriverMissing))
      return
    }
    stateLock.lock()
    if installing {
      installCompletions.append(completion)
      stateLock.unlock()
      return
    }
    installing = true
    installCompletions.append(completion)
    stateLock.unlock()

    DispatchQueue.global(qos: .userInitiated).async { [weak self] in
      guard let self else { return }
      let escapedSrc = Self.shellQuote(sourcePath)
      let escapedDst = Self.shellQuote(ScreenMicConstants.installedDriverPath)
      let shellCmd = [
        "mkdir -p /Library/Audio/Plug-Ins/HAL",
        "rm -rf \(escapedDst)",
        "cp -R \(escapedSrc) \(escapedDst)",
        "chown -R root:wheel \(escapedDst)",
        "chmod -R go-w \(escapedDst)",
        "(/bin/launchctl kickstart -kp system/com.apple.audio.coreaudiod >/dev/null 2>&1 || /usr/bin/killall -9 coreaudiod >/dev/null 2>&1 || true)",
      ].joined(separator: " && ")

      let outcome = Self.runWithAdminPrivileges(
        shellCmd,
        prompt: Self.installPrompt(.preferred())
      )

      let finalResult: Result<Void, Error>
      switch outcome {
      case .failure(let error):
        finalResult = .failure(error)
      case .success:
        // Wait for coreaudiod to reload and publish both LinkShellMic devices.
        let deadline = Date().addingTimeInterval(6.0)
        var loaded = self.isDriverLoaded()
        while !loaded && Date() < deadline {
          Thread.sleep(forTimeInterval: 0.15)
          loaded = self.isDriverLoaded()
        }
        finalResult = loaded ? .success(()) : .failure(VirtualMicError.installFailed("系统音频服务尚未加载 LinkShell Microphone，请稍后重试"))
      }

      self.stateLock.lock()
      self.installing = false
      let callbacks = self.installCompletions
      self.installCompletions.removeAll()
      self.stateLock.unlock()

      DispatchQueue.main.async {
        for cb in callbacks {
          cb(finalResult)
        }
      }
    }
  }

  func uninstallDriver(completion: @escaping (Result<Void, Error>) -> Void) {
    restoreDefaultInputIfNeeded()
    if !isDriverBundleInstalled() && !isDriverLoaded() {
      completion(.success(()))
      return
    }
    DispatchQueue.global(qos: .userInitiated).async {
      let escapedDst = Self.shellQuote(ScreenMicConstants.installedDriverPath)
      let shellCmd = [
        "rm -rf \(escapedDst)",
        "(/bin/launchctl kickstart -kp system/com.apple.audio.coreaudiod >/dev/null 2>&1 || /usr/bin/killall -9 coreaudiod >/dev/null 2>&1 || true)",
      ].joined(separator: " && ")
      let result = Self.runWithAdminPrivileges(
        shellCmd,
        prompt: Self.uninstallPrompt(.preferred())
      )
      DispatchQueue.main.async {
        completion(result)
      }
    }
  }

  private static func shellQuote(_ value: String) -> String {
    "'" + value.replacingOccurrences(of: "'", with: "'\\''") + "'"
  }

  private static func appleScriptEscape(_ value: String) -> String {
    value
      .replacingOccurrences(of: "\\", with: "\\\\")
      .replacingOccurrences(of: "\"", with: "\\\"")
  }

  /// What the system's administrator password dialog says the password is for.
  static func installPrompt(_ language: NativeLanguage) -> String {
    language.pick(
      zh: "LinkShell 需要安装虚拟麦克风驱动，以便将手机麦克风直通到电脑。",
      en: "LinkShell needs to install its virtual microphone driver so your phone’s microphone can be used on this computer.",
      ja: "スマートフォンのマイクをこのコンピュータで使えるようにするため、LinkShell は仮想マイクドライバをインストールする必要があります。"
    )
  }

  static func uninstallPrompt(_ language: NativeLanguage) -> String {
    language.pick(
      zh: "LinkShell 需要卸载虚拟麦克风驱动。",
      en: "LinkShell needs to remove its virtual microphone driver.",
      ja: "LinkShell は仮想マイクドライバをアンインストールする必要があります。"
    )
  }

  private static func runWithAdminPrivileges(_ shellCommand: String, prompt: String) -> Result<Void, Error> {
    let script = "do shell script \"\(appleScriptEscape(shellCommand))\" with administrator privileges with prompt \"\(appleScriptEscape(prompt))\""
    // Only invoke NSAppleScript on the main thread (OSA/AppleScript is not thread-safe off main);
    // background installs use `/usr/bin/osascript` safely without blocking the UI thread.
    if Thread.isMainThread, Bundle.main.bundleURL.pathExtension == "app", let appleScript = NSAppleScript(source: script) {
      var errInfo: NSDictionary?
      _ = appleScript.executeAndReturnError(&errInfo)
      if errInfo == nil {
        return .success(())
      }
      if let errNum = errInfo?[NSAppleScript.errorNumber] as? Int, errNum == -128 {
        return .failure(VirtualMicError.installCanceled)
      }
      let msg = (errInfo?[NSAppleScript.errorBriefMessage] as? String)
        ?? (errInfo?[NSAppleScript.errorMessage] as? String)
        ?? ""
      if msg.contains("-128") || msg.localizedCaseInsensitiveContains("User canceled") {
        return .failure(VirtualMicError.installCanceled)
      }
      if !msg.isEmpty {
        return .failure(VirtualMicError.installFailed(msg))
      }
    }

    let process = Process()
    process.executableURL = URL(fileURLWithPath: "/usr/bin/osascript")
    process.arguments = ["-e", script]
    let stderrPipe = Pipe()
    process.standardError = stderrPipe
    process.standardOutput = FileHandle.nullDevice
    do {
      try process.run()
    } catch {
      return .failure(VirtualMicError.installFailed(error.localizedDescription))
    }
    process.waitUntilExit()
    if process.terminationStatus == 0 {
      return .success(())
    }
    let errText = String(data: stderrPipe.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8)?
      .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    if errText.contains("-128") || errText.localizedCaseInsensitiveContains("User canceled") {
      return .failure(VirtualMicError.installCanceled)
    }
    return .failure(VirtualMicError.installFailed(errText.isEmpty ? "exit \(process.terminationStatus)" : errText))
  }
}

/// Real-time safe mono Float32 ring buffer bridging decoded WebRTC `"mic"` frames into
/// CoreAudio's `AudioDeviceIOProc` on `com.bd.linkshell.mic.feeder`.
final class ScreenMicRingBuffer {
  static let capacity = 16_384 // ~341 ms at 48 kHz
  private static let mask = capacity - 1
  static let targetLeadFrames = 960 // 20 ms
  static let maxLagFrames = 3_840 // 80 ms ceiling
  private static let fadeFrames = 64

  // Heap-allocate `os_unfair_lock_s` at a stable address (passing `&storedProperty` in Swift
  // violates address-stability requirements for `os_unfair_lock`).
  private let lock: UnsafeMutablePointer<os_unfair_lock_s>
  private var buffer = [Float](repeating: 0, count: capacity)
  private var writePos: UInt64 = 0
  private var readPos: UInt64 = 0
  private var lastSample: Float = 0
  private var fading = false

  init() {
    let ptr = UnsafeMutablePointer<os_unfair_lock_s>.allocate(capacity: 1)
    ptr.initialize(to: os_unfair_lock_s())
    self.lock = ptr
  }

  deinit {
    lock.deinitialize(count: 1)
    lock.deallocate()
  }

  var availableFrames: Int {
    os_unfair_lock_lock(lock)
    defer { os_unfair_lock_unlock(lock) }
    return writePos >= readPos ? Int(min(writePos - readPos, UInt64(Self.capacity))) : 0
  }

  func reset() {
    os_unfair_lock_lock(lock)
    writePos = 0
    readPos = 0
    lastSample = 0
    fading = false
    os_unfair_lock_unlock(lock)
  }

  func write(_ samples: [Float]) {
    guard !samples.isEmpty else { return }
    os_unfair_lock_lock(lock)
    for sample in samples {
      let clean: Float = sample.isFinite ? max(-1.0, min(1.0, sample)) : 0.0
      buffer[Int(writePos & UInt64(Self.mask))] = clean
      writePos &+= 1
    }
    if writePos > readPos && (writePos - readPos) > UInt64(Self.maxLagFrames) {
      readPos = writePos &- UInt64(Self.targetLeadFrames)
    }
    os_unfair_lock_unlock(lock)
  }

  /// Called on CoreAudio's real-time IO thread: uses `trylock` so it never priority-inverts.
  func readInto(_ dst: UnsafeMutablePointer<Float>, count: Int) {
    guard count > 0 else { return }
    guard os_unfair_lock_trylock(lock) else {
      dst.initialize(repeating: 0, count: count)
      return
    }
    defer { os_unfair_lock_unlock(lock) }

    if writePos < readPos || (writePos - readPos) > UInt64(Self.maxLagFrames) {
      readPos = writePos > UInt64(Self.targetLeadFrames) ? (writePos &- UInt64(Self.targetLeadFrames)) : writePos
    }
    let avail = Int(writePos &- readPos)
    let toRead = min(avail, count)
    if toRead > 0 {
      for i in 0..<toRead {
        var sample = buffer[Int(readPos & UInt64(Self.mask))]
        if fading && i < Self.fadeFrames {
          let t = Float(i + 1) / Float(Self.fadeFrames)
          sample = lastSample * (1.0 - t) + sample * t
        }
        dst[i] = sample
        readPos &+= 1
      }
      fading = false
      lastSample = dst[toRead - 1]
    }
    if toRead < count {
      let rem = count - toRead
      let outPtr = dst.advanced(by: toRead)
      if abs(lastSample) < 1e-6 {
        outPtr.initialize(repeating: 0, count: rem)
        lastSample = 0
      } else {
        let ramp = min(rem, Self.fadeFrames)
        let start = lastSample
        for i in 0..<ramp {
          let t = 1.0 - (Float(i + 1) / Float(Self.fadeFrames))
          outPtr[i] = start * t
        }
        if ramp < rem {
          outPtr.advanced(by: ramp).initialize(repeating: 0, count: rem - ramp)
          lastSample = 0
        } else {
          lastSample = outPtr[ramp - 1]
        }
      }
      fading = true
    }
  }
}

/// Decodes incoming phone microphone packets (`"mic"` DataChannel), applies low-latency packet
/// reordering, and streams 48 kHz mono Float32 PCM into `LinkShellMic.driver`'s hidden feeder device.
final class ScreenMicReceiver {
  private static let maxReorderWaitPackets = 3
  private static let maxReorderBufferSize = 12
  private static let reorderDrainDelay: TimeInterval = 0.025
  /// Silence gap after which sequence tracking and Opus decoder state reset so a new PTT burst
  /// (including older clients that reset `seq = 0`) is never discarded as a late duplicate.
  private static let silenceGapResetSeconds: TimeInterval = 0.25

  private static let queueKey = DispatchSpecificKey<UInt8>()
  private let queue = DispatchQueue(label: "com.bd.linkshell.mic.receiver", qos: .userInteractive)
  private let monoFormat = AVAudioFormat(
    commonFormat: .pcmFormatFloat32,
    sampleRate: Double(ScreenAudioConstants.sampleRate),
    channels: 1,
    interleaved: false
  )!
  private let stereoFormat = AVAudioFormat(
    commonFormat: .pcmFormatFloat32,
    sampleRate: Double(ScreenAudioConstants.sampleRate),
    channels: 2,
    interleaved: false
  )!
  private let monoOpusFormat: AVAudioFormat?
  private let stereoOpusFormat: AVAudioFormat?
  private var monoOpusDecoder: AVAudioConverter?
  private var stereoOpusDecoder: AVAudioConverter?

  private let manager: VirtualMicManager
  private let outputEnabled: Bool
  private let clock: () -> TimeInterval
  private let log: ((String) -> Void)?
  let ringBuffer = ScreenMicRingBuffer()

  private var feederDeviceID: AudioDeviceID = kAudioObjectUnknown
  private var ioProcID: AudioDeviceIOProcID?
  private var feederRunning = false
  private var enabled = false
  private var autoSwitch = true
  private var stopped = false
  private var nextExpectedSeq: UInt16?
  private var lastPacketAt: TimeInterval = 0
  private var loggedFirstPacket = false
  private var opusDecodeErrors = 0
  private var reorderBuffer: [UInt16: ScreenAudioPacket] = [:]
  private var reorderDrainWork: DispatchWorkItem?
  private var lastError: String?

  private let statusCallbackLock = NSLock()
  private var _onStatusChanged: (([String: Any]) -> Void)?
  var onStatusChanged: (([String: Any]) -> Void)? {
    get {
      statusCallbackLock.lock()
      defer { statusCallbackLock.unlock() }
      return _onStatusChanged
    }
    set {
      statusCallbackLock.lock()
      _onStatusChanged = newValue
      statusCallbackLock.unlock()
    }
  }

  init(
    manager: VirtualMicManager = .shared,
    outputEnabled: Bool = true,
    clock: @escaping () -> TimeInterval = { ProcessInfo.processInfo.systemUptime },
    log: ((String) -> Void)? = nil
  ) {
    self.manager = manager
    self.outputEnabled = outputEnabled
    self.clock = clock
    self.log = log
    self.monoOpusFormat = Self.makeOpusFormat(channels: 1)
    self.stereoOpusFormat = Self.makeOpusFormat(channels: 2)
    self.queue.setSpecific(key: Self.queueKey, value: 1)
  }

  deinit {
    stopSync()
  }

  private static func makeOpusFormat(channels: Int) -> AVAudioFormat? {
    var asbd = AudioStreamBasicDescription(
      mSampleRate: Double(ScreenAudioConstants.sampleRate),
      mFormatID: kAudioFormatOpus,
      mFormatFlags: 0,
      mBytesPerPacket: 0,
      mFramesPerPacket: UInt32(ScreenAudioConstants.frameSamples),
      mBytesPerFrame: 0,
      mChannelsPerFrame: UInt32(channels),
      mBitsPerChannel: 0,
      mReserved: 0
    )
    return AVAudioFormat(streamDescription: &asbd)
  }

  func currentStatus() -> [String: Any] {
    let read = {
      self.manager.statusDictionary(
        active: self.enabled && (self.feederRunning || !self.outputEnabled),
        autoSwitch: self.autoSwitch,
        error: self.lastError
      )
    }
    if DispatchQueue.getSpecific(key: Self.queueKey) != nil {
      return read()
    }
    return queue.sync(execute: read)
  }

  func setEnabled(_ wantEnabled: Bool, autoSwitch wantAutoSwitch: Bool? = nil) {
    queue.async { [weak self] in
      guard let self, !self.stopped else { return }
      if let wantAutoSwitch {
        self.autoSwitch = wantAutoSwitch
      }
      self.lastError = nil
      if wantEnabled {
        self.startFeederIfNeeded()
      } else {
        self.stopFeederIfNeeded()
      }
      self.notifyStatus()
    }
  }

  func enqueue(_ packetData: Data) {
    queue.async { [weak self] in
      self?.handlePacket(packetData)
    }
  }

  func stop() {
    if DispatchQueue.getSpecific(key: Self.queueKey) != nil {
      self.stopSync()
    } else {
      queue.sync {
        self.stopSync()
      }
    }
  }

  /// Exposed for unit tests: decodes mono/stereo Opus or PCM16 wire packets into 48 kHz mono Float32 samples.
  func decodeToMonoSamples(_ data: Data) -> [Float]? {
    guard let packet = ScreenAudioPacket.decode(data),
          !packet.payload.isEmpty,
          packet.payload.count <= ScreenAudioConstants.maxPacketBytes else {
      return nil
    }
    return decodePacketPayload(packet)
  }

  private func startFeederIfNeeded() {
    enabled = true
    guard outputEnabled else { return }
    guard let deviceID = manager.feederDeviceID() else {
      enabled = false
      lastError = VirtualMicError.driverNotLoaded.localizedDescription
      log?("mic: feeder start failed (LinkShellMic.driver not loaded)")
      return
    }
    if !feederRunning {
      ringBuffer.reset()
      let selfPtr = Unmanaged.passUnretained(self).toOpaque()
      var procID: AudioDeviceIOProcID?
      let createStatus = AudioDeviceCreateIOProcID(
        deviceID,
        { _, _, _, _, outOutputData, _, clientData -> OSStatus in
          guard let clientData else { return noErr }
          let receiver = Unmanaged<ScreenMicReceiver>.fromOpaque(clientData).takeUnretainedValue()
          let abl = UnsafeMutableAudioBufferListPointer(outOutputData)
          for buf in abl {
            guard let raw = buf.mData, buf.mDataByteSize > 0 else { continue }
            let frameCount = Int(buf.mDataByteSize) / MemoryLayout<Float>.size
            receiver.ringBuffer.readInto(raw.assumingMemoryBound(to: Float.self), count: frameCount)
          }
          return noErr
        },
        selfPtr,
        &procID
      )
      guard createStatus == noErr, let procID else {
        enabled = false
        lastError = VirtualMicError.feederStartFailed(createStatus).localizedDescription
        log?("mic: AudioDeviceCreateIOProcID failed (status=\(createStatus))")
        return
      }
      let startStatus = AudioDeviceStart(deviceID, procID)
      guard startStatus == noErr else {
        AudioDeviceDestroyIOProcID(deviceID, procID)
        enabled = false
        lastError = VirtualMicError.feederStartFailed(startStatus).localizedDescription
        log?("mic: AudioDeviceStart failed (status=\(startStatus))")
        return
      }
      feederDeviceID = deviceID
      ioProcID = procID
      feederRunning = true
      log?("mic: feeder started (device=\(deviceID), autoSwitch=\(autoSwitch))")
    }
    if autoSwitch {
      _ = manager.switchToVirtualMicIfNeeded()
    }
  }

  private func stopFeederIfNeeded() {
    let wasRunning = feederRunning
    enabled = false
    lastPacketAt = 0
    loggedFirstPacket = false
    opusDecodeErrors = 0
    resetJitterBuffer()
    monoOpusDecoder?.reset()
    stereoOpusDecoder?.reset()
    ringBuffer.reset()
    if feederRunning, let procID = ioProcID, feederDeviceID != kAudioObjectUnknown {
      AudioDeviceStop(feederDeviceID, procID)
      AudioDeviceDestroyIOProcID(feederDeviceID, procID)
    }
    ioProcID = nil
    feederDeviceID = kAudioObjectUnknown
    feederRunning = false
    if wasRunning {
      log?("mic: feeder stopped")
    }
    if outputEnabled {
      manager.restoreDefaultInputIfNeeded()
    }
  }

  private func stopSync() {
    guard !stopped else { return }
    stopped = true
    stopFeederIfNeeded()
    monoOpusDecoder = nil
    stereoOpusDecoder = nil
  }

  private func notifyStatus() {
    let status = manager.statusDictionary(active: enabled && (feederRunning || !outputEnabled), autoSwitch: autoSwitch, error: lastError)
    let cb = onStatusChanged
    DispatchQueue.main.async {
      cb?(status)
    }
  }

  // MARK: Packet Ordering & Decoding

  private static func seqDiff(_ a: UInt16, _ b: UInt16) -> Int32 {
    Int32(Int16(bitPattern: a &- b))
  }

  private func handlePacket(_ data: Data) {
    guard !stopped, enabled else { return }
    guard let packet = ScreenAudioPacket.decode(data),
          !packet.payload.isEmpty,
          packet.payload.count <= ScreenAudioConstants.maxPacketBytes else {
      return
    }

    let now = clock()
    if lastPacketAt > 0, now - lastPacketAt > Self.silenceGapResetSeconds {
      // New PTT utterance or pause (>250 ms): reset sequence tracker & Opus decoder state so any
      // client that restarted `seq = 0` is accepted cleanly instead of dropped as a late duplicate.
      resetJitterBuffer()
      monoOpusDecoder?.reset()
      stereoOpusDecoder?.reset()
    }
    lastPacketAt = now

    guard let expected = nextExpectedSeq else {
      nextExpectedSeq = packet.seq &+ 1
      emitOrderedPacket(packet)
      return
    }

    let diff = Self.seqDiff(packet.seq, expected)
    if diff == 0 {
      nextExpectedSeq = expected &+ 1
      emitOrderedPacket(packet)
      drainConsecutiveBuffered()
      return
    }
    if diff < 0 {
      if diff < -300 {
        resetJitterBuffer()
        monoOpusDecoder?.reset()
        stereoOpusDecoder?.reset()
        nextExpectedSeq = packet.seq &+ 1
        emitOrderedPacket(packet)
      }
      return
    }
    if diff > 300 {
      resetJitterBuffer()
      monoOpusDecoder?.reset()
      stereoOpusDecoder?.reset()
      nextExpectedSeq = packet.seq &+ 1
      emitOrderedPacket(packet)
      return
    }

    if reorderBuffer.count < Self.maxReorderBufferSize {
      reorderBuffer[packet.seq] = packet
    }
    if diff > Self.maxReorderWaitPackets || reorderBuffer.count > Self.maxReorderWaitPackets {
      advancePastGap()
    } else {
      scheduleReorderDrain()
    }
  }

  private func drainConsecutiveBuffered() {
    while let expected = nextExpectedSeq, let buffered = reorderBuffer.removeValue(forKey: expected) {
      nextExpectedSeq = expected &+ 1
      emitOrderedPacket(buffered)
    }
    if reorderBuffer.isEmpty {
      cancelReorderDrain()
    } else {
      scheduleReorderDrain()
    }
  }

  private func advancePastGap() {
    cancelReorderDrain()
    guard let expected = nextExpectedSeq, !reorderBuffer.isEmpty else { return }
    let sortedKeys = reorderBuffer.keys.sorted { Self.seqDiff($0, expected) < Self.seqDiff($1, expected) }
    guard let earliest = sortedKeys.first else { return }
    nextExpectedSeq = earliest
    drainConsecutiveBuffered()
  }

  private func scheduleReorderDrain() {
    guard reorderDrainWork == nil, !reorderBuffer.isEmpty else { return }
    let work = DispatchWorkItem { [weak self] in
      guard let self, !self.stopped, self.enabled else { return }
      self.reorderDrainWork = nil
      self.advancePastGap()
    }
    reorderDrainWork = work
    queue.asyncAfter(deadline: .now() + Self.reorderDrainDelay, execute: work)
  }

  private func cancelReorderDrain() {
    reorderDrainWork?.cancel()
    reorderDrainWork = nil
  }

  private func resetJitterBuffer() {
    cancelReorderDrain()
    nextExpectedSeq = nil
    reorderBuffer.removeAll(keepingCapacity: true)
  }

  private func emitOrderedPacket(_ packet: ScreenAudioPacket) {
    guard let samples = decodePacketPayload(packet), !samples.isEmpty else { return }
    if !loggedFirstPacket {
      loggedFirstPacket = true
      var sumSq: Double = 0
      for s in samples { sumSq += Double(s) * Double(s) }
      let rms = sqrt(sumSq / Double(samples.count))
      log?(String(format: "mic: first packet codec=%@ bytes=%d samples=%d rms=%.4f",
                  "\(packet.codec)", packet.payload.count, samples.count, rms))
    }
    ringBuffer.write(samples)
  }

  private func decodePacketPayload(_ packet: ScreenAudioPacket) -> [Float]? {
    switch packet.codec {
    case .pcm16Mono:
      return decodePCM16Mono(packet.payload)
    case .opusMono:
      return decodeOpusMono(packet.payload)
    case .pcm16:
      return decodePCM16StereoDownmix(packet.payload)
    case .opus:
      return decodeOpusStereoDownmix(packet.payload)
    }
  }

  private func decodePCM16Mono(_ payload: Data) -> [Float]? {
    let bytesPerSample = MemoryLayout<Int16>.size
    guard payload.count >= bytesPerSample, payload.count % bytesPerSample == 0 else { return nil }
    let count = payload.count / bytesPerSample
    var out = [Float](repeating: 0, count: count)
    payload.withUnsafeBytes { raw in
      let samples = raw.bindMemory(to: Int16.self)
      for i in 0..<count {
        out[i] = Float(Int16(littleEndian: samples[i])) / 32768.0
      }
    }
    return out
  }

  private func decodePCM16StereoDownmix(_ payload: Data) -> [Float]? {
    let bytesPerFrame = 2 * MemoryLayout<Int16>.size
    guard payload.count >= bytesPerFrame, payload.count % bytesPerFrame == 0 else { return nil }
    let count = payload.count / bytesPerFrame
    var out = [Float](repeating: 0, count: count)
    payload.withUnsafeBytes { raw in
      let samples = raw.bindMemory(to: Int16.self)
      for i in 0..<count {
        let l = Float(Int16(littleEndian: samples[i * 2])) / 32768.0
        let r = Float(Int16(littleEndian: samples[i * 2 + 1])) / 32768.0
        out[i] = (l + r) * 0.5
      }
    }
    return out
  }

  private func decodeOpusMono(_ payload: Data) -> [Float]? {
    guard let opusFormat = monoOpusFormat else { return nil }
    if monoOpusDecoder == nil {
      monoOpusDecoder = AVAudioConverter(from: opusFormat, to: monoFormat)
    }
    guard let decoder = monoOpusDecoder else { return nil }
    guard let pcm = runOpusDecode(decoder: decoder, opusFormat: opusFormat, outFormat: monoFormat, payload: payload),
          let data = pcm.floatChannelData else {
      return nil
    }
    let count = Int(pcm.frameLength)
    return Array(UnsafeBufferPointer(start: data[0], count: count))
  }

  private func decodeOpusStereoDownmix(_ payload: Data) -> [Float]? {
    guard let opusFormat = stereoOpusFormat else { return nil }
    if stereoOpusDecoder == nil {
      stereoOpusDecoder = AVAudioConverter(from: opusFormat, to: stereoFormat)
    }
    guard let decoder = stereoOpusDecoder else { return nil }
    guard let pcm = runOpusDecode(decoder: decoder, opusFormat: opusFormat, outFormat: stereoFormat, payload: payload),
          let data = pcm.floatChannelData else {
      return nil
    }
    let count = Int(pcm.frameLength)
    var out = [Float](repeating: 0, count: count)
    for i in 0..<count {
      out[i] = (data[0][i] + data[1][i]) * 0.5
    }
    return out
  }

  private func runOpusDecode(
    decoder: AVAudioConverter,
    opusFormat: AVAudioFormat,
    outFormat: AVAudioFormat,
    payload: Data
  ) -> AVAudioPCMBuffer? {
    let compressed = AVAudioCompressedBuffer(
      format: opusFormat,
      packetCapacity: 1,
      maximumPacketSize: max(4096, payload.count)
    )
    payload.withUnsafeBytes { raw in
      if let base = raw.baseAddress {
        memcpy(compressed.data, base, payload.count)
      }
    }
    compressed.byteLength = UInt32(payload.count)
    compressed.packetCount = 1
    compressed.packetDescriptions?[0] = AudioStreamPacketDescription(
      mStartOffset: 0,
      mVariableFramesInPacket: 0,
      mDataByteSize: UInt32(payload.count)
    )

    guard let output = AVAudioPCMBuffer(pcmFormat: outFormat, frameCapacity: 2880) else { return nil }
    var err: NSError?
    var provided = false
    let status = decoder.convert(to: output, error: &err) { _, outStatus in
      if provided {
        outStatus.pointee = .noDataNow
        return nil
      }
      provided = true
      outStatus.pointee = .haveData
      return compressed
    }
    guard err == nil, status == .haveData || status == .inputRanDry, output.frameLength > 0 else {
      opusDecodeErrors += 1
      if opusDecodeErrors == 1 || opusDecodeErrors == 10 || opusDecodeErrors % 100 == 0 {
        log?("mic: opus decode failed (#\(opusDecodeErrors)) status=\(status.rawValue) err=\(err?.localizedDescription ?? "none") bytes=\(payload.count)")
      }
      return nil
    }
    return output
  }
}

/// Mono 48 kHz voice encoder (Opus Mono codec 3, fallback PCM16 Mono codec 4) used for tests
/// and macOS desktop viewers sending microphone audio upstream.
final class ScreenMicEncoder {
  private let lock = NSLock()
  private var _onPacket: ((Data) -> Void)?
  var onPacket: ((Data) -> Void)? {
    get {
      lock.lock()
      defer { lock.unlock() }
      return _onPacket
    }
    set {
      lock.lock()
      _onPacket = newValue
      lock.unlock()
    }
  }
  private let monoFormat = AVAudioFormat(
    commonFormat: .pcmFormatFloat32,
    sampleRate: Double(ScreenAudioConstants.sampleRate),
    channels: 1,
    interleaved: false
  )!
  private let opusFormat: AVAudioFormat?
  private var opusEncoder: AVAudioConverter?
  private var fifo: [Float] = []
  private var seq: UInt16 = 0
  private var timestampMs: UInt32 = 0

  var activeCodec: ScreenAudioCodec {
    lock.lock()
    defer { lock.unlock() }
    return opusEncoder != nil ? .opusMono : .pcm16Mono
  }

  init(preferOpus: Bool = true, onPacket: ((Data) -> Void)? = nil) {
    self._onPacket = onPacket
    if preferOpus {
      var asbd = AudioStreamBasicDescription(
        mSampleRate: Double(ScreenAudioConstants.sampleRate),
        mFormatID: kAudioFormatOpus,
        mFormatFlags: 0,
        mBytesPerPacket: 0,
        mFramesPerPacket: UInt32(ScreenAudioConstants.frameSamples),
        mBytesPerFrame: 0,
        mChannelsPerFrame: 1,
        mBitsPerChannel: 0,
        mReserved: 0
      )
      if let fmt = AVAudioFormat(streamDescription: &asbd),
         let conv = AVAudioConverter(from: monoFormat, to: fmt) {
        conv.bitRate = ScreenAudioConstants.micOpusBitrate
        self.opusFormat = fmt
        self.opusEncoder = conv
        return
      }
    }
    self.opusFormat = nil
    self.opusEncoder = nil
  }

  func reset() {
    lock.lock()
    fifo.removeAll(keepingCapacity: true)
    seq = 0
    timestampMs = 0
    opusEncoder?.reset()
    lock.unlock()
  }

  /// Clears buffered audio and Opus encoder history between PTT utterances while keeping `seq`
  /// monotonic so receivers never mistake a second utterance for late duplicates.
  func resetStreamState() {
    lock.lock()
    fifo.removeAll(keepingCapacity: true)
    timestampMs &+= UInt32(ScreenAudioConstants.frameMs)
    opusEncoder?.reset()
    lock.unlock()
  }

  func append(samples: [Float]) {
    guard !samples.isEmpty else { return }
    var emitted: [Data] = []
    let handler: ((Data) -> Void)?

    lock.lock()
    handler = _onPacket
    fifo.append(contentsOf: samples)
    let frameSamples = ScreenAudioConstants.frameSamples
    while fifo.count >= frameSamples {
      let slice = Array(fifo[0..<frameSamples])
      fifo.removeFirst(frameSamples)
      if let pkt = encode20msFrame(slice, seq: seq, timestampMs: timestampMs) {
        emitted.append(pkt)
        seq &+= 1
        timestampMs &+= UInt32(ScreenAudioConstants.frameMs)
      }
    }
    lock.unlock()

    if let handler {
      for pkt in emitted { handler(pkt) }
    }
  }

  private func encode20msFrame(_ samples: [Float], seq: UInt16, timestampMs: UInt32) -> Data? {
    if let opusEncoder, let opusFormat,
       let pcm = AVAudioPCMBuffer(pcmFormat: monoFormat, frameCapacity: AVAudioFrameCount(ScreenAudioConstants.frameSamples)),
       let dst = pcm.floatChannelData {
      pcm.frameLength = AVAudioFrameCount(ScreenAudioConstants.frameSamples)
      samples.withUnsafeBufferPointer { ptr in
        if let base = ptr.baseAddress { dst[0].update(from: base, count: ScreenAudioConstants.frameSamples) }
      }
      let outBuffer = AVAudioCompressedBuffer(
        format: opusFormat,
        packetCapacity: 1,
        maximumPacketSize: max(2048, opusEncoder.maximumOutputPacketSize)
      )
      var error: NSError?
      var provided = false
      let status = opusEncoder.convert(to: outBuffer, error: &error) { _, outStatus in
        if provided {
          outStatus.pointee = .noDataNow
          return nil
        }
        provided = true
        outStatus.pointee = .haveData
        return pcm
      }
      if error == nil, (status == .haveData || status == .inputRanDry),
         outBuffer.packetCount > 0, outBuffer.byteLength > 0 {
        let totalBytes = Int(outBuffer.byteLength)
        let desc = outBuffer.packetDescriptions?[0]
        let offset = max(0, min(totalBytes, Int(desc?.mStartOffset ?? 0)))
        let length = max(0, min(totalBytes - offset, Int(desc?.mDataByteSize ?? outBuffer.byteLength)))
        if length > 0 {
          let payload = Data(bytes: outBuffer.data.advanced(by: offset), count: length)
          return ScreenAudioPacket(codec: .opusMono, seq: seq, timestampMs: timestampMs, payload: payload).encode()
        }
      }
      self.opusEncoder = nil
    }

    var pcmPayload = Data(count: ScreenAudioConstants.micPCM16FrameBytes)
    pcmPayload.withUnsafeMutableBytes { raw in
      guard let out = raw.baseAddress?.assumingMemoryBound(to: Int16.self) else { return }
      for i in 0..<ScreenAudioConstants.frameSamples {
        let clamped = max(-1.0, min(1.0, samples[i]))
        let val: Int16 = clamped >= 0
          ? Int16(min(32767.0, (clamped * 32767.0).rounded()))
          : Int16(max(-32768.0, (clamped * 32768.0).rounded()))
        out[i] = val.littleEndian
      }
    }
    return ScreenAudioPacket(codec: .pcm16Mono, seq: seq, timestampMs: timestampMs, payload: pcmPayload).encode()
  }
}
