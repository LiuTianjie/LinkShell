import AppKit
@preconcurrency @testable import LinkShellScreen
import Metal
import QuartzCore
import XCTest
@testable import LinkShell

final class DesktopScreenSurfaceTests: XCTestCase {
  func testAspectFitPreservesLetterboxingInOffsetBounds() {
    let bounds = CGRect(x: 30, y: 70, width: 800, height: 600)
    let fitted = DesktopScreenGeometry.fittedRect(picture: CGSize(width: 1920, height: 1080), in: bounds)
    XCTAssertEqual(fitted, CGRect(x: 30, y: 145, width: 800, height: 450))
  }

  func testPortraitPictureFitsWithSideBars() {
    let fitted = DesktopScreenGeometry.fittedRect(
      picture: CGSize(width: 1080, height: 1920),
      in: CGRect(x: 10, y: 20, width: 800, height: 600)
    )
    XCTAssertEqual(fitted, CGRect(x: 241.25, y: 20, width: 337.5, height: 600))
  }

  func testPointerMapsToPictureRatherThanWholeView() throws {
    let picture = CGSize(width: 1920, height: 1080)
    let bounds = CGRect(x: 30, y: 70, width: 800, height: 600)
    let point = try XCTUnwrap(DesktopScreenGeometry.normalizedPoint(
      CGPoint(x: 230, y: 482.5), picture: picture, bounds: bounds
    ))
    XCTAssertEqual(point.x, 0.25, accuracy: 0.000_001)
    XCTAssertEqual(point.y, 0.75, accuracy: 0.000_001)
    XCTAssertEqual(DesktopScreenGeometry.normalizedPoint(CGPoint(x: 30, y: 145), picture: picture, bounds: bounds), .zero)
    XCTAssertEqual(DesktopScreenGeometry.normalizedPoint(CGPoint(x: 830, y: 595), picture: picture, bounds: bounds), CGPoint(x: 1, y: 1))
    XCTAssertNil(DesktopScreenGeometry.normalizedPoint(CGPoint(x: 430, y: 100), picture: picture, bounds: bounds))
    XCTAssertNil(DesktopScreenGeometry.normalizedPoint(CGPoint(x: 430, y: 650), picture: picture, bounds: bounds))
  }

  func testDraggingOutsidePictureClampsToNearestEdge() throws {
    let picture = CGSize(width: 1080, height: 1920)
    let bounds = CGRect(x: 10, y: 20, width: 800, height: 600)
    let upperLeft = try XCTUnwrap(DesktopScreenGeometry.normalizedPoint(
      CGPoint(x: 10, y: -40), picture: picture, bounds: bounds, clamp: true
    ))
    let lowerRight = try XCTUnwrap(DesktopScreenGeometry.normalizedPoint(
      CGPoint(x: 900, y: 700), picture: picture, bounds: bounds, clamp: true
    ))
    XCTAssertEqual(upperLeft, .zero)
    XCTAssertEqual(lowerRight, CGPoint(x: 1, y: 1))
    XCTAssertNil(DesktopScreenGeometry.normalizedPoint(CGPoint(x: 10, y: 320), picture: picture, bounds: bounds))
  }

  func testMissingPictureOrLayoutCannotProduceRemoteCoordinates() {
    let bounds = CGRect(x: 0, y: 0, width: 800, height: 600)
    for picture in [CGSize.zero, CGSize(width: 1920, height: 0), CGSize(width: -1, height: 1080)] {
      XCTAssertEqual(DesktopScreenGeometry.fittedRect(picture: picture, in: bounds), .zero)
      XCTAssertNil(DesktopScreenGeometry.normalizedPoint(CGPoint(x: 40, y: 40), picture: picture, bounds: bounds, clamp: true))
    }
    XCTAssertNil(DesktopScreenGeometry.normalizedPoint(
      .zero, picture: CGSize(width: 1920, height: 1080), bounds: .zero, clamp: true
    ))
  }

  func testFixedKeysDoNotDependOnCharactersOrKeyboardLayout() {
    let keys: [(UInt16, String)] = [
      (36, "return"), (76, "return"), (48, "tab"), (49, "space"), (51, "backspace"), (53, "escape"),
      (123, "left"), (124, "right"), (125, "down"), (126, "up"),
      (117, "delete"), (115, "home"), (119, "end"), (116, "pageup"), (121, "pagedown"),
      (122, "f1"), (120, "f2"), (99, "f3"), (118, "f4"), (96, "f5"), (97, "f6"),
      (98, "f7"), (100, "f8"), (101, "f9"), (109, "f10"), (103, "f11"), (111, "f12"),
    ]
    for (code, expected) in keys {
      XCTAssertEqual(DesktopScreenInput.key(code: code, characters: nil), expected, "key code \(code)")
      XCTAssertEqual(DesktopScreenInput.key(code: code, characters: "x"), expected, "fixed code \(code) overrides characters")
    }
  }

  func testCharacterShortcutsUseTheActiveKeyboardLayout() {
    XCTAssertEqual(DesktopScreenInput.key(code: 0, characters: "Q"), "q")
    XCTAssertEqual(DesktopScreenInput.key(code: 24, characters: "+"), "+")
    XCTAssertNil(DesktopScreenInput.key(code: UInt16.max, characters: nil))
    XCTAssertNil(DesktopScreenInput.key(code: UInt16.max, characters: ""))
  }

  func testOnlyProtocolModifiersAreForwarded() {
    XCTAssertEqual(Set(DesktopScreenInput.modifiers([.command, .shift, .option, .control])), Set(["cmd", "shift", "alt", "ctrl"]))
    XCTAssertEqual(DesktopScreenInput.modifiers([.capsLock, .function, .numericPad]), [])
    XCTAssertEqual(DesktopScreenInput.modifiers([.command, .capsLock, .function]), ["cmd"])
  }

  func testPastedLineEndingsAndTabsBecomeOrderedKeyCommands() {
    let commands = DesktopScreenInput.textCommands("第一行\r\n\tsecond\n\rthird\t")
    XCTAssertEqual(commands.map(commandDescription), [
      "text:第一行", "key:return", "key:tab", "text:second", "key:return", "key:return", "text:third", "key:tab",
    ])
    XCTAssertTrue(DesktopScreenInput.textCommands("").isEmpty)
    XCTAssertEqual(DesktopScreenInput.textCommands("\n\n").map(commandDescription), ["key:return", "key:return"])
  }

  func testUnicodeTextIsSplitAt768ByteUTF8LimitWithoutLosingScalars() throws {
    let text = String(repeating: "中", count: 600) + "😀" + String(repeating: "👩🏽‍💻", count: 120)
    let commands = DesktopScreenInput.textCommands(text)
    XCTAssertGreaterThan(commands.count, 3)
    let pieces = try commands.map { command -> String in
      XCTAssertEqual(command["t"] as? String, "text")
      let piece = try XCTUnwrap(command["s"] as? String)
      XCTAssertTrue((1...DesktopScreenInput.maxTextChunkUTF8Bytes).contains(piece.utf8.count),
        "Chunk exceeded 768 UTF-8 bytes: \(piece.utf8.count)")
      XCTAssertNotNil(NativeCompactInput.pack(command: command), "Every text chunk must fit NativeCompactInput 800B wire cap")
      XCTAssertNotNil(InputEvent(json: try JSONSerialization.data(withJSONObject: command)))
      return piece
    }
    XCTAssertEqual(pieces.joined(), text)
    XCTAssertFalse(pieces.contains { $0.contains("\u{FFFD}") }, "A surrogate pair must never be split into replacement characters")
  }

  func testExactTextLimitDoesNotEmitAnEmptyTrailingCommand() {
    // 192 four-byte emoji = exact 768 UTF-8 bytes -> single command, no trailing empty command.
    let text = String(repeating: "😀", count: 192)
    XCTAssertEqual(text.utf8.count, DesktopScreenInput.maxTextChunkUTF8Bytes)
    XCTAssertEqual(DesktopScreenInput.textCommands(text).map(commandDescription), ["text:" + text])
  }

  func testSingleLargeGraphemeStillRespectsThe768ByteUTF8TextCommandLimit() throws {
    let text = "a" + String(repeating: "\u{0301}", count: 1200)
    XCTAssertEqual(text.count, 1, "An extended grapheme can exceed the entire wire payload limit")
    let commands = DesktopScreenInput.textCommands(text)
    let pieces = try commands.map { command -> String in
      let piece = try XCTUnwrap(command["s"] as? String)
      XCTAssertTrue((1...DesktopScreenInput.maxTextChunkUTF8Bytes).contains(piece.utf8.count))
      XCTAssertNotNil(NativeCompactInput.pack(command: command))
      XCTAssertNotNil(InputEvent(json: try JSONSerialization.data(withJSONObject: command)))
      return piece
    }
    XCTAssertGreaterThan(pieces.count, 1)
    XCTAssertEqual(pieces.joined(), text)
  }

