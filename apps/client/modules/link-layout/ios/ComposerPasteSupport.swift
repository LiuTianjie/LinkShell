import Foundation
import UIKit
import UniformTypeIdentifiers

/// Enables native image & URL-only paste directly inside editable non-secure `UITextView`
/// instances while a LinkShell composer that accepts image attachments is active.
///
/// React Native's `RCTUITextView` only checks `UIPasteboard.general.hasStrings` in
/// `canPerformAction(_:withSender:)`, which causes iOS to omit the "Paste" action from
/// the edit menu whenever the clipboard holds a screenshot, copied photo, or URL-only item.
@MainActor
final class ComposerPasteSupport {
  static let shared = ComposerPasteSupport()

  private var installed = false
  var enabled = false {
    didSet {
      if enabled { installIfNeeded() }
    }
  }
  var onImagePaste: ((_ uri: String, _ mimeType: String, _ fileName: String) -> Void)?

  private init() {}

  private func installIfNeeded() {
    guard !installed else { return }
    installed = true
    UITextView.linkshellInstallPasteSwizzle()
  }

  func shouldOfferPaste() -> Bool {
    guard enabled else { return false }
    let pb = UIPasteboard.general
    return pb.hasImages || pb.hasURLs
  }

  /// Returns `true` when this hook consumed the paste (image attachment or URL-only text).
  func handlePaste(into textView: UITextView) -> Bool {
    guard enabled else { return false }
    let pb = UIPasteboard.general

    if pb.hasImages {
      let rawText = pb.string?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
      let isUrlOnlyCaption = pb.hasURLs && !rawText.isEmpty && rawText == pb.url?.absoluteString
      if rawText.isEmpty || isUrlOnlyCaption {
        if let saved = extractAndWriteImage(from: pb) {
          onImagePaste?(saved.uri, saved.mimeType, saved.fileName)
          return true
        }
      }
      // Clipboard holds both real text and an image (e.g. rich text selection): let UIKit paste text.
      return false
    }

    if !pb.hasStrings && pb.hasURLs, let urlString = pb.url?.absoluteString, !urlString.isEmpty {
      textView.insertText(urlString)
      return true
    }

    return false
  }

  private func extractAndWriteImage(from pb: UIPasteboard) -> (uri: String, mimeType: String, fileName: String)? {
    let candidates: [(type: UTType, mime: String, ext: String)] = [
      (.png, "image/png", "png"),
      (.jpeg, "image/jpeg", "jpg"),
      (.gif, "image/gif", "gif"),
      (.webP, "image/webp", "webp"),
      (.heic, "image/heic", "heic"),
    ]

    var imageData: Data?
    var mimeType = "image/png"
    var ext = "png"

    for candidate in candidates {
      if let data = pb.data(forPasteboardType: candidate.type.identifier), !data.isEmpty {
        imageData = data
        mimeType = candidate.mime
        ext = candidate.ext
        break
      }
    }

    if imageData == nil, let image = pb.image, let png = image.pngData(), !png.isEmpty {
      imageData = png
      mimeType = "image/png"
      ext = "png"
    }

    guard let data = imageData else { return nil }
    let dir = FileManager.default.temporaryDirectory.appendingPathComponent("linkshell-paste", isDirectory: true)
    try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    let fileName = "pasted-image-\(UUID().uuidString.prefix(8)).\(ext)"
    let fileURL = dir.appendingPathComponent(fileName)
    do {
      try data.write(to: fileURL, options: .atomic)
      return (fileURL.absoluteString, mimeType, fileName)
    } catch {
      return nil
    }
  }
}

private extension UITextView {
  static func linkshellSwizzle(_ originalSelector: Selector, with swizzledSelector: Selector) {
    let cls: AnyClass = UITextView.self
    guard let origMethod = class_getInstanceMethod(cls, originalSelector),
          let swizMethod = class_getInstanceMethod(cls, swizzledSelector) else { return }
    let didAdd = class_addMethod(
      cls,
      originalSelector,
      method_getImplementation(swizMethod),
      method_getTypeEncoding(swizMethod)
    )
    if didAdd {
      class_replaceMethod(
        cls,
        swizzledSelector,
        method_getImplementation(origMethod),
        method_getTypeEncoding(origMethod)
      )
    } else {
      method_exchangeImplementations(origMethod, swizMethod)
    }
  }

  static func linkshellInstallPasteSwizzle() {
    linkshellSwizzle(
      #selector(UIResponder.canPerformAction(_:withSender:)),
      with: #selector(UITextView.linkshell_canPerformAction(_:withSender:))
    )
    linkshellSwizzle(
      #selector(UIResponderStandardEditActions.paste(_:)),
      with: #selector(UITextView.linkshell_paste(_:))
    )
  }

  @objc func linkshell_canPerformAction(_ action: Selector, withSender sender: Any?) -> Bool {
    if action == #selector(UIResponderStandardEditActions.paste(_:)),
       isEditable,
       !isSecureTextEntry,
       ComposerPasteSupport.shared.shouldOfferPaste() {
      return true
    }
    return linkshell_canPerformAction(action, withSender: sender)
  }

  @objc func linkshell_paste(_ sender: Any?) {
    if isEditable,
       !isSecureTextEntry,
       ComposerPasteSupport.shared.handlePaste(into: self) {
      return
    }
    linkshell_paste(sender)
  }
}
