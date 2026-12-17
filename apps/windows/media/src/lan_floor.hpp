#pragma once

#include <deque>
#include <optional>
#include <string>
#include <unordered_set>

#include "common.hpp"
#include "native_core.hpp"

namespace linkshell {

// Collects local IP addresses sitting on disconnected, APIPA, loopback, or virtual
// interfaces (Hyper-V/WSL/Docker/Bluetooth/Wi-Fi Direct/etc.) so ICE host candidates on
// them are not offered. Real LAN (Ethernet/Wi-Fi) and Tailscale CGNAT (100.64/10) stay.
std::unordered_set<std::string> CollectUselessHostAddresses();

// Returns true when `candidate_sdp` is a `typ host` candidate bound to an unreachable
// APIPA/link-local/loopback/virtual address. Never drops srflx, prflx, or relay candidates.
bool IsUselessHostCandidate(
    const std::string& candidate_sdp,
    const std::unordered_set<std::string>& useless_ips);

// Exact port of apps/mac/Sources/LinkShell/LanFloor.swift.
class LanFloor {
 public:
  struct Endpoint {
    std::string type;     // "host", "prflx", "srflx", "relay"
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

  Action Judge(const Second& second, int ceiling_bps);
  std::optional<int> current_floor() const { return core_.current_floor(); }
  int lifts() const { return core_.lifts(); }

  static bool IsLocal(const std::optional<Endpoint>& ep);
  static std::string Describe(const Endpoint& local, const Endpoint& remote);

 private:
  linkshell::native_core::LanFloorCore core_{linkshell::native_core::LanFloorTuning{
      tuning::kLanFloorBps,
      tuning::kLanFloorWindow,
      tuning::kLanFloorRttMs,
      tuning::kLanFloorLiftRttMs,
      tuning::kLanFloorLoss,
      tuning::kLanFloorLiftLoss,
      tuning::kLanFloorSendDelayMs,
      tuning::kLanFloorLiftSendDelayMs,
      tuning::kLanFloorSettle,
      tuning::kLanFloorLiftSendDelaySeconds,
      tuning::kLanFloorRecalm,
      tuning::kLanFloorMaxLifts,
  }};
};

// Exact port of apps/mac/Sources/LinkShell/FrameRate.swift.
class FrameRateController {
 public:
  struct Second {
    double captured = 0.0;
    std::optional<double> encoded;
    std::optional<double> sent_share;
    std::optional<std::string> limitation;
    std::optional<double> available;
    std::optional<double> send_delay_ms;
  };

  enum class VerdictKind { kKeep, kDown, kUp };
  struct Verdict {
    VerdictKind kind = VerdictKind::kKeep;
    int next_rate = 0;
    std::string reason;
  };

  FrameRateController(int full, int reduced, int lowest);

  int current() const { return current_; }
  int full() const { return full_; }
  int reduced() const { return reduced_; }
  int lowest() const { return lowest_; }

  Verdict Judge(const Second& second);

 private:
  Verdict JudgeFull(const Second& second);
  Verdict JudgeReduced(const Second& second);
  void Change(int rate);
  std::optional<std::string> Trouble(const Second& second) const;
  bool Healthy(const Second& second) const;
  bool Dropping(double encoded, double captured, int rate) const;
  int NextHigher() const { return current_ < reduced_ ? reduced_ : full_; }

  int full_;
  int reduced_;
  int lowest_;
  int current_;
  int settling_ = tuning::kFrameRateSettle;
  int troubled_ = 0;
  int calm_ = 0;
  int wait_ = tuning::kFrameRateCalm;
  std::optional<int> since_raised_;
};

// Exact port of apps/mac/Sources/LinkShell/SendQueue.swift.
class SendQueue {
 public:
  void SetEncoderRate(double encoder_rate_bps, double now_sec);
  void Made(size_t bytes, double now_sec);
  double WaitSeconds(double now_sec);
  void Reset();

 private:
  void Drain(double now_sec);

  double rate_ = static_cast<double>(tuning::kStartBitrateBps) * tuning::kPacerFactor;
  double bits_ = 0.0;
  std::optional<double> at_;
};

}  // namespace linkshell