  func testFullScreenTopEdgeSnapReachesRemoteMenuBarAcrossNarrowLetterbox() throws {
    // 16:9 remote Mac (1920x1080) inside a 14" MacBook Pro full-screen stage (1512x982 -> top letterbox ~65.8pt).
    let picture = CGSize(width: 1920, height: 1080)
    let bounds = CGRect(x: 0, y: 0, width: 1512, height: 982)
    XCTAssertNil(DesktopScreenGeometry.stagePoint(CGPoint(x: 1380, y: 0), picture: picture, bounds: bounds))
    let snapped = try XCTUnwrap(DesktopScreenGeometry.stagePoint(
      CGPoint(x: 1380, y: 0), picture: picture, bounds: bounds, topEdgeSnap: true
    ))
    XCTAssertEqual(snapped.x, 1380 / 1512, accuracy: 0.000_01)
    XCTAssertEqual(snapped.y, 0)

    // Large vertical letterboxing (> 96pt, e.g. square/portrait container) does not snap distant blank space.
    let tallBounds = CGRect(x: 0, y: 0, width: 1000, height: 1000)
    XCTAssertNil(DesktopScreenGeometry.stagePoint(CGPoint(x: 500, y: 10), picture: picture, bounds: tallBounds, topEdgeSnap: true))
  }

  func testFullScreenExitBarLeavesMacMenuAndStatusBarClear() {
    let bounds = CGRect(x: 0, y: 0, width: 1512, height: 982)
    let barFrame = CGRect(x: 696, y: 10, width: 120, height: 34)
    // Left Apple/App menus and right NSStatusBar items at y = 0..24 never reveal the exit bar.
    XCTAssertFalse(DesktopFullScreenBar.shouldReveal(point: CGPoint(x: 24, y: 0), in: bounds, barFrame: barFrame, barShown: false))
    XCTAssertFalse(DesktopFullScreenBar.shouldReveal(point: CGPoint(x: 220, y: 12), in: bounds, barFrame: barFrame, barShown: false))
    XCTAssertFalse(DesktopFullScreenBar.shouldReveal(point: CGPoint(x: 1360, y: 0), in: bounds, barFrame: barFrame, barShown: false))
    XCTAssertFalse(DesktopFullScreenBar.shouldReveal(point: CGPoint(x: 1480, y: 14), in: bounds, barFrame: barFrame, barShown: false))
    // Deliberate touch in the top-center pull zone (360x22pt) reveals it, and hovering the visible bar retains it.
    XCTAssertTrue(DesktopFullScreenBar.shouldReveal(point: CGPoint(x: 756, y: 2), in: bounds, barFrame: barFrame, barShown: false))
    XCTAssertTrue(DesktopFullScreenBar.shouldReveal(point: CGPoint(x: 756, y: 18), in: bounds, barFrame: barFrame, barShown: false))
    XCTAssertFalse(DesktopFullScreenBar.shouldReveal(point: CGPoint(x: 756, y: 28), in: bounds, barFrame: barFrame, barShown: false))
    XCTAssertTrue(DesktopFullScreenBar.shouldReveal(point: CGPoint(x: 756, y: 24), in: bounds, barFrame: barFrame, barShown: true))
  }

  @MainActor
  func testFullScreenOverlayAutoRevealsAndShowsPersistentHandleWhenCollapsed() {
    let container = DesktopScreenClipView(frame: CGRect(x: 0, y: 0, width: 1512, height: 982))
    var exited = 0
    let overlay = DesktopFullScreenOverlay { exited += 1 }
    overlay.attach(to: container)
    defer { overlay.detach() }

    XCTAssertTrue(overlay.bar.isRevealed, "Auto-reveals exit bar on full-screen entry")
    XCTAssertTrue(overlay.handle.isHidden, "Persistent handle hides while exit bar is revealed")

    overlay.bar.reveal(false)
    XCTAssertFalse(overlay.bar.isRevealed)
    XCTAssertFalse(overlay.handle.isHidden, "Persistent translucent floating capsule appears when exit menu collapses")
    XCTAssertEqual(overlay.handle.alphaValue, DesktopFullScreenHandle.restingAlpha, accuracy: 0.001)
    XCTAssertEqual(overlay.handle.frame.minY, DesktopFullScreenHandle.topOffset, accuracy: 0.5)
    XCTAssertEqual(overlay.handle.frame.height, DesktopFullScreenHandle.height, accuracy: 0.5)
    XCTAssertGreaterThanOrEqual(overlay.handle.frame.width, 104)
    XCTAssertEqual(overlay.handle.frame.midX, container.bounds.midX, accuracy: 1.0)

    overlay.triggerHandle()
    XCTAssertTrue(overlay.bar.isRevealed, "Hovering or clicking the floating capsule reveals the full menu bar")
    XCTAssertTrue(overlay.handle.isHidden)
    overlay.bar.onExit?()
    XCTAssertEqual(exited, 1)
  }

  func testSurfaceAlwaysInterceptsCtrlCmdFAndWatchOnlyEscapeWithoutForwardingToRemote() throws {
    let surface = DesktopScreenSurface(frame: CGRect(x: 0, y: 0, width: 1280, height: 800))
    defer { surface.stop() }
    var forwarded: [[String: Any]] = []
    var exitCount = 0
    surface.onInput = { command, _ in forwarded.append(command) }
    surface.onExitFullScreen = { exitCount += 1 }
    surface.fullScreen = true
    surface.controlEnabled = true

    let ctrlCmdF = try XCTUnwrap(NSEvent.keyEvent(
      with: .keyDown,
      location: .zero,
      modifierFlags: [.command, .control],
      timestamp: 0,
      windowNumber: 0,
      context: nil,
      characters: "\u{06}",
      charactersIgnoringModifiers: "f",
      isARepeat: false,
      keyCode: 3
    ))
    XCTAssertTrue(surface.performKeyEquivalent(with: ctrlCmdF))
    surface.keyDown(with: ctrlCmdF)
    XCTAssertEqual(exitCount, 2, "⌃⌘F exits full screen from both performKeyEquivalent and keyDown even while controlling remote Mac")
    XCTAssertTrue(forwarded.isEmpty, "⌃⌘F must never be sent to the remote Mac")

    let escape = try XCTUnwrap(NSEvent.keyEvent(
      with: .keyDown,
      location: .zero,
      modifierFlags: [],
      timestamp: 0,
      windowNumber: 0,
      context: nil,
      characters: "\u{1b}",
      charactersIgnoringModifiers: "\u{1b}",
      isARepeat: false,
      keyCode: 53
    ))
    surface.controlEnabled = false
    XCTAssertTrue(surface.acceptsFirstResponder, "Full-screen stage stays focusable when remote control is off")
    XCTAssertTrue(surface.performKeyEquivalent(with: escape))
    surface.keyDown(with: escape)
    surface.cancelOperation(nil)
    XCTAssertEqual(exitCount, 5, "Escape exits full screen whenever remote control is disabled")
    XCTAssertTrue(forwarded.isEmpty)
  }

