Pod::Spec.new do |s|
  s.name = 'LinkScreen'
  s.version = '1.0.0'
  s.summary = 'Native low-latency screen receiver for LinkShell'
  s.description = 'Receives encrypted Rust UDP + RFC 5766 TURN video, audio, and input and presents the newest VideoToolbox-decoded frame with Metal'
  s.author = ''
  s.homepage = 'https://docs.expo.dev/modules/'
  s.platforms = { :ios => '16.4' }
  s.source = { git: '' }
  s.static_framework = true
  s.dependency 'ExpoModulesCore'
  s.vendored_frameworks = 'Frameworks/LinkShellTransport.xcframework'
  s.frameworks = 'Metal', 'MetalKit', 'CoreVideo', 'CoreMedia', 'VideoToolbox', 'QuartzCore', 'Network', 'WebKit', 'AVFoundation', 'AudioToolbox', 'Security'
  s.source_files = '**/*.swift'
  s.pod_target_xcconfig = { 'DEFINES_MODULE' => 'YES' }
end
