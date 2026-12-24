#pragma once

#include <algorithm>
#include <array>
#include <cmath>
#include <cstddef>
#include <cstdint>
#include <cstdio>
#include <deque>
#include <optional>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

#include "helper/helper_core.hpp"

namespace linkshell::native_core {

// Mirror bitmasks from packages/transport-rs/include/linkshell_transport.h so portable
// C++20 unit tests can compile cleanly on macOS/Linux without depending on Windows headers.
inline constexpr uint8_t kFrameFlagKey = (1u << 0);
inline constexpr uint8_t kFrameFlagLtrRefresh = (1u << 1);
inline constexpr uint8_t kFrameFlagLtrMark = (1u << 2);
inline constexpr uint8_t kFrameFlagYuv444 = (1u << 3);

inline constexpr uint8_t kPointerFlagReplaceable = (1u << 0);
inline constexpr uint8_t kPointerFlagHasScroll = (1u << 1);

// ── Candidate IPv4 Filtering & Priority Ranking ─────────────────────────────

inline bool ParseIpv4Octets(std::string_view ip, int out[4]) noexcept {
  if (ip.empty() || ip.size() > 15) return false;
  size_t pos = 0;
  for (int part = 0; part < 4; ++part) {
    if (pos >= ip.size() || ip[pos] < '0' || ip[pos] > '9') return false;
    int val = 0;
    size_t digits = 0;
    while (pos < ip.size() && ip[pos] >= '0' && ip[pos] <= '9') {
      val = val * 10 + (ip[pos] - '0');
      if (val > 255) return false;
      ++pos;
      ++digits;
    }
    if (digits == 0 || digits > 3) return false;
    out[part] = val;
    if (part < 3) {
      if (pos >= ip.size() || ip[pos] != '.') return false;
      ++pos;
    }
  }
  return pos == ip.size();
}

inline bool IsUselessCandidateIpv4(std::string_view ip) noexcept {
  int o[4] = {};
  if (!ParseIpv4Octets(ip, o)) return true;
  if (o[0] == 0 || o[0] == 127) return true;
  if (o[0] == 169 && o[1] == 254) return true;                   // APIPA link-local
  if (o[0] == 198 && (o[1] == 18 || o[1] == 19)) return true;    // Clash/Surge Fake-IP (RFC 2544)
  if (o[0] >= 224) return true;                                  // Multicast / reserved
  return false;
}

inline bool IsRfc1918Ipv4(std::string_view ip) noexcept {
  int o[4] = {};
  if (!ParseIpv4Octets(ip, o)) return false;
  if (o[0] == 10) return true;
  if (o[0] == 192 && o[1] == 168) return true;
  if (o[0] == 172 && o[1] >= 16 && o[1] <= 31) return true;
  return false;
}

inline bool IsTailscaleCgnatIpv4(std::string_view ip) noexcept {
  int o[4] = {};
  if (!ParseIpv4Octets(ip, o)) return false;
  return o[0] == 100 && o[1] >= 64 && o[1] <= 127;
}

inline int HexDigitValue(char c) noexcept {
  if (c >= '0' && c <= '9') return c - '0';
  if (c >= 'a' && c <= 'f') return 10 + (c - 'a');
  if (c >= 'A' && c <= 'F') return 10 + (c - 'A');
  return -1;
}

// Strict RFC 4291 hex-group IPv6 parser (supports `::` compression; rejects `%zone` suffixes and
// dotted-IPv4 embedded tails, neither of which are global unicast IPv6).
inline bool ParseIpv6Bytes(std::string_view ip, uint8_t out[16]) noexcept {
  if (ip.empty() || ip.size() > 39) return false;
  uint16_t head[8] = {};
  uint16_t tail[8] = {};
  size_t head_len = 0;
  size_t tail_len = 0;
  bool seen_compress = false;
  size_t i = 0;
  const size_t n = ip.size();

  if (n >= 2 && ip[0] == ':' && ip[1] == ':') {
    seen_compress = true;
    i = 2;
    if (i == n) {
      for (size_t b = 0; b < 16; ++b) out[b] = 0;
      return true;
    }
  } else if (ip[0] == ':') {
    return false;
  }

  while (i < n) {
    uint32_t val = 0;
    size_t digits = 0;
    while (i < n && ip[i] != ':') {
      int d = HexDigitValue(ip[i]);
      if (d < 0 || digits >= 4) return false;
      val = (val << 4) | static_cast<uint32_t>(d);
      ++digits;
      ++i;
    }
    if (digits == 0) return false;
    if (!seen_compress) {
      if (head_len >= 8) return false;
      head[head_len++] = static_cast<uint16_t>(val);
    } else {
      if (tail_len >= 8) return false;
      tail[tail_len++] = static_cast<uint16_t>(val);
    }
    if (i == n) break;
    // ip[i] == ':'
    ++i;
    if (i == n) return false;  // trailing single ':'
    if (ip[i] == ':') {
      if (seen_compress) return false;  // second '::'
      seen_compress = true;
      ++i;
      if (i == n) break;  // trailing '::' is valid (e.g. "2408:8207::")
    }
  }

  if (seen_compress) {
    if (head_len + tail_len >= 8) return false;
  } else {
    if (head_len != 8) return false;
  }

  uint16_t segs[8] = {};
  for (size_t k = 0; k < head_len; ++k) segs[k] = head[k];
  const size_t tail_start = 8 - tail_len;
  for (size_t k = 0; k < tail_len; ++k) segs[tail_start + k] = tail[k];
  for (size_t k = 0; k < 8; ++k) {
    out[k * 2] = static_cast<uint8_t>((segs[k] >> 8) & 0xFF);
    out[k * 2 + 1] = static_cast<uint8_t>(segs[k] & 0xFF);
  }
  return true;
}

// Returns true strictly for routable Global Unicast IPv6 (`2000::/3`), excluding `::1`,
// link-local (`fe80::/10`), ULA (`fc00::/7`, incl. Tailscale `fd7a:115c:a1e0::/48`), multicast,
// IPv4-mapped, Teredo (`2001:0000::/32`), benchmarking (`2001:2::/48`), documentation
// (`2001:db8::/32`), and 6to4 (`2002::/16`).
inline bool IsGlobalUnicastIpv6(std::string_view ip) noexcept {
  uint8_t b[16] = {};
  if (!ParseIpv6Bytes(ip, b)) return false;
  if ((b[0] & 0xE0u) != 0x20u) return false;
  if (b[0] == 0x20u && b[1] == 0x01u && b[2] == 0x00u && b[3] == 0x00u) return false;  // Teredo
  if (b[0] == 0x20u && b[1] == 0x01u && b[2] == 0x00u && b[3] == 0x02u && b[4] == 0x00u && b[5] == 0x00u) {
    return false;  // RFC 5180 benchmarking
  }
  if (b[0] == 0x20u && b[1] == 0x01u && b[2] == 0x0du && b[3] == 0xb8u) return false;  // RFC 3849 doc
  if (b[0] == 0x20u && b[1] == 0x02u) return false;                                     // 6to4
  return true;
}

inline bool IsOverlayTunnelAdapter(std::string_view friendly, std::string_view desc, std::string_view ip) {
  if (IsTailscaleCgnatIpv4(ip)) return true;
  static constexpr const char* kOverlayPatterns[] = {
      "tailscale",
      "wireguard",
      "wintun",
      "zerotier",
      "headscale",
      "nebula",
      "openvpn",
  };
  for (const char* pat : kOverlayPatterns) {
    if (helper::ContainsIgnoreCaseAscii(friendly, pat) || helper::ContainsIgnoreCaseAscii(desc, pat)) {
      return true;
    }
  }
  return false;
}

inline bool IsVirtualAdapterName(std::string_view friendly, std::string_view desc) {
  static constexpr const char* kVirtualPatterns[] = {
      "vethernet",
      "hyper-v",
      "wsl",
      "docker",
      "vmware",
      "virtualbox",
      "vbox",
      "loopback",
      "bluetooth",
      "wi-fi direct",
      "teredo",
      "isatap",
      "6to4",
      "npcap",
      "km-test",
      "local area connection*",
  };
  for (const char* pat : kVirtualPatterns) {
    if (helper::ContainsIgnoreCaseAscii(friendly, pat) || helper::ContainsIgnoreCaseAscii(desc, pat)) {
      return true;
    }
  }
  // Chinese Windows Bluetooth / Wi-Fi Direct virtual adapters ("蓝牙", "本地连接*").
  if (friendly.find("\xe8\x93\x9d\xe7\x89\x99") != std::string_view::npos) return true;
  if (friendly.find("\xe6\x9c\xac\xe5\x9c\xb0\xe8\xbf\x9e\xe6\x8e\xa5*") != std::string_view::npos) return true;
  return false;
}

struct CandidateIpEntry {
  std::string ip;
  std::string friendly_name;
  std::string description;
  bool is_tunnel = false;
  bool has_gateway = false;
};

// Filters out loopback/link-local/Fake-IP/WSL/Hyper-V/Docker virtual adapters while preserving
// Tailscale/WireGuard (`IF_TYPE_TUNNEL`) and Global Unicast IPv6 (`2000::/3`, max 2 addresses),
// prioritizing physical RFC1918 LAN IPv4 first, then Global IPv6 / Public IPv4, then overlay tunnels.
inline std::vector<std::string> SelectCandidateIPs(const std::vector<CandidateIpEntry>& entries, size_t max_ips = 8) {
  struct Ranked {
    int rank;
    size_t order;
    bool is_ipv6;
    std::string ip;
  };
  std::vector<Ranked> ranked;
  std::vector<Ranked> vm_fallback;
  ranked.reserve(entries.size());

  for (size_t i = 0; i < entries.size(); ++i) {
    const auto& e = entries[i];
    const bool is_v6 = (e.ip.find(':') != std::string::npos);
    if (is_v6) {
      if (!IsGlobalUnicastIpv6(e.ip)) continue;
      const bool virt = IsVirtualAdapterName(e.friendly_name, e.description);
      if (virt) {
        if (e.has_gateway && !e.is_tunnel) {
          vm_fallback.push_back({4, i, true, e.ip});
        }
        continue;
      }
      int score = e.is_tunnel ? 3 : (e.has_gateway ? 1 : 2);
      ranked.push_back({score, i, true, e.ip});
      continue;
    }

    if (IsUselessCandidateIpv4(e.ip)) continue;

    const bool overlay = IsOverlayTunnelAdapter(e.friendly_name, e.description, e.ip);
    const bool virt = IsVirtualAdapterName(e.friendly_name, e.description);

    if (virt && !overlay) {
      // Hyper-V External Virtual Switch or cloud VM primary NIC (has a default gateway):
      // keep only as lowest-priority fallback when no physical NIC exists.
      if (e.has_gateway && !e.is_tunnel) {
        vm_fallback.push_back({4, i, false, e.ip});
      }
      continue;
    }

    int score = 2;
    if (e.is_tunnel || overlay) {
      // Allow IF_TYPE_TUNNEL (Tailscale / WireGuard / WinTUN), ranked after physical LAN
      // so LAN beats tunnel during candidate exchange while Tailscale works across WAN/NAT.
      score = 3;
    } else if (IsRfc1918Ipv4(e.ip)) {
      score = e.has_gateway ? 0 : 1;
    } else {
      score = e.has_gateway ? 1 : 2;
    }
    ranked.push_back({score, i, false, e.ip});
  }

  if (ranked.empty()) {
    ranked = std::move(vm_fallback);
  }

  std::stable_sort(ranked.begin(), ranked.end(), [](const Ranked& a, const Ranked& b) {
    if (a.rank != b.rank) return a.rank < b.rank;
    return a.order < b.order;
  });

  std::vector<std::string> out;
  out.reserve(std::min(max_ips, ranked.size()));
  size_t ipv6_count = 0;
  constexpr size_t kMaxGlobalIpv6 = 2;
  for (const auto& r : ranked) {
    if (r.is_ipv6 && ipv6_count >= kMaxGlobalIpv6) continue;
    if (std::find(out.begin(), out.end(), r.ip) == out.end()) {
      out.push_back(r.ip);
      if (r.is_ipv6) ++ipv6_count;
      if (out.size() >= max_ips) break;
    }
  }
  return out;
}

inline std::string JoinCandidateIPsCsv(const std::vector<std::string>& ips) {
  std::string csv;
  for (size_t i = 0; i < ips.size(); ++i) {
    if (i > 0) csv.push_back(',');
    csv += ips[i];
  }
  return csv;
}

// ── Decoder needsKey / LTR-Refresh Gate ─────────────────────────────────────

class DecodeGate {
 public:
  void OnMftCreated() noexcept {
    awaiting_idr_ = true;
    needs_key_ = true;
  }

