#pragma once

#include <algorithm>
#include <array>
#include <atomic>
#include <cmath>
#include <cstdint>
#include <cstring>

namespace linkshell {

/// Lock-free single-producer / single-consumer audio ring buffer for transferring
/// 48 kHz mono Float32 samples between the hidden CoreAudio feeder output device
/// and the public LinkShell Microphone input device inside coreaudiod.
///
/// Designed for strict real-time safety: zero locks, zero heap allocations, bounded
/// latency (trims excess backlog cleanly), and short linear fade-out on underrun so
/// network jitter or mic release never emits audible clicks or pops.
class LinkShellMicRingBuffer {
 public:
  static constexpr uint32_t kCapacity = 16384;  // Power of 2 (~341 ms at 48 kHz)
  static constexpr uint32_t kMask = kCapacity - 1;
  static constexpr uint32_t kTargetLeadFrames = 960;   // 20 ms at 48 kHz
  static constexpr uint32_t kMaxLagFrames = 3840;      // 80 ms hard ceiling before catch-up trim
  static constexpr uint32_t kFadeFrames = 64;          // ~1.3 ms de-click ramp

  void Reset() noexcept {
    read_pos_.store(0, std::memory_order_relaxed);
    write_pos_.store(0, std::memory_order_relaxed);
    last_sample_ = 0.0f;
    fading_ = false;
  }

  /// Aligns the consumer cursor just behind the producer when a microphone client starts
  /// listening while the feeder is already streaming, avoiding stale audio playback.
  void AlignReaderToFresh() noexcept {
    const uint64_t w = write_pos_.load(std::memory_order_acquire);
    const uint64_t target = (w > kTargetLeadFrames) ? (w - kTargetLeadFrames) : 0;
    read_pos_.store(target, std::memory_order_release);
    last_sample_ = 0.0f;
    fading_ = false;
  }

  /// Producer side (called from hidden feeder output WriteMix).
  /// Strict SPSC invariant: never overwrites unread slots `[read_pos_, write_pos_)` that `Read()`
  /// may concurrently consume on coreaudiod's input IO thread.
  void Write(const float* samples, uint32_t count) noexcept {
    if (!samples || count == 0) return;
    const uint64_t w = write_pos_.load(std::memory_order_relaxed);
    const uint64_t r = read_pos_.load(std::memory_order_acquire);
    const uint64_t used = (w >= r) ? (w - r) : kCapacity;
    if (used >= kCapacity) return;
    const uint32_t free_slots = static_cast<uint32_t>(kCapacity - used);
    const uint32_t to_write = std::min(count, free_slots);
    if (to_write == 0) return;
    // When a single burst exceeds free space, retain the freshest tail samples without touching
    // any slot currently owned by the consumer.
    const float* src = samples + (count - to_write);
    for (uint32_t i = 0; i < to_write; ++i) {
      float s = src[i];
      if (!std::isfinite(s)) s = 0.0f;
      else if (s > 1.0f) s = 1.0f;
      else if (s < -1.0f) s = -1.0f;
      buffer_[static_cast<size_t>((w + i) & kMask)] = s;
    }
    write_pos_.store(w + to_write, std::memory_order_release);
  }

  /// Consumer side (called from public virtual microphone ReadInput).
  /// Applies gain (0.0 when muted) and guarantees smooth de-click ramp on underrun.
  void Read(float* out, uint32_t count, float gain, bool feeder_running) noexcept {
    if (!out || count == 0) return;

    const uint64_t w = write_pos_.load(std::memory_order_acquire);
    uint64_t r = read_pos_.load(std::memory_order_relaxed);
    bool snapped = false;

    // Trim excessive backlog cleanly to `kTargetLeadFrames` (publishing the new `read_pos_` ONLY
    // after reading from `buffer_` so `Write()` never overwrites slots we are actively reading).
    if (w < r || (w - r) > kMaxLagFrames) {
      r = (w > kTargetLeadFrames) ? (w - kTargetLeadFrames) : w;
      snapped = true;
    }

    const uint64_t avail = (w >= r) ? (w - r) : 0;
    if (!feeder_running && avail == 0) {
      if (snapped) {
        read_pos_.store(r, std::memory_order_release);
      }
      WriteFadeOutSilence(out, count);
      return;
    }

    const uint32_t to_read = static_cast<uint32_t>(std::min<uint64_t>(avail, count));
    for (uint32_t i = 0; i < to_read; ++i) {
      float s = buffer_[static_cast<size_t>((r + i) & kMask)] * gain;
      if (fading_ && i < kFadeFrames) {
        const float t = static_cast<float>(i + 1) / static_cast<float>(kFadeFrames);
        s = last_sample_ * (1.0f - t) + s * t;
      }
      out[i] = s;
    }

    if (to_read > 0) {
      fading_ = false;
      last_sample_ = out[to_read - 1];
      read_pos_.store(r + to_read, std::memory_order_release);
    } else if (snapped) {
      read_pos_.store(r, std::memory_order_release);
    }

    if (to_read < count) {
      const uint32_t rem = count - to_read;
      WriteFadeOutSilence(out + to_read, rem);
    }
  }

  uint32_t AvailableFrames() const noexcept {
    const uint64_t w = write_pos_.load(std::memory_order_acquire);
    const uint64_t r = read_pos_.load(std::memory_order_acquire);
    if (w <= r) return 0;
    const uint64_t diff = w - r;
    return static_cast<uint32_t>(std::min<uint64_t>(diff, kCapacity));
  }

 private:
  void WriteFadeOutSilence(float* out, uint32_t count) noexcept {
    if (std::fabs(last_sample_) < 1e-6f) {
      std::memset(out, 0, sizeof(float) * count);
      last_sample_ = 0.0f;
      fading_ = true;
      return;
    }
    const uint32_t ramp = std::min<uint32_t>(count, kFadeFrames);
    const float start = last_sample_;
    for (uint32_t i = 0; i < ramp; ++i) {
      const float t = 1.0f - (static_cast<float>(i + 1) / static_cast<float>(kFadeFrames));
      out[i] = start * t;
    }
    if (ramp < count) {
      std::memset(out + ramp, 0, sizeof(float) * (count - ramp));
      last_sample_ = 0.0f;
    } else {
      last_sample_ = out[ramp - 1];
    }
    fading_ = true;
  }

  alignas(64) std::atomic<uint64_t> write_pos_{0};
  alignas(64) std::atomic<uint64_t> read_pos_{0};
  float last_sample_ = 0.0f;
  bool fading_ = false;
  std::array<float, kCapacity> buffer_{};
};

}  // namespace linkshell
