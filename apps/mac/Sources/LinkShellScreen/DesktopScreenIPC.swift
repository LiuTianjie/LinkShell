import Foundation
import IOSurface
import LinkShellScreenShim

public enum DesktopMediaIPC {
  public static func data(_ message: [String: Any]) -> Data? {
    guard JSONSerialization.isValidJSONObject(message), let data = try? JSONSerialization.data(withJSONObject: message), data.count <= 262_144 else { return nil }
    return data
  }
  public static func message(_ data: Data) -> [String: Any]? {
    guard data.count <= 262_144 else { return nil }
    return try? JSONSerialization.jsonObject(with: data) as? [String: Any]
  }
}

/// Frames cross directly between native processes as IOSurface Mach rights. The kernel's
/// audit trailer identifies the media child; no global surface IDs or pixel copies are used.
public final class DesktopFramePort {
  public let name: String
  private let port: mach_port_t
  private let receiver: Bool
  private let lock = NSLock()
  private var stopped = false
  private var receiving = false

  public init?(name: String = "com.bd.linkshell.frame." + UUID().uuidString, receiver: Bool) {
    self.name = name; self.receiver = receiver
    port = name.withCString { receiver ? ls_screen_listen($0) : ls_screen_connect($0) }
    if port == MACH_PORT_NULL { return nil }
  }
  deinit { stop() }
  public func stop() {
    lock.lock(); defer { lock.unlock() }
    guard !stopped else { return }; stopped = true
    if !receiving { ls_screen_close(port, receiver ? 1 : 0) }
  }
  public func send(_ surface: IOSurface, token: UInt64, metadata: Data) -> Bool {
    lock.lock(); defer { lock.unlock() }
    guard !stopped, !receiver, metadata.count <= 1024 else { return false }
    let shared = IOSurfaceCreateMachPort(surface)
    defer { ls_screen_close(shared, 0) }
    return metadata.withUnsafeBytes { ls_screen_send(port, shared, token, $0.baseAddress, UInt32(metadata.count)) != 0 }
  }
  public func receive(child: pid_t, each: @escaping (IOSurface?, UInt64, Data) -> Void) {
    lock.lock()
    guard receiver, !stopped, !receiving else { lock.unlock(); return }
    receiving = true
    lock.unlock()
    // The reader owns the receive right until it exits. A newly opened viewer cannot reuse
    // the numeric port name while this thread is between its stop check and mach_msg.
    // User-interactive QoS keeps 120 Hz IOSurface arrivals out of macOS background scheduling.
    let thread = Thread { [self] in
      defer {
        lock.lock(); stopped = true; receiving = false
        ls_screen_close(port, 1)
        lock.unlock()
      }
      var bytes = [UInt8](repeating: 0, count: 1024)
      while true {
        let shouldStop = autoreleasepool { () -> Bool in
          lock.lock(); let finished = stopped; lock.unlock()
          if finished { return true }
          var shared: mach_port_t = 0, size: UInt32 = 0
          var token: UInt64 = 0
          let result = ls_screen_receive(port, child, &shared, &token, &bytes, &size)
          if result < 0 { return true }
          guard result == 1 else { return false }
          let surface = IOSurfaceLookupFromMachPort(shared)
          ls_screen_close(shared, 0)
          each(surface, token, Data(bytes.prefix(Int(size))))
          return false
        }
        if shouldStop { return }
      }
    }
    thread.name = "linkshell.frame.mach"
    thread.qualityOfService = .userInteractive
    thread.start()
  }
}

