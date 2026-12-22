import CoreVideo
import Metal
import MetalKit
import QuartzCore
import UIKit

private struct ScreenPicture {
  let buffer: CVPixelBuffer
  let width: Int
  let height: Int
  let rotationStep: UInt32
  let timestamp: UInt32
}

/// A display-synchronised mailbox, not a playback FIFO. Hardware VideoToolbox decode keeps
/// running on its dedicated decode queue while up to two GPU submissions are in flight; the next
/// display opportunity takes the newest decoded IOSurface `CVPixelBuffer` (NV12 4:2:0, 8/10-bit
/// 4:4:4 `444v`/`x444`, or `32BGRA`).
final class ScreenMetalView: UIView {
  override class var layerClass: AnyClass { CAMetalLayer.self }
  let metrics: ScreenMetrics
  var onFailure: ((String) -> Void)?
  var onPicture: ((CGSize) -> Void)?
  var pointer = CGPoint(x: 0.5, y: 0.5) { didSet { updatePresentation() } }
  var showsPointer = true { didSet { updatePresentation() } }
  var zoom: CGFloat = 1 { didSet { updatePresentation() } }
  var pan = CGPoint.zero { didSet { updatePresentation() } }
  var externalContentRect: CGRect? { didSet { updatePresentation() } }
  private(set) var pictureSize = CGSize(width: 16, height: 9)
  private(set) var requestedFps = 60
  private var renderer: ScreenMetalRenderer!

  init(metrics: ScreenMetrics) {
    self.metrics = metrics
    super.init(frame: .zero)
    isUserInteractionEnabled = false
    clipsToBounds = true
    backgroundColor = .black
    renderer = ScreenMetalRenderer(
      surface: layer as! CAMetalLayer,
      metrics: metrics,
      picture: { [weak self] size in self?.pictureSize = size; self?.onPicture?(size) },
      failure: { [weak self] message in self?.onFailure?(message) }
    )
    let size = CGSize(width: 18, height: 26)
    let image = UIGraphicsImageRenderer(size: size).image { _ in
      let path = UIBezierPath()
      path.move(to: CGPoint(x: 1, y: 1)); path.addLine(to: CGPoint(x: 1, y: 21))
      path.addLine(to: CGPoint(x: 6, y: 17)); path.addLine(to: CGPoint(x: 10, y: 25))
      path.addLine(to: CGPoint(x: 14, y: 23)); path.addLine(to: CGPoint(x: 10, y: 15))
      path.addLine(to: CGPoint(x: 17, y: 15)); path.close()
      UIColor.white.setFill(); path.fill()
      UIColor.black.setStroke(); path.lineWidth = 1; path.stroke()
    }
    setCursor(image, size: size, hotspot: .zero)
  }

  required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }
  override func didMoveToWindow() { super.didMoveToWindow(); updatePresentation() }
  override func layoutSubviews() { super.layoutSubviews(); updatePresentation() }

  private func updatePresentation() {
    let scale = window?.screen.scale ?? UIScreen.main.scale
    // Mutate CAMetalLayer.contentsScale strictly on the main thread (never on ScreenRenderThread).
    if layer.contentsScale != scale { layer.contentsScale = scale }
    guard renderer != nil else { return }
    renderer.presentation.update { state in
      state.bounds = bounds.size; state.scale = scale
      state.pointer = pointer; state.showsPointer = showsPointer
      state.zoom = zoom; state.pan = pan; state.externalRect = externalContentRect
      state.revision &+= 1
    }
  }

  var contentRect: CGRect { renderer.presentation.read().contentRect(picture: pictureSize) }

  func setCursor(_ image: UIImage, size: CGSize, hotspot: CGPoint) {
    guard let cg = image.cgImage else { return }
    renderer.setCursor(cg, size: size, hotspot: hotspot)
  }

  func start(fps: Int) {
    requestedFps = min(fps, window?.screen.maximumFramesPerSecond ?? UIScreen.main.maximumFramesPerSecond)
    updatePresentation(); renderer.start(fps: requestedFps)
  }

  func pause() { renderer.pause() }
  func stop() { renderer.stop() }

  func renderFrame(_ pixelBuffer: CVPixelBuffer, rotation: Int = 0, timestamp: UInt32 = 0) {
    let step: UInt32
    switch ((rotation % 360) + 360) % 360 {
    case 90: step = 1
    case 180: step = 2
    case 270: step = 3
    default: step = 0
    }
    renderer.receive(
      buffer: pixelBuffer,
      width: CVPixelBufferGetWidth(pixelBuffer),
      height: CVPixelBufferGetHeight(pixelBuffer),
      rotationStep: step,
      timestamp: timestamp
    )
  }

  func takeReplacements() -> Int { renderer.takeReplacements() }
}

private struct ScreenPresentation {
  var bounds = CGSize.zero
  var scale: CGFloat = 1
  var pointer = CGPoint(x: 0.5, y: 0.5)
  var showsPointer = true
  var zoom: CGFloat = 1
  var pan = CGPoint.zero
  var externalRect: CGRect?
  var cursor: MTLTexture?
  var cursorSize = CGSize(width: 18, height: 26)
  var cursorHotspot = CGPoint.zero
  var revision: UInt64 = 0

