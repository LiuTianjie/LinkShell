#pragma once

#include <atomic>
#include <condition_variable>
#include <cstddef>
#include <cstdint>
#include <deque>
#include <mutex>
#include <thread>
#include <vector>

namespace linkshell::viewer {

// Low-latency WASAPI shared-mode audio player for incoming native UDP ScreenAudioPacket frames.
// Decodes 48 kHz stereo/mono PCM16 natively, and decodes Opus when Windows Media Foundation's
// MFAudioFormat_Opus decoder MFT is present on the system (gracefully ignoring unsupported codecs).
class WasapiAudioPlayer {
 public:
  WasapiAudioPlayer();
  ~WasapiAudioPlayer();

  WasapiAudioPlayer(const WasapiAudioPlayer&) = delete;
  WasapiAudioPlayer& operator=(const WasapiAudioPlayer&) = delete;

  void Start(bool initially_muted);
  void Stop();
  void SetMuted(bool muted);
  bool is_muted() const { return muted_.load(); }

  // Non-blocking enqueue safe to call from the Rust UDP I/O callback thread.
  void EnqueuePacket(const uint8_t* data, size_t len);

 private:
  void RunLoop();

  std::atomic<bool> running_{false};
  std::atomic<bool> muted_{false};
  std::atomic<bool> flush_requested_{false};

  std::mutex queue_mu_;
  std::condition_variable queue_cv_;
  std::deque<std::vector<uint8_t>> queue_;
  std::thread thread_;
};

}  // namespace linkshell::viewer