  // Called on Reset() (e.g. screen.configure or discontinuity): gate dependent P-frames
  // while preserving LTR-refresh recovery frames when the MFT DPB is already initialized.
  void OnReset() noexcept {
    needs_key_ = true;
  }

  // Called on recoverable delta error or single-slot queue drop without destroying the MFT DPB.
  void OnRecoverableError() noexcept {
    needs_key_ = true;
  }

  bool ShouldAccept(uint8_t frame_flags, bool has_key_nal) const noexcept {
    const bool is_key = ((frame_flags & kFrameFlagKey) != 0) || has_key_nal;
    const bool is_ltr_refresh = (frame_flags & kFrameFlagLtrRefresh) != 0;
    if (awaiting_idr_) {
      return is_key;
    }
    if (needs_key_) {
      return is_key || is_ltr_refresh;
    }
    return true;
  }

  void OnFrameDecoded(uint8_t frame_flags, bool has_key_nal) noexcept {
    const bool is_key = ((frame_flags & kFrameFlagKey) != 0) || has_key_nal;
    const bool is_ltr_refresh = (frame_flags & kFrameFlagLtrRefresh) != 0;
    if (is_key) {
      awaiting_idr_ = false;
      needs_key_ = false;
    } else if (is_ltr_refresh && !awaiting_idr_) {
      needs_key_ = false;
    }
  }