  @MainActor
  func testClipViewCutoutsPunchTopAlignedHolesAndPassPointerEventsToChromium() {
    final class FlippedHostView: NSView { override var isFlipped: Bool { true } }
    for host in [NSView(frame: CGRect(x: 0, y: 0, width: 1200, height: 800)), FlippedHostView(frame: CGRect(x: 0, y: 0, width: 1200, height: 800))] {
      let cssStage = CGRect(x: 240, y: 42, width: 960, height: 758)
      let stageInHost = CGRect(
        x: cssStage.minX,
        y: host.isFlipped ? cssStage.minY : host.bounds.height - cssStage.maxY,
        width: cssStage.width,
        height: cssStage.height
      )
      let clip = DesktopScreenClipView(frame: stageInHost)
      let surface = DesktopScreenSurface(frame: clip.bounds)
      defer { surface.stop() }
      clip.addSubview(surface)
      host.addSubview(clip)

      // Hole at CSS (700, 48, 220, 260) -> 6pt from top of stage (y = 6..266 in 758pt-tall clip).
      let holeCSS = DesktopScreenHole(rect: CGRect(x: 700, y: 48, width: 220, height: 260), radius: 12)
      clip.applyCutouts([holeCSS], in: host)
      XCTAssertEqual(clip.holesInBounds, [DesktopScreenHole(rect: CGRect(x: 460, y: 6, width: 220, height: 260), radius: 12)])
      XCTAssertNotNil(clip.layer?.mask as? CAShapeLayer)

      // Verify actual Core Animation composited pixel alpha inside a real NSWindow so vertical flip can never invert the cutout.
      let window = NSWindow(
        contentRect: host.bounds,
        styleMask: [.borderless],
        backing: .buffered,
        defer: false
      )
      window.contentView = host
      clip.layer?.backgroundColor = NSColor.white.cgColor
      host.layoutSubtreeIfNeeded()
      if let rep = clip.bitmapImageRepForCachingDisplay(in: clip.bounds) {
        clip.cacheDisplay(in: clip.bounds, to: rep)
        // NSBitmapImageRep(colorAtX:y:) addresses backing pixels (2x on Retina displays), not points.
        let scaleX = CGFloat(rep.pixelsWide) / clip.bounds.width
        let scaleY = CGFloat(rep.pixelsHigh) / clip.bounds.height
        let alphaAt = { (x: CGFloat, y: CGFloat) -> CGFloat? in
          rep.colorAt(x: Int((x * scaleX).rounded()), y: Int((y * scaleY).rounded()))?.alphaComponent
        }
        let topCutoutAlpha = alphaAt(560, 80) ?? 1
        let bottomSolidAlpha = alphaAt(560, 650) ?? 0
        XCTAssertLessThan(topCutoutAlpha, 0.05, "Top popover hole (y=80 from top) must be masked transparent (host.isFlipped=\(host.isFlipped))")
        XCTAssertGreaterThan(bottomSolidAlpha, 0.95, "Bottom stage outside hole (y=650 from top) must stay opaque (host.isFlipped=\(host.isFlipped))")
      }

      let hostPoint = { (cssX: CGFloat, cssY: CGFloat) -> CGPoint in
        CGPoint(x: cssX, y: host.isFlipped ? cssY : host.bounds.height - cssY)
      }

      // Inside cutout hole -> nil (falls through to Chromium). Outside hole -> hits DesktopScreenSurface.
      XCTAssertNil(clip.hitTest(hostPoint(800, 100)))
      XCTAssertTrue(clip.hitTest(hostPoint(400, 300)) === surface)

      // While an overlay is open, outside clicks ALSO fall through to Chromium for Popover light-dismiss.
      clip.overlayOpen = true
      XCTAssertNil(clip.hitTest(hostPoint(400, 300)))

      // Native fullscreen floating capsule/exit bar remains clickable even while overlayOpen is true.
      let overlay = DesktopFullScreenOverlay {}
      overlay.attach(to: clip)
      overlay.bar.reveal(false)
      let handlePointInHost = hostPoint(240 + 480, 42 + 18)
      XCTAssertTrue(clip.hitTest(handlePointInHost) === overlay.handle)
      overlay.detach()

      // Overlapping & nested holes (e.g. popover + an open `<select>` picker extending below it,
      // or a picker fully inside the popover) must all stay transparent without `.evenOdd` inversion.
      let pickerBelowPopoverCSS = DesktopScreenHole(rect: CGRect(x: 713, y: 298, width: 194, height: 90), radius: 10)
      let nestedPickerCSS = DesktopScreenHole(rect: CGRect(x: 713, y: 90, width: 194, height: 80), radius: 10)
      clip.applyCutouts([holeCSS, pickerBelowPopoverCSS, nestedPickerCSS], in: host)
      host.layoutSubtreeIfNeeded()
      if let rep = clip.bitmapImageRepForCachingDisplay(in: clip.bounds) {
        clip.cacheDisplay(in: clip.bounds, to: rep)
        let scaleX = CGFloat(rep.pixelsWide) / clip.bounds.width
        let scaleY = CGFloat(rep.pixelsHigh) / clip.bounds.height
        let alphaAt = { (x: CGFloat, y: CGFloat) -> CGFloat? in
          rep.colorAt(x: Int((x * scaleX).rounded()), y: Int((y * scaleY).rounded()))?.alphaComponent
        }
        // Nested hole center: CSS (810, 130) -> clip (570, 88)
        let nestedAlpha = alphaAt(570, 88) ?? 1
        // Overlap between popover (y=48..308) and picker (y=298..388): CSS (810, 303) -> clip (570, 261)
        let overlapAlpha = alphaAt(570, 261) ?? 1
        // Picker below popover: CSS (810, 360) -> clip (570, 318)
        let belowPopoverAlpha = alphaAt(570, 318) ?? 1
        // Outside all holes: CSS (810, 600) -> clip (570, 558)
        let outsideAlpha = alphaAt(570, 558) ?? 0
        XCTAssertLessThan(nestedAlpha, 0.05, "Nested cutout inside popover must stay transparent")
        XCTAssertLessThan(overlapAlpha, 0.05, "Overlap between popover and select picker must stay transparent")
        XCTAssertLessThan(belowPopoverAlpha, 0.05, "Select picker extending below popover must be cut out transparent")
        XCTAssertGreaterThan(outsideAlpha, 0.95, "Stage outside all cutouts must stay opaque")
      }

      // Clearing cutouts removes the mask cleanly.
      clip.overlayOpen = false
      clip.applyCutouts([], in: host)
      XCTAssertNil(clip.layer?.mask)
      XCTAssertTrue(clip.hitTest(hostPoint(800, 100)) === surface)
    }
  }

  func testControlMouseDeltaPreservesTopEdgeUpwardPressure() {
    let bounds = CGRect(x: 0, y: 0, width: 1920, height: 1080)
    // Sliding along or arriving at y = 0 carries negative dy so remote full-screen Mac menu bars reveal.
    let topSlide = Control.mouseDelta(from: CGPoint(x: 1300, y: 0), to: CGPoint(x: 1360, y: 0), bounds: bounds, dragging: false)
    XCTAssertEqual(topSlide.dx, 60)
    XCTAssertEqual(topSlide.dy, -1)

    let subPixelArrival = Control.mouseDelta(from: CGPoint(x: 40, y: 0.4), to: CGPoint(x: 40, y: 0), bounds: bounds, dragging: false)
    XCTAssertEqual(subPixelArrival.dy, -1)

    // Dragging at the top edge keeps geometric delta without inventing upward pressure.
    let dragTop = Control.mouseDelta(from: CGPoint(x: 200, y: 0), to: CGPoint(x: 240, y: 0), bounds: bounds, dragging: true)
    XCTAssertEqual(dragTop.dx, 40)
    XCTAssertEqual(dragTop.dy, 0)
  }

  func testRotatedDisplayResolvesEffectivePortraitPixelSizeAndScale() {
    // 4K 3840x2160 monitor rotated 90° at 2x HiDPI: CGDisplayBounds is portrait (1080x1920)
    // while CGDisplayCopyDisplayMode still reports native panel pixels (3840x2160).
    let portraitBounds = CGRect(x: 0, y: 0, width: 1080, height: 1920)
    let rotated = Display.effectivePixelSize(
      bounds: portraitBounds,
      modePixelWidth: 3840,
      modePixelHeight: 2160,
      rotation: 90
    )
    XCTAssertEqual(rotated.width, 2160)
    XCTAssertEqual(rotated.height, 3840)

    let display = Display(id: 1, bounds: portraitBounds, pixelWidth: rotated.width, pixelHeight: rotated.height)
    XCTAssertEqual(display.scale, 2.0, accuracy: 0.001)
    let picture = display.pictureSize(maxWidth: 1080)
    XCTAssertEqual(picture.width, 1080)
    XCTAssertEqual(picture.height, 1920)

    // Already-rotated mode dimensions must not be double-swapped.
    let alreadyPortrait = Display.effectivePixelSize(
      bounds: portraitBounds,
      modePixelWidth: 2160,
      modePixelHeight: 3840,
      rotation: 270
    )
    XCTAssertEqual(alreadyPortrait.width, 2160)
    XCTAssertEqual(alreadyPortrait.height, 3840)

    // Normal landscape monitor remains untouched.
    let landscape = Display.effectivePixelSize(
      bounds: CGRect(x: 0, y: 0, width: 1920, height: 1080),
      modePixelWidth: 3840,
      modePixelHeight: 2160,
      rotation: 0
    )
    XCTAssertEqual(landscape.width, 3840)
    XCTAssertEqual(landscape.height, 2160)
  }

