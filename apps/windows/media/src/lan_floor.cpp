#include <winsock2.h>
#include <ws2tcpip.h>
#include <iphlpapi.h>

#include "lan_floor.hpp"

#include <algorithm>
#include <cmath>
#include <cstdio>
#include <sstream>
#include <vector>

namespace linkshell {

namespace {
std::string ToLower(std::string s) {
  for (char& c : s) {
    if (c >= 'A' && c <= 'Z') c = static_cast<char>(c - 'A' + 'a');
  }
  return s;
}

bool ContainsAsciiI(const std::string& haystack, const char* needle) {
  return ToLower(haystack).find(ToLower(needle)) != std::string::npos;
}

bool IsTailscaleCgnatIpv4(const std::string& addr) {
  int a = -1, b = -1, c = -1, d = -1;
  if (std::sscanf(addr.c_str(), "%d.%d.%d.%d", &a, &b, &c, &d) != 4) return false;
  return a == 100 && b >= 64 && b <= 127 && c >= 0 && c <= 255 && d >= 0 && d <= 255;
}

bool IsAlwaysUselessHostIp(const std::string& lower_ip) {
  if (lower_ip.empty()) return false;
  if (lower_ip == "::1" || lower_ip.rfind("fe80:", 0) == 0) return true;
  if (lower_ip.rfind("127.", 0) == 0 || lower_ip.rfind("169.254.", 0) == 0) return true;
  // Proxy Fake-IP TUN ranges (198.18.0.0/15, RFC 2544: Clash/Surge/Mihomo) never carry peer media.
  if (lower_ip.rfind("198.18.", 0) == 0 || lower_ip.rfind("198.19.", 0) == 0) return true;
  return false;
}

bool IsVirtualAdapter(const IP_ADAPTER_ADDRESSES* aa) {
  if (!aa) return true;
  if (aa->OperStatus != IfOperStatusUp) return true;
  if (aa->IfType == IF_TYPE_SOFTWARE_LOOPBACK || aa->IfType == IF_TYPE_TUNNEL) return true;
  // An adapter with a default gateway is a real routable LAN/WAN interface (e.g. Azure/Hyper-V/
  // VMware/Parallels VMs or a Hyper-V External Virtual Switch bridging the primary NIC).
  if (aa->FirstGatewayAddress != nullptr) return false;
  std::string friendly = aa->FriendlyName ? WideToUtf8(aa->FriendlyName) : "";
  std::string desc = aa->Description ? WideToUtf8(aa->Description) : "";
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
      "npcap",
      "km-test",
  };
  for (const char* pat : kVirtualPatterns) {
    if (ContainsAsciiI(friendly, pat) || ContainsAsciiI(desc, pat)) return true;
  }
  // Chinese/English Windows Bluetooth and Wi-Fi Direct virtual adapters ("蓝牙网络连接", "本地连接* 9", "Local Area Connection* 9").
  if (friendly.find("\xe8\x93\x9d\xe7\x89\x99") != std::string::npos) return true;  // 蓝牙
  if (friendly.find("\xe6\x9c\xac\xe5\x9c\xb0\xe8\xbf\x9e\xe6\x8e\xa5*") != std::string::npos) return true;  // 本地连接*
  if (ContainsAsciiI(friendly, "local area connection*")) return true;
  return false;
}

std::string CandidateHostAddress(const std::string& sdp) {
  // Format: [a=]candidate:<foundation> <component> <transport> <priority> <ip> <port> typ <type> ...
  std::istringstream iss(sdp);
  std::string tok;
  std::vector<std::string> fields;
  while (iss >> tok && fields.size() < 8) fields.push_back(std::move(tok));
  if (fields.size() < 8) return {};
  if (ToLower(fields[6]) != "typ" || ToLower(fields[7]) != "host") return {};
  return ToLower(fields[4]);
}
}  // namespace