  bool awaiting_idr() const noexcept { return awaiting_idr_; }
  bool needs_key() const noexcept { return needs_key_; }

 private:
  bool awaiting_idr_ = true;
  bool needs_key_ = true;
};

// ── Compact Binary Click & Scroll Payloads (Mac <-> Win Byte-for-Byte) ──────

inline std::array<uint8_t, 7> PackClickPayload(
    uint8_t button,
    uint8_t clicks,
    uint8_t mods,
    uint16_t x_u16,
    uint16_t y_u16) noexcept {
  uint8_t clamped_clicks = static_cast<uint8_t>(std::clamp<int>(clicks, 1, 3));
  return {
      button,
      clamped_clicks,
      mods,
      static_cast<uint8_t>((x_u16 >> 8) & 0xFF),
      static_cast<uint8_t>(x_u16 & 0xFF),
      static_cast<uint8_t>((y_u16 >> 8) & 0xFF),
      static_cast<uint8_t>(y_u16 & 0xFF),
  };
}

struct ClickPayload {
  uint8_t button = 0;
  uint8_t clicks = 1;
  uint8_t mods = 0;
  bool has_coords = false;
  uint16_t x_u16 = 0;
  uint16_t y_u16 = 0;
};

inline bool UnpackClickPayload(const uint8_t* payload, size_t len, ClickPayload* out) noexcept {
  if (!payload || !out || len < 3) return false;
  if (payload[0] < 1 || payload[0] > 3) return false;
  out->button = payload[0];
  out->clicks = static_cast<uint8_t>(std::clamp<int>(payload[1], 1, 3));
  out->mods = payload[2];
  if (len >= 7) {
    out->has_coords = true;
    out->x_u16 = static_cast<uint16_t>((static_cast<uint16_t>(payload[3]) << 8) | payload[4]);
    out->y_u16 = static_cast<uint16_t>((static_cast<uint16_t>(payload[5]) << 8) | payload[6]);
  } else {
    out->has_coords = false;
    out->x_u16 = 0;
    out->y_u16 = 0;
  }
  return true;
}

inline int16_t ScaleScrollToI16(double delta) noexcept {
  if (!std::isfinite(delta)) return 0;
  long long scaled = std::llround(delta * 10.0);
  if (scaled < -32767) scaled = -32767;
  if (scaled > 32767) scaled = 32767;
  return static_cast<int16_t>(scaled);
}

inline double DecodeScrollFromI16(int16_t v) noexcept {
  return static_cast<double>(v) / 10.0;
}

// ── Triple-Click Detector ───────────────────────────────────────────────────

class MultiClickTracker {
 public:
  uint8_t RecordClick(
      uint8_t button,
      uint32_t msg_time_ms,
      int x,
      int y,
      uint32_t dbl_time_ms,
      int dbl_cx,
      int dbl_cy) noexcept {
    const uint32_t max_dt = std::clamp<uint32_t>(dbl_time_ms, 100, 2000);
    const int max_dx = std::max(4, dbl_cx / 2);
    const int max_dy = std::max(4, dbl_cy / 2);
    const uint32_t dt = msg_time_ms - last_time_ms_;
    const int dx = std::abs(x - last_x_);
    const int dy = std::abs(y - last_y_);

    if (has_last_ && button == last_button_ && dt <= max_dt && dx <= max_dx && dy <= max_dy) {
      click_count_ = (click_count_ >= 3) ? 1 : static_cast<uint8_t>(click_count_ + 1);
    } else {
      click_count_ = 1;
    }
    has_last_ = true;
    last_button_ = button;
    last_time_ms_ = msg_time_ms;
    last_x_ = x;
    last_y_ = y;
    return click_count_;
  }

  void Reset() noexcept {
    has_last_ = false;
    click_count_ = 0;
  }

 private:
  bool has_last_ = false;
  uint8_t last_button_ = 0;
  uint8_t click_count_ = 0;
  uint32_t last_time_ms_ = 0;
  int last_x_ = 0;
  int last_y_ = 0;
};

// ── 1000 Hz Mouse Move Coalescer ────────────────────────────────────────────

class PointerCoalescer {
 public:
  explicit PointerCoalescer(int64_t min_interval_us = 4000) noexcept
      : min_interval_us_(min_interval_us) {}