  func testReleaseHeldInputsClearsPendingWindowDragState() throws {
    let surface = DesktopScreenSurface(frame: CGRect(x: 0, y: 0, width: 800, height: 600))
    defer { surface.stop() }
    var inputs: [[String: Any]] = []
    surface.onInput = { command, _ in inputs.append(command) }
    surface.controlEnabled = true
    surface.shouldDragWindow = { _ in true }

    let down = try XCTUnwrap(NSEvent.mouseEvent(
      with: .leftMouseDown,
      location: CGPoint(x: 100, y: 20),
      modifierFlags: [],
      timestamp: 0,
      windowNumber: 0,
      context: nil,
      eventNumber: 1,
      clickCount: 1,
      pressure: 1
    ))
    let up = try XCTUnwrap(NSEvent.mouseEvent(
      with: .leftMouseUp,
      location: CGPoint(x: 100, y: 20),
      modifierFlags: [],
      timestamp: 0.1,
      windowNumber: 0,
      context: nil,
      eventNumber: 2,
      clickCount: 1,
      pressure: 0
    ))

    surface.mouseDown(with: down)
    surface.releaseHeldInputs()
    surface.mouseUp(with: up)
    XCTAssertTrue(inputs.isEmpty, "Releasing input while a window drag is pending must clear downEvent so mouseUp never synthesizes a stale click")
  }

  @MainActor
  func testFullScreenOverlayDeinitCleansUpWithoutExplicitDetach() {
    let container = DesktopScreenClipView(frame: CGRect(x: 0, y: 0, width: 1280, height: 800))
    weak var weakOverlay: DesktopFullScreenOverlay?
    autoreleasepool {
      let overlay = DesktopFullScreenOverlay {}
      weakOverlay = overlay
      overlay.attach(to: container)
      overlay.bar.removeFromSuperview()
      overlay.handle.removeFromSuperview()
    }
    XCTAssertNil(weakOverlay, "Overlay must deallocate cleanly and remove its local NSEvent monitor in deinit")
  }

  func testDesktopMediaPipeSurvivesBrokenPipeDuringRapidSwitch() throws {
    let pipe = Pipe()
    let mediaPipe = DesktopMediaPipe(output: pipe.fileHandleForWriting)
    try pipe.fileHandleForReading.close()
    let group = DispatchGroup()
    for index in 0..<64 {
      group.enter()
      DispatchQueue.global(qos: .userInteractive).async {
        mediaPipe.send(["type": "release", "token": index])
        group.leave()
      }
    }
    XCTAssertEqual(group.wait(timeout: .now() + 5), .success)
    mediaPipe.close()
  }

  @MainActor
  func testSurfaceStopAndDeallocUnderConcurrentBackgroundFrameDelivery() throws {
    var pixelBuffer: CVPixelBuffer?
    let attrs: [String: Any] = [
      kCVPixelBufferIOSurfacePropertiesKey as String: [:],
      kCVPixelBufferMetalCompatibilityKey as String: true,
    ]
    let status = CVPixelBufferCreate(
      nil, 64, 64, kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange, attrs as CFDictionary, &pixelBuffer
    )
    XCTAssertEqual(status, kCVReturnSuccess)
    let buffer = try XCTUnwrap(pixelBuffer)
    let ioSurface = try XCTUnwrap(CVPixelBufferGetIOSurface(buffer)?.takeUnretainedValue())
    let metadata = DesktopScreenFrame(
      buffer: buffer, width: 64, height: 64, rotation: 0, crop: CGRect(x: 0, y: 0, width: 64, height: 64)
    ).metadata

    for _ in 0..<8 {
      weak var weakSurface: DesktopScreenSurface?
      var sink: DesktopScreenFrameSink?
      autoreleasepool {
        let surface = DesktopScreenSurface(frame: CGRect(x: 0, y: 0, width: 320, height: 180))
        weakSurface = surface
        sink = surface.frameSink
        surface.onInput = { _, _ in }
        surface.onFirstFrame = {}
        surface.onFailure = { _ in }
        let group = DispatchGroup()
        for _ in 0..<24 {
          group.enter()
          DispatchQueue.global(qos: .userInteractive).async { [sink] in
            if let frame = DesktopScreenFrame.importSurface(ioSurface, metadata: metadata, release: {}) {
              sink?.receive(frame)
            }
            group.leave()
          }
        }
        surface.stop()
        XCTAssertEqual(group.wait(timeout: .now() + 5), .success)
      }
      // Even while a background caller still holds `frameSink`, the AppKit NSView must deallocate on main.
      XCTAssertNil(weakSurface, "DesktopScreenSurface NSView must not be retained by non-AppKit frameSink after stop()")
      sink = nil
    }
  }

  @MainActor
  func testMetalDisplayLinkNeverCallsNextDrawableAcrossResizeFreezeResetAndDeactivate() throws {
    var pixelBuffer: CVPixelBuffer?
    let attrs: [String: Any] = [
      kCVPixelBufferIOSurfacePropertiesKey as String: [:],
      kCVPixelBufferMetalCompatibilityKey as String: true,
    ]
    XCTAssertEqual(
      CVPixelBufferCreate(nil, 128, 72, kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange, attrs as CFDictionary, &pixelBuffer),
      kCVReturnSuccess
    )
    let buffer = try XCTUnwrap(pixelBuffer)
    let makeFrame = {
      DesktopScreenFrame(buffer: buffer, width: 128, height: 72, rotation: 0, crop: CGRect(x: 0, y: 0, width: 128, height: 72))
    }

    let window = NSWindow(
      contentRect: CGRect(x: 0, y: 0, width: 640, height: 400),
      styleMask: [.titled, .resizable],
      backing: .buffered,
      defer: false
    )
    window.isReleasedWhenClosed = false
    let surface = DesktopScreenSurface(frame: CGRect(x: 0, y: 0, width: 640, height: 400))
    defer {
      surface.stop()
      window.contentView = nil
      window.close()
    }
    var failures: [String] = []
    surface.onFailure = { failures.append($0) }
    window.contentView = surface
    surface.layoutSubtreeIfNeeded()
    surface.setActive(true)

    // Deliver frames on both standard and immediate paths while resizing the live CAMetalDisplayLink-owned layer.
    surface.receive(makeFrame())
    surface.receiveImmediate(makeFrame())
    RunLoop.main.run(until: Date().addingTimeInterval(0.03))

    for size in [CGSize(width: 960, height: 540), CGSize(width: 1280, height: 720), CGSize(width: 520, height: 360)] {
      window.setContentSize(size)
      surface.frame = CGRect(origin: .zero, size: size)
      surface.layoutSubtreeIfNeeded()
      surface.receiveImmediate(makeFrame())
      RunLoop.main.run(until: Date().addingTimeInterval(0.02))
    }

    // Freeze/unfreeze with flushPicture + resize, resetPresentation, and deactivate/reactivate must never call nextDrawable().
    surface.setPresentationFrozen(true)
    surface.frame = CGRect(x: 0, y: 0, width: 800, height: 500)
    surface.layoutSubtreeIfNeeded()
    surface.setPresentationFrozen(false, flushPicture: makeFrame())
    RunLoop.main.run(until: Date().addingTimeInterval(0.02))

    surface.resetPresentation()
    RunLoop.main.run(until: Date().addingTimeInterval(0.02))
    surface.setActive(false)
    RunLoop.main.run(until: Date().addingTimeInterval(0.02))
    surface.setActive(true)
    surface.receiveImmediate(makeFrame())
    RunLoop.main.run(until: Date().addingTimeInterval(0.02))

    XCTAssertTrue(failures.isEmpty, "Unexpected Metal surface failure: \(failures)")
  }