std::unordered_set<std::string> CollectUselessHostAddresses() {
  std::unordered_set<std::string> out;
  ULONG buf_len = 32 * 1024;
  std::vector<uint8_t> buf(buf_len);
  ULONG flags = GAA_FLAG_SKIP_ANYCAST | GAA_FLAG_SKIP_MULTICAST | GAA_FLAG_SKIP_DNS_SERVER | GAA_FLAG_INCLUDE_GATEWAYS;
  ULONG res = GetAdaptersAddresses(AF_UNSPEC, flags, nullptr, reinterpret_cast<PIP_ADAPTER_ADDRESSES>(buf.data()), &buf_len);
  if (res == ERROR_BUFFER_OVERFLOW && buf_len > 0 && buf_len <= 4 * 1024 * 1024) {
    buf.resize(buf_len);
    res = GetAdaptersAddresses(AF_UNSPEC, flags, nullptr, reinterpret_cast<PIP_ADAPTER_ADDRESSES>(buf.data()), &buf_len);
  }
  if (res != ERROR_SUCCESS) return out;

  bool has_real_adapter = false;
  for (auto* aa = reinterpret_cast<PIP_ADAPTER_ADDRESSES>(buf.data()); aa; aa = aa->Next) {
    if (IsVirtualAdapter(aa)) continue;
    for (auto* ua = aa->FirstUnicastAddress; ua; ua = ua->Next) {
      if (!ua->Address.lpSockaddr) continue;
      char ip_buf[INET6_ADDRSTRLEN] = {};
      if (ua->Address.lpSockaddr->sa_family == AF_INET) {
        auto* sin = reinterpret_cast<const sockaddr_in*>(ua->Address.lpSockaddr);
        if (inet_ntop(AF_INET, &sin->sin_addr, ip_buf, sizeof(ip_buf)) && !IsAlwaysUselessHostIp(ToLower(ip_buf))) {
          has_real_adapter = true;
        }
      } else if (ua->Address.lpSockaddr->sa_family == AF_INET6) {
        auto* sin6 = reinterpret_cast<const sockaddr_in6*>(ua->Address.lpSockaddr);
        if (inet_ntop(AF_INET6, &sin6->sin6_addr, ip_buf, sizeof(ip_buf)) && !IsAlwaysUselessHostIp(ToLower(ip_buf))) {
          has_real_adapter = true;
        }
      }
    }
  }
  // Never drop virtual adapter IPs if no non-virtual adapter has a usable address (e.g. isolated VM).
  if (!has_real_adapter) return out;

  for (auto* aa = reinterpret_cast<PIP_ADAPTER_ADDRESSES>(buf.data()); aa; aa = aa->Next) {
    if (!IsVirtualAdapter(aa)) continue;
    for (auto* ua = aa->FirstUnicastAddress; ua; ua = ua->Next) {
      if (!ua->Address.lpSockaddr) continue;
      char ip_buf[INET6_ADDRSTRLEN] = {};
      if (ua->Address.lpSockaddr->sa_family == AF_INET) {
        auto* sin = reinterpret_cast<const sockaddr_in*>(ua->Address.lpSockaddr);
        if (inet_ntop(AF_INET, &sin->sin_addr, ip_buf, sizeof(ip_buf))) {
          std::string ip = ToLower(ip_buf);
          // Keep Tailscale CGNAT (100.64.0.0/10) even though it rides a tunnel adapter.
          if (IsTailscaleCgnatIpv4(ip)) continue;
          out.insert(std::move(ip));
        }
      } else if (ua->Address.lpSockaddr->sa_family == AF_INET6) {
        auto* sin6 = reinterpret_cast<const sockaddr_in6*>(ua->Address.lpSockaddr);
        if (inet_ntop(AF_INET6, &sin6->sin6_addr, ip_buf, sizeof(ip_buf))) {
          out.insert(ToLower(ip_buf));
        }
      }
    }
  }
  return out;
}

bool IsUselessHostCandidate(
    const std::string& candidate_sdp,
    const std::unordered_set<std::string>& useless_ips) {
  std::string ip = CandidateHostAddress(candidate_sdp);
  if (ip.empty()) return false;
  if (IsAlwaysUselessHostIp(ip)) return true;
  return useless_ips.find(ip) != useless_ips.end();
}

bool LanFloor::IsLocal(const std::optional<Endpoint>& ep) {
  if (!ep) return false;
  return linkshell::native_core::LanFloorCore::IsLocalEndpoint(
      linkshell::native_core::LanFloorCore::Endpoint{ep->type, ep->address});
}

std::string LanFloor::Describe(const Endpoint& local, const Endpoint& remote) {
  std::string kind = (IsLocal(local) && IsLocal(remote))
                         ? "over the local network"
                         : ((local.type == "relay" || remote.type == "relay") ? "through a TURN relay" : "across the internet");
  return kind + " (" + local.type + " -> " + remote.type + ")";
}

LanFloor::Action LanFloor::Judge(const Second& second, int ceiling_bps) {
  linkshell::native_core::LanFloorCore::Second s{};
  if (second.local) s.local = {second.local->type, second.local->address};
  if (second.remote) s.remote = {second.remote->type, second.remote->address};
  s.rtt_ms = second.rtt_ms;
  s.fraction_lost = second.fraction_lost;
  s.send_delay_ms = second.send_delay_ms;

  auto act = core_.Judge(s, ceiling_bps);
  Action out{};
  if (act.kind == linkshell::native_core::LanFloorCore::ActionKind::kApply) {
    out.kind = ActionKind::kApply;
  } else if (act.kind == linkshell::native_core::LanFloorCore::ActionKind::kLift) {
    out.kind = ActionKind::kLift;
  } else {
    out.kind = ActionKind::kKeep;
  }
  out.floor_bps = act.floor_bps;
  out.reason = std::move(act.reason);
  return out;
}

// ── FrameRateController ─────────────────────────────────────────────────────

FrameRateController::FrameRateController(int full, int reduced, int lowest)
    : full_(full), reduced_(reduced), lowest_(lowest), current_(full) {}

