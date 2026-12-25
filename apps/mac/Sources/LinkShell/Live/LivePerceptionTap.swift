import CoreGraphics
import CoreImage
import CoreMedia
import CoreText
import CoreVideo
import Foundation
import ImageIO
import Metal
import ScreenCaptureKit
import UniformTypeIdentifiers
import Vision

/// Pure, thread-safe 64×64 local luma patch extractor and micro-pixel diff helper for click verification.
/// Runs strictly on demand during click verification (zero allocations on the 120 Hz SCStream hot path).
enum LivePixelDiff {
  static let visualChangeThreshold: Double = 3.5
  static let fullScreenChangeThreshold: Double = 1.4
  static let patchSizePx = 64
  static let gridSize = 16
  static let fullGridW = 24
  static let fullGridH = 14

  static func meanAbsDiff(_ a: [UInt8], _ b: [UInt8]) -> Double {
    guard !a.isEmpty, a.count == b.count else { return 0.0 }
    var sum = 0
    for i in 0..<a.count {
      sum += abs(Int(a[i]) - Int(b[i]))
    }
    return Double(sum) / Double(a.count)
  }

  static func didChange(_ a: [UInt8], _ b: [UInt8], threshold: Double = visualChangeThreshold) -> Bool {
    meanAbsDiff(a, b) >= threshold
  }

  /// High-sensitivity peak-cell detector for small UI controls (checkboxes, radio buttons,
  /// focus rings) where a 14×14px toggle spikes 3+ cells by >= 24 luma levels even if the
  /// 64×64 mean diff stays below `visualChangeThreshold`.
  static func peakCellDiff(_ a: [UInt8], _ b: [UInt8], cellThreshold: Int = 18) -> (maxDiff: Int, changedCells: Int) {
    guard !a.isEmpty, a.count == b.count else { return (0, 0) }
    var maxD = 0
    var count = 0
    for i in 0..<a.count {
      let d = abs(Int(a[i]) - Int(b[i]))
      if d > maxD { maxD = d }
      if d >= cellThreshold { count += 1 }
    }
    return (maxD, count)
  }

  static func didSmallControlChange(_ a: [UInt8], _ b: [UInt8]) -> Bool {
    if meanAbsDiff(a, b) >= visualChangeThreshold { return true }
    let peak = peakCellDiff(a, b, cellThreshold: 18)
    return peak.changedCells >= 3 && peak.maxDiff >= 24
  }

  /// Extracts a `16×16` (256-byte) box-averaged luma grid from a `64×64` pixel region centered at
  /// normalized display coordinate `point` (`[0, 1]` top-left origin). Supports BGRA/ARGB/RGBA and
  /// 8-bit/10-bit bi-planar / planar YpCbCr buffers in `<0.2 ms`.
  static func sampleLumaPatch64(from buffer: CVPixelBuffer, atNormalizedPoint point: CGPoint) -> [UInt8]? {
    guard point.x.isFinite, point.y.isFinite else { return nil }
    let nx = min(1.0, max(0.0, Double(point.x)))
    let ny = min(1.0, max(0.0, Double(point.y)))

    let lockResult = CVPixelBufferLockBaseAddress(buffer, .readOnly)
    guard lockResult == kCVReturnSuccess else { return nil }
    defer { CVPixelBufferUnlockBaseAddress(buffer, .readOnly) }

    let fmt = CVPixelBufferGetPixelFormatType(buffer)
    let isPlanar = CVPixelBufferIsPlanar(buffer)

    if isPlanar {
      guard CVPixelBufferGetPlaneCount(buffer) >= 1,
            let rawBase = CVPixelBufferGetBaseAddressOfPlane(buffer, 0) else { return nil }
      let width = CVPixelBufferGetWidthOfPlane(buffer, 0)
      let height = CVPixelBufferGetHeightOfPlane(buffer, 0)
      let bpr = CVPixelBufferGetBytesPerRowOfPlane(buffer, 0)
      guard width >= 2, height >= 2, bpr > 0 else { return nil }

      switch fmt {
      case kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange,
           kCVPixelFormatType_420YpCbCr8Planar:
        let ptr = rawBase.assumingMemoryBound(to: UInt8.self)
        return sampleGrid(width: width, height: height, nx: nx, ny: ny) { x, y in
          let rawY = Int(ptr[y * bpr + x])
          let scaled = ((rawY - 16) * 255) / 219
          return min(255, max(0, scaled))
        }

      case kCVPixelFormatType_420YpCbCr8BiPlanarFullRange,
           kCVPixelFormatType_420YpCbCr8PlanarFullRange:
        let ptr = rawBase.assumingMemoryBound(to: UInt8.self)
        return sampleGrid(width: width, height: height, nx: nx, ny: ny) { x, y in
          Int(ptr[y * bpr + x])
        }

      case kCVPixelFormatType_420YpCbCr10BiPlanarVideoRange,
           kCVPixelFormatType_420YpCbCr10BiPlanarFullRange:
        let ptr = rawBase.assumingMemoryBound(to: UInt8.self)
        let isVideoRange = (fmt == kCVPixelFormatType_420YpCbCr10BiPlanarVideoRange)
        return sampleGrid(width: width, height: height, nx: nx, ny: ny) { x, y in
          let offset = y * bpr + x * 2
          let lo = UInt16(ptr[offset])
          let hi = UInt16(ptr[offset + 1])
          let y8 = Int(((hi << 8) | lo) >> 8)
          if isVideoRange {
            return min(255, max(0, ((y8 - 16) * 255) / 219))
          }
          return y8
        }

      default:
        return nil
      }
    }

    guard let rawBase = CVPixelBufferGetBaseAddress(buffer) else { return nil }
    let width = CVPixelBufferGetWidth(buffer)
    let height = CVPixelBufferGetHeight(buffer)
    let bpr = CVPixelBufferGetBytesPerRow(buffer)
    guard width >= 2, height >= 2, bpr >= width * 4 else { return nil }
    let ptr = rawBase.assumingMemoryBound(to: UInt8.self)

    switch fmt {
    case kCVPixelFormatType_32BGRA:
      return sampleGrid(width: width, height: height, nx: nx, ny: ny) { x, y in
        let o = y * bpr + x * 4
        let b = Int(ptr[o])
        let g = Int(ptr[o + 1])
        let r = Int(ptr[o + 2])
        return (54 * r + 183 * g + 19 * b) >> 8
      }

    case kCVPixelFormatType_32ARGB:
      return sampleGrid(width: width, height: height, nx: nx, ny: ny) { x, y in
        let o = y * bpr + x * 4
        let r = Int(ptr[o + 1])
        let g = Int(ptr[o + 2])
        let b = Int(ptr[o + 3])
        return (54 * r + 183 * g + 19 * b) >> 8
      }

    case kCVPixelFormatType_32RGBA:
      return sampleGrid(width: width, height: height, nx: nx, ny: ny) { x, y in
        let o = y * bpr + x * 4
        let r = Int(ptr[o])
        let g = Int(ptr[o + 1])
        let b = Int(ptr[o + 2])
        return (54 * r + 183 * g + 19 * b) >> 8
      }

    default:
      return nil
    }
  }

  /// Extracts a `24×14` (336-byte) whole-screen luma digest in `<0.15ms` to detect objective
  /// screen-wide visual changes after shortcuts, menu actions, window moves, or typing.
  static func sampleFullFrameDigest(from buffer: CVPixelBuffer) -> [UInt8]? {
    let lockResult = CVPixelBufferLockBaseAddress(buffer, .readOnly)
    guard lockResult == kCVReturnSuccess else { return nil }
    defer { CVPixelBufferUnlockBaseAddress(buffer, .readOnly) }

    let fmt = CVPixelBufferGetPixelFormatType(buffer)
    if CVPixelBufferIsPlanar(buffer) {
      guard CVPixelBufferGetPlaneCount(buffer) >= 1,
            let rawBase = CVPixelBufferGetBaseAddressOfPlane(buffer, 0) else { return nil }
      let width = CVPixelBufferGetWidthOfPlane(buffer, 0)
      let height = CVPixelBufferGetHeightOfPlane(buffer, 0)
      let bpr = CVPixelBufferGetBytesPerRowOfPlane(buffer, 0)
      guard width >= fullGridW, height >= fullGridH, bpr > 0 else { return nil }
      let ptr = rawBase.assumingMemoryBound(to: UInt8.self)
      let is10Bit = (fmt == kCVPixelFormatType_420YpCbCr10BiPlanarVideoRange || fmt == kCVPixelFormatType_420YpCbCr10BiPlanarFullRange)
      if is10Bit {
        let u16 = rawBase.assumingMemoryBound(to: UInt16.self)
        let stride16 = bpr / 2
        return sampleFullGrid(width: width, height: height) { x, y in
          Int(u16[y * stride16 + x] >> 8)
        }
      }
      return sampleFullGrid(width: width, height: height) { x, y in
        Int(ptr[y * bpr + x])
      }
    }

    guard let rawBase = CVPixelBufferGetBaseAddress(buffer) else { return nil }
    let width = CVPixelBufferGetWidth(buffer)
    let height = CVPixelBufferGetHeight(buffer)
    let bpr = CVPixelBufferGetBytesPerRow(buffer)
    guard width >= fullGridW, height >= fullGridH, bpr > 0 else { return nil }
    let ptr = rawBase.assumingMemoryBound(to: UInt8.self)
    switch fmt {
    case kCVPixelFormatType_32BGRA:
      return sampleFullGrid(width: width, height: height) { x, y in
        let o = y * bpr + x * 4
        return (54 * Int(ptr[o + 2]) + 183 * Int(ptr[o + 1]) + 19 * Int(ptr[o])) >> 8
      }
    case kCVPixelFormatType_32ARGB:
      return sampleFullGrid(width: width, height: height) { x, y in
        let o = y * bpr + x * 4
        return (54 * Int(ptr[o + 1]) + 183 * Int(ptr[o + 2]) + 19 * Int(ptr[o + 3])) >> 8
      }
    case kCVPixelFormatType_32RGBA:
      return sampleFullGrid(width: width, height: height) { x, y in
        let o = y * bpr + x * 4
        return (54 * Int(ptr[o]) + 183 * Int(ptr[o + 1]) + 19 * Int(ptr[o + 2])) >> 8
      }
    default:
      return nil
    }
  }

  @inline(__always)
  private static func sampleFullGrid(width: Int, height: Int, lumaAt: (Int, Int) -> Int) -> [UInt8] {
    var out = [UInt8](repeating: 0, count: fullGridW * fullGridH)
    for gy in 0..<fullGridH {
      let y = min(height - 1, ((gy * 2 + 1) * height) / (fullGridH * 2))
      for gx in 0..<fullGridW {
        let x = min(width - 1, ((gx * 2 + 1) * width) / (fullGridW * 2))
        out[gy * fullGridW + gx] = UInt8(min(255, max(0, lumaAt(x, y))))
      }
    }
    return out
  }

