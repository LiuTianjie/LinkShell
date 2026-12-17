import CoreVideo
import Foundation
import IOSurface

/// Retains the decoder's surface until both the mailbox and the GPU are done with it.
/// For cross-process frames, releasing this object acknowledges that the decoder may reuse it.
public final class DesktopScreenFrame {
  public let buffer: CVPixelBuffer
  public let width: Int
  public let height: Int
  public let rotation: Int
  public let cropX: Int
  public let cropY: Int
  public let cropWidth: Int
  public let cropHeight: Int
  private let release: () -> Void

  public init(buffer: CVPixelBuffer, width: Int, height: Int, rotation: Int, crop: CGRect, release: @escaping () -> Void = {}) {
    self.buffer = buffer; self.width = width; self.height = height; self.rotation = rotation
    cropX = Int(crop.minX); cropY = Int(crop.minY); cropWidth = Int(crop.width); cropHeight = Int(crop.height)
    self.release = release
  }
  deinit { release() }

  /// Packed 20-byte binary frame metadata (`LSF1` magic) — eliminates 120 Hz JSON encode/decode on Mach IPC.
  private static let binaryMagic: UInt32 = 0x4C53_4631
  private static let binarySize = 20

  private static func matrixCode(for matrix: String?) -> UInt8 {
    guard let matrix else { return 0 }
    if matrix == kCVImageBufferYCbCrMatrix_ITU_R_601_4 as String { return 1 }
    if matrix == kCVImageBufferYCbCrMatrix_ITU_R_709_2 as String { return 2 }
    if matrix == kCVImageBufferYCbCrMatrix_ITU_R_2020 as String { return 3 }
    return 0
  }

  private static func matrixString(for code: UInt8) -> CFString? {
    switch code {
    case 1: return kCVImageBufferYCbCrMatrix_ITU_R_601_4
    case 2: return kCVImageBufferYCbCrMatrix_ITU_R_709_2
    case 3: return kCVImageBufferYCbCrMatrix_ITU_R_2020
    default: return nil
    }
  }

  public var metadata: Data {
    var data = Data(count: Self.binarySize)
    let matrix = Self.matrixCode(for: CVBufferCopyAttachment(buffer, kCVImageBufferYCbCrMatrixKey, nil) as? String)
    data.withUnsafeMutableBytes { raw in
      guard let base = raw.baseAddress else { return }
      var magic = Self.binaryMagic.littleEndian
      var w = UInt16(clamping: width).littleEndian
      var h = UInt16(clamping: height).littleEndian
      var rot = UInt16(clamping: rotation).littleEndian
      var cx = UInt16(clamping: cropX).littleEndian
      var cy = UInt16(clamping: cropY).littleEndian
      var cw = UInt16(clamping: cropWidth).littleEndian
      var ch = UInt16(clamping: cropHeight).littleEndian
      memcpy(base, &magic, 4)
      memcpy(base.advanced(by: 4), &w, 2)
      memcpy(base.advanced(by: 6), &h, 2)
      memcpy(base.advanced(by: 8), &rot, 2)
      raw[10] = matrix
      raw[11] = 0
      memcpy(base.advanced(by: 12), &cx, 2)
      memcpy(base.advanced(by: 14), &cy, 2)
      memcpy(base.advanced(by: 16), &cw, 2)
      memcpy(base.advanced(by: 18), &ch, 2)
    }
    return data
  }

  public static func importSurface(_ surface: IOSurface, metadata: Data, release: @escaping () -> Void) -> DesktopScreenFrame? {
    let width: Int, height: Int, rotation: Int, x: Int, y: Int, w: Int, h: Int
    let matrixAttachment: CFString?

    if metadata.count == Self.binarySize,
       metadata.withUnsafeBytes({ raw -> Bool in
         guard let base = raw.baseAddress else { return false }
         var magic: UInt32 = 0
         memcpy(&magic, base, 4)
         return UInt32(littleEndian: magic) == Self.binaryMagic
       }) {
      let decoded = metadata.withUnsafeBytes { raw -> (Int, Int, Int, UInt8, Int, Int, Int, Int) in
        let base = raw.baseAddress!
        func readU16(_ offset: Int) -> Int {
          var v: UInt16 = 0
          memcpy(&v, base.advanced(by: offset), 2)
          return Int(UInt16(littleEndian: v))
        }
        return (readU16(4), readU16(6), readU16(8), raw[10], readU16(12), readU16(14), readU16(16), readU16(18))
      }
      (width, height, rotation, x, y, w, h) = (decoded.0, decoded.1, decoded.2, decoded.4, decoded.5, decoded.6, decoded.7)
      matrixAttachment = Self.matrixString(for: decoded.3)
    } else {
      // Legacy JSON metadata fallback for compatibility with tests and older helpers.
      guard metadata.count < 1024, let values = try? JSONSerialization.jsonObject(with: metadata) as? [String: Any],
            let jw = DesktopScreenBridge.integer(values["width"]), let jh = DesktopScreenBridge.integer(values["height"]),
            let jrot = DesktopScreenBridge.integer(values["rotation"]),
            let jx = DesktopScreenBridge.integer(values["x"]), let jy = DesktopScreenBridge.integer(values["y"]),
            let jcw = DesktopScreenBridge.integer(values["w"]), let jch = DesktopScreenBridge.integer(values["h"])
      else { return nil }
      (width, height, rotation, x, y, w, h) = (jw, jh, jrot, jx, jy, jcw, jch)
      if let matrix = values["matrix"] as? String {
        matrixAttachment = Self.matrixString(for: Self.matrixCode(for: matrix))
      } else {
        matrixAttachment = nil
      }
    }

    guard [0, 90, 180, 270].contains(rotation),
          (1...8192).contains(width), (1...8192).contains(height), x >= 0, y >= 0, w > 0, h > 0,
          surface.width <= 8192, surface.height <= 8192, x + w <= surface.width, y + h <= surface.height,
          [
            kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange,
            kCVPixelFormatType_420YpCbCr8BiPlanarFullRange,
            kCVPixelFormatType_444YpCbCr8BiPlanarVideoRange,
            kCVPixelFormatType_444YpCbCr8BiPlanarFullRange,
            kCVPixelFormatType_444YpCbCr10BiPlanarVideoRange,
            kCVPixelFormatType_444YpCbCr10BiPlanarFullRange,
            kCVPixelFormatType_32BGRA,
          ].contains(surface.pixelFormat)
    else { return nil }
    var imported: Unmanaged<CVPixelBuffer>?
    let result = CVPixelBufferCreateWithIOSurface(nil, surface, [kCVPixelBufferMetalCompatibilityKey: true] as CFDictionary, &imported)
    guard result == kCVReturnSuccess, let buffer = imported?.takeRetainedValue() else { return nil }
    if let matrixAttachment {
      CVBufferSetAttachment(buffer, kCVImageBufferYCbCrMatrixKey, matrixAttachment, .shouldPropagate)
    }
    return DesktopScreenFrame(buffer: buffer, width: width, height: height, rotation: rotation,
      crop: CGRect(x: x, y: y, width: w, height: h), release: release)
  }
}