  func contentRect(picture: CGSize) -> CGRect {
    if let externalRect { return externalRect }
    let fit = min(bounds.width / max(1, picture.width), bounds.height / max(1, picture.height))
    let size = CGSize(width: picture.width * fit * zoom, height: picture.height * fit * zoom)
    return CGRect(x: (bounds.width - size.width) / 2 + pan.x, y: (bounds.height - size.height) / 2 + pan.y, width: size.width, height: size.height)
  }
}

/// The worker owns display-link callbacks, texture mapping and submission. The UIView only
/// publishes value snapshots and receives occasional main-thread size/failure notifications.
private final class ScreenMetalRenderer {
  let presentation = ScreenShared(ScreenPresentation())
  private let surface: CAMetalLayer
  private let metrics: ScreenMetrics
  private let onPicture: (CGSize) -> Void
  private let onFailure: (String) -> Void
  private let worker = ScreenRenderThread()
  private let lifecycle = ScreenShared((generation: UInt64(0), active: true))
  private let mailbox = ScreenMailbox<ScreenPicture>()
  private let inFlight = DispatchSemaphore(value: 2)
  private let timingLock = NSLock()
  private var gpuSeconds = 0.0005
  private var consecutiveDeadlineSkips = 0
  private var framesSinceCacheFlush = 0
  private var current: ScreenPicture?
  private var submittedTimestamp: UInt32?
  private var dirty = true
  private var reportedFrame = false
  private var reportedSize = CGSize.zero
  private var reportedFailureGeneration: UInt64?
  private var presentedRevision: UInt64?
  private var queue: MTLCommandQueue?
  private var yuvPipeline: MTLRenderPipelineState?
  private var bgraPipeline: MTLRenderPipelineState?
  private var cursorPipeline: MTLRenderPipelineState?
  private var cache: CVMetalTextureCache?
  private let linkState = ScreenShared<(metal: AnyObject?, legacy: CADisplayLink?, driver: ScreenDisplayDriver?)>((nil, nil, nil))

  private struct VertexParams {
    var uvRect: SIMD4<Float>
    var rotation: UInt32
    var pad0: UInt32 = 0
    var pad1: UInt32 = 0
    var pad2: UInt32 = 0
  }

  private struct FragmentParams {
    var range: SIMD4<Float>
    var matrix: SIMD4<Float>
    var texSize: SIMD2<Float>
    var invTexSize: SIMD2<Float>
    var uvTexSize: SIMD2<Float>
    var invUvTexSize: SIMD2<Float>
    var sharpAmount: Float
    var sampleMode: UInt32
    var uvSampleMode: UInt32
    var pad0: UInt32 = 0
  }

  init(surface: CAMetalLayer, metrics: ScreenMetrics, picture: @escaping (CGSize) -> Void, failure: @escaping (String) -> Void) {
    self.surface = surface; self.metrics = metrics; onPicture = picture; onFailure = failure
    configureMetal()
  }

  private func configureMetal() {
    guard let device = MTLCreateSystemDefaultDevice() else { return fail(screenText(zh: "这台设备无法使用原生屏幕渲染", en: "This device can't render the screen natively", ja: "このデバイスではネイティブの画面描画を利用できません")) }
    surface.device = device
    surface.pixelFormat = .bgra8Unorm
    surface.framebufferOnly = true
    // Triple-buffered opaque swapchain paired with 2 in-flight GPU submissions prevents
    // nextDrawable() stalls on 120Hz ProMotion while keeping presentation latency bounded.
    surface.maximumDrawableCount = 3
    surface.isOpaque = true
    surface.presentsWithTransaction = false
    surface.colorspace = CGColorSpace(name: CGColorSpace.sRGB)
    queue = device.makeCommandQueue()
    CVMetalTextureCacheCreate(nil, nil, device, nil, &cache)
    do {
      let library = try device.makeLibrary(source: Self.shader, options: nil)
      func pipeline(_ fragment: String, blend: Bool) throws -> MTLRenderPipelineState {
        let descriptor = MTLRenderPipelineDescriptor()
        descriptor.vertexFunction = library.makeFunction(name: "screenVertex")
        descriptor.fragmentFunction = library.makeFunction(name: fragment)
        descriptor.colorAttachments[0].pixelFormat = .bgra8Unorm
        if blend {
          let attachment = descriptor.colorAttachments[0]!
          attachment.isBlendingEnabled = true
          attachment.sourceRGBBlendFactor = .one
          attachment.destinationRGBBlendFactor = .oneMinusSourceAlpha
          attachment.sourceAlphaBlendFactor = .one
          attachment.destinationAlphaBlendFactor = .oneMinusSourceAlpha
        }
        return try device.makeRenderPipelineState(descriptor: descriptor)
      }
      yuvPipeline = try pipeline("screenYUV", blend: false)
      bgraPipeline = try pipeline("screenBGRA", blend: false)
      cursorPipeline = try pipeline("screenRGBA", blend: true)
    } catch { fail(screenText(zh: "原生屏幕渲染初始化失败", en: "Native screen rendering couldn't start", ja: "ネイティブの画面描画を初期化できませんでした")) }
  }