  @inline(__always)
  private static func sampleGrid(
    width: Int,
    height: Int,
    nx: Double,
    ny: Double,
    lumaAt: (Int, Int) -> Int
  ) -> [UInt8] {
    let cx = Int((nx * Double(width - 1)).rounded())
    let cy = Int((ny * Double(height - 1)).rounded())
    let patchW = min(patchSizePx, width)
    let patchH = min(patchSizePx, height)
    let startX = min(max(0, cx - patchW / 2), width - patchW)
    let startY = min(max(0, cy - patchH / 2), height - patchH)

    var out = [UInt8](repeating: 0, count: gridSize * gridSize)
    for gy in 0..<gridSize {
      let y0 = startY + (gy * patchH) / gridSize
      let y1 = min(height, max(y0 + 1, startY + ((gy + 1) * patchH) / gridSize))
      for gx in 0..<gridSize {
        let x0 = startX + (gx * patchW) / gridSize
        let x1 = min(width, max(x0 + 1, startX + ((gx + 1) * patchW) / gridSize))
        var acc = 0
        var count = 0
        for y in y0..<y1 {
          for x in x0..<x1 {
            acc += lumaAt(x, y)
            count += 1
          }
        }
        out[gy * gridSize + gx] = UInt8(min(255, max(0, count > 0 ? acc / count : 0)))
      }
    }
    return out
  }
}

/// Model-only Set-of-Mark (SoM) visual coordinate ruler + compact `[eN]` AX badge renderer.
/// Drawn strictly onto the downscaled AI JPEG copy on `tapQueue` (human desktop & remote video stay 100% clean).
enum LiveSomAnnotator {
  private static let srgb = CGColorSpace(name: CGColorSpace.sRGB)!
  private static let rulerFont: CTFont = CTFontCreateWithName("Menlo-Bold" as CFString, 9.0, nil)
  private static let tagFont: CTFont = CTFontCreateWithName("Menlo-Bold" as CFString, 10.0, nil)

  static func annotate(
    cgImage: CGImage,
    crop: CGRect = CGRect(x: 0, y: 0, width: 1, height: 1),
    axElements: [LiveAxElement] = [],
    lastClickPoint: CGPoint? = nil,
    drawElementBadges: Bool = true
  ) -> CGImage {
    let w = cgImage.width
    let h = cgImage.height
    guard w >= 64, h >= 64, crop.width > 0.001, crop.height > 0.001 else { return cgImage }

    guard let ctx = CGContext(
      data: nil,
      width: w,
      height: h,
      bitsPerComponent: 8,
      bytesPerRow: 0,
      space: srgb,
      bitmapInfo: CGImageAlphaInfo.premultipliedFirst.rawValue | CGBitmapInfo.byteOrder32Little.rawValue
    ) else { return cgImage }

    let fullRect = CGRect(x: 0, y: 0, width: w, height: h)
    ctx.draw(cgImage, in: fullRect)
    ctx.setAllowsAntialiasing(true)
    ctx.setShouldAntialias(true)

    let fw = CGFloat(w)
    let fh = CGFloat(h)
    let isFullFrame = crop.minX <= 0.001 && crop.minY <= 0.001 && crop.width >= 0.999 && crop.height >= 0.999

    // 1. Subtle coordinate grid hairlines + crisp 4-edge coordinate pills (0.1..0.9 + 0.05 edge
    //    half-ticks for full screen; 5 global-coordinate subdivisions for ROI zoom crops).
    let fractions: [CGFloat] = isFullFrame
      ? [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9]
      : [0.16, 0.33, 0.50, 0.67, 0.83]

    ctx.saveGState()
    ctx.setLineWidth(1.0)
    for f in fractions {
      let xPx = (f * fw).rounded() + 0.5
      let yTopDown = (f * fh).rounded() + 0.5
      let yCG = fh - yTopDown

      // Faint dual-contrast hairline so ticks stay readable on both dark and white windows
      // without ever obscuring small UI icons or text (Skydive-clean vision mode uses 0.08 alpha).
      let gridAlpha: CGFloat = drawElementBadges ? 0.14 : 0.08
      ctx.setStrokeColor(CGColor(colorSpace: srgb, components: [0.0, 0.0, 0.0, gridAlpha])!)
      ctx.move(to: CGPoint(x: xPx + 1, y: 0))
      ctx.addLine(to: CGPoint(x: xPx + 1, y: fh))
      ctx.move(to: CGPoint(x: 0, y: yCG - 1))
      ctx.addLine(to: CGPoint(x: fw, y: yCG - 1))
      ctx.strokePath()

      ctx.setStrokeColor(CGColor(colorSpace: srgb, components: [1.0, 1.0, 1.0, gridAlpha])!)
      ctx.move(to: CGPoint(x: xPx, y: 0))
      ctx.addLine(to: CGPoint(x: xPx, y: fh))
      ctx.move(to: CGPoint(x: 0, y: yCG))
      ctx.addLine(to: CGPoint(x: fw, y: yCG))
      ctx.strokePath()
    }

    // 0.05 half-grid edge tick marks along all 4 borders for accurate corner/toolbar estimation.
    if isFullFrame {
      let halfFractions: [CGFloat] = [0.05, 0.15, 0.25, 0.35, 0.45, 0.55, 0.65, 0.75, 0.85, 0.95]
      ctx.setStrokeColor(CGColor(colorSpace: srgb, components: [0.553, 0.608, 1.0, 0.75])!)
      for f in halfFractions {
        let xPx = (f * fw).rounded() + 0.5
        let yCG = fh - ((f * fh).rounded() + 0.5)
        ctx.move(to: CGPoint(x: xPx, y: fh - 5))
        ctx.addLine(to: CGPoint(x: xPx, y: fh))
        ctx.move(to: CGPoint(x: xPx, y: 0))
        ctx.addLine(to: CGPoint(x: xPx, y: 5))
        ctx.move(to: CGPoint(x: 0, y: yCG))
        ctx.addLine(to: CGPoint(x: 5, y: yCG))
        ctx.move(to: CGPoint(x: fw - 5, y: yCG))
        ctx.addLine(to: CGPoint(x: fw, y: yCG))
      }
      ctx.strokePath()
    }
    ctx.restoreGState()

    let tightROI = !isFullFrame && (crop.width < 0.25 || crop.height < 0.25)
    for f in fractions {
      let gx = crop.minX + f * crop.width
      let gy = crop.minY + f * crop.height
      let xLabel = isFullFrame
        ? String(format: ".%d", Int((gx * 10).rounded()))
        : (tightROI ? String(format: "%.3f", gx) : String(format: "%.2f", gx))
      let yLabel = isFullFrame
        ? String(format: ".%d", Int((gy * 10).rounded()))
        : (tightROI ? String(format: "%.3f", gy) : String(format: "%.2f", gy))
      let pillW: CGFloat = isFullFrame ? 17 : (tightROI ? 34 : 28)
      let pillH: CGFloat = 12

      let xPx = min(fw - pillW - 2, max(2, (f * fw - pillW * 0.5).rounded()))
      // Top & bottom X pills so right/bottom targets don't require sighting 1000px away.
      drawPill(
        ctx: ctx,
        text: xLabel,
        rect: CGRect(x: xPx, y: fh - pillH - 2, width: pillW, height: pillH),
        font: rulerFont,
        bg: [0.06, 0.07, 0.11, 0.76],
        fg: [0.95, 0.97, 1.0, 0.95]
      )
      drawPill(
        ctx: ctx,
        text: xLabel,
        rect: CGRect(x: xPx, y: 2, width: pillW, height: pillH),
        font: rulerFont,
        bg: [0.06, 0.07, 0.11, 0.70],
        fg: [0.95, 0.97, 1.0, 0.90]
      )

      let yTopDown = f * fh
      let yCG = min(fh - pillH - 16, max(16, (fh - yTopDown - pillH * 0.5).rounded()))
      // Left & right Y pills.
      drawPill(
        ctx: ctx,
        text: yLabel,
        rect: CGRect(x: 2, y: yCG, width: pillW, height: pillH),
        font: rulerFont,
        bg: [0.06, 0.07, 0.11, 0.76],
        fg: [0.95, 0.97, 1.0, 0.95]
      )
      drawPill(
        ctx: ctx,
        text: yLabel,
        rect: CGRect(x: fw - pillW - 2, y: yCG, width: pillW, height: pillH),
        font: rulerFont,
        bg: [0.06, 0.07, 0.11, 0.70],
        fg: [0.95, 0.97, 1.0, 0.90]
      )
    }

    // 2. Crisp `[eN]` AX & `[oN]` OCR-fallback anchor tags inside the visible crop.
    // Enabled ONLY for text-AX engines (`gemini-action`) that receive the `[eN]` title table;
    // disabled on `gemini-bidi` so 42 colored stickers NEVER occlude tiny icons (Skydive rule).
    if drawElementBadges, !axElements.isEmpty {
      var occupiedTags: [CGRect] = []
      occupiedTags.reserveCapacity(42)
      var drawn = 0
      let inputRoles: Set<String> = ["input", "textarea", "search", "combo"]
      let prioritized = axElements.filter { inputRoles.contains($0.r) }
        + axElements.filter { !inputRoles.contains($0.r) }
      for el in prioritized {
        guard drawn < 42, el.b.count == 4, (AXCore.interactiveShortRoles.contains(el.r) || el.r == "ocr") else { continue }
        let elRect = CGRect(x: el.b[0], y: el.b[1], width: el.b[2], height: el.b[3])
        let inter = elRect.intersection(crop)
        guard !inter.isNull, !inter.isEmpty else { continue }

        let lx = ((inter.minX - crop.minX) / crop.width) * fw
        let lyTop = ((inter.minY - crop.minY) / crop.height) * fh
        let lw = (inter.width / crop.width) * fw
        let lh = (inter.height / crop.height) * fh
        guard lw >= 8, lh >= 8 else { continue }

        let cgBox = CGRect(x: lx, y: fh - (lyTop + lh), width: lw, height: lh)
        let tagW = min(40, max(22, CGFloat(el.id.count) * 6.5 + 8))
        let tagH: CGFloat = 13
        let tagRect = CGRect(
          x: min(fw - tagW - 22, max(22, cgBox.minX)),
          y: min(fh - tagH - 16, max(16, cgBox.maxY - tagH)),
          width: tagW,
          height: tagH
        )
        if occupiedTags.contains(where: { $0.intersects(tagRect.insetBy(dx: -1.5, dy: -1.5)) }) {
          continue
        }
        occupiedTags.append(tagRect)
        drawn += 1

        let isOcr = (el.r == "ocr")
        let isInput = inputRoles.contains(el.r)
        ctx.saveGState()
        ctx.setStrokeColor(CGColor(
          colorSpace: srgb,
          components: isInput
            ? [1.0, 0.74, 0.24, 0.85]
            : (isOcr ? [0.30, 0.86, 0.78, 0.72] : [0.553, 0.608, 1.0, 0.64])
        )!)
        ctx.setLineWidth(isInput ? 1.5 : 1.0)
        ctx.stroke(cgBox.insetBy(dx: 0.5, dy: 0.5))
        ctx.restoreGState()

        drawPill(
          ctx: ctx,
          text: el.id,
          rect: tagRect,
          font: tagFont,
          bg: isInput
            ? [0.62, 0.34, 0.04, 0.94]
            : (isOcr ? [0.08, 0.44, 0.40, 0.92] : [0.16, 0.21, 0.52, 0.92]),
          fg: [1.0, 1.0, 1.0, 0.99]
        )
      }
    }

    // 3. Model-only closed-loop last-click crosshair (`+`) so if a click slightly missed,
    //    the model immediately sees on the next frame exactly where its previous click landed.
    if let pt = lastClickPoint, crop.contains(pt) {
      let cx = ((pt.x - crop.minX) / crop.width) * fw
      let cy = fh - ((pt.y - crop.minY) / crop.height) * fh
      ctx.saveGState()
      ctx.setStrokeColor(CGColor(colorSpace: srgb, components: [1.0, 0.30, 0.26, 0.96])!)
      ctx.setLineWidth(2.0)
      ctx.strokeEllipse(in: CGRect(x: cx - 8, y: cy - 8, width: 16, height: 16))
      ctx.move(to: CGPoint(x: cx - 12, y: cy))
      ctx.addLine(to: CGPoint(x: cx + 12, y: cy))
      ctx.move(to: CGPoint(x: cx, y: cy - 12))
      ctx.addLine(to: CGPoint(x: cx, y: cy + 12))
      ctx.strokePath()
      ctx.restoreGState()
    }

    return ctx.makeImage() ?? cgImage
  }