  struct MoveSample {
    uint16_t x = 0;
    uint16_t y = 0;
    uint8_t buttons = 0;
    uint8_t mods = 0;
  };

  // Returns a sample to transmit immediately if due, or std::nullopt if coalesced/unchanged.
  std::optional<MoveSample> OnMove(int64_t now_us, uint16_t x, uint16_t y, uint8_t buttons, uint8_t mods) noexcept {
    if (has_sent_ && x == last_sent_.x && y == last_sent_.y &&
        buttons == last_sent_.buttons && mods == last_sent_.mods) {
      has_pending_ = false;
      return std::nullopt;
    }
    const bool state_changed = !has_sent_ || buttons != last_sent_.buttons || mods != last_sent_.mods;
    if (state_changed || (now_us - last_sent_us_) >= min_interval_us_) {
      last_sent_ = {x, y, buttons, mods};
      last_sent_us_ = now_us;
      has_sent_ = true;
      has_pending_ = false;
      return last_sent_;
    }
    pending_ = {x, y, buttons, mods};
    has_pending_ = true;
    return std::nullopt;
  }

  // Flushes any deferred trailing mouse position (called by a short timer or before clicks/scrolls).
  std::optional<MoveSample> FlushPending(int64_t now_us) noexcept {
    if (!has_pending_) return std::nullopt;
    has_pending_ = false;
    if (has_sent_ && pending_.x == last_sent_.x && pending_.y == last_sent_.y &&
        pending_.buttons == last_sent_.buttons && pending_.mods == last_sent_.mods) {
      return std::nullopt;
    }
    last_sent_ = pending_;
    last_sent_us_ = now_us;
    has_sent_ = true;
    return last_sent_;
  }

  void RecordImmediateSent(int64_t now_us, uint16_t x, uint16_t y, uint8_t buttons, uint8_t mods) noexcept {
    last_sent_ = {x, y, buttons, mods};
    last_sent_us_ = now_us;
    has_sent_ = true;
    has_pending_ = false;
  }

  bool has_pending() const noexcept { return has_pending_; }

  void Reset() noexcept {
    has_sent_ = false;
    has_pending_ = false;
    last_sent_us_ = 0;
  }

 private:
  int64_t min_interval_us_ = 4000;
  bool has_sent_ = false;
  bool has_pending_ = false;
  int64_t last_sent_us_ = 0;
  MoveSample last_sent_{};
  MoveSample pending_{};
};

// ── UTF-8 Safe Chunking (<= 768 UTF-8 bytes per LS_INPUT_TEXT event) ────────

inline std::vector<std::string> ChunkUtf8Text(std::string_view utf8, size_t max_chunk_bytes = 768) {
  std::vector<std::string> chunks;
  if (utf8.empty() || max_chunk_bytes == 0) return chunks;
  size_t pos = 0;
  while (pos < utf8.size()) {
    size_t end = std::min(utf8.size(), pos + max_chunk_bytes);
    if (end < utf8.size()) {
      // Back up if we landed inside a multi-byte UTF-8 continuation sequence (10xxxxxx).
      size_t safe = end;
      while (safe > pos && (static_cast<uint8_t>(utf8[safe]) & 0xC0u) == 0x80u) {
        --safe;
      }
      if (safe > pos) end = safe;
    }
    chunks.emplace_back(utf8.substr(pos, end - pos));
    pos = end;
  }
  return chunks;
}

// ── Adaptive Low-Latency Audio Jitter Buffer (20-40ms target, zero clicks) ──

class AudioJitterBuffer {
 public:
  static constexpr int kSampleRate = 48000;
  static constexpr size_t kFramesPerMs = 48;
  static constexpr int kMinTargetMs = 20;
  static constexpr int kMaxTargetMs = 40;
  static constexpr int kHardCapMs = 60;
  static constexpr size_t kCrossfadeFrames = 96;  // 2 ms linear crossfade

  void Reset() {
    fifo_.clear();
    primed_ = false;
    last_arrival_us_ = 0;
    jitter_ms_ema_ = 0.0;
    target_ms_ = kMinTargetMs;
    last_l_ = 0;
    last_r_ = 0;
    need_fade_in_ = false;
  }

  void PushStereoFrames(const int16_t* stereo_pcm, size_t frame_count, int64_t now_us) {
    if (!stereo_pcm || frame_count == 0) return;

    if (last_arrival_us_ > 0 && now_us >= last_arrival_us_) {
      double dt_ms = static_cast<double>(now_us - last_arrival_us_) / 1000.0;
      double expected_ms = static_cast<double>(frame_count) / static_cast<double>(kFramesPerMs);
      if (dt_ms < 250.0) {
        double dev = std::abs(dt_ms - expected_ms);
        jitter_ms_ema_ = jitter_ms_ema_ * 0.875 + dev * 0.125;
        int desired = static_cast<int>(std::lround(static_cast<double>(kMinTargetMs) + jitter_ms_ema_ * 1.5));
        target_ms_ = std::clamp(desired, kMinTargetMs, kMaxTargetMs);
      }
    }
    last_arrival_us_ = now_us;

    fifo_.insert(fifo_.end(), stereo_pcm, stereo_pcm + frame_count * 2);

    // If queued audio grows past hard cap, smoothly trim down to target_ms with a 2 ms crossfade
    // instead of hard-flushing (eliminates audible clicks while bounding latency < 40 ms).
    const size_t cap_frames = static_cast<size_t>(kHardCapMs) * kFramesPerMs;
    const size_t target_frames = static_cast<size_t>(target_ms_) * kFramesPerMs;
    if (BufferedFrames() > cap_frames) {
      const size_t drop_frames = BufferedFrames() - target_frames;
      const size_t fade = std::min(kCrossfadeFrames, std::min(drop_frames, target_frames));
      if (fade > 0) {
        for (size_t i = 0; i < fade; ++i) {
          float w = static_cast<float>(i) / static_cast<float>(fade);
          size_t old_idx = i * 2;
          size_t new_idx = (drop_frames + i) * 2;
          float l = static_cast<float>(fifo_[old_idx]) * (1.0f - w) + static_cast<float>(fifo_[new_idx]) * w;
          float r = static_cast<float>(fifo_[old_idx + 1]) * (1.0f - w) + static_cast<float>(fifo_[new_idx + 1]) * w;
          fifo_[new_idx] = static_cast<int16_t>(std::clamp<int>(static_cast<int>(std::lrintf(l)), -32768, 32767));
          fifo_[new_idx + 1] = static_cast<int16_t>(std::clamp<int>(static_cast<int>(std::lrintf(r)), -32768, 32767));
        }
      }
      fifo_.erase(fifo_.begin(), fifo_.begin() + static_cast<std::ptrdiff_t>(drop_frames * 2));
    }

    if (!primed_ && BufferedFrames() >= target_frames) {
      primed_ = true;
      need_fade_in_ = true;
    }
  }