  func setCursor(_ image: CGImage, size: CGSize, hotspot: CGPoint) {
    guard let device = surface.device else { return }
    let texture = try? MTKTextureLoader(device: device).newTexture(cgImage: image, options: [.SRGB: false])
    presentation.update { $0.cursor = texture; $0.cursorSize = size; $0.cursorHotspot = hotspot; $0.revision &+= 1 }
  }

  func start(fps: Int) {
    let generation = lifecycle.update { state in
      state.generation &+= 1; state.active = true
      return state.generation
    }
    worker.perform { [self] in configureDisplayLink(fps: fps, generation: generation) }
  }

  private func configureDisplayLink(fps: Int, generation: UInt64) {
    let life = lifecycle.read()
    guard life.active, life.generation == generation else { return }
    stopDisplayLink()
    // Starting a new generation can invalidate a size callback still waiting on the UI
    // thread. Redraw the retained picture without waiting for another decoded frame.
    reportedFrame = false
    dirty = true
    consecutiveDeadlineSkips = 0
    applySize(presentation.read())
    let driver = ScreenDisplayDriver(renderer: self)
    let range = CAFrameRateRange(minimum: Float(min(60, fps)), maximum: Float(fps), preferred: Float(fps))
    if #available(iOS 17.0, *) {
      let link = CAMetalDisplayLink(metalLayer: surface)
      link.preferredFrameLatency = 1
      link.preferredFrameRateRange = range
      link.delegate = driver
      link.add(to: .current, forMode: .common)
      linkState.update { $0 = (metal: link, legacy: nil, driver: driver) }
    } else {
      let link = CADisplayLink(target: driver, selector: #selector(ScreenDisplayDriver.tick(_:)))
      link.preferredFrameRateRange = range
      link.add(to: .current, forMode: .common)
      linkState.update { $0 = (metal: nil, legacy: link, driver: driver) }
    }
  }

  func pause() {
    lifecycle.update { $0.generation &+= 1; $0.active = false }
    worker.perform { [self] in
      stopDisplayLink(); _ = mailbox.take()
      consecutiveDeadlineSkips = 0
      if let cache { CVMetalTextureCacheFlush(cache, 0) }
    }
  }

  func stop() {
    lifecycle.update { $0.generation &+= 1; $0.active = false }
    worker.perform { [self] in
      stopDisplayLink(); _ = mailbox.take(); current = nil
      submittedTimestamp = nil; reportedFrame = false; presentedRevision = nil; dirty = true
      consecutiveDeadlineSkips = 0
      if let cache { CVMetalTextureCacheFlush(cache, 0) }
    }
  }

  private func stopDisplayLink() {
    let links = linkState.update { state -> (metal: AnyObject?, legacy: CADisplayLink?) in
      let current = (state.metal, state.legacy)
      state = (nil, nil, nil)
      return current
    }
    if #available(iOS 17.0, *) { (links.metal as? CAMetalDisplayLink)?.invalidate() }
    links.legacy?.invalidate()
  }

  deinit {
    lifecycle.update { $0.generation &+= 1; $0.active = false }
    let sharedLinks = linkState
    worker.stop {
      let links = sharedLinks.update { state -> (metal: AnyObject?, legacy: CADisplayLink?) in
        let current = (state.metal, state.legacy)
        state = (nil, nil, nil)
        return current
      }
      if #available(iOS 17.0, *) { (links.metal as? CAMetalDisplayLink)?.invalidate() }
      links.legacy?.invalidate()
    }
  }

  func receive(buffer: CVPixelBuffer, width: Int, height: Int, rotationStep: UInt32, timestamp: UInt32) {
    let life = lifecycle.read()
    guard life.active else { return }
    // Publish under the lifecycle lock so stop/pause cannot clear the mailbox and then
    // receive a frame whose earlier active check belonged to a previous generation.
    lifecycle.update { current in
      guard current == life else { return }
      metrics.received(timestamp)
      mailbox.put(ScreenPicture(buffer: buffer, width: width, height: height, rotationStep: rotationStep, timestamp: timestamp))
    }
  }

  func takeReplacements() -> Int { mailbox.takeReplacements() }

