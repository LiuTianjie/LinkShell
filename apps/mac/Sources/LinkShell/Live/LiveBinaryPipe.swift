import Darwin
import Foundation

/// Full-duplex `0o600` Unix domain socket binary pipe between `LinkShell.app` and `@linkshell/host`.
///
/// Write scheduling is non-blocking for callers and strictly dual-priority:
/// 1. `0x02 MIC_UPLINK` FIFO (bounded to 16 frames; drops oldest non-`speechEnd` frame on overflow)
/// 2. `0x01 VIDEO_FRAME` ROI zoom mailbox (independent 1-slot overwrite)
/// 3. `0x05 AX_SNAPSHOT` mailbox (1-slot overwrite)
/// 4. `0x01 VIDEO_FRAME` regular perception mailbox (1-slot overwrite)
final class LiveBinaryPipe {
  static let maxMicQueueDepth = 16
  static let socketBufferBytes: Int32 = 256 * 1024

  var onFrame: ((LiveBinaryFrame) -> Void)?
  var onDisconnect: ((String?) -> Void)?

  private let fdLock = NSLock()
  private var fd: Int32
  private var closed = false
  private var disconnectNotified = false

  private let cond = NSCondition()
  private var writerClosed = false
  private var micQueue: [LiveBinaryFrame] = []
  private var pendingROI: LiveBinaryFrame?
  private var pendingAX: LiveBinaryFrame?
  private var pendingVideo: LiveBinaryFrame?

  private var droppedMicCount = 0
  private var droppedVideoCount = 0

  convenience init?(socketPath: String) {
    guard let descriptor = Link.connect(to: socketPath) else { return nil }
    self.init(fileDescriptor: descriptor)
  }

  init(fileDescriptor: Int32) {
    self.fd = fileDescriptor
    Self.configureSocket(fileDescriptor)
  }

  deinit {
    close()
  }

  private static func configureSocket(_ descriptor: Int32) {
    var noSigPipe: Int32 = 1
    _ = setsockopt(descriptor, SOL_SOCKET, SO_NOSIGPIPE, &noSigPipe, socklen_t(MemoryLayout<Int32>.size))
    var bufSize = socketBufferBytes
    _ = setsockopt(descriptor, SOL_SOCKET, SO_SNDBUF, &bufSize, socklen_t(MemoryLayout<Int32>.size))
    _ = setsockopt(descriptor, SOL_SOCKET, SO_RCVBUF, &bufSize, socklen_t(MemoryLayout<Int32>.size))
  }

  func start() {
    Thread.detachNewThread { [weak self] in
      self?.writerLoop()
    }
    Thread.detachNewThread { [weak self] in
      self?.readerLoop()
    }
  }

  var isClosed: Bool {
    fdLock.lock()
    defer { fdLock.unlock() }
    return closed
  }

  func stats() -> (droppedMic: Int, droppedVideo: Int) {
    cond.lock()
    defer { cond.unlock() }
    return (droppedMicCount, droppedVideoCount)
  }

  /// Priority 1: Voice uplink (`0x02 MIC_UPLINK`), bounded FIFO (cap 16).
  func sendMicUplink(
    pcm16: Data,
    sampleRate: UInt32,
    seq: UInt16,
    voiceActive: Bool,
    speechEnd: Bool = false
  ) {
    var flags: UInt16 = 0
    if voiceActive { flags |= LiveBinaryFlags.micVoiceActive }
    if speechEnd { flags |= LiveBinaryFlags.micSpeechEnd }
    let header = LiveAudioHeader(sampleRate: sampleRate, epoch: seq, channels: 1)
    let frame = LiveBinaryFrame(kind: .micUplink, flags: flags, meta: header.encode(), payload: pcm16)
    enqueueMic(frame)
  }

  /// Priority 2: On-demand high-detail ROI zoom (`0x01 VIDEO_FRAME`, `isROI = 1`).
  func sendROIFrame(jpeg: Data, meta: [String: Any]) {
    guard let metaData = try? JSONSerialization.data(withJSONObject: meta) else { return }
    let frame = LiveBinaryFrame(
      kind: .videoFrame,
      flags: LiveBinaryFlags.videoIsROI,
      meta: metaData,
      payload: jpeg
    )
    cond.lock()
    if !writerClosed {
      pendingROI = frame
      cond.signal()
    }
    cond.unlock()
  }

  /// Priority 3: Semantic AX snapshot (`0x05 AX_SNAPSHOT`, `meta = 0B`).
  func sendAxSnapshot(_ snapshot: LiveAxSnapshot) {
    guard let payload = snapshot.toJSONData() else { return }
    let frame = LiveBinaryFrame(kind: .axSnapshot, flags: 0, meta: Data(), payload: payload)
    cond.lock()
    if !writerClosed {
      pendingAX = frame
      cond.signal()
    }
    cond.unlock()
  }