  func testMediaPipeFastPathsParseAndRouteReleaseMoveAndGeneralMessages() throws {
    // Boundary & malformed checks for parseFastRelease
    XCTAssertEqual(DesktopMediaPipe.parseFastRelease(Data("{\"type\":\"release\",\"token\":0}".utf8)), 0)
    XCTAssertEqual(DesktopMediaPipe.parseFastRelease(Data("{\"type\":\"release\",\"token\":18446744073709551615}".utf8)), UInt64.max)
    XCTAssertNil(DesktopMediaPipe.parseFastRelease(Data("{\"type\":\"release\",\"token\":-1}".utf8)))
    XCTAssertNil(DesktopMediaPipe.parseFastRelease(Data("{\"type\":\"release\",\"token\":99999999999999999999999}".utf8)))
    XCTAssertNil(DesktopMediaPipe.parseFastRelease(Data("{\"type\":\"release\",\"token\":}".utf8)))

    // Boundary & malformed checks for parseFastMove
    let m0 = try XCTUnwrap(DesktopMediaPipe.parseFastMove(Data("{\"type\":\"move\",\"x\":0,\"y\":1,\"r\":1}".utf8)))
    XCTAssertEqual(m0.x, 0, accuracy: 1e-6)
    XCTAssertEqual(m0.y, 1, accuracy: 1e-6)
    XCTAssertTrue(m0.replaceable)
    let m1 = try XCTUnwrap(DesktopMediaPipe.parseFastMove(Data("{\"type\":\"move\",\"x\":0.12345,\"y\":0.6789,\"r\":0}".utf8)))
    XCTAssertEqual(m1.x, 0.12345, accuracy: 1e-6)
    XCTAssertEqual(m1.y, 0.6789, accuracy: 1e-6)
    XCTAssertFalse(m1.replaceable)
    XCTAssertNil(DesktopMediaPipe.parseFastMove(Data("{\"type\":\"move\",\"x\":1.5,\"y\":0.5,\"r\":1}".utf8)))
    XCTAssertNil(DesktopMediaPipe.parseFastMove(Data("{\"type\":\"move\",\"x\":0.5,\"y\":0.5,\"r\":2}".utf8)))
    XCTAssertNil(DesktopMediaPipe.parseFastMove(Data("{\"type\":\"move\",\"x\":0.5,\"y\":0.5,\"r\":1}extra".utf8)))

    // Live Pipe round-trip verifying sendRelease, sendMove (including clamping & NaN drop), and normal JSON messages
    let pipe = Pipe()
    let writer = DesktopMediaPipe(output: pipe.fileHandleForWriting)
    let lock = NSLock()
    var releases: [UInt64] = []
    var moves: [(Double, Double, Bool)] = []
    var general: [[String: Any]] = []
    let done = expectation(description: "pipe end")

    DesktopMediaPipe.read(
      pipe.fileHandleForReading,
      onRelease: { token in lock.lock(); releases.append(token); lock.unlock() },
      onMove: { x, y, r in lock.lock(); moves.append((x, y, r)); lock.unlock() },
      each: { msg in lock.lock(); general.append(msg); lock.unlock() },
      end: { done.fulfill() }
    )

    writer.sendRelease(42)
    writer.sendMove(x: 0.25, y: 0.75, replaceable: true)
    writer.sendMove(x: -0.2, y: 1.4, replaceable: false)
    writer.sendMove(x: Double.nan, y: 0.5, replaceable: true) // ignored
    writer.send(["type": "control", "enabled": true])
    writer.close()

    wait(for: [done], timeout: 3.0)
    try? pipe.fileHandleForReading.close()

    lock.lock()
    defer { lock.unlock() }
    XCTAssertEqual(releases, [42])
    XCTAssertEqual(moves.count, 2)
    XCTAssertEqual(moves[0].0, 0.25, accuracy: 1e-5)
    XCTAssertEqual(moves[0].1, 0.75, accuracy: 1e-5)
    XCTAssertTrue(moves[0].2)
    XCTAssertEqual(moves[1].0, 0, accuracy: 1e-5)
    XCTAssertEqual(moves[1].1, 1, accuracy: 1e-5)
    XCTAssertFalse(moves[1].2)
    XCTAssertEqual(general.count, 1)
    XCTAssertEqual(general[0]["type"] as? String, "control")
  }

  func testMachFramePortTransfersTrimmedBinaryAndLegacyMetadata() throws {
    var pixelBuffer: CVPixelBuffer?
    let attrs: [String: Any] = [
      kCVPixelBufferIOSurfacePropertiesKey as String: [:],
      kCVPixelBufferMetalCompatibilityKey as String: true,
    ]
    XCTAssertEqual(
      CVPixelBufferCreate(nil, 128, 72, kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange, attrs as CFDictionary, &pixelBuffer),
      kCVReturnSuccess
    )
    let buffer = try XCTUnwrap(pixelBuffer)
    let surface = try XCTUnwrap(CVPixelBufferGetIOSurface(buffer)?.takeUnretainedValue())

    let receiver = try XCTUnwrap(DesktopFramePort(receiver: true))
    let sender = try XCTUnwrap(DesktopFramePort(name: receiver.name, receiver: false))
    defer { sender.stop(); receiver.stop() }

    let expectedBinary = DesktopScreenFrame(
      buffer: buffer, width: 128, height: 72, rotation: 90, crop: CGRect(x: 4, y: 8, width: 120, height: 60)
    ).metadata
    XCTAssertEqual(expectedBinary.count, 20, "Binary LSF1 metadata must stay compact")
    let expectedJson = Data("{\"w\":128,\"h\":72,\"r\":0,\"cx\":0,\"cy\":0,\"cw\":128,\"ch\":72}".utf8)

    let gotTwo = expectation(description: "received two Mach frames")
    gotTwo.expectedFulfillmentCount = 2
    let lock = NSLock()
    var received: [(UInt64, Data, Bool)] = []
    receiver.receive(child: getpid()) { ioSurface, token, metadata in
      lock.lock()
      received.append((token, metadata, ioSurface != nil))
      lock.unlock()
      gotTwo.fulfill()
    }

    XCTAssertTrue(sender.send(surface, token: 101, metadata: expectedBinary))
    XCTAssertTrue(sender.send(surface, token: 102, metadata: expectedJson))
    wait(for: [gotTwo], timeout: 3.0)

    lock.lock()
    defer { lock.unlock() }
    XCTAssertEqual(received.count, 2)
    XCTAssertEqual(received[0].0, 101)
    XCTAssertEqual(received[0].1, expectedBinary)
    XCTAssertTrue(received[0].2)
    XCTAssertEqual(received[1].0, 102)
    XCTAssertEqual(received[1].1, expectedJson)
    XCTAssertTrue(received[1].2)
  }

  @MainActor
  func testDragMovesCoalesceAndFlushFinalPositionBeforeMouseUp() throws {
    var pixelBuffer: CVPixelBuffer?
    let attrs: [String: Any] = [
      kCVPixelBufferIOSurfacePropertiesKey as String: [:],
      kCVPixelBufferMetalCompatibilityKey as String: true,
    ]
    XCTAssertEqual(
      CVPixelBufferCreate(nil, 800, 600, kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange, attrs as CFDictionary, &pixelBuffer),
      kCVReturnSuccess
    )
    let buffer = try XCTUnwrap(pixelBuffer)

    let window = NSWindow(
      contentRect: CGRect(x: 0, y: 0, width: 800, height: 600),
      styleMask: [.titled],
      backing: .buffered,
      defer: false
    )
    window.isReleasedWhenClosed = false
    let surface = DesktopScreenSurface(frame: CGRect(x: 0, y: 0, width: 800, height: 600))
    defer {
      surface.stop()
      window.contentView = nil
      window.close()
    }
    window.contentView = surface
    surface.layoutSubtreeIfNeeded()
    surface.fillsBounds = true
    let presented = expectation(description: "first frame presented")
    surface.onFirstFrame = { presented.fulfill() }
    surface.setActive(true)
    surface.receive(DesktopScreenFrame(buffer: buffer, width: 800, height: 600, rotation: 0, crop: CGRect(x: 0, y: 0, width: 800, height: 600)))
    wait(for: [presented], timeout: 3.0)
    // Drain main queue so `onPicture` updates `pictureSize` before sending mouse events.
    RunLoop.main.run(until: Date().addingTimeInterval(0.01))
    surface.controlEnabled = true

    var events: [(kind: String, x: Double?, y: Double?, replaceable: Bool)] = []
    surface.onMove = { x, y, replaceable in
      events.append(("move", x, y, replaceable))
    }
    surface.onInput = { cmd, replaceable in
      events.append((cmd["t"] as? String ?? "?", nil, nil, replaceable))
    }

    let makeMouse = { (type: NSEvent.EventType, x: CGFloat, y: CGFloat, n: Int) throws -> NSEvent in
      try XCTUnwrap(NSEvent.mouseEvent(
        with: type,
        location: CGPoint(x: x, y: y),
        modifierFlags: [],
        timestamp: 0,
        windowNumber: window.windowNumber,
        context: nil,
        eventNumber: n,
        clickCount: 1,
        pressure: type == .leftMouseUp ? 0 : 1
      ))
    }

    surface.mouseDown(with: try makeMouse(.leftMouseDown, 100, 300, 1))
    // Burst of 6 rapid drag events within < 4 ms must coalesce instead of flooding the reliable lane.
    for step in 1...6 {
      surface.mouseDragged(with: try makeMouse(.leftMouseDragged, CGFloat(100 + step * 20), 300, 1 + step))
    }
    // Release must immediately flush the final drag coordinate on the reliable lane BEFORE "up".
    surface.mouseUp(with: try makeMouse(.leftMouseUp, 400, 300, 9))

    // Wait briefly so any stray timer would have fired if not cancelled properly.
    RunLoop.main.run(until: Date().addingTimeInterval(0.015))

    let kinds = events.map(\.kind)
    XCTAssertGreaterThanOrEqual(events.count, 4, "Expected placement move, down, final move, and up; got \(kinds)")
    guard events.count >= 4 else { return }
    XCTAssertEqual(kinds.first, "move")
    XCTAssertEqual(kinds[1], "down")
    XCTAssertEqual(kinds.last, "up")
    XCTAssertEqual(kinds[kinds.count - 2], "move")
    // Verify coalescing kept total drag moves strictly less than the 6 raw drag events.
    let dragMoves = events.dropFirst(2).dropLast(2).filter { $0.kind == "move" }
    XCTAssertLessThan(dragMoves.count, 6, "Rapid mouseDragged burst must coalesce instead of flooding SCTP")
    // Every event while left button is held or placing clicks must use the reliable lane (replaceable == false).
    XCTAssertTrue(events.allSatisfy { !$0.replaceable })
    XCTAssertEqual(try XCTUnwrap(events[events.count - 2].x), 0.5, accuracy: 0.002)
  }

