#pragma once

#include <atomic>
#include <cstddef>
#include <cstdint>
#include <deque>
#include <mutex>
#include <thread>
#include <vector>

namespace linkshell::viewer {

// Event-driven low-latency WASAPI shared-mode audio player for incoming native UDP
// ScreenAudioPacket frames. Uses AUDCLNT_STREAMFLAGS_EVENTCALLBACK with an adaptive 20-40 ms
// jitter buffer (smooth crossfade on trim/underrun, zero Sleep() spin loops). Decodes 48 kHz
// stereo/mono PCM16 natively and Opus via Windows Media Foundation when available.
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
  void SignalWake();

  std::atomic<bool> running_{false};
  std::atomic<bool> muted_{false};
  std::atomic<bool> flush_requested_{false};

  std::mutex queue_mu_;
  std::deque<std::vector<uint8_t>> queue_;
  void* wake_event_ = nullptr;  // Win32 HANDLE (auto-reset)
  std::thread thread_;
};

}  // namespace linkshell::viewer