FrameRateController::Verdict FrameRateController::Judge(const Second& second) {
  if (since_raised_) *since_raised_ += 1;
  if (settling_ > 0) {
    settling_ -= 1;
    return {VerdictKind::kKeep, current_, {}};
  }
  if (current_ > lowest_ && Trouble(second).has_value()) {
    return JudgeFull(second);
  }
  troubled_ = 0;
  return current_ < full_ ? JudgeReduced(second) : Verdict{VerdictKind::kKeep, current_, {}};
}

FrameRateController::Verdict FrameRateController::JudgeFull(const Second& second) {
  calm_ = 0;
  auto trouble = Trouble(second);
  if (!trouble) {
    troubled_ = 0;
    return {VerdictKind::kKeep, current_, {}};
  }
  troubled_ += 1;
  if (troubled_ < tuning::kFrameRateDownAfter) return {VerdictKind::kKeep, current_, {}};
  std::string cause;
  if (second.limitation && *second.limitation != "none" && !second.limitation->empty()) {
    cause = " (" + *second.limitation + ")";
  }
  std::string reason = *trouble + " for " + std::to_string(troubled_) + " s" + cause;
  if (since_raised_ && *since_raised_ < tuning::kFrameRateHeld) {
    wait_ = std::min(wait_ * 2, tuning::kFrameRateCalmMax);
  }
  since_raised_.reset();
  calm_ = 0;
  int next = current_ > reduced_ ? reduced_ : lowest_;
  Change(next);
  return {VerdictKind::kDown, next, std::move(reason)};
}

FrameRateController::Verdict FrameRateController::JudgeReduced(const Second& second) {
  if (!Healthy(second)) {
    calm_ = 0;
    return {VerdictKind::kKeep, current_, {}};
  }
  calm_ += 1;
  if (calm_ < wait_) return {VerdictKind::kKeep, current_, {}};
  std::string reason = "the whole picture and a drained send queue held for " + std::to_string(calm_) + " s; trying the next frame rate";
  since_raised_ = 0;
  int next = NextHigher();
  Change(next);
  return {VerdictKind::kUp, next, std::move(reason)};
}

void FrameRateController::Change(int rate) {
  current_ = rate;
  settling_ = tuning::kFrameRateSettle;
  troubled_ = 0;
  calm_ = 0;
}

std::optional<std::string> FrameRateController::Trouble(const Second& second) const {
  if (second.sent_share && *second.sent_share < tuning::kFrameRateShrunk) {
    return "the picture was being shrunk";
  }
  if (second.encoded && Dropping(*second.encoded, second.captured, current_)) {
    char buf[96];
    std::snprintf(buf, sizeof(buf), "only %.0f of %.0f frames a second were sent",
                  *second.encoded, std::min(second.captured, static_cast<double>(current_)));
    return std::string(buf);
  }
  if (second.captured >= static_cast<double>(current_) * tuning::kFrameRateBusy &&
      second.send_delay_ms && std::isfinite(*second.send_delay_ms) &&
      *second.send_delay_ms > tuning::kFrameRateQueueSlowMs) {
    char buf[96];
    std::snprintf(buf, sizeof(buf), "packets waited %.0f ms before being sent", *second.send_delay_ms);
    return std::string(buf);
  }
  return std::nullopt;
}

bool FrameRateController::Healthy(const Second& second) const {
  if (!second.sent_share || *second.sent_share < tuning::kFrameRateShrunk) return false;
  if (!second.limitation || *second.limitation != "none") return false;
  if (!second.send_delay_ms || !std::isfinite(*second.send_delay_ms) ||
      *second.send_delay_ms < 0.0 || *second.send_delay_ms > tuning::kFrameRateQueueCalmMs) {
    return false;
  }
  if (!second.encoded || *second.encoded <= 0.0) return false;
  if (Dropping(*second.encoded, second.captured, current_)) return false;
  return true;
}

bool FrameRateController::Dropping(double encoded, double captured, int rate) const {
  return captured >= static_cast<double>(rate) * tuning::kFrameRateBusy &&
         encoded < std::min(captured, static_cast<double>(rate)) * tuning::kFrameRateCarried;
}

// ── SendQueue ───────────────────────────────────────────────────────────────

void SendQueue::SetEncoderRate(double encoder_rate_bps, double now_sec) {
  Drain(now_sec);
  rate_ = std::max(encoder_rate_bps, static_cast<double>(tuning::kSendQueueLowestRateBps)) * tuning::kPacerFactor;
}

void SendQueue::Made(size_t bytes, double now_sec) {
  Drain(now_sec);
  bits_ += static_cast<double>(bytes * 8);
}

double SendQueue::WaitSeconds(double now_sec) {
  Drain(now_sec);
  return rate_ > 0.0 ? (bits_ / rate_) : 0.0;
}

void SendQueue::Reset() {
  bits_ = 0.0;
  at_.reset();
}

void SendQueue::Drain(double now_sec) {
  if (at_ && now_sec > *at_) {
    bits_ = std::max(0.0, bits_ - (now_sec - *at_) * rate_);
  }
  at_ = now_sec;
}

}  // namespace linkshell