  func testMediaPipeOffsetCursorCompactsLargeBurstWithoutDroppingMessages() throws {
    let pipe = Pipe()
    let writer = DesktopMediaPipe(output: pipe.fileHandleForWriting)
    let lock = NSLock()
    var moves = 0
    var releases = 0
    let done = expectation(description: "burst drained")

    DesktopMediaPipe.read(
      pipe.fileHandleForReading,
      onRelease: { _ in lock.lock(); releases += 1; lock.unlock() },
      onMove: { _, _, _ in lock.lock(); moves += 1; lock.unlock() },
      each: { _ in },
      end: { done.fulfill() }
    )

    // Write 300 mixed lines (> 10 KB) to exercise offset cursor advancement and compaction.
    for i in 0..<200 {
      writer.sendMove(x: Double(i) / 200.0, y: 0.5, replaceable: true)
    }
    for i in 0..<100 {
      writer.sendRelease(UInt64(i + 1))
    }
    writer.close()

    wait(for: [done], timeout: 3.0)
    try? pipe.fileHandleForReading.close()

    lock.lock()
    defer { lock.unlock() }
    XCTAssertEqual(moves, 200)
    XCTAssertEqual(releases, 100)
  }

  @MainActor
  func testMetalLayerOpacityTransitionsStrictlyOnMainThreadAfterFirstFrameAndReset() throws {
    var pixelBuffer: CVPixelBuffer?
    let attrs: [String: Any] = [
      kCVPixelBufferIOSurfacePropertiesKey as String: [:],
      kCVPixelBufferMetalCompatibilityKey as String: true,
    ]
    XCTAssertEqual(
      CVPixelBufferCreate(nil, 256, 144, kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange, attrs as CFDictionary, &pixelBuffer),
      kCVReturnSuccess
    )
    let buffer = try XCTUnwrap(pixelBuffer)

    let window = NSWindow(
      contentRect: CGRect(x: 0, y: 0, width: 256, height: 144),
      styleMask: [.titled],
      backing: .buffered,
      defer: false
    )
    window.isReleasedWhenClosed = false
    let surface = DesktopScreenSurface(frame: CGRect(x: 0, y: 0, width: 256, height: 144))
    defer {
      surface.stop()
      window.contentView = nil
      window.close()
    }
    window.contentView = surface
    surface.layoutSubtreeIfNeeded()
    let metalLayer = try XCTUnwrap(surface.subviews.compactMap { $0.layer as? CAMetalLayer }.first)

    XCTAssertFalse(metalLayer.isOpaque, "Metal layer must remain transparent until first frame actually completes")
    let presented = expectation(description: "first frame")
    surface.onFirstFrame = { presented.fulfill() }
    surface.setActive(true)
    surface.receive(DesktopScreenFrame(buffer: buffer, width: 256, height: 144, rotation: 0, crop: CGRect(x: 0, y: 0, width: 256, height: 144)))
    wait(for: [presented], timeout: 3.0)
    XCTAssertTrue(metalLayer.isOpaque, "Presented video frame must enable opaque WindowServer scanout")

    surface.resetPresentation()
    XCTAssertFalse(metalLayer.isOpaque, "Resetting presentation must restore transparent layer")
  }

  @MainActor
  func testProMotionMetalDisplayLinkStaysActiveWithTripleBufferingAcrossSmoothToggles() throws {
    var pixelBuffer: CVPixelBuffer?
    let attrs: [String: Any] = [
      kCVPixelBufferIOSurfacePropertiesKey as String: [:],
      kCVPixelBufferMetalCompatibilityKey as String: true,
    ]
    XCTAssertEqual(
      CVPixelBufferCreate(nil, 256, 144, kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange, attrs as CFDictionary, &pixelBuffer),
      kCVReturnSuccess
    )
    let buffer = try XCTUnwrap(pixelBuffer)
    let makeFrame = {
      DesktopScreenFrame(buffer: buffer, width: 256, height: 144, rotation: 0, crop: CGRect(x: 0, y: 0, width: 256, height: 144))
    }

    let window = NSWindow(
      contentRect: CGRect(x: 0, y: 0, width: 512, height: 288),
      styleMask: [.titled, .resizable],
      backing: .buffered,
      defer: false
    )
    window.isReleasedWhenClosed = false
    let surface = DesktopScreenSurface(frame: CGRect(x: 0, y: 0, width: 512, height: 288))
    defer {
      surface.stop()
      window.contentView = nil
      window.close()
    }
    var failures: [String] = []
    surface.onFailure = { failures.append($0) }
    window.contentView = surface
    surface.layoutSubtreeIfNeeded()

    let metalLayer = try XCTUnwrap(surface.subviews.compactMap { $0.layer as? CAMetalLayer }.first)
    XCTAssertEqual(metalLayer.maximumDrawableCount, 3, "ProMotion presentation requires triple-buffered swapchain")
    XCTAssertTrue(metalLayer.displaySyncEnabled, "CAMetalDisplayLink presentation must always keep displaySyncEnabled = true")

    // Low-latency pacing toggle must keep CAMetalDisplayLink active (never revert to displaySyncEnabled = false).
    surface.setSmooth(false)
    let presented = expectation(description: "low-latency display-link first frame")
    surface.onFirstFrame = { presented.fulfill() }
    surface.setActive(true)
    surface.receiveImmediate(makeFrame())
    wait(for: [presented], timeout: 3.0)

    XCTAssertTrue(metalLayer.displaySyncEnabled, "macOS 14+ must keep CAMetalDisplayLink and displaySyncEnabled active even when smooth == false")

    // Live toggle false -> true -> false across resize must stay clean with zero failures.
    surface.setSmooth(true)
    XCTAssertTrue(metalLayer.displaySyncEnabled)
    surface.receive(makeFrame())
    RunLoop.main.run(until: Date().addingTimeInterval(0.02))

    surface.setSmooth(false)
    XCTAssertTrue(metalLayer.displaySyncEnabled)
    surface.frame = CGRect(x: 0, y: 0, width: 640, height: 360)
    surface.layoutSubtreeIfNeeded()
    surface.receiveImmediate(makeFrame())
    RunLoop.main.run(until: Date().addingTimeInterval(0.02))

    XCTAssertTrue(failures.isEmpty, "Unexpected pacing toggle failure: \(failures)")
  }