/// Bounded newline control/status transport over inherited pipes; never carries a frame.
public final class DesktopMediaPipe {
  private let output: FileHandle
  private let lock = NSLock()
  private var closed = false
  public init(output: FileHandle) {
    self.output = output
    // Prevent SIGPIPE from killing Electron or the media helper when the peer closes mid-switch.
    _ = fcntl(output.fileDescriptor, F_SETNOSIGPIPE, 1)
  }
  public func send(_ message: [String: Any]) {
    guard var data = DesktopMediaIPC.data(message) else { return }
    data.append(10)
    writeRaw(data)
  }
  /// Fast-path frame-release ack: writes valid JSON directly without JSONSerialization overhead at 120 Hz.
  public func sendRelease(_ token: UInt64) {
    let line = "{\"type\":\"release\",\"token\":\(token)}\n"
    writeRaw(Data(line.utf8))
  }
  /// Fast-path pointer move: writes compact valid JSON directly without ObjC dictionary or JSONSerialization churn at 250 Hz.
  public func sendMove(x: Double, y: Double, replaceable: Bool) {
    guard x.isFinite, y.isFinite else { return }
    let cx = min(max(x, 0), 1)
    let cy = min(max(y, 0), 1)
    let line = "{\"type\":\"move\",\"x\":\(Self.formatUnitFraction(cx)),\"y\":\(Self.formatUnitFraction(cy)),\"r\":\(replaceable ? 1 : 0)}\n"
    writeRaw(Data(line.utf8))
  }
  /// Locale-independent decimal formatter for `[0, 1]` coordinates with up to 5 fractional digits.
  public static func formatUnitFraction(_ value: Double) -> String {
    guard value.isFinite else { return "0" }
    let clamped = min(max(value, 0), 1)
    let scaled = Int((clamped * 100_000).rounded())
    if scaled <= 0 { return "0" }
    if scaled >= 100_000 { return "1" }
    let d1 = scaled / 10_000
    let d2 = (scaled / 1_000) % 10
    let d3 = (scaled / 100) % 10
    let d4 = (scaled / 10) % 10
    let d5 = scaled % 10
    var bytes: [UInt8] = [0x30, 0x2E, UInt8(0x30 + d1), UInt8(0x30 + d2), UInt8(0x30 + d3), UInt8(0x30 + d4), UInt8(0x30 + d5)]
    while bytes.count > 3, bytes.last == 0x30 { bytes.removeLast() }
    return String(decoding: bytes, as: UTF8.self)
  }
  private func writeRaw(_ data: Data) {
    lock.lock(); defer { lock.unlock() }
    guard !closed else { return }
    let fd = output.fileDescriptor
    guard fd >= 0 else { closed = true; return }
    let ok = data.withUnsafeBytes { raw -> Bool in
      guard let base = raw.baseAddress else { return true }
      var written = 0
      while written < raw.count {
        let count = Darwin.write(fd, base.advanced(by: written), raw.count - written)
        if count > 0 { written += count; continue }
        if count < 0 && errno == EINTR { continue }
        return false
      }
      return true
    }
    if !ok { closed = true; try? output.close() }
  }
  public func close() {
    lock.lock(); defer { lock.unlock() }
    guard !closed else { return }; closed = true
    try? output.close()
  }
  private static let releasePrefix = Array("{\"type\":\"release\",\"token\":".utf8)
  private static let movePrefix = Array("{\"type\":\"move\",\"x\":".utf8)
  private static let moveYPrefix = Array(",\"y\":".utf8)
  private static let moveRPrefix = Array(",\"r\":".utf8)

  public static func parseFastRelease(_ line: Data) -> UInt64? {
    let prefixCount = releasePrefix.count
    guard line.count > prefixCount + 1, line.count <= prefixCount + 22 else { return nil }
    return line.withUnsafeBytes { raw -> UInt64? in
      guard let base = raw.baseAddress?.assumingMemoryBound(to: UInt8.self) else { return nil }
      if base[line.count - 1] != 0x7D { return nil } // '}'
      for i in 0..<prefixCount where base[i] != releasePrefix[i] { return nil }
      var token: UInt64 = 0
      var digits = 0
      for i in prefixCount..<(line.count - 1) {
        let c = base[i]
        guard c >= 0x30 && c <= 0x39 else { return nil }
        let (mul, overflow1) = token.multipliedReportingOverflow(by: 10)
        let (add, overflow2) = mul.addingReportingOverflow(UInt64(c - 0x30))
        guard !overflow1, !overflow2 else { return nil }
        token = add
        digits += 1
      }
      return digits > 0 ? token : nil
    }
  }

