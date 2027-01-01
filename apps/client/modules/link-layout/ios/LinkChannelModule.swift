import CryptoKit
import ExpoModulesCore
import Foundation

// Wire owns the XChaCha subkey, nonce and replay ordering. Only the IETF AEAD
// and the large UTF-8/base64 conversions cross this synchronous boundary.
public final class LinkChannelModule: Module {
  public func definition() -> ModuleDefinition {
    Name("LinkChannel")
    Function("seal") { (key: Uint8Array, iv: Uint8Array, text: String) throws -> String in
      try ChannelCodec.seal(key: Data(bytes: key.rawPointer, count: key.byteLength),
                            iv: Data(bytes: iv.rawPointer, count: iv.byteLength), text: text)
    }
    Function("open") { (key: Uint8Array, iv: Uint8Array, frame: String) throws -> String in
      try ChannelCodec.open(key: Data(bytes: key.rawPointer, count: key.byteLength),
                            iv: Data(bytes: iv.rawPointer, count: iv.byteLength), frame: frame)
    }
  }
}

enum ChannelCodec {
  static func seal(key: Data, iv: Data, text: String) throws -> String {
    let box = try ChaChaPoly.seal(Data(text.utf8), using: SymmetricKey(data: key), nonce: ChaChaPoly.Nonce(data: iv))
    var bytes = (box.ciphertext + box.tag).base64EncodedData()
    while bytes.last == 61 { bytes.removeLast() }
    bytes.withUnsafeMutableBytes { (buffer: UnsafeMutableRawBufferPointer) in
      for i in buffer.indices {
        if buffer[i] == 43 { buffer[i] = 45 }
        else if buffer[i] == 47 { buffer[i] = 95 }
      }
    }
    return String(decoding: bytes, as: UTF8.self)
  }

  static func open(key: Data, iv: Data, frame: String) throws -> String {
    var bytes = Data(frame.utf8)
    bytes.withUnsafeMutableBytes { (buffer: UnsafeMutableRawBufferPointer) in
      for i in buffer.indices {
        if buffer[i] == 45 { buffer[i] = 43 }
        else if buffer[i] == 95 { buffer[i] = 47 }
      }
    }
    while bytes.count % 4 != 0 { bytes.append(61) }
    guard let data = Data(base64Encoded: bytes), data.count >= 16 else { throw CryptoKitError.incorrectParameterSize }
    let box = try ChaChaPoly.SealedBox(nonce: ChaChaPoly.Nonce(data: iv), ciphertext: data.dropLast(16), tag: data.suffix(16))
    let plain = try ChaChaPoly.open(box, using: SymmetricKey(data: key))
    return String(decoding: plain, as: UTF8.self)
  }
}