  /// Draws a crisp model-only top banner onto a peeked secondary display screenshot so the model
  /// never confuses a peeked monitor's pixels with the active click-coordinate display.
  static func annotatePeekBanner(cgImage: CGImage, label: String) -> CGImage {
    let w = cgImage.width
    let h = cgImage.height
    guard w >= 120, h >= 80 else { return cgImage }
    guard let ctx = CGContext(
      data: nil,
      width: w,
      height: h,
      bitsPerComponent: 8,
      bytesPerRow: 0,
      space: srgb,
      bitmapInfo: CGImageAlphaInfo.premultipliedFirst.rawValue | CGBitmapInfo.byteOrder32Little.rawValue
    ) else { return cgImage }
    ctx.draw(cgImage, in: CGRect(x: 0, y: 0, width: w, height: h))
    ctx.setAllowsAntialiasing(true)
    ctx.setShouldAntialias(true)
    let text = String(label.prefix(72))
    let pillW = min(CGFloat(w) - 16, max(180, CGFloat(text.count) * 6.4 + 24))
    let pillH: CGFloat = 18
    let rect = CGRect(x: ((CGFloat(w) - pillW) * 0.5).rounded(), y: CGFloat(h) - pillH - 6, width: pillW, height: pillH)
    drawPill(
      ctx: ctx,
      text: text,
      rect: rect,
      font: rulerFont,
      bg: [0.08, 0.11, 0.22, 0.88],
      fg: [1.0, 0.88, 0.45, 0.98]
    )
    return ctx.makeImage() ?? cgImage
  }

  private static func drawPill(
    ctx: CGContext,
    text: String,
    rect: CGRect,
    font: CTFont,
    bg: [CGFloat],
    fg: [CGFloat]
  ) {
    ctx.saveGState()
    let bgPath = CGPath(roundedRect: rect, cornerWidth: 2.5, cornerHeight: 2.5, transform: nil)
    ctx.addPath(bgPath)
    ctx.setFillColor(CGColor(colorSpace: srgb, components: bg)!)
    ctx.fillPath()

    let fgColor = CGColor(colorSpace: srgb, components: fg)!
    let attrs: [CFString: Any] = [
      kCTFontAttributeName: font,
      kCTForegroundColorAttributeName: fgColor,
    ]
    if let attrStr = CFAttributedStringCreate(kCFAllocatorDefault, text as CFString, attrs as CFDictionary) {
      let line = CTLineCreateWithAttributedString(attrStr)
      let bounds = CTLineGetBoundsWithOptions(line, .useOpticalBounds)
      let tx = rect.minX + max(1.5, (rect.width - bounds.width) * 0.5)
      let ty = rect.minY + max(1.5, (rect.height - bounds.height) * 0.5) - bounds.origin.y
      ctx.textMatrix = .identity
      ctx.textPosition = CGPoint(x: tx, y: ty)
      CTLineDraw(line, ctx)
    }
    ctx.restoreGState()
  }
}

/// Zero-stall multimodal perception tap for LinkShell Live.
///
/// - When a remote screen viewer is active, taps frames via `ScreenCapturer`'s lightweight multicast
///   observer (`<5µs` cadence gate on the 120 Hz capture queue, low-priority Metal `CIContext` blit
///   into a private 2-buffer `CVPixelBufferPool` releasing the SCK surface immediately, hardware
///   AppleJPEG adaptive encoding `<= 110 KiB` at `<= 1024px` width, 0 fps when screen is still).
/// - When no remote viewer is active, runs an isolated 2 fps `1024px` standalone `SCStream` obeying
///   `CaptureExclusionRegistry` and hands off seamlessly when a viewer connects or disconnects.
final class LivePerceptionTap: NSObject, SCStreamOutput, SCStreamDelegate {
  static let maxRegularWidth = 1600
  static let maxROIWidth = 896
  static let maxJPEGBytes = 450 * 1024
  static let maxROIJPEGBytes = 180 * 1024
  static let regularMinInterval: Double = 0.45
  static let settleDelaySeconds: Double = 0.22
  private static let axOverlayMaxAgeSeconds: Double = 45.0
  private static let lastClickMarkerTTLSeconds: Double = 6.0

  struct OCRTextHit {
    let text: String
    let center: CGPoint
    let bounds: CGRect
    let score: Double
  }

  struct OCRSearchResult {
    let best: OCRTextHit?
    let nearby: [OCRTextHit]
  }

  private final class SnapshotBox {
    private let lock = NSLock()
    private var buffer: CVPixelBuffer?

    func store(_ buf: CVPixelBuffer?) {
      lock.lock()
      buffer = buf
      lock.unlock()
    }

    func load() -> CVPixelBuffer? {
      lock.lock()
      defer { lock.unlock() }
      return buffer
    }
  }

  private let pipe: LiveBinaryPipe
  private let privacyGuard: LivePrivacyGuard
  private var displayID: CGDirectDisplayID

  private let tapQueue = DispatchQueue(label: "com.bd.linkshell.live.perception", qos: .utility)
  private let gateLock = NSLock()
  private var active = false
  private var encodingInFlight = false
  private var pendingFreshFrame = false
  private var lastSentAt: Double = -.infinity
  private var lastMotionAt: Double = -.infinity
  private var needsSettleRefine = false
  private var frameSeq = 0
  private var settleTimer: DispatchSourceTimer?
  private var freshFrameWork: DispatchWorkItem?

  private weak var attachedCapturer: ScreenCapturer?
  private weak var lockedCapturer: ScreenCapturer?
  private var standaloneStream: SCStream?
  private var standaloneLastFrame: CVPixelBuffer?
  private var lockedStandaloneFrame: CVPixelBuffer?
  private var exclusionObserver: NSObjectProtocol?
  private var exclusionGen = 0

  private var cachedAxDisplayID: String = ""
  private var cachedAxCapturedAt: Double = -.infinity
  private var cachedAxElements: [LiveAxElement] = []
  private var lockedDisplayID: CGDirectDisplayID
  private var lockedDisplayGen: Int = 1
  private var lastClickDisplayID: String = ""
  private var lastClickAt: Double = -.infinity
  private var lastClickPoint: CGPoint?
  private var lastSecondaryOverviewAt: Double = -.infinity

  /// Optional provider returning local Dive orb window IDs to exclude from standalone AI capture
  /// (`includeDiveUI = false` for model perception) while leaving remote desktop streams untouched.
  var excludedAIWindowIDsProvider: (() -> Set<CGWindowID>)?

  /// Whether to paint `[eN]`/`[oN]` SoM badges onto AI frames. Default `false` (Skydive-clean
  /// vision without occluding small buttons); enabled only when the active model receives the
  /// matching AX text table (`gemini-action`).
  var drawSomElementBadges: Bool = false

  static let secondaryOverviewWidth = 720
  static let secondaryOverviewMaxBytes = 64 * 1024
  static let secondaryOverviewMinInterval: Double = 8.0

  private let srgb = CGColorSpace(name: CGColorSpace.sRGB)!
  private let ciContext: CIContext
  private var poolSize: (w: Int, h: Int) = (0, 0)
  private var pixelBufferPool: CVPixelBufferPool?

  init(displayID: CGDirectDisplayID, pipe: LiveBinaryPipe, privacyGuard: LivePrivacyGuard) {
    self.displayID = displayID
    self.lockedDisplayID = displayID
    self.pipe = pipe
    self.privacyGuard = privacyGuard
    if let device = MTLCreateSystemDefaultDevice() {
      self.ciContext = CIContext(mtlDevice: device, options: [
        .priorityRequestLow: true,
        .cacheIntermediates: false,
        .workingColorSpace: srgb,
      ])
    } else {
      self.ciContext = CIContext(options: [.cacheIntermediates: false, .workingColorSpace: srgb])
    }
    super.init()
  }

  deinit {
    // Never invoke `stop()` or form `[weak self]` inside `NSObject.deinit` (triggers `objc_initWeak` SIGABRT!).
    gateLock.lock()
    active = false
    pendingFreshFrame = false
    lockedCapturer = nil
    lockedStandaloneFrame = nil
    cachedAxElements.removeAll()
    lastClickPoint = nil
    lastClickDisplayID = ""
    lastClickAt = -.infinity
    gateLock.unlock()
    settleTimer?.cancel()
    settleTimer = nil
    freshFrameWork?.cancel()
    freshFrameWork = nil
    if let observer = exclusionObserver {
      NotificationCenter.default.removeObserver(observer)
      exclusionObserver = nil
    }
    attachedCapturer?.setLiveFrameObserver(nil)
    attachedCapturer = nil
    let stream = standaloneStream
    standaloneStream = nil
    stream?.stopCapture { _ in }
  }

  func start(capturer: ScreenCapturer?) {
    tapQueue.async { [weak self] in
      guard let self else { return }
      self.gateLock.lock()
      self.active = true
      self.pendingFreshFrame = false
      self.lastSentAt = -.infinity
      self.lastMotionAt = -.infinity
      self.needsSettleRefine = false
      self.gateLock.unlock()

      self.startSettleTimerLocked()
      if let capturer {
        self.attachLocked(capturer)
      } else {
        self.startStandaloneStreamLocked()
      }
    }
  }

  func setDisplay(_ nextDisplayID: CGDirectDisplayID, displayGen: Int? = nil, capturer: ScreenCapturer?) {
    gateLock.lock()
    lockedDisplayID = nextDisplayID
    if let displayGen { lockedDisplayGen = displayGen }
    gateLock.unlock()
    tapQueue.async { [weak self] in
      guard let self else { return }
      self.displayID = nextDisplayID
      self.gateLock.lock()
      let isActive = self.active
      self.lockedDisplayID = nextDisplayID
      if let displayGen { self.lockedDisplayGen = displayGen }
      self.lastSentAt = -.infinity
      self.needsSettleRefine = false
      self.cachedAxElements.removeAll()
      self.cachedAxDisplayID = ""
      self.lastClickPoint = nil
      self.lastClickDisplayID = ""
      self.lastClickAt = -.infinity
      self.gateLock.unlock()
      guard isActive else { return }
      if let capturer {
        self.attachLocked(capturer)
      } else {
        self.detachCapturerLocked()
        self.stopStandaloneStreamLocked()
        self.startStandaloneStreamLocked()
      }
      self.captureSecondaryOverviewIfNeeded(force: true)
    }
  }

  /// Sends a lightweight (`<= 42 KB`, 560 px) companion overview frame for each secondary monitor
  /// on session start and display switch (keeping the primary display `[0, 1]` geometry 100%
  /// undistorted while giving the model zero-round-trip awareness of windows on other screens).
  func captureSecondaryOverviewIfNeeded(force: Bool = false) {
    tapQueue.async { [weak self] in
      guard let self, !Launch.dryRun, Permissions.recording(), !self.privacyGuard.isBlocked else { return }
      let now = CACurrentMediaTime()
      self.gateLock.lock()
      let isActive = self.active
      let primaryID = self.lockedDisplayID
      let recentlySent = !force && (now - self.lastSecondaryOverviewAt < Self.secondaryOverviewMinInterval)
      if isActive && !recentlySent {
        self.lastSecondaryOverviewAt = now
      }
      self.gateLock.unlock()
      guard isActive, !recentlySent else { return }

      let others = Display.all.filter { $0.id != primaryID }
      guard !others.isEmpty else { return }
      let names = LiveWindowManager.snapshotDisplayNames()
      for secondary in others.prefix(2) {
        let label = LiveWindowManager.displayLabel(for: secondary, screenNames: names)
        let banner = "SECONDARY: \(label) (副屏概览，不可直接点击；操作请先 manage_window move_here)"
        self.captureDisplayPeek(
          reqId: "sec_\(secondary.id)",
          targetDisplayID: secondary.id,
          label: banner,
          maxWidthOverride: Self.secondaryOverviewWidth,
          maxBytesOverride: Self.secondaryOverviewMaxBytes
        ) { _ in }
      }
    }
  }