  fileprivate func draw(drawable supplied: CAMetalDrawable?, deadline: Double, expectedPresentation: Double? = nil) {
    let life = lifecycle.read()
    guard life.active else { return }
    let view = presentation.read()
    // Apply drawableSize BEFORE acquiring a drawable so rotation/resize never renders into a stale-sized texture.
    let targetSize = applySize(view)
    if let supplied,
       (supplied.texture.width != Int(targetSize.width) || supplied.texture.height != Int(targetSize.height)) {
      dirty = true
      return
    }
    timingLock.lock(); let cost = gpuSeconds; timingLock.unlock()
    // Gate against the GPU commit deadline (targetTimestamp), not display scanout
    // (targetPresentationTimestamp), so late submissions never miss ProMotion 120Hz VSyncs.
    // Cap consecutive skips and decay gpuSeconds on skip so a single GPU spike can never livelock.
    guard ScreenTiming.shouldSubmit(
      now: CACurrentMediaTime(),
      deadline: deadline,
      gpuSeconds: cost,
      consecutiveSkips: consecutiveDeadlineSkips
    ) else {
      consecutiveDeadlineSkips += 1
      timingLock.lock()
      gpuSeconds = ScreenTiming.decayedGpuSeconds(gpuSeconds)
      timingLock.unlock()
      metrics.missed()
      return
    }
    guard inFlight.wait(timeout: .now()) == .success else { metrics.missed(); return }
    var committed = false
    defer { if !committed { inFlight.signal() } }
    if let picture = mailbox.take() {
      current = picture
      dirty = true
    }
    dirty = dirty || presentedRevision != view.revision
    guard dirty, let picture = current, let cache, let queue,
          let command = queue.makeCommandBuffer(), let drawable = supplied ?? surface.nextDrawable() else { return }

    let rotationStep = picture.rotationStep
    let rotated = rotationStep == 1 || rotationStep == 3
    let pictureSize = CGSize(
      width: Int(rotated ? picture.height : picture.width),
      height: Int(rotated ? picture.width : picture.height)
    )
    let contentRect = view.contentRect(picture: pictureSize)
    let format = CVPixelBufferGetPixelFormatType(picture.buffer)
    let isBGRA = format == kCVPixelFormatType_32BGRA
    let is10BitBiPlanar = format == kCVPixelFormatType_444YpCbCr10BiPlanarVideoRange
      || format == kCVPixelFormatType_444YpCbCr10BiPlanarFullRange
      || format == kCVPixelFormatType_420YpCbCr10BiPlanarVideoRange
      || format == kCVPixelFormatType_420YpCbCr10BiPlanarFullRange
    let is8BitBiPlanar = format == kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange
      || format == kCVPixelFormatType_420YpCbCr8BiPlanarFullRange
      || format == kCVPixelFormatType_444YpCbCr8BiPlanarVideoRange
      || format == kCVPixelFormatType_444YpCbCr8BiPlanarFullRange
    guard isBGRA || is10BitBiPlanar || is8BitBiPlanar else {
      return fail(screenText(zh: "原生屏幕收到不支持的像素格式", en: "The screen sent an unsupported pixel format", ja: "サポートされていないピクセル形式を受信しました"), generation: life.generation)
    }

    var heldTextures: [CVMetalTexture] = []
    func texture(_ plane: Int, _ mtlFormat: MTLPixelFormat, planar: Bool) -> MTLTexture? {
      var cv: CVMetalTexture?
      let width = planar ? CVPixelBufferGetWidthOfPlane(picture.buffer, plane) : CVPixelBufferGetWidth(picture.buffer)
      let height = planar ? CVPixelBufferGetHeightOfPlane(picture.buffer, plane) : CVPixelBufferGetHeight(picture.buffer)
      guard CVMetalTextureCacheCreateTextureFromImage(nil, cache, picture.buffer, nil, mtlFormat, width, height, plane, &cv) == kCVReturnSuccess,
            let cv, let tex = CVMetalTextureGetTexture(cv) else { return nil }
      heldTextures.append(cv)
      return tex
    }

    let planar = !isBGRA
    let firstFormat: MTLPixelFormat = isBGRA ? .bgra8Unorm : (is10BitBiPlanar ? .r16Unorm : .r8Unorm)
    guard let first = texture(0, firstFormat, planar: planar),
          let pipeline = planar ? yuvPipeline : bgraPipeline else {
      return fail(screenText(zh: "屏幕纹理创建失败", en: "Couldn't create the screen texture", ja: "画面のテクスチャを作成できませんでした"), generation: life.generation)
    }
    let uv: MTLTexture? = planar ? texture(1, is10BitBiPlanar ? .rg16Unorm : .rg8Unorm, planar: true) : nil
    if planar, uv == nil {
      return fail(screenText(zh: "屏幕色彩纹理创建失败", en: "Couldn't create the screen's color texture", ja: "画面のカラーテクスチャを作成できませんでした"), generation: life.generation)
    }

    let pass = MTLRenderPassDescriptor()
    pass.colorAttachments[0].texture = drawable.texture
    pass.colorAttachments[0].loadAction = .clear
    pass.colorAttachments[0].storeAction = .store
    pass.colorAttachments[0].clearColor = MTLClearColorMake(0, 0, 0, 1)
    guard let encoder = command.makeRenderCommandEncoder(descriptor: pass) else { return }

    let drawableBounds = CGRect(
      x: 0,
      y: 0,
      width: min(16384.0, Double(drawable.texture.width)),
      height: min(16384.0, Double(drawable.texture.height))
    )
    // Clip zoomed or off-screen quads to the drawable so MTLViewport is always finite, positive, and <= 16384px.
    func clippedQuad(_ rect: CGRect, rotation: UInt32) -> (MTLViewport, VertexParams)? {
      let scale = view.scale
      guard scale.isFinite, scale > 0,
            rect.origin.x.isFinite, rect.origin.y.isFinite, rect.width.isFinite, rect.height.isFinite,
            rect.width > 0, rect.height > 0 else { return nil }
      let px = CGRect(x: rect.minX * scale, y: rect.minY * scale, width: rect.width * scale, height: rect.height * scale)
      let visible = px.intersection(drawableBounds)
      guard !visible.isNull, visible.width >= 1, visible.height >= 1 else { return nil }
      let u0 = Float((visible.minX - px.minX) / px.width)
      let v0 = Float((visible.minY - px.minY) / px.height)
      let u1 = Float((visible.maxX - px.minX) / px.width)
      let v1 = Float((visible.maxY - px.minY) / px.height)
      let vp = MTLViewport(
        originX: visible.minX,
        originY: visible.minY,
        width: min(16384.0, visible.width),
        height: min(16384.0, visible.height),
        znear: 0,
        zfar: 1
      )
      return (vp, VertexParams(uvRect: SIMD4<Float>(u0, v0, u1, v1), rotation: rotation))
    }

    if let (vp, params) = clippedQuad(contentRect, rotation: rotationStep) {
      var vertexParams = params
      encoder.setViewport(vp)
      encoder.setRenderPipelineState(pipeline)
      encoder.setVertexBytes(&vertexParams, length: MemoryLayout<VertexParams>.stride, index: 0)
      encoder.setFragmentTexture(first, index: 0)
      if let uv { encoder.setFragmentTexture(uv, index: 1) }

      let destPxW = contentRect.width * view.scale
      let destPxH = contentRect.height * view.scale
      let ratioX = pictureSize.width / max(1.0, destPxW)
      let ratioY = pictureSize.height / max(1.0, destPxH)
      let maxRatio = max(ratioX, ratioY)
      let matched = abs(destPxW - pictureSize.width) < 0.75 && abs(destPxH - pictureSize.height) < 0.75
      let sampleMode: UInt32
      let sharpAmount: Float
      if matched {
        sampleMode = 0
        sharpAmount = 0
      } else if maxRatio > 2.0 {
        sampleMode = 2
        sharpAmount = 0.12
      } else {
        sampleMode = 1
        sharpAmount = maxRatio > 1.02 ? Float(min(0.12, (maxRatio - 1.02) * 0.24)) : 0
      }

      let texW = Float(max(1, first.width))
      let texH = Float(max(1, first.height))
      let uvW = Float(max(1, uv?.width ?? first.width))
      let uvH = Float(max(1, uv?.height ?? first.height))

      let full = format == kCVPixelFormatType_420YpCbCr8BiPlanarFullRange
        || format == kCVPixelFormatType_420YpCbCr10BiPlanarFullRange
        || format == kCVPixelFormatType_444YpCbCr8BiPlanarFullRange
        || format == kCVPixelFormatType_444YpCbCr10BiPlanarFullRange
      let range: SIMD4<Float>
      if is10BitBiPlanar {
        // CoreVideo 10-bit biplanar (`x444`/`xf44`) stores 10-bit samples MSB-aligned in 16-bit
        // (`val10 << 6`, low 6 bits zero); Metal `.r16Unorm`/`.rg16Unorm` normalizes by 65535.0.
        range = SIMD4<Float>(
          full ? (65535.0 / 65472.0) : (65535.0 / 56064.0),
          full ? 0.0 : (4096.0 / 65535.0),
          full ? (65535.0 / 65472.0) : (65535.0 / 57344.0),
          32768.0 / 65535.0
        )
      } else {
        range = SIMD4<Float>(
          full ? 1.0 : (255.0 / 219.0),
          full ? 0.0 : (16.0 / 255.0),
          full ? 1.0 : (255.0 / 224.0),
          128.0 / 255.0
        )
      }

      let matrixAttachment = CVBufferCopyAttachment(picture.buffer, kCVImageBufferYCbCrMatrixKey, nil) as? String
      let matrix: SIMD4<Float>
      if matrixAttachment == (kCVImageBufferYCbCrMatrix_ITU_R_601_4 as String) {
        matrix = SIMD4<Float>(1.402, -0.344136, -0.714136, 1.772)
      } else if matrixAttachment == (kCVImageBufferYCbCrMatrix_ITU_R_2020 as String) {
        matrix = SIMD4<Float>(1.4746, -0.164553, -0.571353, 1.8814)
      } else {
        matrix = SIMD4<Float>(1.5748, -0.187324, -0.468124, 1.8556)
      }

      let uvSubsampled = planar && ((uv?.width ?? first.width) < first.width || (uv?.height ?? first.height) < first.height)
      let uvSampleMode: UInt32
      if !planar || uvSubsampled {
        // Bilinear on 4:2:0 subsampled chroma keeps GPU cost minimal without ringing.
        uvSampleMode = 3
      } else if matched {
        // Exact 1:1 4:4:4 chroma uses nearest point sampling for zero color blur.
        uvSampleMode = 0
      } else if maxRatio > 2.0 {
        uvSampleMode = 2
      } else {
        uvSampleMode = 1
      }

      var fragmentParams = FragmentParams(
        range: range,
        matrix: matrix,
        texSize: SIMD2<Float>(texW, texH),
        invTexSize: SIMD2<Float>(1.0 / texW, 1.0 / texH),
        uvTexSize: SIMD2<Float>(uvW, uvH),
        invUvTexSize: SIMD2<Float>(1.0 / uvW, 1.0 / uvH),
        sharpAmount: sharpAmount,
        sampleMode: sampleMode,
        uvSampleMode: uvSampleMode
      )
      encoder.setFragmentBytes(&fragmentParams, length: MemoryLayout<FragmentParams>.stride, index: 0)
      encoder.drawPrimitives(type: .triangleStrip, vertexStart: 0, vertexCount: 4)
    }

    if view.showsPointer, let cursorTexture = view.cursor, let cursorPipeline {
      let rect = contentRect
      let cursorRect = CGRect(
        x: rect.minX + view.pointer.x * rect.width - view.cursorHotspot.x,
        y: rect.minY + view.pointer.y * rect.height - view.cursorHotspot.y,
        width: view.cursorSize.width,
        height: view.cursorSize.height
      )
      if let (vp, params) = clippedQuad(cursorRect, rotation: 0) {
        var vertexParams = params
        encoder.setViewport(vp)
        encoder.setRenderPipelineState(cursorPipeline)
        encoder.setVertexBytes(&vertexParams, length: MemoryLayout<VertexParams>.stride, index: 0)
        encoder.setFragmentTexture(cursorTexture, index: 0)
        encoder.drawPrimitives(type: .triangleStrip, vertexStart: 0, vertexCount: 4)
      }
    }

    encoder.endEncoding()
    guard lifecycle.read() == life else { return }
    // The simulator SDK has no drawable presentation feedback. Substituting GPU completion
    // would produce a plausible but false display-latency result.
    #if !targetEnvironment(simulator)
    if submittedTimestamp != picture.timestamp, metrics.samples(picture.timestamp) {
      let submitted = CACurrentMediaTime()
      let expected = expectedPresentation ?? deadline
      drawable.addPresentedHandler { [weak self, metrics] shown in
        guard let self, self.lifecycle.read() == life else { return }
        metrics.shown(picture.timestamp, submitted: submitted, expected: expected, actual: shown.presentedTime)
      }
    }
    #endif
    command.addCompletedHandler { [weak self, inFlight, heldTextures] buffer in
      _ = heldTextures; _ = picture
      if let self, self.lifecycle.read() == life, buffer.gpuEndTime > buffer.gpuStartTime {
        self.timingLock.lock()
        self.gpuSeconds = ScreenTiming.smoothedGpuSeconds(
          current: self.gpuSeconds,
          sample: buffer.gpuEndTime - buffer.gpuStartTime
        )
        self.timingLock.unlock()
      }
      inFlight.signal()
      if buffer.status == .error {
        self?.worker.perform { [weak self] in self?.fail(screenText(zh: "屏幕渲染失败，请重新连接", en: "Screen rendering failed. Reconnect", ja: "画面の描画に失敗しました。再接続してください"), generation: life.generation) }
      }
    }
    command.present(drawable)
    command.commit()
    // Flush expired CVMetalTexture wrappers after committing so active frame bindings are never evicted early.
    framesSinceCacheFlush += 1
    if framesSinceCacheFlush >= 120 {
      framesSinceCacheFlush = 0
      CVMetalTextureCacheFlush(cache, 0)
    }
    metrics.committed()
    committed = true
    consecutiveDeadlineSkips = 0
    submittedTimestamp = picture.timestamp
    dirty = false
    presentedRevision = view.revision
    if !reportedFrame || reportedSize != pictureSize {
      reportedFrame = true
      reportedSize = pictureSize
      DispatchQueue.main.async { [weak self] in
        guard let self, self.lifecycle.read() == life else { return }
        self.onPicture(pictureSize)
      }
    }
  }