  public static func parseFastMove(_ line: Data) -> (x: Double, y: Double, replaceable: Bool)? {
    let prefixCount = movePrefix.count
    guard line.count >= prefixCount + 14, line.count <= 96 else { return nil }
    return line.withUnsafeBytes { raw -> (Double, Double, Bool)? in
      guard let base = raw.baseAddress?.assumingMemoryBound(to: UInt8.self) else { return nil }
      let count = line.count
      if base[count - 1] != 0x7D { return nil } // '}'
      for i in 0..<prefixCount where base[i] != movePrefix[i] { return nil }
      var cursor = prefixCount
      func parseUnitDecimal() -> Double? {
        guard cursor < count else { return nil }
        var whole = 0
        var wholeDigits = 0
        while cursor < count {
          let c = base[cursor]
          guard c >= 0x30 && c <= 0x39 else { break }
          whole = whole * 10 + Int(c - 0x30)
          wholeDigits += 1
          if wholeDigits > 2 { return nil }
          cursor += 1
        }
        guard wholeDigits > 0 else { return nil }
        var value = Double(whole)
        if cursor < count, base[cursor] == 0x2E { // '.'
          cursor += 1
          var scale = 0.1
          var fracDigits = 0
          while cursor < count {
            let c = base[cursor]
            guard c >= 0x30 && c <= 0x39 else { break }
            value += Double(c - 0x30) * scale
            scale *= 0.1
            fracDigits += 1
            if fracDigits > 12 { return nil }
            cursor += 1
          }
          guard fracDigits > 0 else { return nil }
        }
        guard value.isFinite, (0...1).contains(value) else { return nil }
        return value
      }
      func consume(_ expected: [UInt8]) -> Bool {
        guard cursor + expected.count <= count else { return false }
        for i in 0..<expected.count where base[cursor + i] != expected[i] { return false }
        cursor += expected.count
        return true
      }
      guard let x = parseUnitDecimal(),
            consume(moveYPrefix),
            let y = parseUnitDecimal(),
            consume(moveRPrefix),
            cursor + 2 == count else { return nil }
      let rByte = base[cursor]
      guard rByte == 0x30 || rByte == 0x31 else { return nil }
      return (x, y, rByte == 0x31)
    }
  }

  public static func read(
    _ input: FileHandle,
    onRelease: ((UInt64) -> Void)? = nil,
    onMove: ((Double, Double, Bool) -> Void)? = nil,
    each: @escaping ([String: Any]) -> Void,
    end: @escaping () -> Void
  ) {
    let thread = Thread {
      var buffer = Data()
      var offset = 0
      var chunk = [UInt8](repeating: 0, count: 65_536)
      while true {
        let count = Darwin.read(input.fileDescriptor, &chunk, chunk.count)
        if count < 0, errno == EINTR { continue }
        if count <= 0 { break }
        let malformed = autoreleasepool { () -> Bool in
          buffer.append(chunk, count: count)
          while offset < buffer.count {
            let start = buffer.startIndex + offset
            guard let newline = buffer[start...].firstIndex(of: 10) else { break }
            let line = buffer.subdata(in: start..<newline)
            offset = (newline - buffer.startIndex) + 1
            if let onRelease, let token = parseFastRelease(line) {
              onRelease(token)
              continue
            }
            if let onMove, let move = parseFastMove(line) {
              onMove(move.x, move.y, move.replaceable)
              continue
            }
            guard let message = DesktopMediaIPC.message(line) else { return true }
            each(message)
          }
          if offset == buffer.count {
            buffer.removeAll(keepingCapacity: true)
            offset = 0
          } else if offset >= 4096 && offset * 2 >= buffer.count {
            buffer.removeFirst(offset)
            offset = 0
          }
          return false
        }
        if malformed { end(); return }
        if buffer.count - offset > 262_144 { break }
      }
      end()
    }
    thread.name = "linkshell.media.pipe"
    thread.qualityOfService = .userInteractive
    thread.start()
  }
}