  // Non-destructively pulls up to `max_frames` currently buffered stereo frames into `out_stereo`.
  // Returns actual frames pulled (0 if still priming or temporarily empty while the hardware
  // endpoint buffer still has queued frames). NEVER zero-pads or drops `primed_` on partial reads.
  size_t PullAvailableStereoFrames(int16_t* out_stereo, size_t max_frames) {
    if (!out_stereo || max_frames == 0 || !primed_) return 0;

    const size_t avail = BufferedFrames();
    if (avail == 0) return 0;

    const size_t take = std::min(avail, max_frames);
    for (size_t i = 0; i < take * 2; ++i) {
      out_stereo[i] = fifo_[i];
    }
    fifo_.erase(fifo_.begin(), fifo_.begin() + static_cast<std::ptrdiff_t>(take * 2));

    if (need_fade_in_) {
      need_fade_in_ = false;
      const size_t fade = std::min(kCrossfadeFrames, take);
      for (size_t i = 0; i < fade; ++i) {
        float w = static_cast<float>(i + 1) / static_cast<float>(fade);
        out_stereo[i * 2] = static_cast<int16_t>(std::lrintf(static_cast<float>(out_stereo[i * 2]) * w));
        out_stereo[i * 2 + 1] = static_cast<int16_t>(std::lrintf(static_cast<float>(out_stereo[i * 2 + 1]) * w));
      }
    }

    last_l_ = out_stereo[(take - 1) * 2];
    last_r_ = out_stereo[(take - 1) * 2 + 1];
    return take;
  }

  // Called ONLY on a true hardware endpoint underrun (endpoint padding == 0 && jitter buffer empty).
  // Writes a smooth 2 ms fade-out tail to zero and leaves `primed_ = false` so the next burst
  // re-primes cleanly without a pop.
  size_t EmitUnderrunFadeOut(int16_t* out_stereo, size_t frames) {
    if (!out_stereo || frames == 0 || !primed_) return 0;
    primed_ = false;
    const size_t fade = std::min(kCrossfadeFrames, frames);
    for (size_t i = 0; i < fade; ++i) {
      float w = 1.0f - static_cast<float>(i + 1) / static_cast<float>(fade);
      out_stereo[i * 2] = static_cast<int16_t>(std::lrintf(static_cast<float>(last_l_) * w));
      out_stereo[i * 2 + 1] = static_cast<int16_t>(std::lrintf(static_cast<float>(last_r_) * w));
    }
    for (size_t i = fade; i < frames; ++i) {
      out_stereo[i * 2] = 0;
      out_stereo[i * 2 + 1] = 0;
    }
    last_l_ = 0;
    last_r_ = 0;
    return frames;
  }

  // Convenience pull when the caller requires an exact fixed-size block and treats any shortfall
  // as an immediate endpoint underrun.
  size_t PullStereoFrames(int16_t* out_stereo, size_t requested_frames) {
    if (!out_stereo || requested_frames == 0 || !primed_) return 0;
    const size_t take = PullAvailableStereoFrames(out_stereo, requested_frames);
    if (take == requested_frames) return take;
    const size_t tail = EmitUnderrunFadeOut(out_stereo + take * 2, requested_frames - take);
    return take + tail;
  }

  size_t BufferedFrames() const noexcept { return fifo_.size() / 2; }
  int target_ms() const noexcept { return target_ms_; }
  bool primed() const noexcept { return primed_; }

 private:
  std::deque<int16_t> fifo_;
  bool primed_ = false;
  bool need_fade_in_ = false;
  int64_t last_arrival_us_ = 0;
  double jitter_ms_ema_ = 0.0;
  int target_ms_ = kMinTargetMs;
  int16_t last_l_ = 0;
  int16_t last_r_ = 0;
};

// ── Precise Microsecond / QPC Frame-Rate Capper ─────────────────────────────

class FrameRateCapper {
 public:
  void Reset() noexcept {
    has_next_ = false;
    next_due_us_ = 0;
  }

  // Returns microseconds remaining before the next frame should be encoded (0 if due now).
  int64_t RemainingWaitUs(int64_t now_us, int target_fps) const noexcept {
    if (!has_next_ || target_fps <= 0) return 0;
    // Allow 500 us early slack so VSync-aligned 60/120 Hz captures don't skip on phase jitter.
    int64_t rem = next_due_us_ - now_us;
    return rem > 500 ? rem : 0;
  }

  bool TryConsume(int64_t now_us, int target_fps, bool force_urgent) noexcept {
    const int fps = std::clamp(target_fps, 1, 240);
    const int64_t interval_us = 1'000'000 / fps;
    if (force_urgent || !has_next_) {
      next_due_us_ = now_us + interval_us;
      has_next_ = true;
      return true;
    }
    if (now_us + 500 < next_due_us_) {
      return false;
    }
    // Advance smoothly without building burst credit after idle gaps.
    int64_t advanced = next_due_us_ + interval_us;
    if (advanced < now_us) {
      next_due_us_ = now_us + interval_us;
    } else {
      next_due_us_ = advanced;
    }
    return true;
  }

 private:
  bool has_next_ = false;
  int64_t next_due_us_ = 0;
};

// ── Async MFT Per-Input PendingFrameMeta FIFO ───────────────────────────────

struct PendingFrameMeta {
  bool force_key = false;
  bool mark_ltr = false;
  uint32_t mark_ltr_slot = 0;
  uint32_t ltr_token = 0;
  bool use_ltr_refresh = false;
  uint64_t captured_us = 0;
  uint8_t dirty_pct = 100;
};

class PendingFrameMetaQueue {
 public:
  static constexpr size_t kMaxDepth = 8;