  /// Priority 4: Change-gated perception video frame (`0x01 VIDEO_FRAME`).
  func sendVideoFrame(jpeg: Data, meta: [String: Any], isSettleRefine: Bool) {
    guard let metaData = try? JSONSerialization.data(withJSONObject: meta) else { return }
    let flags: UInt16 = isSettleRefine ? LiveBinaryFlags.videoIsSettleRefine : 0
    let frame = LiveBinaryFrame(kind: .videoFrame, flags: flags, meta: metaData, payload: jpeg)
    cond.lock()
    if !writerClosed {
      if pendingVideo != nil { droppedVideoCount += 1 }
      pendingVideo = frame
      cond.signal()
    }
    cond.unlock()
  }

  func enqueueMic(_ frame: LiveBinaryFrame) {
    cond.lock()
    if !writerClosed {
      if micQueue.count >= Self.maxMicQueueDepth {
        if let idx = micQueue.firstIndex(where: { ($0.flags & LiveBinaryFlags.micSpeechEnd) == 0 }) {
          micQueue.remove(at: idx)
        } else {
          micQueue.removeFirst()
        }
        droppedMicCount += 1
      }
      micQueue.append(frame)
      cond.signal()
    }
    cond.unlock()
  }

  func close(reason: String? = nil) {
    let descriptorToClose: Int32
    var shouldNotify = false
    fdLock.lock()
    if closed {
      descriptorToClose = -1
    } else {
      closed = true
      descriptorToClose = fd
      fd = -1
      if !disconnectNotified {
        disconnectNotified = true
        shouldNotify = (reason != nil)
      }
    }
    fdLock.unlock()

    cond.lock()
    writerClosed = true
    micQueue.removeAll()
    pendingROI = nil
    pendingAX = nil
    pendingVideo = nil
    cond.broadcast()
    cond.unlock()

    if descriptorToClose >= 0 {
      _ = Darwin.shutdown(descriptorToClose, SHUT_RDWR)
      _ = Darwin.close(descriptorToClose)
    }
    if shouldNotify {
      onDisconnect?(reason)
    }
  }

  private func currentFD() -> Int32 {
    fdLock.lock()
    defer { fdLock.unlock() }
    return closed ? -1 : fd
  }

  private func writerLoop() {
    while true {
      cond.lock()
      while !writerClosed && micQueue.isEmpty && pendingROI == nil && pendingAX == nil && pendingVideo == nil {
        cond.wait()
      }
      if writerClosed {
        cond.unlock()
        return
      }
      let nextFrame: LiveBinaryFrame
      if !micQueue.isEmpty {
        nextFrame = micQueue.removeFirst()
      } else if let roi = pendingROI {
        pendingROI = nil
        nextFrame = roi
      } else if let ax = pendingAX {
        pendingAX = nil
        nextFrame = ax
      } else if let video = pendingVideo {
        pendingVideo = nil
        nextFrame = video
      } else {
        cond.unlock()
        continue
      }
      cond.unlock()

      guard let encoded = nextFrame.encode() else { continue }
      let descriptor = currentFD()
      guard descriptor >= 0 else { return }
      if !writeAll(descriptor: descriptor, data: encoded) {
        notifyUnexpectedDisconnect("binary pipe write failed (errno \(errno))")
        return
      }
    }
  }

  private func readerLoop() {
    var decoder = LiveBinaryFrameDecoder()
    var buf = [UInt8](repeating: 0, count: 16 * 1024)
    while true {
      let descriptor = currentFD()
      guard descriptor >= 0 else { return }
      let count = Darwin.read(descriptor, &buf, buf.count)
      if count < 0 {
        if errno == EINTR { continue }
        notifyUnexpectedDisconnect("binary pipe read failed (errno \(errno))")
        return
      }
      if count == 0 {
        notifyUnexpectedDisconnect("binary pipe closed by host")
        return
      }
      let chunk = Data(bytes: buf, count: count)
      do {
        let frames = try decoder.append(chunk)
        for frame in frames {
          onFrame?(frame)
        }
      } catch {
        notifyUnexpectedDisconnect("binary pipe framing error: \(error)")
        return
      }
    }
  }

  private func notifyUnexpectedDisconnect(_ reason: String) {
    let wasClosed: Bool
    fdLock.lock()
    wasClosed = closed
    fdLock.unlock()
    if !wasClosed {
      close(reason: reason)
    }
  }

  private func writeAll(descriptor: Int32, data: Data) -> Bool {
    data.withUnsafeBytes { raw in
      guard let base = raw.baseAddress else { return true }
      var sent = 0
      while sent < raw.count {
        let written = Darwin.write(descriptor, base.advanced(by: sent), raw.count - sent)
        if written > 0 {
          sent += written
        } else if written < 0 && errno == EINTR {
          continue
        } else {
          return false
        }
      }
      return true
    }
  }
}