  func attach(capturer: ScreenCapturer) {
    tapQueue.async { [weak self] in
      guard let self else { return }
      self.gateLock.lock()
      let isActive = self.active
      self.gateLock.unlock()
      guard isActive else { return }
      self.attachLocked(capturer)
    }
  }

  func detachCapturer() {
    tapQueue.async { [weak self] in
      guard let self else { return }
      self.detachCapturerLocked()
      self.gateLock.lock()
      let isActive = self.active
      self.gateLock.unlock()
      if isActive {
        self.startStandaloneStreamLocked()
      }
    }
  }

  func stop() {
    gateLock.lock()
    active = false
    pendingFreshFrame = false
    lockedCapturer = nil
    lockedStandaloneFrame = nil
    cachedAxElements.removeAll()
    lastClickPoint = nil
    lastClickDisplayID = ""
    lastClickAt = -.infinity
    gateLock.unlock()
    tapQueue.async { [weak self] in
      guard let self else { return }
      self.settleTimer?.cancel()
      self.settleTimer = nil
      self.freshFrameWork?.cancel()
      self.freshFrameWork = nil
      self.detachCapturerLocked()
      self.stopStandaloneStreamLocked()
      self.standaloneLastFrame = nil
      self.pixelBufferPool = nil
      self.poolSize = (0, 0)
    }
  }

  /// Stores lightweight AX element bounds for Model-Only Set-of-Mark (`[eN]`) JPEG annotation.
  /// Retains zero `AXUIElement` references.
  func updateAxOverlay(snapshot: LiveAxSnapshot?) {
    gateLock.lock()
    if let snapshot {
      cachedAxDisplayID = snapshot.display.id
      cachedAxCapturedAt = CACurrentMediaTime()
      cachedAxElements = Array(snapshot.elements.prefix(72))
    } else {
      cachedAxDisplayID = ""
      cachedAxCapturedAt = -.infinity
      cachedAxElements.removeAll()
    }
    gateLock.unlock()
  }

  /// Records the most recent AI click coordinate so the next model-only video frame shows a subtle
  /// coral `+` crosshair at where the click actually landed (closed-loop visual servoing).
  func recordLastClick(point: CGPoint, displayID targetDisplayID: CGDirectDisplayID) {
    guard point.x.isFinite, point.y.isFinite else { return }
    gateLock.lock()
    lastClickDisplayID = String(targetDisplayID)
    lastClickAt = CACurrentMediaTime()
    lastClickPoint = CGPoint(x: min(max(point.x, 0), 1), y: min(max(point.y, 0), 1))
    gateLock.unlock()
  }

  /// Thread-safe on-demand Apple Vision `.accurate` OCR search over the latest high-res display frame
  /// (falling back to a live crisp `SCScreenshotManager`/`CGDisplayCreateImage` capture when the
  /// cached buffer is nil or downscaled below native resolution). Supports Simplified/Traditional
  /// Chinese + English (`zh-Hans`, `zh-Hant`, `en-US`) and tiled ROI detection so small 12-14pt
  /// dark-mode UI labels on 2K/Retina displays hit sub-pixel accuracy.
  /// Converts a top-left normalized display window rect `[x, y, w, h]` into a Vision bottom-left ROI
  /// (`[0, 1]` clamped, padded slightly so window-edge labels never clip).
  static func visionROI(fromWindowRect rawRect: [Double]?) -> CGRect? {
    guard let rawRect, rawRect.count == 4,
          rawRect.allSatisfy(\.isFinite),
          rawRect[2] >= 0.08, rawRect[3] >= 0.08 else { return nil }
    let pad = 0.008
    let x = min(0.95, max(0.0, rawRect[0] - pad))
    let yTop = min(0.95, max(0.0, rawRect[1] - pad))
    let w = min(1.0 - x, max(0.05, rawRect[2] + pad * 2))
    let h = min(1.0 - yTop, max(0.05, rawRect[3] + pad * 2))
    let yVision = min(1.0 - h, max(0.0, 1.0 - (yTop + h)))
    return CGRect(x: x, y: yVision, width: w, height: h)
  }

  func recognizeTextInCurrentFrame(query: String, near: CGPoint?, windowRect: [Double]? = nil) -> OCRSearchResult {
    let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty, !privacyGuard.isBlocked else {
      return OCRSearchResult(best: nil, nearby: [])
    }
    gateLock.lock()
    let targetDisplayID = lockedDisplayID
    gateLock.unlock()

    let displayLogicalWidth = Int(CGDisplayBounds(targetDisplayID).width.rounded())
    let minCrispWidth = min(1920, max(1280, displayLogicalWidth))

    let buffer = snapshotCurrentBuffer()
    if let buffer, CVPixelBufferGetWidth(buffer) >= minCrispWidth {
      return Self.recognizeText(in: buffer, query: trimmed, near: near, windowRect: windowRect)
    }

    if let crispCG = Self.captureCrispDisplayImageForOCR(displayID: targetDisplayID) {
      return Self.recognizeText(in: crispCG, query: trimmed, near: near, windowRect: windowRect)
    }

    if let buffer {
      return Self.recognizeText(in: buffer, query: trimmed, near: near, windowRect: windowRect)
    }
    return OCRSearchResult(best: nil, nearby: [])
  }

  private func snapshotCurrentBuffer() -> CVPixelBuffer? {
    gateLock.lock()
    let isActive = active
    let capturer = lockedCapturer
    let standalone = lockedStandaloneFrame
    gateLock.unlock()
    guard isActive else { return nil }
    if let capturer {
      let sem = DispatchSemaphore(value: 0)
      let box = SnapshotBox()
      capturer.snapshotLastFrame { buf in
        box.store(buf)
        sem.signal()
      }
      _ = sem.wait(timeout: .now() + .milliseconds(80))
      return box.load()
    }
    return standalone
  }

  private final class CGImageBox {
    private let lock = NSLock()
    private var image: CGImage?
    func store(_ img: CGImage?) { lock.lock(); image = img; lock.unlock() }
    func load() -> CGImage? { lock.lock(); defer { lock.unlock() }; return image }
  }