  void Push(PendingFrameMeta meta) {
    queue_.push_back(meta);
    while (queue_.size() > kMaxDepth) {
      queue_.pop_front();
    }
  }

  PendingFrameMeta PopOrDefault() {
    if (queue_.empty()) return PendingFrameMeta{};
    PendingFrameMeta m = queue_.front();
    queue_.pop_front();
    return m;
  }

  void Clear() { queue_.clear(); }
  size_t Size() const noexcept { return queue_.size(); }
  bool Empty() const noexcept { return queue_.empty(); }

 private:
  std::deque<PendingFrameMeta> queue_;
};

// ── DXGI Dirty + Move Rect Coverage Calculator ──────────────────────────────

struct PixelRect {
  int32_t left = 0;
  int32_t top = 0;
  int32_t right = 0;
  int32_t bottom = 0;
};

inline uint8_t ComputeCombinedDirtyPct(
    int width,
    int height,
    const std::vector<PixelRect>& dirty_rects,
    const std::vector<PixelRect>& move_dest_rects) noexcept {
  if (width <= 0 || height <= 0) return 100;
  if (dirty_rects.empty() && move_dest_rects.empty()) return 0;

  const int64_t total_pixels = static_cast<int64_t>(width) * static_cast<int64_t>(height);
  int64_t changed_pixels = 0;
  auto accumulate = [&](const std::vector<PixelRect>& rects) {
    for (const auto& rc : rects) {
      int32_t l = std::clamp<int32_t>(rc.left, 0, width);
      int32_t t = std::clamp<int32_t>(rc.top, 0, height);
      int32_t r = std::clamp<int32_t>(rc.right, l, width);
      int32_t b = std::clamp<int32_t>(rc.bottom, t, height);
      changed_pixels += static_cast<int64_t>(r - l) * static_cast<int64_t>(b - t);
    }
  };
  accumulate(dirty_rects);
  accumulate(move_dest_rects);

  if (changed_pixels <= 0) return 0;
  double ratio = std::min(1.0, static_cast<double>(changed_pixels) / static_cast<double>(std::max<int64_t>(1, total_pixels)));
  int pct = static_cast<int>(std::lround(ratio * 100.0));
  return static_cast<uint8_t>(std::clamp(pct, 1, 100));
}

// ── DXGI Present Tearing Eligibility Policy ─────────────────────────────────

inline bool ShouldUseAllowTearing(
    bool smooth,
    bool allow_tearing_supported,
    bool using_dcomp,
    bool is_child_hwnd,
    bool has_cutout_region) noexcept {
  // DXGI_PRESENT_ALLOW_TEARING fails with DXGI_ERROR_INVALID_CALL on DirectComposition swap chains,
  // cross-process WS_CHILD windows, and HWNDs with SetWindowRgn cutout regions.
  if (smooth || !allow_tearing_supported || using_dcomp || is_child_hwnd || has_cutout_region) {
    return false;
  }
  return true;
}

// ── Portable WebRTC LanFloor State Machine (Wi-Fi-Safe #12 Fix) ─────────────

struct LanFloorTuning {
  int floor_bps = 8'000'000;
  int window_seconds = 4;
  double rtt_ms = 20.0;
  double lift_rtt_ms = 65.0;
  double loss = 0.01;
  double lift_loss = 0.05;
  double send_delay_ms = 10.0;
  double lift_send_delay_ms = 50.0;
  int settle_seconds = 5;
  int lift_send_delay_seconds = 3;
  int recalm_seconds = 30;
  int max_lifts = 2;
};

class LanFloorCore {
 public:
  struct Endpoint {
    std::string type;
    std::string address;
  };

  struct Second {
    std::optional<Endpoint> local;
    std::optional<Endpoint> remote;
    std::optional<double> rtt_ms;
    std::optional<double> fraction_lost;
    std::optional<double> send_delay_ms;
  };

  enum class ActionKind { kKeep, kApply, kLift };
  struct Action {
    ActionKind kind = ActionKind::kKeep;
    int floor_bps = 0;
    std::string reason;
  };

  explicit LanFloorCore(LanFloorTuning cfg = {}) : cfg_(cfg) {}

  static bool IsLocalEndpoint(const std::optional<Endpoint>& ep) {
    if (!ep) return false;
    if (ep->type != "host" && ep->type != "prflx") return false;
    std::string addr = helper::ToLowerAscii(ep->address);
    if (addr.size() >= 6 && addr.compare(addr.size() - 6, 6, ".local") == 0) return true;
    if (addr.find(':') != std::string::npos) {
      return addr == "::1" || addr.rfind("fe8", 0) == 0 || addr.rfind("fe9", 0) == 0 ||
             addr.rfind("fea", 0) == 0 || addr.rfind("feb", 0) == 0 ||
             addr.rfind("fc", 0) == 0 || addr.rfind("fd", 0) == 0;
    }
    int o[4] = {};
    if (!ParseIpv4Octets(addr, o)) return false;
    if (o[0] == 10 || o[0] == 127) return true;
    if (o[0] == 192 && o[1] == 168) return true;
    if (o[0] == 169 && o[1] == 254) return true;
    if (o[0] == 172 && o[1] >= 16 && o[1] <= 31) return true;
    return false;
  }

