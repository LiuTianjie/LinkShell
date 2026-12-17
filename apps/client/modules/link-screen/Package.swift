// swift-tools-version:5.9
import PackageDescription

// The scheduling, input-packing, and protocol primitives can be checked without a phone, GPU, Rust XCFramework, or Expo.
let package = Package(name: "ScreenTiming", targets: [
  .target(name: "ScreenTiming", path: "ios/Core"),
  .testTarget(name: "ScreenTimingTests", dependencies: ["ScreenTiming"], path: "Tests"),
])