  @discardableResult
  private func applySize(_ view: ScreenPresentation) -> CGSize {
    let size = CGSize(
      width: max(1, (view.bounds.width * view.scale).rounded()),
      height: max(1, (view.bounds.height * view.scale).rounded())
    )
    if surface.drawableSize != size { surface.drawableSize = size }
    return size
  }

  private func fail(_ message: String, generation: UInt64? = nil) {
    let life = lifecycle.read()
    guard life.active, generation == nil || generation == life.generation,
          reportedFailureGeneration != life.generation else { return }
    reportedFailureGeneration = life.generation
    DispatchQueue.main.async { [weak self] in
      guard let self else { return }
      let current = self.lifecycle.read()
      guard current.active, life.generation == 0 || current == life else { return }
      self.onFailure(message)
    }
  }

  private static let shader = """
  #include <metal_stdlib>
  using namespace metal;
  struct VertexParams { float4 uvRect; uint rotation; uint pad0; uint pad1; uint pad2; };
  struct FragmentParams {
    float4 range;
    float4 matrix;
    float2 texSize;
    float2 invTexSize;
    float2 uvTexSize;
    float2 invUvTexSize;
    float sharpAmount;
    uint sampleMode;
    uint uvSampleMode;
    uint pad0;
  };
  struct V { float4 position [[position]]; float2 uv; };
  vertex V screenVertex(uint i [[vertex_id]], constant VertexParams& params [[buffer(0)]]) {
    const float2 p[4] = {float2(-1,1),float2(-1,-1),float2(1,1),float2(1,-1)};
    const float2 base[4] = {
      float2(params.uvRect.x, params.uvRect.y),
      float2(params.uvRect.x, params.uvRect.w),
      float2(params.uvRect.z, params.uvRect.y),
      float2(params.uvRect.z, params.uvRect.w)
    };
    float2 t = base[i];
    float2 uv;
    if (params.rotation == 1u) {
      uv = float2(t.y, 1.0 - t.x);
    } else if (params.rotation == 2u) {
      uv = float2(1.0 - t.x, 1.0 - t.y);
    } else if (params.rotation == 3u) {
      uv = float2(1.0 - t.y, t.x);
    } else {
      uv = t;
    }
    return {float4(p[i],0,1),uv};
  }
  static inline float4 sampleCatmullRom(texture2d<float> tex, sampler s, float2 uv, float2 texSize, float2 invTexSize) {
    float2 samplePos = uv * texSize;
    float2 texPos1 = floor(samplePos - 0.5) + 0.5;
    float2 f = samplePos - texPos1;
    float2 f2 = f * f;
    float2 f3 = f2 * f;

    float2 w0 = -0.5 * f + f2 - 0.5 * f3;
    float2 w1 = 1.0 - 2.5 * f2 + 1.5 * f3;
    float2 w2 = 0.5 * f + 2.0 * f2 - 1.5 * f3;
    float2 w3 = -0.5 * f2 + 0.5 * f3;

    float2 w12 = w1 + w2;
    float2 offset12 = w2 / max(w12, float2(1e-5));

    float2 texPos0 = (texPos1 - 1.0) * invTexSize;
    float2 texPos3 = (texPos1 + 2.0) * invTexSize;
    float2 texPos12 = (texPos1 + offset12) * invTexSize;

    float4 result = float4(0.0);
    result += tex.sample(s, float2(texPos0.x, texPos0.y)) * (w0.x * w0.y);
    result += tex.sample(s, float2(texPos12.x, texPos0.y)) * (w12.x * w0.y);
    result += tex.sample(s, float2(texPos3.x, texPos0.y)) * (w3.x * w0.y);

    result += tex.sample(s, float2(texPos0.x, texPos12.y)) * (w0.x * w12.y);
    result += tex.sample(s, float2(texPos12.x, texPos12.y)) * (w12.x * w12.y);
    result += tex.sample(s, float2(texPos3.x, texPos12.y)) * (w3.x * w12.y);

    result += tex.sample(s, float2(texPos0.x, texPos3.y)) * (w0.x * w3.y);
    result += tex.sample(s, float2(texPos12.x, texPos3.y)) * (w12.x * w3.y);
    result += tex.sample(s, float2(texPos3.x, texPos3.y)) * (w3.x * w3.y);
    return result;
  }
  static inline float4 sampleLanczosDown(texture2d<float> tex, sampler s, float2 uv, float2 duvX, float2 duvY) {
    // 4-tap separable Lanczos-2 (a=2) in destination-pixel space prevents >2x downscale shimmer.
    const float offsets[4] = {-0.75, -0.25, 0.25, 0.75};
    const float weights[4] = {-0.0625, 0.5625, 0.5625, -0.0625};
    float4 result = float4(0.0);
    for (int iy = 0; iy < 4; ++iy) {
      float4 row = float4(0.0);
      float2 baseUV = uv + duvY * offsets[iy];
      for (int ix = 0; ix < 4; ++ix) {
        row += tex.sample(s, baseUV + duvX * offsets[ix]) * weights[ix];
      }
      result += row * weights[iy];
    }
    return result;
  }
  static inline float4 sampleModeTex(
    texture2d<float> tex,
    sampler sLinear,
    sampler sNearest,
    float2 uv,
    float2 texSize,
    float2 invTexSize,
    float2 duvX,
    float2 duvY,
    uint mode
  ) {
    if (mode == 0u) {
      return tex.sample(sNearest, uv);
    } else if (mode == 2u) {
      return sampleLanczosDown(tex, sLinear, uv, duvX, duvY);
    } else if (mode == 1u) {
      return sampleCatmullRom(tex, sLinear, uv, texSize, invTexSize);
    } else {
      return tex.sample(sLinear, uv);
    }
  }
  fragment float4 screenYUV(
    V v [[stage_in]],
    texture2d<float> y [[texture(0)]],
    texture2d<float> uv [[texture(1)]],
    constant FragmentParams& p [[buffer(0)]]
  ) {
    constexpr sampler sLinear(filter::linear, address::clamp_to_edge);
    constexpr sampler sNearest(filter::nearest, address::clamp_to_edge);
    float2 duvX = dfdx(v.uv);
    float2 duvY = dfdy(v.uv);

    float rawY = sampleModeTex(y, sLinear, sNearest, v.uv, p.texSize, p.invTexSize, duvX, duvY, p.sampleMode).r;
    float l = clamp((rawY - p.range.y) * p.range.x, 0.0, 1.0);
    if (p.sharpAmount > 0.0) {
      float lN = clamp((y.sample(sLinear, v.uv - duvY).r - p.range.y) * p.range.x, 0.0, 1.0);
      float lS = clamp((y.sample(sLinear, v.uv + duvY).r - p.range.y) * p.range.x, 0.0, 1.0);
      float lW = clamp((y.sample(sLinear, v.uv - duvX).r - p.range.y) * p.range.x, 0.0, 1.0);
      float lE = clamp((y.sample(sLinear, v.uv + duvX).r - p.range.y) * p.range.x, 0.0, 1.0);
      float mn = min(l, min(min(lN, lS), min(lW, lE)));
      float mx = max(l, max(max(lN, lS), max(lW, lE)));
      float amp = sqrt(clamp(min(mn, 1.0 - mx) / max(mx, 1e-4), 0.0, 1.0));
      float w = amp * (-p.sharpAmount);
      l = clamp((l + (lN + lS + lW + lE) * w) / max(1.0 + 4.0 * w, 1e-4), mn, mx);
    }

    float2 rawUV = sampleModeTex(uv, sLinear, sNearest, v.uv, p.uvTexSize, p.invUvTexSize, duvX, duvY, p.uvSampleMode).rg;
    float2 c = (rawUV - float2(p.range.w)) * p.range.z;
    return float4(
      clamp(l + p.matrix.x * c.y, 0.0, 1.0),
      clamp(l + p.matrix.y * c.x + p.matrix.z * c.y, 0.0, 1.0),
      clamp(l + p.matrix.w * c.x, 0.0, 1.0),
      1.0
    );
  }
  fragment float4 screenBGRA(
    V v [[stage_in]],
    texture2d<float> t [[texture(0)]],
    constant FragmentParams& p [[buffer(0)]]
  ) {
    constexpr sampler sLinear(filter::linear, address::clamp_to_edge);
    constexpr sampler sNearest(filter::nearest, address::clamp_to_edge);
    float2 duvX = dfdx(v.uv);
    float2 duvY = dfdy(v.uv);
    float3 rgb = saturate(sampleModeTex(t, sLinear, sNearest, v.uv, p.texSize, p.invTexSize, duvX, duvY, p.sampleMode).rgb);
    if (p.sharpAmount > 0.0) {
      float3 n = t.sample(sLinear, v.uv - duvY).rgb;
      float3 s = t.sample(sLinear, v.uv + duvY).rgb;
      float3 w = t.sample(sLinear, v.uv - duvX).rgb;
      float3 e = t.sample(sLinear, v.uv + duvX).rgb;
      float3 mn = min(rgb, min(min(n, s), min(w, e)));
      float3 mx = max(rgb, max(max(n, s), max(w, e)));
      float3 amp = sqrt(clamp(min(mn, 1.0 - mx) / max(mx, float3(1e-4)), 0.0, 1.0));
      float3 weight = amp * (-p.sharpAmount);
      rgb = clamp((rgb + (n + s + w + e) * weight) / max(1.0 + 4.0 * weight, float3(1e-4)), mn, mx);
    }
    return float4(saturate(rgb), 1.0);
  }
  fragment float4 screenRGBA(V v [[stage_in]], texture2d<float> t [[texture(0)]]) {
    constexpr sampler s(filter::linear, address::clamp_to_edge);
    return t.sample(s, v.uv);
  }
  """
}

private final class ScreenDisplayDriver: NSObject {
  weak var renderer: ScreenMetalRenderer?
  init(renderer: ScreenMetalRenderer) { self.renderer = renderer }
  @objc func tick(_ link: CADisplayLink) { renderer?.draw(drawable: nil, deadline: link.targetTimestamp) }
}

@available(iOS 17.0, *)
extension ScreenDisplayDriver: CAMetalDisplayLinkDelegate {
  func metalDisplayLink(_ link: CAMetalDisplayLink, needsUpdate update: CAMetalDisplayLink.Update) {
    renderer?.draw(drawable: update.drawable, deadline: update.targetTimestamp, expectedPresentation: update.targetPresentationTimestamp)
  }
}