  @MainActor
  func testSustainedDragRoutesIntermediateMovesToLossyPointerWhilePreservingReliablePlacement() throws {
    var pixelBuffer: CVPixelBuffer?
    let attrs: [String: Any] = [
      kCVPixelBufferIOSurfacePropertiesKey as String: [:],
      kCVPixelBufferMetalCompatibilityKey as String: true,
    ]
    XCTAssertEqual(
      CVPixelBufferCreate(nil, 800, 600, kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange, attrs as CFDictionary, &pixelBuffer),
      kCVReturnSuccess
    )
    let buffer = try XCTUnwrap(pixelBuffer)

    let window = NSWindow(
      contentRect: CGRect(x: 0, y: 0, width: 800, height: 600),
      styleMask: [.titled],
      backing: .buffered,
      defer: false
    )
    window.isReleasedWhenClosed = false
    let surface = DesktopScreenSurface(frame: CGRect(x: 0, y: 0, width: 800, height: 600))
    defer {
      surface.stop()
      window.contentView = nil
      window.close()
    }
    window.contentView = surface
    surface.layoutSubtreeIfNeeded()
    surface.fillsBounds = true
    let presented = expectation(description: "frame presented")
    surface.onFirstFrame = { presented.fulfill() }
    surface.setActive(true)
    surface.receive(DesktopScreenFrame(buffer: buffer, width: 800, height: 600, rotation: 0, crop: CGRect(x: 0, y: 0, width: 800, height: 600)))
    wait(for: [presented], timeout: 3.0)
    RunLoop.main.run(until: Date().addingTimeInterval(0.01))
    surface.controlEnabled = true

    var events: [(kind: String, replaceable: Bool)] = []
    surface.onMove = { _, _, replaceable in events.append(("move", replaceable)) }
    surface.onInput = { cmd, replaceable in events.append((cmd["t"] as? String ?? "?", replaceable)) }

    let makeMouse = { (type: NSEvent.EventType, x: CGFloat, y: CGFloat, n: Int) throws -> NSEvent in
      try XCTUnwrap(NSEvent.mouseEvent(
        with: type,
        location: CGPoint(x: x, y: y),
        modifierFlags: [],
        timestamp: 0,
        windowNumber: window.windowNumber,
        context: nil,
        eventNumber: n,
        clickCount: 1,
        pressure: type == .leftMouseUp ? 0 : 1
      ))
    }

    surface.mouseDown(with: try makeMouse(.leftMouseDown, 100, 300, 1))
    // Wait past the 40 ms initial click-settle guard so sustained drag switches to lossy pointer.
    RunLoop.main.run(until: Date().addingTimeInterval(0.05))
    surface.mouseDragged(with: try makeMouse(.leftMouseDragged, 250, 300, 2))
    // Pausing > 80 ms after a lossy drag move triggers a reliable rest-confirm move before mouseUp.
    RunLoop.main.run(until: Date().addingTimeInterval(0.11))
    surface.mouseUp(with: try makeMouse(.leftMouseUp, 400, 300, 3))

    XCTAssertEqual(events.map(\.kind), ["move", "down", "move", "move", "move", "up"])
    XCTAssertEqual(events.map(\.replaceable), [false, false, true, false, false, false])
  }

  @MainActor
  func testDirectLowLatencyInitStillUsesCAMetalDisplayLinkWithDisplaySyncEnabled() throws {
    var pixelBuffer: CVPixelBuffer?
    let attrs: [String: Any] = [
      kCVPixelBufferIOSurfacePropertiesKey as String: [:],
      kCVPixelBufferMetalCompatibilityKey as String: true,
    ]
    XCTAssertEqual(
      CVPixelBufferCreate(nil, 256, 144, kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange, attrs as CFDictionary, &pixelBuffer),
      kCVReturnSuccess
    )
    let buffer = try XCTUnwrap(pixelBuffer)

    let window = NSWindow(
      contentRect: CGRect(x: 0, y: 0, width: 320, height: 180),
      styleMask: [.titled],
      backing: .buffered,
      defer: false
    )
    window.isReleasedWhenClosed = false
    let surface = DesktopScreenSurface(frame: CGRect(x: 0, y: 0, width: 320, height: 180), smooth: false)
    defer {
      surface.stop()
      window.contentView = nil
      window.close()
    }
    window.contentView = surface
    surface.layoutSubtreeIfNeeded()
    let metalLayer = try XCTUnwrap(surface.subviews.compactMap { $0.layer as? CAMetalLayer }.first)
    XCTAssertTrue(metalLayer.displaySyncEnabled, "Direct smooth:false init must still use CAMetalDisplayLink with displaySyncEnabled = true")
    XCTAssertEqual(metalLayer.maximumDrawableCount, 3)

    let presented = expectation(description: "direct low-latency init first frame")
    surface.onFirstFrame = { presented.fulfill() }
    surface.setActive(true)
    surface.receiveImmediate(DesktopScreenFrame(buffer: buffer, width: 256, height: 144, rotation: 0, crop: CGRect(x: 0, y: 0, width: 256, height: 144)))
    wait(for: [presented], timeout: 3.0)
  }

  @MainActor
  func testSetActiveFalseThenTrueRetainsAndImmediatelyRedrawsStaticFrame() throws {
    var pixelBuffer: CVPixelBuffer?
    let attrs: [String: Any] = [
      kCVPixelBufferIOSurfacePropertiesKey as String: [:],
      kCVPixelBufferMetalCompatibilityKey as String: true,
    ]
    XCTAssertEqual(
      CVPixelBufferCreate(nil, 320, 180, kCVPixelFormatType_444YpCbCr10BiPlanarVideoRange, attrs as CFDictionary, &pixelBuffer),
      kCVReturnSuccess
    )
    let buffer = try XCTUnwrap(pixelBuffer)

    let window = NSWindow(
      contentRect: CGRect(x: 0, y: 0, width: 320, height: 180),
      styleMask: [.titled],
      backing: .buffered,
      defer: false
    )
    window.isReleasedWhenClosed = false
    let surface = DesktopScreenSurface(frame: CGRect(x: 0, y: 0, width: 320, height: 180))
    defer {
      surface.stop()
      window.contentView = nil
      window.close()
    }
    var failures: [String] = []
    surface.onFailure = { failures.append($0) }
    window.contentView = surface
    surface.layoutSubtreeIfNeeded()

    let presented = expectation(description: "initial x444 frame presented")
    surface.onFirstFrame = { presented.fulfill() }
    surface.setActive(true)
    surface.receive(DesktopScreenFrame(buffer: buffer, width: 320, height: 180, rotation: 0, crop: CGRect(x: 0, y: 0, width: 320, height: 180)))
    wait(for: [presented], timeout: 3.0)

    let countBeforeHide = surface.presentedFrameCount
    XCTAssertGreaterThanOrEqual(countBeforeHide, 1)
    XCTAssertTrue(surface.hasRetainedFrame)

    // Simulate `<select>` picker sending zero rect -> `setActive(false)` -> picker closes -> `setActive(true)`
    // while remote desktop stays completely static (no new frame arrives).
    surface.setActive(false)
    XCTAssertTrue(surface.hasRetainedFrame, "Hiding surface must NOT wipe retained current frame")
    surface.setActive(true)

    let deadline = Date().addingTimeInterval(2.0)
    while surface.presentedFrameCount <= countBeforeHide && Date() < deadline {
      RunLoop.main.run(until: Date().addingTimeInterval(0.01))
    }
    XCTAssertGreaterThan(surface.presentedFrameCount, countBeforeHide, "Reactivating surface must immediately redraw the retained frame without waiting for new video")
    XCTAssertTrue(failures.isEmpty, "Unexpected 10-bit x444 Metal failure: \(failures)")

    // Full presentation reset still clears retained frame cleanly.
    surface.resetPresentation()
    XCTAssertFalse(surface.hasRetainedFrame)
  }