  Action Judge(const Second& second, int ceiling_bps) {
    if (second.rtt_ms && std::isfinite(*second.rtt_ms) && *second.rtt_ms >= 0.0) {
      rtts_.push_back(*second.rtt_ms);
      while (static_cast<int>(rtts_.size()) > cfg_.window_seconds) rtts_.pop_front();
    }
    bool local = IsLocalEndpoint(second.local) && IsLocalEndpoint(second.remote);
    double lost = second.fraction_lost.value_or(0.0);
    double waited = second.send_delay_ms.value_or(0.0);

    if (floor_) {
      held_ += 1;
      if (!local) return Lift("the media left the local network");
      if (lost > cfg_.lift_loss) {
        char buf[96];
        std::snprintf(buf, sizeof(buf), "%.0f%% of packets were lost", lost * 100.0);
        return Lift(buf);
      }
      queued_ = (held_ > cfg_.settle_seconds && waited > cfg_.lift_send_delay_ms) ? (queued_ + 1) : 0;
      if (queued_ >= cfg_.lift_send_delay_seconds) {
        char buf[128];
        std::snprintf(buf, sizeof(buf), "packets waited %.0f ms to be sent, for %d s running", waited, queued_);
        return Lift(buf);
      }
      if (held_ > cfg_.settle_seconds && static_cast<int>(rtts_.size()) >= cfg_.window_seconds) {
        double lowest = *std::min_element(rtts_.begin(), rtts_.end());
        if (lowest > cfg_.lift_rtt_ms) {
          char buf[96];
          std::snprintf(buf, sizeof(buf), "the round trip stayed above %.0f ms", lowest);
          return Lift(buf);
        }
      }
      int wanted = std::min(cfg_.floor_bps, ceiling_bps);
      if (wanted != *floor_) {
        floor_ = wanted;
        return {ActionKind::kApply, wanted, {}};
      }
      return {ActionKind::kKeep, 0, {}};
    }

    if (lifts_ >= cfg_.max_lifts) return {ActionKind::kKeep, 0, {}};
    bool quiet = local && lost < cfg_.loss && waited <= cfg_.send_delay_ms &&
                 static_cast<int>(rtts_.size()) >= cfg_.window_seconds &&
                 (*std::min_element(rtts_.begin(), rtts_.end()) < cfg_.rtt_ms);
    calm_ = quiet ? (calm_ + 1) : 0;
    if (calm_ < (lifts_ == 0 ? 1 : cfg_.recalm_seconds)) return {ActionKind::kKeep, 0, {}};

    int wanted = std::min(cfg_.floor_bps, ceiling_bps);
    floor_ = wanted;
    held_ = 0;
    queued_ = 0;
    return {ActionKind::kApply, wanted, {}};
  }

  std::optional<int> current_floor() const noexcept { return floor_; }
  int lifts() const noexcept { return lifts_; }

 private:
  Action Lift(std::string reason) {
    floor_.reset();
    rtts_.clear();
    calm_ = 0;
    held_ = 0;
    queued_ = 0;
    lifts_ += 1;
    return {ActionKind::kLift, 0, std::move(reason)};
  }

  LanFloorTuning cfg_{};
  std::optional<int> floor_;
  std::deque<double> rtts_;
  int calm_ = 0;
  int lifts_ = 0;
  int held_ = 0;
  int queued_ = 0;
};

// ── Receiver Bounded Video Decode Queue & Soft-Recovery Status Codes ────────

// Wire-compatible status codes passed to `ls_transport_notify_frame_decoded(..., ok)`:
//   0 = real hardware decoder failure (triggers hard DPB wipe / RECOVERY_DECODE_ERR -> true IDR)
//   1 = decoded cleanly
//   2 = soft discontinuity / gated delta / queue overflow (triggers LTR-preserving RECOVERY_EXPIRED)
inline constexpr uint8_t kDecodeError = 0;
inline constexpr uint8_t kDecodeOk = 1;
inline constexpr uint8_t kDecodeSoftDiscontinuity = 2;

// Bounded FIFO queue between the Rust UDP I/O thread and the dedicated D3D11VA decode thread.
// Absorbs 3-16 frame Wi-Fi `take_ready()` bursts cleanly (capacity = 24, age cap = 400 ms) with
// zero shed-induced IDR loops, while letting incoming independent KEY/LTR-refresh frames supersede
// stale backlog immediately and never evicting an unread front KEY/LTR frame.
template <typename T>
class VideoDecodeQueue {
 public:
  static constexpr size_t kMaxPendingFrames = 24;
  static constexpr int64_t kMaxQueueAgeUs = 400'000;  // 400 ms

  struct Entry {
    T value{};
    bool independent = false;
    int64_t enqueued_us = 0;
    bool dropped_prior_delta = false;
  };

  void Clear() { queue_.clear(); }
  bool Empty() const noexcept { return queue_.empty(); }
  size_t Size() const noexcept { return queue_.size(); }

  // Enqueues a frame on the UDP I/O thread. Returns true when stale delta frames were shed due
  // to overflow (>24 frames) or age (>400 ms), signaling a soft discontinuity.
  bool Enqueue(T value, bool independent, int64_t now_us) {
    Entry entry{std::move(value), independent, now_us, false};
    if (independent) {
      // Independent IDR or LTR-refresh immediately supersedes any stale queued backlog.
      queue_.clear();
      queue_.push_back(std::move(entry));
      return false;
    }

    const bool front_independent = !queue_.empty() && queue_.front().independent;
    if (!queue_.empty() && !front_independent &&
        now_us >= queue_.front().enqueued_us &&
        (now_us - queue_.front().enqueued_us) > kMaxQueueAgeUs) {
      // Queue stalled past 400 ms on deltas: shed stale backlog and request LTR-preserving recovery.
      queue_.clear();
      entry.dropped_prior_delta = true;
      queue_.push_back(std::move(entry));
      return true;
    }

    if (queue_.size() < kMaxPendingFrames) {
      queue_.push_back(std::move(entry));
      return false;
    }

    // True overflow (>= 24 queued frames): never destroy an unread front KEY/LTR frame; shed
    // intermediate deltas and flag soft discontinuity for LTR-preserving recovery.
    entry.dropped_prior_delta = true;
    if (front_independent) {
      Entry front = std::move(queue_.front());
      queue_.clear();
      queue_.push_back(std::move(front));
      queue_.push_back(std::move(entry));
    } else {
      queue_.clear();
      queue_.push_back(std::move(entry));
    }
    return true;
  }