  /// Captures a crisp on-demand `CGImage` (up to 2560px wide) for OCR when the live stream buffer
  /// is nil or downscaled (e.g. standalone 1280px capture on a 2560px/3600px display).
  private static func captureCrispDisplayImageForOCR(displayID: CGDirectDisplayID) -> CGImage? {
    guard !Launch.dryRun, Permissions.recording() else { return nil }
    if #available(macOS 14.0, *) {
      let sem = DispatchSemaphore(value: 0)
      let box = CGImageBox()
      ScreenCapturer.fetchShareableContent(maxAge: 3.0) { content, _ in
        guard let scDisplay = content?.displays.first(where: { $0.displayID == displayID }) else {
          sem.signal()
          return
        }
        let filter = SCContentFilter(display: scDisplay, excludingWindows: [])
        let cfg = SCStreamConfiguration()
        let display = Display(id: displayID)
        let targetW = min(2560, max(display.pixelWidth, Int(display.bounds.width.rounded())))
        let size = display.pictureSize(maxWidth: max(1280, targetW))
        cfg.width = size.width
        cfg.height = size.height
        cfg.showsCursor = false
        cfg.scalesToFit = true
        SCScreenshotManager.captureImage(contentFilter: filter, configuration: cfg) { image, _ in
          box.store(image)
          sem.signal()
        }
      }
      if sem.wait(timeout: .now() + .milliseconds(280)) == .success, let img = box.load() {
        return img
      }
    }
    return CGDisplayCreateImage(displayID)
  }

  /// Maps a Vision ROI-relative bottom-left normalized bounding box into full-display top-left `[0, 1]`.
  static func mapVisionRect(_ box: CGRect, inVisionROI roi: CGRect) -> CGRect {
    let fullX = roi.minX + box.minX * roi.width
    let fullY = roi.minY + box.minY * roi.height
    let fullW = box.width * roi.width
    let fullH = box.height * roi.height
    let x = min(1.0, max(0.0, fullX))
    let y = min(1.0, max(0.0, 1.0 - (fullY + fullH)))
    let w = min(1.0 - x, max(0.004, fullW))
    let h = min(1.0 - y, max(0.004, fullH))
    return CGRect(x: x, y: y, width: w, height: h)
  }

  /// Computes Vision bottom-left ROI tiles for accurate detection of small 12-14pt CJK/English UI
  /// text on 2K/Retina displays (Apple Vision's internal detector downscales full 2560px frames,
  /// causing missed small dark-mode labels unless tiled or cropped around `near`).
  static func ocrTiles(for near: CGPoint?, width: Int, height: Int) -> (focused: CGRect?, grid: [CGRect]) {
    let full = CGRect(x: 0.0, y: 0.0, width: 1.0, height: 1.0)
    guard max(width, height) > 1024 else {
      return (nil, [full])
    }
    let focused: CGRect? = near.map { pt in
      let nx = min(1.0, max(0.0, Double(pt.x)))
      let nyVision = min(1.0, max(0.0, 1.0 - Double(pt.y)))
      let span = 0.48
      let rx = min(1.0 - span, max(0.0, nx - span * 0.5))
      let ry = min(1.0 - span, max(0.0, nyVision - span * 0.5))
      return CGRect(x: rx, y: ry, width: span, height: span)
    }
    // 2x2 overlapping tiles (12% center overlap so text straddling the midline is never split).
    let grid: [CGRect] = [
      CGRect(x: 0.0, y: 0.44, width: 0.56, height: 0.56),
      CGRect(x: 0.44, y: 0.44, width: 0.56, height: 0.56),
      CGRect(x: 0.0, y: 0.0, width: 0.56, height: 0.56),
      CGRect(x: 0.44, y: 0.0, width: 0.56, height: 0.56),
    ]
    return (focused, grid)
  }

  /// Finds the exact substring range inside an OCR line matching `query` (or its bilingual synonyms,
  /// ignoring spaces inserted between CJK characters by OCR) so `top.boundingBox(for:)` targets the
  /// exact button label inside a wider line.
  static func matchedRange(in text: String, query: String) -> Range<String.Index>? {
    let variants = LiveAXInspector.queryVariants(for: query)
    for variant in variants {
      if let direct = text.range(of: variant, options: [.caseInsensitive, .diacriticInsensitive]) {
        return direct
      }
      let compactQ = variant.replacingOccurrences(of: " ", with: "")
      guard !compactQ.isEmpty else { continue }
      var compactChars: [Character] = []
      var indexMap: [String.Index] = []
      compactChars.reserveCapacity(text.count)
      indexMap.reserveCapacity(text.count)
      var idx = text.startIndex
      while idx < text.endIndex {
        let ch = text[idx]
        if !ch.isWhitespace {
          compactChars.append(ch)
          indexMap.append(idx)
        }
        idx = text.index(after: idx)
      }
      let compactText = String(compactChars)
      if let compactRange = compactText.range(of: compactQ, options: [.caseInsensitive, .diacriticInsensitive]) {
        let startOffset = compactText.distance(from: compactText.startIndex, to: compactRange.lowerBound)
        let endOffset = compactText.distance(from: compactText.startIndex, to: compactRange.upperBound)
        if startOffset >= 0, endOffset > startOffset, endOffset <= indexMap.count {
          let origStart = indexMap[startOffset]
          let lastCharIdx = indexMap[endOffset - 1]
          let origEnd = text.index(after: lastCharIdx)
          return origStart..<origEnd
        }
      }
    }
    return nil
  }

  private static func makeAccurateOCRRequest(roi: CGRect) -> VNRecognizeTextRequest {
    let request = VNRecognizeTextRequest()
    // `.fast` ONLY supports Latin scripts on macOS (zero CJK support!); `.accurate` supports
    // `zh-Hans`, `zh-Hant`, and `en-US` on Apple Silicon Neural Engine.
    request.recognitionLevel = .accurate
    request.usesLanguageCorrection = true
    request.recognitionLanguages = ["zh-Hans", "zh-Hant", "en-US"]
    // Disabling language-model spell correction cuts Apple Silicon Vision latency 2-3x while
    // keeping exact Chinese + English UI labels intact.
    request.usesLanguageCorrection = false
    request.minimumTextHeight = 0.0
    request.regionOfInterest = roi
    return request
  }

  private static func extractHits(
    from observations: [VNRecognizedTextObservation],
    roi: CGRect,
    query: String,
    near: CGPoint?
  ) -> [OCRTextHit] {
    var hits: [OCRTextHit] = []
    hits.reserveCapacity(observations.count)
    for obs in observations {
      let candidates = obs.topCandidates(3)
      guard let firstCandidate = candidates.first else { continue }
      var chosenCandidate = firstCandidate
      var chosenText = firstCandidate.string.trimmingCharacters(in: .whitespacesAndNewlines)
      var chosenBox = obs.boundingBox
      var chosenScore = -1.0

      for cand in candidates {
        let txt = cand.string.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !txt.isEmpty else { continue }
        var box = obs.boundingBox
        if let range = matchedRange(in: txt, query: query),
           let subRect = try? cand.boundingBox(for: range)?.boundingBox,
           subRect.width > 0.002, subRect.height > 0.002 {
          box = subRect
        }
        let rectTopDown = mapVisionRect(box, inVisionROI: roi)
        let center = CGPoint(x: rectTopDown.midX, y: rectTopDown.midY)
        let score = LiveAXInspector.scoreTextMatch(
          query: query,
          candidate: txt,
          interactive: false,
          center: center,
          near: near
        )
        if score > chosenScore {
          chosenScore = score
          chosenCandidate = cand
          chosenText = txt
          chosenBox = box
        }
      }
      guard !chosenText.isEmpty else { continue }
      _ = chosenCandidate
      let rectTopDown = mapVisionRect(chosenBox, inVisionROI: roi)
      let center = CGPoint(x: rectTopDown.midX, y: rectTopDown.midY)
      hits.append(OCRTextHit(text: chosenText, center: center, bounds: rectTopDown, score: max(0.0, chosenScore)))
    }
    return hits
  }

  private static func finalizeOCRResult(rawHits: [OCRTextHit], near: CGPoint?) -> OCRSearchResult {
    // Deduplicate identical observations produced by overlapping tile borders.
    var deduped: [OCRTextHit] = []
    deduped.reserveCapacity(rawHits.count)
    for hit in rawHits.sorted(by: { $0.score > $1.score }) {
      let key = hit.text.lowercased().replacingOccurrences(of: " ", with: "")
      let duplicate = deduped.contains { existing in
        let eKey = existing.text.lowercased().replacingOccurrences(of: " ", with: "")
        guard eKey == key else { return false }
        return hypot(Double(existing.center.x - hit.center.x), Double(existing.center.y - hit.center.y)) < 0.025
      }
      if !duplicate {
        deduped.append(hit)
      }
    }

    var best: OCRTextHit?
    for hit in deduped where hit.score >= 52.0 {
      if best == nil || hit.score > best!.score {
        best = hit
      }
    }

    let nearby: [OCRTextHit]
    if let near {
      nearby = deduped
        .sorted { a, b in
          hypot(Double(a.center.x - near.x), Double(a.center.y - near.y))
            < hypot(Double(b.center.x - near.x), Double(b.center.y - near.y))
        }
        .prefix(8)
        .map { $0 }
    } else {
      nearby = deduped
        .sorted { a, b in
          if abs(a.score - b.score) > 0.1 { return a.score > b.score }
          return a.center.y < b.center.y
        }
        .prefix(8)
        .map { $0 }
    }
    return OCRSearchResult(best: best, nearby: nearby)
  }

  private static func runTiledOCR(
    width: Int,
    height: Int,
    query: String,
    near: CGPoint?,
    windowRect: [Double]? = nil,
    makeHandler: @escaping () -> VNImageRequestHandler
  ) -> OCRSearchResult {
    let plan = ocrTiles(for: near, width: width, height: height)

    // Stage 1A: When caller provided `near`, probe a crisp focused ROI first (~70ms warm).
    if let focused = plan.focused {
      let req = makeAccurateOCRRequest(roi: focused)
      if (try? makeHandler().perform([req])) != nil, let obs = req.results, !obs.isEmpty {
        let focusedHits = extractHits(from: obs, roi: focused, query: query, near: near)
        let partial = finalizeOCRResult(rawHits: focusedHits, near: near)
        if let hit = partial.best, hit.score >= 62.0 {
          return partial
        }
      }
    }
    // Stage 1B: Fast single-pass probe inside the active window (e.g. WeChat on 40% of a 2K screen)
    // cuts OCR latency from ~2.5s (4 full tiles) down to ~180ms and avoids background-window false hits!
    if let winROI = visionROI(fromWindowRect: windowRect),
       (winROI.width < 0.88 || winROI.height < 0.88) {
      let req = makeAccurateOCRRequest(roi: winROI)
      if (try? makeHandler().perform([req])) != nil, let obs = req.results, !obs.isEmpty {
        let winHits = extractHits(from: obs, roi: winROI, query: query, near: near)
        let partial = finalizeOCRResult(rawHits: winHits, near: near)
        if let hit = partial.best, hit.score >= 62.0 {
          return partial
        }
      }
    }

    // Stage 2: Parallel overlapping tile grid covering 100% of the display (~120ms warm on Apple Silicon).
    let lock = NSLock()
    var collected: [OCRTextHit] = []
    if plan.grid.count == 1 {
      let roi = plan.grid[0]
      let req = makeAccurateOCRRequest(roi: roi)
      if (try? makeHandler().perform([req])) != nil, let obs = req.results {
        collected = extractHits(from: obs, roi: roi, query: query, near: near)
      }
    } else {
      DispatchQueue.concurrentPerform(iterations: plan.grid.count) { idx in
        let roi = plan.grid[idx]
        let req = makeAccurateOCRRequest(roi: roi)
        guard (try? makeHandler().perform([req])) != nil, let obs = req.results, !obs.isEmpty else { return }
        let local = extractHits(from: obs, roi: roi, query: query, near: near)
        lock.lock()
        collected.append(contentsOf: local)
        lock.unlock()
      }
    }
    return finalizeOCRResult(rawHits: collected, near: near)
  }

  static func recognizeText(in buffer: CVPixelBuffer, query: String, near: CGPoint?, windowRect: [Double]? = nil) -> OCRSearchResult {
    let width = CVPixelBufferGetWidth(buffer)
    let height = CVPixelBufferGetHeight(buffer)
    guard width >= 16, height >= 16 else { return OCRSearchResult(best: nil, nearby: []) }
    return runTiledOCR(width: width, height: height, query: query, near: near, windowRect: windowRect) {
      VNImageRequestHandler(cvPixelBuffer: buffer, orientation: .up, options: [:])
    }
  }

  static func recognizeText(in cgImage: CGImage, query: String, near: CGPoint?, windowRect: [Double]? = nil) -> OCRSearchResult {
    guard cgImage.width >= 16, cgImage.height >= 16 else { return OCRSearchResult(best: nil, nearby: []) }
    return runTiledOCR(width: cgImage.width, height: cgImage.height, query: query, near: near, windowRect: windowRect) {
      VNImageRequestHandler(cgImage: cgImage, orientation: .up, options: [:])
    }
  }

  /// Fast lock-only check indicating whether a live capturer or standalone frame buffer is available.
  var hasLiveFrameSource: Bool {
    gateLock.lock()
    defer { gateLock.unlock() }
    return active && (lockedCapturer != nil || lockedStandaloneFrame != nil)
  }

  /// Fast off-main Vision OCR extractor for sparse/zero-AX apps (e.g. WeChat, Ghostty, Blender, Figma).
  /// Clips strictly to `windowRect` when provided so 100% of `o1..o32` tags stay inside the active app
  /// at full native DPI rather than getting consumed by background windows behind it.
  func extractVisibleTextElements(maxItems: Int = 32, windowRect: [Double]? = nil) -> [LiveAxElement] {
    guard maxItems > 0, !privacyGuard.isBlocked else { return [] }
    guard let buffer = snapshotCurrentBuffer() else { return [] }
    return Self.extractVisibleTextElements(from: buffer, maxItems: maxItems, budgetSeconds: 0.150, windowRect: windowRect)
  }

  static func extractVisibleTextElements(
    from buffer: CVPixelBuffer,
    maxItems: Int = 32,
    budgetSeconds: Double = 0.150,
    windowRect: [Double]? = nil
  ) -> [LiveAxElement] {
    let width = CVPixelBufferGetWidth(buffer)
    let height = CVPixelBufferGetHeight(buffer)
    guard maxItems > 0, width >= 16, height >= 16 else { return [] }
    let roi = visionROI(fromWindowRect: windowRect) ?? CGRect(x: 0.0, y: 0.0, width: 1.0, height: 1.0)
    return runFastVisibleTextExtraction(maxItems: maxItems, budgetSeconds: budgetSeconds, roi: roi) {
      VNImageRequestHandler(cvPixelBuffer: buffer, orientation: .up, options: [:])
    }
  }

  static func extractVisibleTextElements(
    from cgImage: CGImage,
    maxItems: Int = 32,
    budgetSeconds: Double = 0.150,
    windowRect: [Double]? = nil
  ) -> [LiveAxElement] {
    guard maxItems > 0, cgImage.width >= 16, cgImage.height >= 16 else { return [] }
    let roi = visionROI(fromWindowRect: windowRect) ?? CGRect(x: 0.0, y: 0.0, width: 1.0, height: 1.0)
    return runFastVisibleTextExtraction(maxItems: maxItems, budgetSeconds: budgetSeconds, roi: roi) {
      VNImageRequestHandler(cgImage: cgImage, orientation: .up, options: [:])
    }
  }

  private static func runFastVisibleTextExtraction(
    maxItems: Int,
    budgetSeconds: Double,
    roi: CGRect,
    makeHandler: () -> VNImageRequestHandler
  ) -> [LiveAxElement] {
    guard maxItems > 0 else { return [] }
    let deadline = CACurrentMediaTime() + max(0.015, budgetSeconds)
    let request = VNRecognizeTextRequest()
    // `.accurate` is required for Chinese (`zh-Hans` / `zh-Hant`) + English on Apple Silicon;
    // disabling language correction keeps latency within budget while `minimumTextHeight = 0.0`
    // catches tiny 11-12pt sidebar labels and unread badges ("1", "2") inside the active window ROI.
    request.recognitionLevel = .accurate
    request.usesLanguageCorrection = false
    request.recognitionLanguages = ["zh-Hans", "zh-Hant", "en-US"]
    // Disabling language-model spell correction cuts Apple Silicon Vision latency 2-3x while
    // keeping exact Chinese + English UI labels intact.
    request.usesLanguageCorrection = false
    request.minimumTextHeight = 0.0
    request.regionOfInterest = roi

    guard (try? makeHandler().perform([request])) != nil,
          let observations = request.results, !observations.isEmpty else {
      return []
    }

    struct RawCandidate {
      let text: String
      let rect: CGRect
      let center: CGPoint
      let confidence: Float
      let priority: Int
    }

    var raw: [RawCandidate] = []
    raw.reserveCapacity(observations.count)
    for obs in observations {
      if CACurrentMediaTime() >= deadline && raw.count >= maxItems * 2 { break }
      guard let top = obs.topCandidates(1).first,
            let clean = AXCore.truncate(top.string, limit: 40),
            !clean.isEmpty else { continue }
      let rect = mapVisionRect(obs.boundingBox, inVisionROI: roi)
      guard rect.width >= 0.004, rect.height >= 0.004 else { continue }
      let center = CGPoint(x: rect.midX, y: rect.midY)
      // Favor compact UI buttons, unread count badges ("1", "2"), and chat rows over long message bodies.
      let len = clean.count
      let priority: Int = len <= 10 ? 40 : (len <= 18 ? 30 : (len <= 28 ? 18 : 8))
      raw.append(RawCandidate(text: clean, rect: rect, center: center, confidence: top.confidence, priority: priority))
    }

    let ranked = raw.sorted { a, b in
      if a.priority != b.priority { return a.priority > b.priority }
      if abs(a.confidence - b.confidence) > 0.05 { return a.confidence > b.confidence }
      if abs(a.center.y - b.center.y) > 0.015 { return a.center.y < b.center.y }
      return a.center.x < b.center.x
    }
    var deduped: [RawCandidate] = []
    deduped.reserveCapacity(min(maxItems, ranked.count))
    for item in ranked {
      let overlapsExisting = deduped.contains { existing in
        hypot(Double(existing.center.x - item.center.x), Double(existing.center.y - item.center.y)) < 0.016
      }
      if !overlapsExisting {
        deduped.append(item)
        if deduped.count >= maxItems { break }
      }
    }

    let ordered = deduped.sorted { a, b in
      if abs(a.center.y - b.center.y) > 0.015 { return a.center.y < b.center.y }
      return a.center.x < b.center.x
    }

    func r4(_ v: Double) -> Double { (min(1.0, max(0.0, v)) * 10_000.0).rounded() / 10_000.0 }
    return ordered.enumerated().map { idx, item in
      let b = [
        r4(Double(item.rect.minX)),
        r4(Double(item.rect.minY)),
        r4(Double(item.rect.width)),
        r4(Double(item.rect.height)),
      ]
      return LiveAxElement(
        id: "o\(idx + 1)",
        r: "ocr",
        t: item.text,
        v: nil,
        b: b,
        ax: ["press"],
        f: nil,
        dis: nil
      )
    }
  }

  /// Pure helper merging Vision OCR fallback elements (`o1..oN`) into a sparse AX element list,
  /// deduplicating against any existing AX element whose center sits within `0.03` normalized
  /// distance with matching text, and capping total elements to `maxTotal`.
  static func mergeOcrFallbackElements(
    axElements: [LiveAxElement],
    ocrElements: [LiveAxElement],
    maxTotal: Int = 40
  ) -> [LiveAxElement] {
    guard maxTotal > 0 else { return [] }
    var merged: [LiveAxElement] = Array(axElements.prefix(maxTotal))
    guard merged.count < maxTotal, !ocrElements.isEmpty else { return merged }

    func normText(_ raw: String?) -> String {
      guard let raw else { return "" }
      return raw
        .trimmingCharacters(in: .whitespacesAndNewlines)
        .lowercased()
        .replacingOccurrences(of: " ", with: "")
        .replacingOccurrences(of: "\u{3000}", with: "")
    }

    func textsMatch(_ a: String, _ b: String) -> Bool {
      guard !a.isEmpty, !b.isEmpty else { return false }
      if a == b { return true }
      if min(a.count, b.count) >= 2 && (a.contains(b) || b.contains(a)) { return true }
      return false
    }

    func boxCenter(_ b: [Double]) -> CGPoint? {
      guard b.count == 4, b[0].isFinite, b[1].isFinite, b[2].isFinite, b[3].isFinite else { return nil }
      return CGPoint(x: b[0] + b[2] * 0.5, y: b[1] + b[3] * 0.5)
    }

    var axMeta: [(center: CGPoint, title: String, value: String)] = []
    axMeta.reserveCapacity(merged.count)
    for ax in merged {
      if let c = boxCenter(ax.b) {
        axMeta.append((c, normText(ax.t), normText(ax.v)))
      }
    }

    var addedOcrCenters: [CGPoint] = []
    addedOcrCenters.reserveCapacity(min(ocrElements.count, maxTotal - merged.count))
    var nextOcrIndex = 1

    for item in ocrElements {
      if merged.count >= maxTotal { break }
      guard let center = boxCenter(item.b),
            let cleanTitle = AXCore.truncate(item.t, limit: 40),
            !cleanTitle.isEmpty else { continue }
      let oNorm = normText(cleanTitle)
      guard !oNorm.isEmpty else { continue }

      let dupOfAx = axMeta.contains { ax in
        guard hypot(Double(ax.center.x - center.x), Double(ax.center.y - center.y)) <= 0.03 else {
          return false
        }
        return textsMatch(oNorm, ax.title) || textsMatch(oNorm, ax.value)
      }
      if dupOfAx { continue }

      let dupOfOcr = addedOcrCenters.contains { prev in
        hypot(Double(prev.x - center.x), Double(prev.y - center.y)) < 0.025
      }
      if dupOfOcr { continue }

      addedOcrCenters.append(center)
      merged.append(LiveAxElement(
        id: "o\(nextOcrIndex)",
        r: "ocr",
        t: cleanTitle,
        v: nil,
        b: item.b,
        ax: ["press"],
        f: nil,
        dis: nil
      ))
      nextOcrIndex += 1
    }
    return merged
  }

  /// Thread-safe on-demand 64×64 local luma patch sampling around normalized `(nx, ny)` for pre/post
  /// click pixel verification. Zero allocations on the 120 Hz SCStream hot path.
  func sampleLumaPatch64(atNormalizedPoint point: CGPoint) -> [UInt8]? {
    guard !privacyGuard.isBlocked else { return nil }
    guard let buffer = snapshotCurrentBuffer() else { return nil }
    return LivePixelDiff.sampleLumaPatch64(from: buffer, atNormalizedPoint: point)
  }

  /// Thread-safe whole-screen `24×14` luma digest for objective post-action screen-change detection.
  func sampleFullFrameDigest() -> [UInt8]? {
    guard !privacyGuard.isBlocked else { return nil }
    guard let buffer = snapshotCurrentBuffer() else { return nil }
    return LivePixelDiff.sampleFullFrameDigest(from: buffer)
  }

  /// Schedules an immediate post-action / post-sketch / voice-onset capture bypassing the 1 fps
  /// `regularMinInterval`. Passing `delayMs: 0` triggers immediately with zero artificial delay.
  func requestFreshFrame(delayMs: Int = 90) {
    let clampedMs = max(0, min(500, delayMs))
    tapQueue.async { [weak self] in
      guard let self else { return }
      self.freshFrameWork?.cancel()
      self.freshFrameWork = nil
      if clampedMs == 0 {
        self.triggerImmediateFreshFrameLocked()
        return
      }
      let work = DispatchWorkItem { [weak self] in
        guard let self else { return }
        self.freshFrameWork = nil
        self.triggerImmediateFreshFrameLocked()
      }
      self.freshFrameWork = work
      self.tapQueue.asyncAfter(deadline: .now() + .milliseconds(clampedMs), execute: work)
    }
  }

  private func finishEncodingAndDrainPendingLocked() {
    gateLock.lock()
    encodingInFlight = false
    let runPending = active && pendingFreshFrame
    if runPending { pendingFreshFrame = false }
    gateLock.unlock()
    if runPending {
      tapQueue.async { [weak self] in
        self?.triggerImmediateFreshFrameLocked()
      }
    }
  }

  private func triggerImmediateFreshFrameLocked() {
    guard !privacyGuard.isBlocked else { return }
    let now = CACurrentMediaTime()
    gateLock.lock()
    guard active else {
      gateLock.unlock()
      return
    }
    if encodingInFlight {
      pendingFreshFrame = true
      gateLock.unlock()
      return
    }
    needsSettleRefine = false
    pendingFreshFrame = false
    encodingInFlight = true
    lastSentAt = now
    gateLock.unlock()

    let run: (CVPixelBuffer?) -> Void = { [weak self] buf in
      guard let self else { return }
      if let buf {
        self.blitEncodeAndSendRegular(source: buf, isSettleRefine: true)
      }
      self.finishEncodingAndDrainPendingLocked()
    }
    if let capturer = attachedCapturer {
      capturer.snapshotLastFrame { buf in
        self.tapQueue.async { run(buf) }
      }
    } else {
      run(standaloneLastFrame)
    }
  }

  /// On-demand small high-detail ROI zoom (`live.roi`, `<= 512px`, `<= 60 KB`), borrowing
  /// `ScreenCapturer.last` with zero extra IOSurface retention.
  func captureROI(reqId: String, rect: [Double]) {
    guard rect.count == 4 else { return }
    tapQueue.async { [weak self] in
      guard let self else { return }
      guard !self.privacyGuard.isBlocked else { return }
      let finishWithBuffer: (CVPixelBuffer?) -> Void = { [weak self] buffer in
        guard let self, let buffer else { return }
        self.encodeAndSendROI(reqId: reqId, rect: rect, source: buffer)
      }
      if let capturer = self.attachedCapturer {
        capturer.snapshotLastFrame { buffer in
          self.tapQueue.async { finishWithBuffer(buffer) }
        }
      } else {
        finishWithBuffer(self.standaloneLastFrame)
      }
    }
  }

  /// On-demand single-frame capture of ANY connected display (including a non-active monitor the
  /// remote viewer isn't currently streaming), tagged with a model-only `[PEEK ...]` banner and
  /// delivered immediately over `LiveBinaryPipe` (`isRoi: true`) at zero idle token cost.
  func captureDisplayPeek(
    reqId: String,
    targetDisplayID: CGDirectDisplayID,
    label: String,
    maxWidthOverride: Int? = nil,
    maxBytesOverride: Int? = nil,
    completion: @escaping (Bool) -> Void
  ) {
    tapQueue.async { [weak self] in
      guard let self else { return completion(false) }
      guard !self.privacyGuard.isBlocked else { return completion(false) }
      let targetMaxWidth = maxWidthOverride ?? Self.maxRegularWidth
      let targetMaxBytes = maxBytesOverride ?? Self.maxJPEGBytes
      let finishWithCG: (CGImage?) -> Void = { [weak self] rawImage in
        guard let self, let rawImage else { return completion(false) }
        self.tapQueue.async {
          let srcW = rawImage.width
          let srcH = rawImage.height
          guard srcW > 1, srcH > 1 else { return completion(false) }
          let scale = min(1.0, Double(targetMaxWidth) / Double(srcW))
          let dstW = max(2, Int((Double(srcW) * scale / 2.0).rounded()) * 2)
          let dstH = max(2, Int((Double(srcH) * scale / 2.0).rounded()) * 2)
          let scaledCG: CGImage
          if dstW != srcW || dstH != srcH {
            let ci = CIImage(cgImage: rawImage).transformed(
              by: CGAffineTransform(scaleX: CGFloat(dstW) / CGFloat(srcW), y: CGFloat(dstH) / CGFloat(srcH))
            )
            scaledCG = self.ciContext.createCGImage(ci, from: CGRect(x: 0, y: 0, width: dstW, height: dstH)) ?? rawImage
          } else {
            scaledCG = rawImage
          }
          let annotated = LiveSomAnnotator.annotatePeekBanner(cgImage: scaledCG, label: label)
          var jpegData: Data?
          for q in [0.64, 0.54, 0.44] {
            if let data = Self.encodeJPEG(cgImage: annotated, quality: q), data.count <= targetMaxBytes {
              jpegData = data
              break
            }
          }
          if jpegData == nil {
            jpegData = Self.encodeJPEG(cgImage: annotated, quality: 0.42)
          }
          guard let data = jpegData else { return completion(false) }
          let meta: [String: Any] = [
            "reqId": reqId,
            "tsMs": Int64((Date().timeIntervalSince1970 * 1000.0).rounded()),
            "w": annotated.width,
            "h": annotated.height,
            "displayId": String(targetDisplayID),
            "peek": true,
          ]
          self.pipe.sendROIFrame(jpeg: data, meta: meta)
          completion(true)
        }
      }

      if #available(macOS 14.0, *) {
        ScreenCapturer.fetchShareableContent(maxAge: 5) { content, _ in
          guard let scDisplay = content?.displays.first(where: { $0.displayID == targetDisplayID }) else {
            finishWithCG(CGDisplayCreateImage(targetDisplayID))
            return
          }
          let filter = SCContentFilter(display: scDisplay, excludingWindows: [])
          let cfg = SCStreamConfiguration()
          let scale = min(1.0, Double(Self.maxRegularWidth) / Double(max(1, scDisplay.width)))
          cfg.width = max(2, Int((Double(scDisplay.width) * scale / 2.0).rounded()) * 2)
          cfg.height = max(2, Int((Double(scDisplay.height) * scale / 2.0).rounded()) * 2)
          cfg.showsCursor = false
          SCScreenshotManager.captureImage(contentFilter: filter, configuration: cfg) { image, _ in
            finishWithCG(image ?? CGDisplayCreateImage(targetDisplayID))
          }
        }
      } else {
        finishWithCG(CGDisplayCreateImage(targetDisplayID))
      }
    }
  }

  // MARK: - Attachment & Standalone Fallback

  private func attachLocked(_ capturer: ScreenCapturer) {
    guard attachedCapturer !== capturer else { return }
    detachCapturerLocked()
    stopStandaloneStreamLocked()
    attachedCapturer = capturer
    gateLock.lock()
    lockedCapturer = capturer
    gateLock.unlock()
    capturer.setLiveFrameObserver { [weak self] buffer, nowSec, dirtyRects, isRepeat in
      self?.handleIncomingFrame(buffer: buffer, nowSec: nowSec, dirtyRects: dirtyRects, isRepeat: isRepeat)
    }
    // Skydive-style WarmupPicture: immediately pull the already-running remote desktop SCStream's
    // latest frame so Turn 1 never waits on screen motion or standalone stream boot.
    triggerImmediateFreshFrameLocked()
  }

  private func detachCapturerLocked() {
    attachedCapturer?.setLiveFrameObserver(nil)
    attachedCapturer = nil
    gateLock.lock()
    lockedCapturer = nil
    gateLock.unlock()
  }

  private func startStandaloneStreamLocked() {
    guard standaloneStream == nil, !Launch.dryRun, Permissions.recording() else { return }
    let targetDisplayID = displayID
    installExclusionObserverLocked()
    ScreenCapturer.fetchShareableContent(maxAge: 0) { [weak self] content, _ in
      self?.tapQueue.async { [weak self] in
        guard let self else { return }
        self.gateLock.lock()
        let isActive = self.active
        self.gateLock.unlock()
        guard isActive, self.attachedCapturer == nil, self.standaloneStream == nil,
              let content,
              let target = content.displays.first(where: { $0.displayID == targetDisplayID }) else { return }

        let display = Display(id: targetDisplayID)
        let size = display.pictureSize(maxWidth: Self.maxRegularWidth)
        let cfg = SCStreamConfiguration()
        cfg.width = size.width
        cfg.height = size.height
        cfg.minimumFrameInterval = CMTime(value: 1, timescale: 2) // 2 fps lightweight standalone
        cfg.pixelFormat = kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange
        cfg.colorMatrix = CGDisplayStream.yCbCrMatrix_ITU_R_709_2
        cfg.colorSpaceName = CGColorSpace.sRGB
        cfg.queueDepth = 3
        cfg.showsCursor = true
        cfg.scalesToFit = true

        var exclusionIDs = CaptureExclusionRegistry.shared.allWindowIDs()
        if let aiExcluded = self.excludedAIWindowIDsProvider?() {
          exclusionIDs.formUnion(aiExcluded)
        }
        let excluded = exclusionIDs.isEmpty ? [] : content.windows.filter { exclusionIDs.contains($0.windowID) }
        let filter = SCContentFilter(display: target, excludingWindows: excluded)
        let stream = SCStream(filter: filter, configuration: cfg, delegate: self)
        do {
          try stream.addStreamOutput(self, type: .screen, sampleHandlerQueue: self.tapQueue)
        } catch {
          return
        }
        self.standaloneStream = stream
        let appliedIDs = Set(excluded.map(\.windowID))
        stream.startCapture { [weak self] error in
          self?.tapQueue.async { [weak self] in
            guard let self else { return }
            if error != nil {
              if self.standaloneStream === stream { self.standaloneStream = nil }
              return
            }
            if !appliedIDs.isEmpty {
              CaptureExclusionRegistry.shared.noteFilterApplied(appliedIDs)
            }
            if CaptureExclusionRegistry.shared.allWindowIDs() != appliedIDs {
              self.refreshStandaloneExclusionsLocked(attempt: 0)
            }
          }
        }
      }
    }
  }

  private func stopStandaloneStreamLocked() {
    if let observer = exclusionObserver {
      NotificationCenter.default.removeObserver(observer)
      exclusionObserver = nil
    }
    exclusionGen &+= 1
    guard let stream = standaloneStream else { return }
    standaloneStream = nil
    stream.stopCapture { _ in }
  }

  private func installExclusionObserverLocked() {
    guard exclusionObserver == nil else { return }
    exclusionObserver = NotificationCenter.default.addObserver(
      forName: CaptureExclusionRegistry.didChangeNotification,
      object: CaptureExclusionRegistry.shared,
      queue: nil
    ) { [weak self] _ in
      self?.tapQueue.async { [weak self] in
        self?.refreshStandaloneExclusionsLocked(attempt: 0)
      }
    }
  }

  private func refreshStandaloneExclusionsLocked(attempt: Int) {
    guard let stream = standaloneStream else { return }
    if attempt == 0 { exclusionGen &+= 1 }
    let gen = exclusionGen
    let targetDisplayID = displayID
    ScreenCapturer.fetchShareableContent(maxAge: 0) { [weak self] content, _ in
      self?.tapQueue.async { [weak self] in
        guard let self, self.exclusionGen == gen, self.standaloneStream === stream,
              let content,
              let target = content.displays.first(where: { $0.displayID == targetDisplayID }) else { return }
        var wantedIDs = CaptureExclusionRegistry.shared.allWindowIDs()
        if let aiExcluded = self.excludedAIWindowIDsProvider?() {
          wantedIDs.formUnion(aiExcluded)
        }
        let excluded = wantedIDs.isEmpty ? [] : content.windows.filter { wantedIDs.contains($0.windowID) }
        let foundIDs = Set(excluded.map(\.windowID))
        stream.updateContentFilter(SCContentFilter(display: target, excludingWindows: excluded)) { error in
          if error == nil {
            CaptureExclusionRegistry.shared.noteFilterApplied(foundIDs)
          }
        }
        let delays: [Double] = [0.06, 0.15, 0.35]
        if !wantedIDs.isEmpty, !wantedIDs.isSubset(of: foundIDs), attempt < delays.count {
          self.tapQueue.asyncAfter(deadline: .now() + delays[attempt]) { [weak self] in
            guard let self, self.exclusionGen == gen else { return }
            self.refreshStandaloneExclusionsLocked(attempt: attempt + 1)
          }
        }
      }
    }
  }

  // MARK: - Change-Gated Cadence & Settle Refine

  private func startSettleTimerLocked() {
    settleTimer?.cancel()
    let timer = DispatchSource.makeTimerSource(queue: tapQueue)
    timer.schedule(deadline: .now() + .milliseconds(150), repeating: .milliseconds(150), leeway: .milliseconds(25))
    timer.setEventHandler { [weak self] in
      self?.checkSettleRefineLocked()
    }
    timer.resume()
    settleTimer = timer
  }

  private func checkSettleRefineLocked() {
    guard !privacyGuard.isBlocked else { return }
    let now = CACurrentMediaTime()
    gateLock.lock()
    let shouldTrigger = active && !encodingInFlight && needsSettleRefine && (now - lastMotionAt >= Self.settleDelaySeconds)
    if shouldTrigger {
      needsSettleRefine = false
      encodingInFlight = true
      lastSentAt = now
    }
    gateLock.unlock()
    guard shouldTrigger else { return }

    let run: (CVPixelBuffer?) -> Void = { [weak self] buf in
      guard let self else { return }
      if let buf {
        self.blitEncodeAndSendRegular(source: buf, isSettleRefine: true)
      }
      self.finishEncodingAndDrainPendingLocked()
    }
    if let capturer = attachedCapturer {
      capturer.snapshotLastFrame { buf in
        self.tapQueue.async { run(buf) }
      }
    } else {
      run(standaloneLastFrame)
    }
  }

  /// Runs on `ScreenCapturer`'s 120 Hz capture queue (or standalone `tapQueue`): `<5µs` fast gate.
  private func handleIncomingFrame(
    buffer: CVPixelBuffer,
    nowSec: Double,
    dirtyRects: [CGRect]?,
    isRepeat: Bool
  ) {
    guard !isRepeat, !privacyGuard.isBlocked else { return }
    let w = CVPixelBufferGetWidth(buffer)
    let h = CVPixelBufferGetHeight(buffer)
    guard w > 1, h > 1 else { return }

    let dirtyRatio = dirtyRects.map { DirtyRegionTracker.unionRatio(rects: $0, frameSize: CGSize(width: w, height: h)) } ?? 1.0
    let hasMeaningfulChange = dirtyRatio >= 0.002

    let now = CACurrentMediaTime()
    gateLock.lock()
    guard active else {
      gateLock.unlock()
      return
    }
    let isFirst = lastSentAt == -.infinity
    if hasMeaningfulChange || isFirst {
      lastMotionAt = now
      needsSettleRefine = true
    }
    let canSendNow = !encodingInFlight && (isFirst || (hasMeaningfulChange && now - lastSentAt >= Self.regularMinInterval))
    if canSendNow {
      encodingInFlight = true
      lastSentAt = now
      if isFirst { needsSettleRefine = false }
    }
    gateLock.unlock()

    guard canSendNow else { return }
    tapQueue.async { [weak self] in
      guard let self else { return }
      self.blitEncodeAndSendRegular(source: buffer, isSettleRefine: false)
      self.finishEncodingAndDrainPendingLocked()
    }
  }

  // MARK: - GPU Blit & Adaptive Hardware JPEG

  private func activeAxOverlayElements() -> [LiveAxElement] {
    let targetDisplay = String(displayID)
    let now = CACurrentMediaTime()
    gateLock.lock()
    defer { gateLock.unlock() }
    guard cachedAxDisplayID == targetDisplay,
          now - cachedAxCapturedAt <= Self.axOverlayMaxAgeSeconds else {
      return []
    }
    return cachedAxElements
  }

  private func activeLastClickPoint() -> CGPoint? {
    let targetDisplay = String(displayID)
    let now = CACurrentMediaTime()
    gateLock.lock()
    defer { gateLock.unlock() }
    guard lastClickDisplayID == targetDisplay,
          now - lastClickAt <= Self.lastClickMarkerTTLSeconds else {
      return nil
    }
    return lastClickPoint
  }

  private func blitEncodeAndSendRegular(source: CVPixelBuffer, isSettleRefine: Bool) {
    guard !privacyGuard.isBlocked else { return }
    let srcW = CVPixelBufferGetWidth(source)
    let srcH = CVPixelBufferGetHeight(source)
    guard srcW > 1, srcH > 1 else { return }

    let scale = min(1.0, Double(Self.maxRegularWidth) / Double(srcW))
    let dstW = max(2, Int((Double(srcW) * scale / 2.0).rounded()) * 2)
    let dstH = max(2, Int((Double(srcH) * scale / 2.0).rounded()) * 2)

    guard let privateBuf = blitToPrivateBuffer(
      source: source,
      cropRect: nil,
      dstWidth: dstW,
      dstHeight: dstH
    ) else { return }

    // `source` is no longer referenced after `blitToPrivateBuffer` returns; JPEG runs purely on `privateBuf`.
    let axElements = activeAxOverlayElements()
    let lastClick = activeLastClickPoint()
    guard let encoded = encodeAdaptiveJPEG(
      buffer: privateBuf,
      width: dstW,
      height: dstH,
      maxBytes: Self.maxJPEGBytes,
      qualities: [0.72, 0.62, 0.52],
      crop: CGRect(x: 0, y: 0, width: 1, height: 1),
      axElements: axElements,
      lastClickPoint: lastClick
    ) else { return }
    frameSeq += 1
    gateLock.lock()
    let currentDisplayGen = lockedDisplayGen
    gateLock.unlock()
    let meta: [String: Any] = [
      "seq": frameSeq,
      "tsMs": Int64((Date().timeIntervalSince1970 * 1000.0).rounded()),
      "w": encoded.width,
      "h": encoded.height,
      "displayId": String(displayID),
      "displayGen": currentDisplayGen,
      "quality": encoded.quality,
    ]
    pipe.sendVideoFrame(jpeg: encoded.data, meta: meta, isSettleRefine: isSettleRefine)
  }

  private func encodeAndSendROI(reqId: String, rect: [Double], source: CVPixelBuffer) {
    let srcW = Double(CVPixelBufferGetWidth(source))
    let srcH = Double(CVPixelBufferGetHeight(source))
    guard srcW > 1, srcH > 1 else { return }

    let nx = min(0.98, max(0.0, rect[0]))
    let ny = min(0.98, max(0.0, rect[1]))
    let nw = min(1.0 - nx, max(0.02, rect[2]))
    let nh = min(1.0 - ny, max(0.02, rect[3]))

    // CoreImage uses bottom-left origin while normalized `rect` uses top-left origin.
    let cropX = (nx * srcW).rounded(.down)
    let cropW = max(2.0, (nw * srcW).rounded())
    let cropH = max(2.0, (nh * srcH).rounded())
    let cropY = max(0.0, (srcH - (ny + nh) * srcH).rounded(.down))
    let cropRect = CGRect(x: cropX, y: cropY, width: min(cropW, srcW - cropX), height: min(cropH, srcH - cropY))
    guard cropRect.width >= 2, cropRect.height >= 2 else { return }

    let scale = min(1.0, Double(Self.maxROIWidth) / Double(max(cropRect.width, cropRect.height)))
    let dstW = max(2, Int((Double(cropRect.width) * scale / 2.0).rounded()) * 2)
    let dstH = max(2, Int((Double(cropRect.height) * scale / 2.0).rounded()) * 2)

    guard let privateBuf = blitToPrivateBuffer(
      source: source,
      cropRect: cropRect,
      dstWidth: dstW,
      dstHeight: dstH
    ) else { return }

    let axElements = activeAxOverlayElements()
    let lastClick = activeLastClickPoint()
    guard let encoded = encodeAdaptiveJPEG(
      buffer: privateBuf,
      width: dstW,
      height: dstH,
      maxBytes: Self.maxROIJPEGBytes,
      qualities: [0.68, 0.60, 0.50],
      crop: CGRect(x: nx, y: ny, width: nw, height: nh),
      axElements: axElements,
      lastClickPoint: lastClick
    ) else { return }
    let meta: [String: Any] = [
      "reqId": reqId,
      "tsMs": Int64((Date().timeIntervalSince1970 * 1000.0).rounded()),
      "w": encoded.width,
      "h": encoded.height,
      "crop": [nx, ny, nw, nh],
      "displayId": String(displayID),
      "quality": encoded.quality,
    ]
    pipe.sendROIFrame(jpeg: encoded.data, meta: meta)
  }

  private func blitToPrivateBuffer(
    source: CVPixelBuffer,
    cropRect: CGRect?,
    dstWidth: Int,
    dstHeight: Int
  ) -> CVPixelBuffer? {
    var image = CIImage(cvPixelBuffer: source)
    if let cropRect {
      image = image
        .cropped(to: cropRect)
        .transformed(by: CGAffineTransform(translationX: -cropRect.origin.x, y: -cropRect.origin.y))
    }
    let extent = image.extent
    guard extent.width > 0, extent.height > 0 else { return nil }
    let sx = CGFloat(dstWidth) / extent.width
    let sy = CGFloat(dstHeight) / extent.height
    if abs(sx - 1.0) > 0.001 || abs(sy - 1.0) > 0.001 {
      image = image.transformed(by: CGAffineTransform(scaleX: sx, y: sy))
    }

    guard let dst = acquirePrivateBuffer(width: dstWidth, height: dstHeight) else { return nil }
    ciContext.render(image, to: dst, bounds: CGRect(x: 0, y: 0, width: dstWidth, height: dstHeight), colorSpace: srgb)
    return dst
  }

  private func acquirePrivateBuffer(width: Int, height: Int) -> CVPixelBuffer? {
    if poolSize != (width, height) || pixelBufferPool == nil {
      pixelBufferPool = nil
      let poolAttrs: [CFString: Any] = [kCVPixelBufferPoolMinimumBufferCountKey: 2]
      let pixelAttrs: [CFString: Any] = [
        kCVPixelBufferPixelFormatTypeKey: kCVPixelFormatType_32BGRA,
        kCVPixelBufferWidthKey: width,
        kCVPixelBufferHeightKey: height,
        kCVPixelBufferIOSurfacePropertiesKey: [:],
        kCVPixelBufferMetalCompatibilityKey: true,
      ]
      var pool: CVPixelBufferPool?
      if CVPixelBufferPoolCreate(kCFAllocatorDefault, poolAttrs as CFDictionary, pixelAttrs as CFDictionary, &pool) == kCVReturnSuccess {
        pixelBufferPool = pool
        poolSize = (width, height)
      }
    }
    guard let pool = pixelBufferPool else { return nil }
    var out: CVPixelBuffer?
    guard CVPixelBufferPoolCreatePixelBuffer(kCFAllocatorDefault, pool, &out) == kCVReturnSuccess else { return nil }
    return out
  }

  private func encodeAdaptiveJPEG(
    buffer: CVPixelBuffer,
    width: Int,
    height: Int,
    maxBytes: Int,
    qualities: [Double],
    crop: CGRect,
    axElements: [LiveAxElement],
    lastClickPoint: CGPoint?
  ) -> (data: Data, width: Int, height: Int, quality: Double)? {
    let baseImage = CIImage(cvPixelBuffer: buffer)
    guard let rawCG = ciContext.createCGImage(baseImage, from: CGRect(x: 0, y: 0, width: width, height: height)) else {
      return nil
    }
    let badges = drawSomElementBadges
    // The model gets the screen as it is. Rulers and the last-click marker covered menu bar, Dock and
    // sidebar icons, and their 0.1-0.9 labels disagreed with the 0-1000 grid the tools ask for.
    // Only the text-AX mode, whose element tags need them, still draws on the picture.
    func forModel(_ image: CGImage) -> CGImage {
      guard badges else { return image }
      return LiveSomAnnotator.annotate(cgImage: image, crop: crop, axElements: axElements, lastClickPoint: lastClickPoint)
    }
    let cg = forModel(rawCG)
    for q in qualities {
      if let data = Self.encodeJPEG(cgImage: cg, quality: q), data.count <= maxBytes {
        return (data, width, height, q)
      }
    }
    // Single 0.75x downscale fallback for adversarial noisy textures so we strictly obey `maxBytes`.
    let smallW = max(2, Int((Double(width) * 0.75 / 2.0).rounded()) * 2)
    let smallH = max(2, Int((Double(height) * 0.75 / 2.0).rounded()) * 2)
    let shrunk = baseImage.transformed(by: CGAffineTransform(scaleX: CGFloat(smallW) / CGFloat(width), y: CGFloat(smallH) / CGFloat(height)))
    if let smallRaw = ciContext.createCGImage(shrunk, from: CGRect(x: 0, y: 0, width: smallW, height: smallH)) {
      let smallCG = forModel(smallRaw)
      let fallbackQ = qualities.last ?? 0.48
      if let data = Self.encodeJPEG(cgImage: smallCG, quality: fallbackQ) {
        return (data, smallW, smallH, fallbackQ)
      }
    }
    return nil
  }

  private static func encodeJPEG(cgImage: CGImage, quality: Double) -> Data? {
    let out = NSMutableData()
    guard let dest = CGImageDestinationCreateWithData(out, UTType.jpeg.identifier as CFString, 1, nil) else {
      return nil
    }
    let opts: [CFString: Any] = [kCGImageDestinationLossyCompressionQuality: quality]
    CGImageDestinationAddImage(dest, cgImage, opts as CFDictionary)
    guard CGImageDestinationFinalize(dest) else { return nil }
    return out as Data
  }

  // MARK: - Standalone SCStreamOutput / SCStreamDelegate

  func stream(_ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer, of type: SCStreamOutputType) {
    guard type == .screen, stream === standaloneStream, sampleBuffer.isValid,
          let buffer = CMSampleBufferGetImageBuffer(sampleBuffer) else { return }
    let attachments = (CMSampleBufferGetSampleAttachmentsArray(sampleBuffer, createIfNecessary: false) as? [[SCStreamFrameInfo: Any]])?.first
    let status = (attachments?[.status] as? Int).flatMap(SCFrameStatus.init(rawValue:))
    guard status == .complete || standaloneLastFrame == nil else { return }
    standaloneLastFrame = buffer
    gateLock.lock()
    lockedStandaloneFrame = buffer
    gateLock.unlock()
    let dirtyRects = DirtyRegionTracker.extractDirtyRects(from: attachments)
    handleIncomingFrame(buffer: buffer, nowSec: CACurrentMediaTime(), dirtyRects: dirtyRects, isRepeat: false)
  }

  func stream(_ stream: SCStream, didStopWithError error: Error) {
    tapQueue.async { [weak self] in
      guard let self, self.standaloneStream === stream else { return }
      self.standaloneStream = nil
    }
  }
}