  func testCursorShapeRespectsDpiScaleAndScalesViewOnlyOverlayToStageRatio() throws {
    // 1) Windows 150% DPI unscaled pixel cursor (`w=48, scale=1.5`, PNG is 48x48 pixels): must divide by 1.5 -> 32x32pt.
    let winUnscaled = DesktopScreenGeometry.resolveCursorShapeMetrics(
      reportedSize: CGSize(width: 48, height: 48),
      reportedHotspot: CGPoint(x: 6, y: 9),
      pixelSize: CGSize(width: 48, height: 48),
      scale: 1.5,
      displayWidth: 2560
    )
    XCTAssertEqual(winUnscaled.size.width, 32, accuracy: 0.01)
    XCTAssertEqual(winUnscaled.size.height, 32, accuracy: 0.01)
    XCTAssertEqual(winUnscaled.hotspot.x, 4, accuracy: 0.01)
    XCTAssertEqual(winUnscaled.hotspot.y, 6, accuracy: 0.01)
    XCTAssertEqual(winUnscaled.displayWidth, 2560 / 1.5, accuracy: 0.1)

    // 2) macOS 2x Retina cursor (`w=24, scale=2.0`, PNG is 48x48 pixels): already logical points -> stays 24x24pt.
    let macRetina = DesktopScreenGeometry.resolveCursorShapeMetrics(
      reportedSize: CGSize(width: 24, height: 24),
      reportedHotspot: CGPoint(x: 4, y: 4),
      pixelSize: CGSize(width: 48, height: 48),
      scale: 2.0,
      displayWidth: 1512
    )
    XCTAssertEqual(macRetina.size.width, 24, accuracy: 0.01)
    XCTAssertEqual(macRetina.hotspot.x, 4, accuracy: 0.01)
    XCTAssertEqual(macRetina.displayWidth, 1512, accuracy: 0.01)

    // 3) View-only `cursorView` fit ratio: Windows 4K 200% (`w=64, displayW=3840`) on 1512pt Mac stage -> ~25.2pt, not 64pt.
    let ratio = DesktopScreenGeometry.viewOnlyCursorScale(
      logicalSize: CGSize(width: 64, height: 64),
      displayWidth: 3840,
      pictureWidth: 3840,
      stageWidth: 1512,
      shapeScale: 1.0
    )
    XCTAssertEqual(64 * ratio, 64 * (1512.0 / 3840.0), accuracy: 0.05)

    // 4) Live DesktopScreenSurface shape update verifies `localCursor` and `cursorView` apply DPI + stage scaling.
    let bitmap = try XCTUnwrap(NSBitmapImageRep(
      bitmapDataPlanes: nil, pixelsWide: 48, pixelsHigh: 48, bitsPerSample: 8, samplesPerPixel: 4,
      hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0
    ))
    let pngData = try XCTUnwrap(bitmap.representation(using: .png, properties: [:]))
    let surface = DesktopScreenSurface(frame: CGRect(x: 0, y: 0, width: 853.33, height: 480))
    defer { surface.stop() }
    surface.fillsBounds = true
    surface.updateCursor([
      "t": "shape",
      "id": "win-150",
      "png": pngData.base64EncodedString(),
      "w": 48.0,
      "h": 48.0,
      "hotX": 6.0,
      "hotY": 9.0,
      "scale": 1.5,
      "displayW": 2560.0,
    ])
    XCTAssertEqual(surface.localHardwareCursorSize.width, 32, accuracy: 0.1)
    XCTAssertEqual(surface.localHardwareCursorHotSpot.x, 4, accuracy: 0.1)
    XCTAssertEqual(surface.localHardwareCursorHotSpot.y, 6, accuracy: 0.1)
  }

  @MainActor
  func testFullScreenBarUpdateStateIsIdempotentAndSkipsNoOpRelayout() {
    let bar = DesktopFullScreenBar(frame: CGRect(x: 0, y: 0, width: 320, height: 36))
    XCTAssertTrue(bar.updateState(control: true, audioMuted: true), "First update must apply state")
    bar.layoutSubtreeIfNeeded()
    XCTAssertFalse(bar.needsLayout)
    XCTAssertFalse(bar.updateState(control: true, audioMuted: true), "Repeated identical state must be a no-op")
    XCTAssertFalse(bar.needsLayout, "No-op state update must not dirty NSVisualEffectView layout")

    XCTAssertTrue(bar.updateState(control: true, audioMuted: false), "Changing audioMuted must re-apply")
    XCTAssertTrue(bar.needsLayout)
    bar.layoutSubtreeIfNeeded()
    XCTAssertFalse(bar.needsLayout)
    XCTAssertFalse(bar.updateState(control: true, audioMuted: false))
    XCTAssertFalse(bar.needsLayout)
  }

  func testPlayoutQueueAbsorbsClockDriftAndCapsLatestInteractivePassiveDepth() {
    var queue = DesktopPlayoutQueue<Int>()

    // 1. Steady zero-jitter 120 Hz: depth stays 0..1 with 0 drops.
    var t = 10.0
    for f in 1...10 {
      XCTAssertTrue(queue.enqueue(f, at: t, mode: .interactive).isEmpty)
      XCTAssertEqual(queue.count, 1)
      let popped = queue.dequeueNext(at: t + 0.004)
      XCTAssertEqual(popped.frame, f)
      XCTAssertTrue(popped.evicted.isEmpty)
      t += 0.00833
    }
    XCTAssertEqual(queue.droppedCount, 0)

    // 2. Low-latency `.latest` mode (smooth == false) enforces strict depth 1 latest-frame-wins.
    XCTAssertTrue(queue.enqueue(50, at: 15.000, mode: .latest).isEmpty)
    XCTAssertEqual(queue.enqueue(51, at: 15.004, mode: .latest), [50])
    XCTAssertEqual(queue.count, 1)
    XCTAssertEqual(queue.dequeueNext(at: 15.008).frame, 51)

    // 3. Smooth interactive mode clock-drift double arrival before VSync: depth 2 preserves BOTH frames.
    let dropsBeforeDrift = queue.droppedCount
    XCTAssertTrue(queue.enqueue(100, at: 20.000, mode: .interactive).isEmpty)
    XCTAssertTrue(queue.enqueue(101, at: 20.007, mode: .interactive).isEmpty)
    XCTAssertEqual(queue.count, 2)
    XCTAssertEqual(queue.droppedCount, dropsBeforeDrift)
    XCTAssertEqual(queue.dequeueNext(at: 20.008).frame, 100)
    XCTAssertEqual(queue.dequeueNext(at: 20.016).frame, 101)
    XCTAssertEqual(queue.droppedCount, dropsBeforeDrift)

    // 4. Interactive mode caps at 2 frames, passive mode caps at 3 frames.
    _ = queue.enqueue(200, at: 30.000, mode: .interactive)
    _ = queue.enqueue(201, at: 30.002, mode: .interactive)
    let evictedInteractive = queue.enqueue(202, at: 30.004, mode: .interactive)
    XCTAssertEqual(evictedInteractive, [200])
    XCTAssertEqual(queue.count, 2)
    _ = queue.drainAll()

    _ = queue.enqueue(300, at: 40.000, mode: .passive)
    _ = queue.enqueue(301, at: 40.002, mode: .passive)
    _ = queue.enqueue(302, at: 40.004, mode: .passive)
    XCTAssertEqual(queue.count, 3)
    let evictedPassive = queue.enqueue(303, at: 40.006, mode: .passive)
    XCTAssertEqual(evictedPassive, [300])
    XCTAssertEqual(queue.count, 3)

    // 5. Stale frames (>36ms) evict on dequeue while always preserving the sole newest frame.
    let stalePop = queue.dequeueNext(at: 40.050)
    XCTAssertEqual(stalePop.evicted, [301, 302])
    XCTAssertEqual(stalePop.frame, 303)
    XCTAssertTrue(queue.isEmpty)
  }

  func testDisplayCadenceTrackerNeverDownlocks120HzOnVfrAndUnlocks144HzAbove125Fps() {
    XCTAssertEqual(DesktopDisplayCadenceTracker.initialPreferredHz(forDisplayRefreshRate: 144), 120)
    XCTAssertEqual(DesktopDisplayCadenceTracker.initialPreferredHz(forDisplayRefreshRate: 120), 120)
    XCTAssertEqual(DesktopDisplayCadenceTracker.initialPreferredHz(forDisplayRefreshRate: 60), 60)

    var tracker = DesktopDisplayCadenceTracker()
    var now = 1.0
    // VFR 30..60 fps typing/spinner activity on a 144 Hz display must NEVER down-lock to 60 Hz!
    for _ in 0..<180 {
      now += 1.0 / 60.0
      XCTAssertNil(tracker.recordArrival(at: now, displayRefreshRate: 144))
    }
    XCTAssertEqual(tracker.lockedHz, 120, "120 Hz is an exact 2:1 multiple of 60 fps and avoids VFR 60 Hz traps")

    // Sustained >125 fps stream (144 fps) on a 144 Hz display unlocks 144 Hz after >=1.5s dwell.
    var switched: Float?
    for _ in 0..<280 {
      now += 1.0 / 144.0
      if let next = tracker.recordArrival(at: now, displayRefreshRate: 144) {
        switched = next
      }
    }
    XCTAssertEqual(switched, 144)
    XCTAssertEqual(tracker.lockedHz, 144)

    // Dropping back to 120 fps locks back to 120 Hz cleanly.
    switched = nil
    for _ in 0..<240 {
      now += 1.0 / 120.0
      if let next = tracker.recordArrival(at: now, displayRefreshRate: 144) {
        switched = next
      }
    }
    XCTAssertEqual(switched, 120)
    XCTAssertEqual(tracker.lockedHz, 120)
  }

  private func commandDescription(_ command: [String: Any]) -> String {
    guard let kind = command["t"] as? String else { return "missing-kind" }
    return kind + ":" + ((command[kind == "text" ? "s" : "k"] as? String) ?? "missing-value")
  }
}