  // Pops the next frame for the decode thread. If multiple non-independent deltas have sat beyond
  // `kMaxQueueAgeUs` during a temporary decoder stall, skips stale intermediate deltas cleanly
  // to the newest delta and marks `dropped_prior_delta = true` for LTR-preserving soft recovery.
  bool Pop(int64_t now_us, Entry* out) {
    if (queue_.empty() || !out) return false;
    if (queue_.size() >= 2 && !queue_.front().independent &&
        now_us >= queue_.front().enqueued_us &&
        (now_us - queue_.front().enqueued_us) > kMaxQueueAgeUs) {
      Entry latest = std::move(queue_.back());
      queue_.clear();
      latest.dropped_prior_delta = !latest.independent;
      *out = std::move(latest);
      return true;
    }
    *out = std::move(queue_.front());
    queue_.pop_front();
    return true;
  }

 private:
  std::deque<Entry> queue_;
};

// ── Phase 6B Trickle Candidate FIFO, TURN Relay Path Tracker & Helpers ──────

// Bounded FIFO buffer for remote `native.candidate` JSON strings arriving before the Rust
// transport handle is installed, or local candidates arriving before `native.offer`/`answer`.
class EarlyCandidateQueue {
 public:
  static constexpr size_t kMaxQueued = 64;
  static constexpr size_t kMaxCandidateBytes = 2048;

  bool Push(std::string candidate_json) {
    if (candidate_json.empty() || candidate_json.size() > kMaxCandidateBytes) return false;
    if (queue_.size() >= kMaxQueued) return false;
    queue_.push_back(std::move(candidate_json));
    return true;
  }

  std::vector<std::string> Drain() {
    std::vector<std::string> out;
    out.reserve(queue_.size());
    while (!queue_.empty()) {
      out.push_back(std::move(queue_.front()));
      queue_.pop_front();
    }
    return out;
  }

  void Clear() { queue_.clear(); }
  bool Empty() const noexcept { return queue_.empty(); }
  size_t Size() const noexcept { return queue_.size(); }

 private:
  std::deque<std::string> queue_;
};

// Deduplicates `native.path` (`{ "t": "native.path", "relayed": bool }`) emissions: emits once
// on initial connection and whenever `is_relayed` flips (e.g. TURN -> Direct roam-up or fallback).
class RelayedPathTracker {
 public:
  void Reset() noexcept {
    has_published_ = false;
    last_relayed_ = false;
  }

  std::optional<bool> Observe(bool relayed) noexcept {
    if (!has_published_ || last_relayed_ != relayed) {
      has_published_ = true;
      last_relayed_ = relayed;
      return relayed;
    }
    return std::nullopt;
  }

  bool has_published() const noexcept { return has_published_; }
  bool last_relayed() const noexcept { return last_relayed_; }

 private:
  bool has_published_ = false;
  bool last_relayed_ = false;
};

inline const char* PathLabel(bool is_lan, bool is_relayed) noexcept {
  if (is_relayed) return "relay";
  return is_lan ? "lan" : "direct";
}

inline uint32_t SanitizeTurnMaxKbps(int64_t relay_kbps) noexcept {
  if (relay_kbps <= 0) return 0;  // 0 lets transport-rs use its 6000 kbps default
  if (relay_kbps < 250) return 250;
  if (relay_kbps > 50'000) return 50'000;
  return static_cast<uint32_t>(relay_kbps);
}

// Non-modal overlays with explicit cutout holes (e.g. stageNotice toasts, LiveHud, popovers cut out
// via SetWindowRgn) must NOT suppress remote clicks on the uncovered area of the DXGI stage —
// matching macOS ScreenClip. Only unmeasured / full-screen overlays (`overlay_open && !has_cutout_holes`)
// suppress native input.
inline bool ShouldSuppressNativeOverlayInput(bool overlay_open, bool has_cutout_holes) noexcept {
  return overlay_open && !has_cutout_holes;
}

struct IceServerSpec {
  std::vector<std::string> urls;
  std::string username;
  std::string credential;
};

struct ParsedIceServers {
  std::string stun_servers_csv;
  bool has_turn_relay = false;
};

// Extracts ordered, deduplicated UDP `stun:` servers (including China coturn STUN & custom
// `LINKSHELL_ICE_SERVERS`) and detects whether at least one authenticated UDP `turn:` relay
// is configured (distinguishing STUN-only `turn=0` lists from real TURN relay sessions).
inline ParsedIceServers InspectIceServers(const std::vector<IceServerSpec>& servers) {
  ParsedIceServers out;
  std::vector<std::string> seen_stun_lower;

  for (const auto& srv : servers) {
    const bool has_creds = !srv.username.empty() && !srv.credential.empty();
    for (const auto& raw_url : srv.urls) {
      std::string url = helper::TrimAscii(raw_url);
      if (url.empty()) continue;
      std::string lower = helper::ToLowerAscii(url);

      if (lower.rfind("stun:", 0) == 0) {
        size_t qpos = url.find('?');
        if (qpos != std::string::npos) {
          std::string query_lower = lower.substr(qpos + 1);
          if (query_lower.find("transport=tcp") != std::string::npos) continue;
        }
        std::string hostport = url.substr(5, qpos == std::string::npos ? std::string::npos : (qpos - 5));
        if (hostport.rfind("//", 0) == 0) hostport.erase(0, 2);
        hostport = helper::TrimAscii(hostport);
        if (hostport.empty() || hostport.find(',') != std::string::npos) continue;
        std::string key = helper::ToLowerAscii(hostport);
        if (std::find(seen_stun_lower.begin(), seen_stun_lower.end(), key) == seen_stun_lower.end()) {
          seen_stun_lower.push_back(std::move(key));
          if (!out.stun_servers_csv.empty()) out.stun_servers_csv.push_back(',');
          out.stun_servers_csv += hostport;
        }
      } else if (lower.rfind("turn:", 0) == 0) {
        size_t qpos = lower.find('?');
        if (qpos != std::string::npos) {
          std::string query_lower = lower.substr(qpos + 1);
          if (query_lower.find("transport=tcp") != std::string::npos) continue;
        }
        std::string hostport = url.substr(5, qpos == std::string::npos ? std::string::npos : (qpos - 5));
        if (hostport.rfind("//", 0) == 0) hostport.erase(0, 2);
        hostport = helper::TrimAscii(hostport);
        if (!hostport.empty() && has_creds) {
          out.has_turn_relay = true;
        }
      }
    }
  }
  return out;
}

}  // namespace linkshell::native_core
