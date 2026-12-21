import CoreMedia
import CoreVideo
import Foundation
import ScreenCaptureKit

/// A display's pictures for the stream down the host's socket (`StreamSession`): ScreenCaptureKit's
/// frames as they are (NV12 on an IOSurface, which the hardware encoder takes without a copy),
/// with the pointer in them — the page that shows this stream draws none of its own. The size
/// and the rate can be changed while it runs.
final class StreamCapture: NSObject, SCStreamOutput, SCStreamDelegate {
  /// Each new picture, on the queue given.
  var onPicture: ((CVPixelBuffer) -> Void)?
  /// The capture ended by itself (the display went, the permission was taken away).
  var onStop: ((String) -> Void)?

  private let queue: DispatchQueue
  private var stream: SCStream?
  private var displayID: CGDirectDisplayID = 0
  private var stopped = false
  private var delivered = false
  private var privacyObserver: NSObjectProtocol?
  private var privacyRefreshGeneration = 0

  /// Everything is called, and calls back, on `queue`.
  init(queue: DispatchQueue) {
    self.queue = queue
  }

  deinit {
    if let observer = privacyObserver {
      NotificationCenter.default.removeObserver(observer)
    }
  }

  func start(display: Display, width: Int, height: Int, fps: Int, done: @escaping (String?) -> Void) {
    self.displayID = display.id
    SCShareableContent.getExcludingDesktopWindows(false, onScreenWindowsOnly: false) { [weak self] content, error in
      self?.queue.async {
        guard let self, !self.stopped else { return }
        guard let target = content?.displays.first(where: { $0.displayID == display.id }) else {
          return done(error?.localizedDescription ?? "display \(display.id) can't be captured")
        }
        // Everything on the display except local overlays (privacy curtains, Live overlay, clock strip).
        let excludedWanted = CaptureExclusionRegistry.shared.allWindowIDs()
        let excluded = excludedWanted.isEmpty ? [] : (content?.windows.filter { excludedWanted.contains($0.windowID) } ?? [])
        let filter = SCContentFilter(display: target, excludingWindows: excluded)
        let stream = SCStream(filter: filter, configuration: StreamCapture.configuration(width: width, height: height, fps: fps), delegate: self)
        do {
          try stream.addStreamOutput(self, type: .screen, sampleHandlerQueue: self.queue)
        } catch {
          return done(error.localizedDescription)
        }
        stream.startCapture { error in
          self.queue.async {
            if let error { return done(error.localizedDescription) }
            // Stopped while it was starting: it must not be left running.
            guard !self.stopped else { return stream.stopCapture { _ in } }
            self.stream = stream
            self.installPrivacyObserverIfNeeded()
            let excludedIDs = Set(excluded.map(\.windowID))
            if !excludedIDs.isEmpty {
              CaptureExclusionRegistry.shared.noteFilterApplied(excludedIDs)
            }
            let latestExcluded = CaptureExclusionRegistry.shared.allWindowIDs()
            if latestExcluded != excludedIDs {
              self.refreshPrivacyFilter(attempt: 0)
            }
            done(nil)
          }
        }
      }
    }
  }

  /// Another size or rate, without the capture stopping: the pictures already on their way
  /// still come at the old size.
  func update(width: Int, height: Int, fps: Int, failed: @escaping (String) -> Void) {
    stream?.updateConfiguration(StreamCapture.configuration(width: width, height: height, fps: fps)) { [queue] error in
      if let error { queue.async { failed(error.localizedDescription) } }
    }
  }

  /// For good: a capture is started once.
  func stop() {
    stopped = true
    if let observer = privacyObserver {
      NotificationCenter.default.removeObserver(observer)
      privacyObserver = nil
    }
    privacyRefreshGeneration &+= 1
    guard let stream else { return }
    self.stream = nil
    stream.stopCapture { _ in }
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

  private func refreshPrivacyFilter(attempt: Int) {
    guard !stopped, stream != nil, displayID != 0 else { return }
    if attempt == 0 {
      privacyRefreshGeneration &+= 1
    }
    let gen = privacyRefreshGeneration
    let targetDisplayID = displayID
    SCShareableContent.getExcludingDesktopWindows(false, onScreenWindowsOnly: false) { [weak self] content, _ in
      self?.queue.async { [weak self] in
        guard let self, !self.stopped, self.privacyRefreshGeneration == gen,
              let stream = self.stream, let content,
              let target = content.displays.first(where: { $0.displayID == targetDisplayID }) else { return }
        let excludedWanted = CaptureExclusionRegistry.shared.allWindowIDs()
        let excluded = excludedWanted.isEmpty ? [] : content.windows.filter { excludedWanted.contains($0.windowID) }
        let foundIDs = Set(excluded.map(\.windowID))
        stream.updateContentFilter(SCContentFilter(display: target, excludingWindows: excluded)) { error in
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

  private static func configuration(width: Int, height: Int, fps: Int) -> SCStreamConfiguration {
    let configuration = SCStreamConfiguration()
    configuration.width = width
    configuration.height = height
    // A little more than the rate (see `Tuning.captureRateSlack`); what is too many is dropped
    // before the encoder.
    configuration.minimumFrameInterval = CMTime(value: 1000, timescale: CMTimeScale(Double(fps) * 1000 * Tuning.captureRateSlack))
    configuration.pixelFormat = kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange
    configuration.colorMatrix = CGDisplayStream.yCbCrMatrix_ITU_R_709_2
    configuration.colorSpaceName = CGColorSpace.sRGB
    configuration.queueDepth = Tuning.captureQueueDepth
    configuration.showsCursor = true
    configuration.scalesToFit = true
    return configuration
  }

  // MARK: SCStreamOutput

  func stream(_ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer, of type: SCStreamOutputType) {
    guard type == .screen, !stopped, sampleBuffer.isValid, let buffer = CMSampleBufferGetImageBuffer(sampleBuffer) else { return }
    let attachments = (CMSampleBufferGetSampleAttachmentsArray(sampleBuffer, createIfNecessary: false) as? [[SCStreamFrameInfo: Any]])?.first
    let status = (attachments?[.status] as? Int).flatMap(SCFrameStatus.init(rawValue:))
    // Only a complete frame is a new picture; the rest say that nothing changed. The first one
    // is taken whatever it is called: a still screen may not give another.
    guard status == .complete || !delivered else { return }
    delivered = true
    onPicture?(buffer)
  }

  // MARK: SCStreamDelegate

  func stream(_ stream: SCStream, didStopWithError error: Error) {
    queue.async {
      guard self.stream === stream else { return }
      self.stream = nil
      self.onStop?(error.localizedDescription)
    }
  }
}
