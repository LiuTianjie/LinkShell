#include <winsock2.h>
#include <iphlpapi.h>
#include <ws2tcpip.h>
#include <mfapi.h>
#include <objbase.h>
#include <objidl.h>
#include <shellscalingapi.h>
#include <wincrypt.h>
#include <windows.h>
#include <mmsystem.h>

#include <algorithm>
using std::max;
using std::min;
#include <gdiplus.h>

#include <atomic>
#include <chrono>
#include <cmath>
#include <condition_variable>
#include <cstdint>
#include <cstring>
#include <iostream>
#include <memory>
#include <mutex>
#include <string>
#include <thread>
#include <unordered_map>
#include <vector>

#include "common.hpp"
#include "linkshell_transport.h"
#include "viewer/d3d11_decoder.hpp"
#include "viewer/dxgi_presenter.hpp"
#include "viewer/raw_input_handler.hpp"
#include "viewer/wasapi_audio_player.hpp"

namespace {

using namespace linkshell;
using namespace linkshell::viewer;

// Type-safe, null-safe JSON accessors: nlohmann::json::value() throws type_error if a key is
// present with type `null` or a mismatched type, which would crash LinkShell.Viewer.exe.
bool JsonBool(const json& obj, const char* key, bool fallback) {
  if (!obj.is_object()) return fallback;
  auto it = obj.find(key);
  return (it != obj.end() && it->is_boolean()) ? it->get<bool>() : fallback;
}

double JsonDouble(const json& obj, const char* key, double fallback) {
  if (!obj.is_object()) return fallback;
  auto it = obj.find(key);
  return (it != obj.end() && it->is_number()) ? it->get<double>() : fallback;
}

int JsonInt(const json& obj, const char* key, int fallback) {
  if (!obj.is_object()) return fallback;
  auto it = obj.find(key);
  return (it != obj.end() && it->is_number_integer()) ? it->get<int>() : fallback;
}

std::string JsonString(const json& obj, const char* key, const std::string& fallback = {}) {
  if (!obj.is_object()) return fallback;
  auto it = obj.find(key);
  return (it != obj.end() && it->is_string()) ? it->get<std::string>() : fallback;
}

std::string JsonNonEmptyString(const json& obj, const char* key, const std::string& fallback, size_t max_bytes = 2048) {
  std::string s = JsonString(obj, key, {});
  if (s.empty()) return fallback;
  if (s.size() > max_bytes) s.resize(max_bytes);
  return s;
}

ViewerRect ParseRect(const json& obj) {
  ViewerRect r{};
  if (!obj.is_object()) return r;
  r.x = static_cast<int>(std::lround(JsonDouble(obj, "x", 0.0)));
  r.y = static_cast<int>(std::lround(JsonDouble(obj, "y", 0.0)));
  r.width = std::max(0, static_cast<int>(std::lround(JsonDouble(obj, "width", 0.0))));
  r.height = std::max(0, static_cast<int>(std::lround(JsonDouble(obj, "height", 0.0))));
  return r;
}

std::vector<ViewerRect> ParseHoles(const json& arr) {
  std::vector<ViewerRect> out;
  if (!arr.is_array()) return out;
  for (const auto& item : arr) {
    ViewerRect r = ParseRect(item);
    if (r.width > 0 && r.height > 0) out.push_back(r);
  }
  return out;
}

bool IsUselessViewerIpv4(const std::string& ip) {
  if (ip.rfind("127.", 0) == 0 || ip.rfind("169.254.", 0) == 0 || ip == "0.0.0.0") return true;
  if (ip.rfind("198.18.", 0) == 0 || ip.rfind("198.19.", 0) == 0) return true;
  return false;
}

std::string LocalViewerCandidateIPsCsv() {
  std::vector<std::string> ips;
  ULONG buf_len = 16384;
  std::vector<uint8_t> buf(buf_len);
  auto* addrs = reinterpret_cast<IP_ADAPTER_ADDRESSES*>(buf.data());
  ULONG rc = GetAdaptersAddresses(AF_INET, GAA_FLAG_SKIP_ANYCAST | GAA_FLAG_SKIP_MULTICAST | GAA_FLAG_SKIP_DNS_SERVER, nullptr, addrs, &buf_len);
  if (rc == ERROR_BUFFER_OVERFLOW) {
    buf.resize(buf_len);
    addrs = reinterpret_cast<IP_ADAPTER_ADDRESSES*>(buf.data());
    rc = GetAdaptersAddresses(AF_INET, GAA_FLAG_SKIP_ANYCAST | GAA_FLAG_SKIP_MULTICAST | GAA_FLAG_SKIP_DNS_SERVER, nullptr, addrs, &buf_len);
  }
  if (rc == NO_ERROR) {
    for (auto* a = addrs; a != nullptr; a = a->Next) {
      if (a->OperStatus != IfOperStatusUp) continue;
      if (a->IfType == IF_TYPE_SOFTWARE_LOOPBACK || a->IfType == IF_TYPE_TUNNEL) continue;
      for (auto* ua = a->FirstUnicastAddress; ua != nullptr; ua = ua->Next) {
        if (!ua->Address.lpSockaddr || ua->Address.lpSockaddr->sa_family != AF_INET) continue;
        char ip_str[INET_ADDRSTRLEN] = {};
        auto* sin = reinterpret_cast<sockaddr_in*>(ua->Address.lpSockaddr);
        if (inet_ntop(AF_INET, &sin->sin_addr, ip_str, sizeof(ip_str))) {
          std::string ip(ip_str);
          if (!IsUselessViewerIpv4(ip) && std::find(ips.begin(), ips.end(), ip) == ips.end()) {
            ips.push_back(ip);
            if (ips.size() >= 6) break;
          }
        }
      }
      if (ips.size() >= 6) break;
    }
  }
  std::string csv;
  for (size_t i = 0; i < ips.size(); ++i) {
    if (i > 0) csv.push_back(',');
    csv += ips[i];
  }
  return csv;
}

HCURSOR CreateCursorFromBase64Png(
    const std::string& png_b64,
    double hot_x,
    double hot_y,
    double logical_w,
    double logical_h,
    double scale) {
  if (png_b64.empty() || png_b64.size() > 256 * 1024) return nullptr;
  DWORD bin_len = 0;
  if (!CryptStringToBinaryA(png_b64.c_str(), static_cast<DWORD>(png_b64.size()), CRYPT_STRING_BASE64, nullptr, &bin_len, nullptr, nullptr) || bin_len == 0) {
    return nullptr;
  }
  HGLOBAL hmem = GlobalAlloc(GMEM_MOVEABLE, bin_len);
  if (!hmem) return nullptr;
  void* ptr = GlobalLock(hmem);
  if (!ptr) {
    GlobalFree(hmem);
    return nullptr;
  }
  bool ok = CryptStringToBinaryA(png_b64.c_str(), static_cast<DWORD>(png_b64.size()), CRYPT_STRING_BASE64, static_cast<BYTE*>(ptr), &bin_len, nullptr, nullptr) != FALSE;
  GlobalUnlock(hmem);
  if (!ok) {
    GlobalFree(hmem);
    return nullptr;
  }
  Microsoft::WRL::ComPtr<IStream> stream;
  if (FAILED(CreateStreamOnHGlobal(hmem, TRUE, &stream)) || !stream) {
    GlobalFree(hmem);
    return nullptr;
  }
  std::unique_ptr<Gdiplus::Bitmap> bmp(Gdiplus::Bitmap::FromStream(stream.Get()));
  if (!bmp || bmp->GetLastStatus() != Gdiplus::Ok) return nullptr;

  const int bmp_w = static_cast<int>(bmp->GetWidth());
  const int bmp_h = static_cast<int>(bmp->GetHeight());
  if (bmp_w <= 0 || bmp_h <= 0 || bmp_w > 512 || bmp_h > 512) return nullptr;

  // PointerShape (macOS) sends hotX/hotY in logical points with a 2x PNG bitmap (scale=2),
  // whereas Windows InputCursorController sends bitmap pixels (scale=1). Scale hotspot into
  // decoded bitmap pixels so CreateIconIndirect always lands on the exact pointer tip.
  const double safe_scale = (std::isfinite(scale) && scale > 0.0 && scale <= 8.0) ? scale : 1.0;
  const double sx = (std::isfinite(logical_w) && logical_w > 0.0) ? (static_cast<double>(bmp_w) / logical_w) : safe_scale;
  const double sy = (std::isfinite(logical_h) && logical_h > 0.0) ? (static_cast<double>(bmp_h) / logical_h) : safe_scale;
  const int px_hot_x = std::clamp(
      static_cast<int>(std::lround((std::isfinite(hot_x) ? hot_x : 0.0) * sx)),
      0,
      std::max(0, bmp_w - 1));
  const int px_hot_y = std::clamp(
      static_cast<int>(std::lround((std::isfinite(hot_y) ? hot_y : 0.0) * sy)),
      0,
      std::max(0, bmp_h - 1));

  HICON temp_icon = nullptr;
  if (bmp->GetHICON(&temp_icon) != Gdiplus::Ok || !temp_icon) return nullptr;

  ICONINFO ii{};
  HCURSOR result = nullptr;
  if (GetIconInfo(temp_icon, &ii)) {
    ii.fIcon = FALSE;  // cursor, not icon
    ii.xHotspot = static_cast<DWORD>(px_hot_x);
    ii.yHotspot = static_cast<DWORD>(px_hot_y);
    result = reinterpret_cast<HCURSOR>(CreateIconIndirect(&ii));
    if (ii.hbmMask) DeleteObject(ii.hbmMask);
    if (ii.hbmColor) DeleteObject(ii.hbmColor);
  }
  DestroyIcon(temp_icon);
  return result;
}

class NativeViewerSession {
 public:
  explicit NativeViewerSession(IpcChannel* ipc) : ipc_(ipc) {}
  ~NativeViewerSession() { Stop(); }

  bool Start(const json& cmd) {
    uint64_t raw_hwnd = 0;
    if (cmd.contains("parentHwnd")) {
      if (cmd["parentHwnd"].is_number_unsigned()) {
        raw_hwnd = cmd["parentHwnd"].get<uint64_t>();
      } else if (cmd["parentHwnd"].is_string()) {
        try {
          raw_hwnd = std::stoull(cmd["parentHwnd"].get<std::string>(), nullptr, 0);
        } catch (...) {
          raw_hwnd = 0;
        }
      }
    }
    HWND parent = reinterpret_cast<HWND>(static_cast<uintptr_t>(raw_hwnd));
    if (!parent || !IsWindow(parent)) {
      EmitError("native_unavailable", true, true, "无效的父窗口句柄，无法初始化原生 DXGI 画面");
      return false;
    }

    prefer_h264_ = JsonBool(cmd, "preferH264", false);
    smooth_ = JsonBool(cmd, "smooth", false);
    const bool audio_muted = JsonBool(cmd, "audioMuted", false);
    {
      std::lock_guard<std::mutex> lock(state_mu_);
      overlay_open_ = JsonBool(cmd, "overlayOpen", false);
    }
    ViewerRect rect = cmd.contains("rect") ? ParseRect(cmd["rect"]) : ViewerRect{};
    std::vector<ViewerRect> holes = cmd.contains("holes") ? ParseHoles(cmd["holes"]) : std::vector<ViewerRect>{};

    std::string err;
    if (!decoder_.Initialize(&err)) {
      EmitError("native_unavailable", true, true, "无法初始化 D3D11VA 硬件解码器：" + err);
      return false;
    }

    raw_input_ = std::make_unique<RawInputHandler>(
        [this]() { return presenter_.content_rect(); },
        [this](uint16_t x, uint16_t y, uint8_t btn, uint8_t mods, bool replaceable) {
          bool allow = false;
          uint32_t gen = 0;
          {
            std::lock_guard<std::mutex> slock(state_mu_);
            allow = CanSendInputLocked();
            gen = active_generation_;
          }
          if (!allow) return;
          std::lock_guard<std::mutex> lock(transport_mu_);
          if (transport_) {
            ls_transport_send_pointer(
                transport_,
                gen,
                x,
                y,
                btn,
                mods,
                0,
                0,
                replaceable ? LS_POINTER_FLAG_REPLACEABLE : 0);
          }
        },
        [this](uint8_t kind, const uint8_t* payload, size_t len) {
          bool allow = false;
          uint32_t gen = 0;
          {
            std::lock_guard<std::mutex> slock(state_mu_);
            allow = (kind == LS_INPUT_RELEASE_ALL) || CanSendInputLocked();
            gen = active_generation_;
          }
          if (!allow) return;
          std::lock_guard<std::mutex> lock(transport_mu_);
          if (transport_) {
            ls_transport_send_input_event(transport_, gen, kind, payload, len);
          }
        });

    if (!presenter_.Start(
            parent,
            decoder_.device(),
            decoder_.context(),
            decoder_.video_device(),
            decoder_.video_context(),
            rect,
            holes,
            smooth_,
            [this](HWND hwnd, UINT msg, WPARAM wp, LPARAM lp, LRESULT* res) {
              return raw_input_ ? raw_input_->HandleMessage(hwnd, msg, wp, lp, res) : false;
            },
            &err)) {
      EmitError("native_unavailable", true, true, "无法创建 DXGI 原生渲染表面：" + err);
      return false;
    }

    audio_player_.Start(audio_muted);
    started_.store(true);
    ipc_->Emit({{"type", "ready"}});
    ipc_->Emit({{"type", "status"}, {"status", {{"displayFps", presenter_.monitor_refresh_hz()}, {"audioMuted", audio_muted}}}});
    return true;
  }

  void HandleCommand(const json& cmd) {
    if (!cmd.is_object()) return;
    std::string type = JsonString(cmd, "type");
    if (type == "layout") {
      ViewerRect rect = cmd.contains("rect") ? ParseRect(cmd["rect"]) : ViewerRect{};
      std::vector<ViewerRect> holes = cmd.contains("holes") ? ParseHoles(cmd["holes"]) : std::vector<ViewerRect>{};
      bool overlay_open = JsonBool(cmd, "overlayOpen", false);
      bool became_open = false;
      {
        std::lock_guard<std::mutex> lock(state_mu_);
        became_open = overlay_open && !overlay_open_;
        overlay_open_ = overlay_open;
      }
      if (became_open) {
        SendReleaseAll();
      }
      presenter_.SetLayout(rect, holes, overlay_open);
      UpdateControlGate();
    } else if (type == "visible") {
      bool vis = JsonBool(cmd, "enabled", true);
      bool was_visible = visible_.exchange(vis);
      if (was_visible && !vis) {
        SendReleaseAll();
      }
      presenter_.SetVisible(vis);
      UpdateControlGate();
    } else if (type == "control") {
      bool enabled = JsonBool(cmd, "enabled", false);
      {
        std::lock_guard<std::mutex> lock(state_mu_);
        control_requested_ = enabled;
        if (!enabled) {
          control_asked_ = false;
        }
      }
      if (!enabled) {
        SendReleaseAll();
      }
      RequestControlIfReady();
      UpdateControlGate();
    } else if (type == "audio" || type == "mute") {
      bool muted = audio_player_.is_muted();
      if (cmd.contains("muted") && cmd["muted"].is_boolean()) {
        muted = cmd["muted"].get<bool>();
      } else if (cmd.contains("enabled") && cmd["enabled"].is_boolean()) {
        muted = !cmd["enabled"].get<bool>();
      }
      audio_player_.SetMuted(muted);
      ipc_->Emit({{"type", "status"}, {"status", {{"audioMuted", muted}}}});
    } else if (type == "pacing") {
      smooth_ = JsonBool(cmd, "smooth", false);
      presenter_.SetSmooth(smooth_);
      ipc_->Emit({{"type", "status"}, {"status", {{"pacing", smooth_ ? "smooth" : "immediate"}}}});
    } else if (type == "signal") {
      if (cmd.contains("message") && cmd["message"].is_object()) {
        HandleSignal(cmd["message"]);
      }
    } else if (type == "stop") {
      Stop();
    }
  }

  void Stop() {
    if (stopped_.exchange(true)) return;
    // Destroy transport FIRST so no OnTransportState callback can launch stats_thread_ after join.
    LsTransport* tr = nullptr;
    {
      std::lock_guard<std::mutex> lock(transport_mu_);
      tr = transport_;
      transport_ = nullptr;
    }
    if (tr) {
      ls_transport_destroy(tr);
    }
    {
      std::lock_guard<std::mutex> lock(stats_mu_);
      stats_running_.store(false);
    }
    stats_cv_.notify_all();
    if (stats_thread_.joinable()) stats_thread_.join();
    audio_player_.Stop();
    presenter_.SetCustomCursor(nullptr);
    presenter_.Stop();
    {
      std::lock_guard<std::mutex> lock(cursor_mu_);
      for (auto& kv : cursor_cache_) {
        if (kv.second) DestroyIcon(reinterpret_cast<HICON>(kv.second));
      }
      cursor_cache_.clear();
    }
    decoder_.Shutdown();
  }

 private:
  void HandleSignal(const json& msg) {
    if (stopped_.load()) return;

    if (msg.contains("error") && msg["error"].is_string()) {
      std::string err_msg = msg["error"].get<std::string>();
      if (err_msg == "屏幕画面被另一台设备接手了") {
        EmitError("taken_over", false, false, err_msg);
      } else if (err_msg == "长时间没有操作，画面已断开") {
        EmitError("idle_timeout", false, false, err_msg);
      } else {
        EmitError("transport_disconnected", true, false, err_msg);
      }
      return;
    }

    // Legacy host or WebRTC-only path sent `rtc.*`: fall back immediately to WebRtcScreenStage.
    if (msg.contains("rtc")) {
      EmitError("rtc_unsupported_fallback", true, true, "远程电脑暂不支持原生 UDP 直连，正在切换到兼容模式");
      return;
    }

    if (JsonString(msg, "t") == "screen.configure") {
      {
        std::lock_guard<std::mutex> lock(state_mu_);
        if (msg.contains("requestId") && msg["requestId"].is_number_integer()) {
          pending_config_req_ = msg["requestId"].get<int>();
        }
        if (msg.contains("paused") && msg["paused"].is_boolean()) {
          paused_ = msg["paused"].get<bool>();
        }
        control_asked_ = false;
        control_trusted_ = false;
      }
      SendReleaseAll();
      {
        std::lock_guard<std::mutex> lock(transport_mu_);
        if (transport_) ls_transport_reset_recovery(transport_);
      }
      decoder_.Reset();
      UpdateControlGate();
      return;
    }

    if (msg.contains("session") && msg["session"].is_object()) {
      const auto& sess = msg["session"];
      std::string kind = JsonString(sess, "t");
      if (kind == "error") {
        int req_id = JsonInt(sess, "requestId", -1);
        {
          std::lock_guard<std::mutex> lock(state_mu_);
          if (pending_config_req_ >= 0 && (req_id < 0 || pending_config_req_ == req_id)) {
            pending_config_req_ = -1;
          }
        }
        EmitError("config_failed", true, false, JsonNonEmptyString(sess, "message", "屏幕设置失败"), false);
        RequestControlIfReady();
        UpdateControlGate();
        return;
      }
      {
        std::lock_guard<std::mutex> lock(state_mu_);
        if (kind == "capabilities") {
          capabilities_known_ = true;
          configurable_ = JsonBool(sess, "configure", false);
          if (sess.contains("generation") && sess["generation"].is_number_integer()) {
            active_generation_ = static_cast<uint32_t>(std::max<int64_t>(0, sess["generation"].get<int64_t>()));
          }
          if (sess.contains("paused") && sess["paused"].is_boolean()) {
            paused_ = sess["paused"].get<bool>();
          }
          if (raw_input_) {
            raw_input_->SetPhysicalKeys(JsonBool(sess, "keys", false));
          }
        } else if (kind == "configured") {
          int req_id = JsonInt(sess, "requestId", -1);
          if (pending_config_req_ < 0 || pending_config_req_ == req_id) {
            pending_config_req_ = -1;
            if (sess.contains("generation") && sess["generation"].is_number_integer()) {
              active_generation_ = static_cast<uint32_t>(std::max<int64_t>(0, sess["generation"].get<int64_t>()));
            }
            if (sess.contains("paused") && sess["paused"].is_boolean()) {
              paused_ = sess["paused"].get<bool>();
            }
          }
        }
      }
      RequestControlIfReady();
      UpdateControlGate();
    }

    if (msg.contains("control") && msg["control"].is_object()) {
      const auto& ctrl = msg["control"];
      bool trusted = JsonBool(ctrl, "available", false) && JsonBool(ctrl, "trusted", false);
      bool emit_denied = false;
      bool should_release = false;
      std::string reason;
      {
        std::lock_guard<std::mutex> lock(state_mu_);
        bool was_trusted = control_trusted_;
        control_trusted_ = trusted;
        if (control_requested_ && !control_trusted_ &&
            (control_asked_ || capabilities_known_ || connected_.load())) {
          control_requested_ = false;
          control_asked_ = false;
          emit_denied = true;
          should_release = true;
          reason = JsonNonEmptyString(ctrl, "reason", "远程电脑尚未允许控制，请在该电脑授予辅助功能权限后重试");
        } else if (was_trusted && !trusted) {
          should_release = true;
        }
      }
      if (should_release) {
        SendReleaseAll();
      }
      if (emit_denied) {
        ipc_->Emit({{"type", "status"}, {"status", {{"control", false}, {"controlRequested", false}, {"controlError", reason}}}});
      }
      UpdateControlGate();
    }

    if (msg.contains("native") && msg["native"].is_object()) {
      const auto& native = msg["native"];
      std::string kind = JsonString(native, "t");
      if (kind == "offer") {
        AcceptNativeOffer(JsonString(native, "offer"));
      } else if (kind == "off") {
        EmitError("rtc_unsupported_fallback", true, true, "原生直连不可用，正在切换到 WebRTC 兼容模式");
      }
    }
  }

  void AcceptNativeOffer(const std::string& offer_json) {
    if (stopped_.load()) return;
    {
      std::lock_guard<std::mutex> lock(transport_mu_);
      if (transport_ != nullptr) return;
    }
    if (offer_json.empty()) {
      EmitError("rtc_unsupported_fallback", true, true, "原生直连握手信息无效");
      return;
    }

    std::string local_ips = LocalViewerCandidateIPsCsv();
    LsTransportConfig cfg{};
    cfg.bind_addr = "0.0.0.0:0";
    cfg.advertised_ips = local_ips.empty() ? nullptr : local_ips.c_str();
    cfg.handshake_timeout_ms = 1800;
    cfg.frame_deadline_ms = 150;
    cfg.supports_hevc = (!prefer_h264_ && D3D11VideoDecoder::SupportsHardwareHevc()) ? 1 : 0;
    cfg.supports_yuv444 = (!prefer_h264_ && D3D11VideoDecoder::SupportsHardware444()) ? 1 : 0;
    cfg.supports_ltr = 1;

    LsTransportCallbacks cbs{};
    cbs.on_state_changed = &NativeViewerSession::OnTransportState;
    cbs.on_video_frame = &NativeViewerSession::OnTransportVideoFrame;
    cbs.on_audio_packet = &NativeViewerSession::OnTransportAudioPacket;
    cbs.on_control_message = &NativeViewerSession::OnTransportControlMessage;

    LsTransport* tr = ls_transport_create_receiver(&cfg, &cbs, this);
    if (!tr) {
      EmitError("rtc_unsupported_fallback", true, true, "无法创建原生 UDP 传输会话");
      return;
    }

    // Publish transport_ BEFORE connect_offer_json kicks off the 0-RTT UDP handshake so an
    // immediately arriving LAN keyframe never misses its first ls_transport_notify_frame_decoded.
    bool installed = false;
    {
      std::lock_guard<std::mutex> lock(transport_mu_);
      if (!stopped_.load() && transport_ == nullptr) {
        transport_ = tr;
        installed = true;
      }
    }
    if (!installed) {
      ls_transport_destroy(tr);
      return;
    }

    char answer_buf[4096] = {};
    int32_t ans_len = ls_transport_receiver_connect_offer_json(
        tr, offer_json.data(), offer_json.size(), answer_buf, sizeof(answer_buf));
    if (ans_len <= 0) {
      {
        std::lock_guard<std::mutex> lock(transport_mu_);
        if (transport_ == tr) transport_ = nullptr;
      }
      ls_transport_destroy(tr);
      EmitError("rtc_unsupported_fallback", true, true, "无法解析原生直连握手票据");
      return;
    }

    ipc_->Emit({
        {"type", "signal"},
        {"message", {{"t", "native.answer"}, {"answer", std::string(answer_buf, static_cast<size_t>(ans_len))}}},
    });
  }

  static void OnTransportState(uint32_t state, uint32_t rtt_us, uint8_t is_lan, void* user_data) {
    auto* self = static_cast<NativeViewerSession*>(user_data);
    if (!self || self->stopped_.load()) return;

    self->last_rtt_us_.store(rtt_us);
    self->last_is_lan_.store(is_lan != 0);

    if (state == LS_STATE_CONNECTED) {
      self->connected_.store(true);
      self->StartStatsThread();
      self->RequestControlIfReady();
      self->UpdateControlGate();
      self->ipc_->Emit({
          {"type", "status"},
          {"status",
           {
               {"transport", "native-udp"},
               {"renderer", "DXGI"},
               {"path", is_lan ? "lan" : "direct"},
               {"relayed", false},
               {"rttMs", static_cast<int>(std::lround(rtt_us / 1000.0))},
           }},
      });
    } else if (state == LS_STATE_FAILED) {
      if (!self->received_first_frame_.load()) {
        self->EmitError("rtc_unsupported_fallback", true, true, "原生 UDP 直连超时，正在切换到 WebRTC 兼容模式");
      } else {
        self->EmitError("transport_disconnected", true, false, "原生 UDP 直连中断，请重新连接");
      }
    } else if (state == LS_STATE_DISCONNECTED) {
      self->EmitError("transport_disconnected", true, false, "原生 UDP 直连已断开，请重新连接");
    }
  }

  static void OnTransportVideoFrame(const LsVideoFrameMeta* meta, const uint8_t* data, size_t len, void* user_data) {
    auto* self = static_cast<NativeViewerSession*>(user_data);
    if (!self || self->stopped_.load() || !meta || !data || len == 0) return;

    DecodedGpuFrame frame{};
    bool decode_ok = false;
    bool got = self->decoder_.Decode(
        data,
        len,
        static_cast<LsVideoCodec>(meta->codec),
        static_cast<LsChromaMode>(meta->chroma),
        meta->width,
        meta->height,
        meta->frame_id,
        meta->captured_us,
        &frame,
        &decode_ok);

    {
      std::lock_guard<std::mutex> lock(self->transport_mu_);
      if (self->transport_) {
        // Only acknowledge an LTR token when hardware decode actually produced a decoded frame.
        uint32_t ack_ltr = (got && frame.texture) ? meta->ltr_token : 0u;
        ls_transport_notify_frame_decoded(self->transport_, meta->frame_id, ack_ltr, decode_ok ? 1 : 0);
      }
    }

    if (got && frame.texture) {
      self->decoded_frames_.fetch_add(1);
      uint8_t chroma_val = frame.is_444 ? LS_CHROMA_444 : LS_CHROMA_420;
      int prev_w = self->last_width_.exchange(frame.width);
      int prev_h = self->last_height_.exchange(frame.height);
      uint8_t prev_codec = self->last_codec_.exchange(meta->codec);
      uint8_t prev_chroma = self->last_chroma_.exchange(chroma_val);
      bool format_changed = (prev_w != frame.width || prev_h != frame.height || prev_codec != meta->codec || prev_chroma != chroma_val);
      self->presenter_.SubmitFrame(std::move(frame));

      bool was_first = !self->received_first_frame_.exchange(true);
      if (was_first || format_changed) {
        std::string codec_label = (meta->codec == LS_CODEC_HEVC) ? "H265" : "H264";
        bool is_444 = (chroma_val == LS_CHROMA_444) || ((meta->flags & LS_FRAME_FLAG_YUV444) != 0);
        if (is_444) codec_label += " 4:4:4";
        self->ipc_->Emit({
            {"type", "status"},
            {"status",
             {
                 {"live", true},
                 {"hardware", self->decoder_.is_hardware()},
                 {"transport", "native-udp"},
                 {"renderer", "DXGI"},
                 {"codec", codec_label},
                 {"chroma", is_444 ? "4:4:4" : "4:2:0"},
                 {"width", self->last_width_.load()},
                 {"height", self->last_height_.load()},
                 {"path", self->last_is_lan_.load() ? "lan" : "direct"},
                 {"relayed", false},
                 {"rttMs", static_cast<int>(std::lround(self->last_rtt_us_.load() / 1000.0))},
             }},
        });
        if (was_first) {
          self->UpdateControlGate();
        }
      }
    } else if (self->decoder_.has_terminal_failure()) {
      self->EmitError("decoder_unsupported", true, true, "D3D11VA 硬件解码不支持当前流格式，切换到兼容模式");
    }
  }

  static void OnTransportAudioPacket(uint8_t is_mic, const uint8_t* data, size_t len, void* user_data) {
    auto* self = static_cast<NativeViewerSession*>(user_data);
    if (!self || self->stopped_.load() || is_mic != 0 || !data || len == 0) return;
    self->audio_player_.EnqueuePacket(data, len);
  }

  static void OnTransportControlMessage(const uint8_t* data, size_t len, void* user_data) {
    auto* self = static_cast<NativeViewerSession*>(user_data);
    if (!self || self->stopped_.load() || !data || len == 0) return;
    auto msg = json::parse(data, data + len, nullptr, false);
    if (msg.is_discarded() || !msg.is_object()) return;
    if (JsonString(msg, "t") != "shape") return;

    std::string id = JsonString(msg, "id");
    if (id.empty()) return;

    HCURSOR cur = nullptr;
    {
      std::lock_guard<std::mutex> lock(self->cursor_mu_);
      auto it = self->cursor_cache_.find(id);
      if (it != self->cursor_cache_.end()) {
        cur = it->second;
      } else if (self->cursor_cache_.size() < 64 && msg.contains("png") && msg["png"].is_string()) {
        double hot_x = msg.contains("hotX") && msg["hotX"].is_number()
                           ? msg["hotX"].get<double>()
                           : JsonDouble(msg, "hx", 0.0);
        double hot_y = msg.contains("hotY") && msg["hotY"].is_number()
                           ? msg["hotY"].get<double>()
                           : JsonDouble(msg, "hy", 0.0);
        double logical_w = JsonDouble(msg, "w", 0.0);
        double logical_h = JsonDouble(msg, "h", 0.0);
        double scale = JsonDouble(msg, "scale", 1.0);
        cur = CreateCursorFromBase64Png(
            msg["png"].get<std::string>(), hot_x, hot_y, logical_w, logical_h, scale);
        if (cur) {
          self->cursor_cache_[id] = cur;
        }
      }
    }
    if (cur) {
      self->presenter_.SetCustomCursor(cur);
    }
  }

  void StartStatsThread() {
    std::lock_guard<std::mutex> lock(stats_mu_);
    if (stopped_.load() || stats_running_.exchange(true)) return;
    stats_thread_ = std::thread([this]() {
      uint64_t last_bytes = 0;
      double last_at = NowSeconds();
      while (stats_running_.load() && !stopped_.load()) {
        {
          std::unique_lock<std::mutex> wait_lock(stats_mu_);
          stats_cv_.wait_for(wait_lock, std::chrono::seconds(1), [this]() {
            return !stats_running_.load() || stopped_.load();
          });
        }
        if (!stats_running_.load() || stopped_.load()) break;
        LsTransportStats st{};
        {
          std::lock_guard<std::mutex> lock(transport_mu_);
          if (!transport_ || ls_transport_get_stats(transport_, &st) != 0) continue;
        }
        double now = NowSeconds();
        double dt = std::max(0.1, now - last_at);
        last_at = now;
        uint64_t frames = decoded_frames_.exchange(0);
        int fps = static_cast<int>(std::lround(static_cast<double>(frames) / dt));
        uint64_t delta_bytes = st.bytes_received >= last_bytes ? (st.bytes_received - last_bytes) : 0;
        last_bytes = st.bytes_received;
        double mbps = std::round((static_cast<double>(delta_bytes) * 8.0 / dt / 1'000'000.0) * 10.0) / 10.0;
        bool is_444 = last_chroma_.load() == LS_CHROMA_444;
        std::string codec_label = (last_codec_.load() == LS_CODEC_HEVC) ? "H265" : "H264";
        if (is_444) codec_label += " 4:4:4";
        ipc_->Emit({
            {"type", "status"},
            {"status",
             {
                 {"live", received_first_frame_.load()},
                 {"hardware", decoder_.is_hardware()},
                 {"transport", "native-udp"},
                 {"renderer", "DXGI"},
                 {"path", st.is_lan ? "lan" : "direct"},
                 {"relayed", false},
                 {"rttMs", static_cast<int>(std::lround(st.rtt_us / 1000.0))},
                 {"fps", fps},
                 {"bitrateMbps", mbps},
                 {"width", last_width_.load()},
                 {"height", last_height_.load()},
                 {"codec", codec_label},
                 {"chroma", is_444 ? "4:4:4" : "4:2:0"},
                 {"fecRecovered", st.fec_recovered_shards},
                 {"ltrRecoveries", st.ltr_recoveries},
             }},
        });
      }
    });
  }

  bool CanSendInputLocked() const {
    return !stopped_.load() && visible_.load() && connected_.load() && received_first_frame_.load() &&
           control_requested_ && control_trusted_ && !paused_ && !overlay_open_ && pending_config_req_ < 0 &&
           (!configurable_ || active_generation_ > 0);
  }

  void RequestControlIfReady() {
    bool send = false;
    uint32_t gen = 0;
    {
      std::lock_guard<std::mutex> lock(state_mu_);
      const bool ready = capabilities_known_ || connected_.load();
      const bool generation_ok = !configurable_ || active_generation_ > 0;
      if (control_requested_ && !control_asked_ && !paused_ && pending_config_req_ < 0 && ready && generation_ok) {
        control_asked_ = true;
        if (!control_trusted_) {
          send = true;
          gen = active_generation_;
        }
      }
    }
    if (send) {
      json msg = {{"t", "control"}};
      if (gen > 0) msg["screenGeneration"] = gen;
      ipc_->Emit({{"type", "signal"}, {"message", msg}});
    }
  }

  void UpdateControlGate() {
    bool enabled = false;
    bool requested = false;
    bool changed = false;
    {
      std::lock_guard<std::mutex> lock(state_mu_);
      enabled = CanSendInputLocked();
      requested = control_requested_;
      if (enabled != published_control_) {
        published_control_ = enabled;
        changed = true;
      }
    }
    if (raw_input_) raw_input_->SetControlEnabled(enabled);
    if (changed) {
      ipc_->Emit({{"type", "status"}, {"status", {{"control", enabled}, {"controlRequested", requested}}}});
    }
  }

  void SendReleaseAll() {
    uint32_t gen = 0;
    {
      std::lock_guard<std::mutex> slock(state_mu_);
      gen = active_generation_;
    }
    std::lock_guard<std::mutex> lock(transport_mu_);
    if (transport_) {
      ls_transport_send_input_event(transport_, gen, LS_INPUT_RELEASE_ALL, nullptr, 0);
    }
  }

  void EmitError(
      const char* code,
      bool recoverable,
      bool fallback_immediately,
      const std::string& message,
      bool terminal = true) {
    if (terminal) {
      if (emitted_terminal_.exchange(true)) return;
    } else if (emitted_terminal_.load()) {
      return;
    }
    ipc_->Emit({
        {"type", "error"},
        {"code", code},
        {"recoverable", recoverable},
        {"fallbackImmediately", fallback_immediately},
        {"error", message},
    });
  }

  IpcChannel* ipc_;
  D3D11VideoDecoder decoder_;
  DxgiPresenter presenter_;
  WasapiAudioPlayer audio_player_;
  std::unique_ptr<RawInputHandler> raw_input_;

  std::mutex transport_mu_;
  LsTransport* transport_ = nullptr;

  std::mutex state_mu_;
  bool prefer_h264_ = false;
  bool smooth_ = false;
  bool capabilities_known_ = false;
  bool configurable_ = false;
  bool paused_ = false;
  bool overlay_open_ = false;
  int pending_config_req_ = -1;
  uint32_t active_generation_ = 0;
  bool control_requested_ = false;
  bool control_asked_ = false;
  bool control_trusted_ = false;
  bool published_control_ = false;

  std::mutex cursor_mu_;
  std::unordered_map<std::string, HCURSOR> cursor_cache_;

  std::atomic<bool> started_{false};
  std::atomic<bool> stopped_{false};
  std::atomic<bool> visible_{true};
  std::atomic<bool> connected_{false};
  std::atomic<bool> received_first_frame_{false};
  std::atomic<bool> emitted_terminal_{false};
  std::atomic<bool> stats_running_{false};
  std::atomic<uint64_t> decoded_frames_{0};
  std::atomic<uint32_t> last_rtt_us_{0};
  std::atomic<bool> last_is_lan_{false};
  std::atomic<int> last_width_{0};
  std::atomic<int> last_height_{0};
  std::atomic<uint8_t> last_codec_{LS_CODEC_HEVC};
  std::atomic<uint8_t> last_chroma_{LS_CHROMA_420};

  std::mutex stats_mu_;
  std::condition_variable stats_cv_;
  std::thread stats_thread_;
};

}  // namespace

int main(int argc, char** argv) {
  SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
  SetConsoleOutputCP(CP_UTF8);

  WSADATA wsa_data{};
  const bool wsa_ok = (WSAStartup(MAKEWORD(2, 2), &wsa_data) == 0);
  CoInitializeEx(nullptr, COINIT_MULTITHREADED);
  MFStartup(MF_VERSION);
  Gdiplus::GdiplusStartupInput gdip_input;
  ULONG_PTR gdip_token = 0;
  const bool gdip_ok = (Gdiplus::GdiplusStartup(&gdip_token, &gdip_input, nullptr) == Gdiplus::Ok);
  const bool timer_ok = (timeBeginPeriod(1) == TIMERR_NOERROR);

  bool selftest = false;
  for (int i = 1; i < argc; ++i) {
    if (argv[i] && std::string(argv[i]) == "--selftest") {
      selftest = true;
      break;
    }
  }
  if (selftest) {
    D3D11VideoDecoder dec;
    std::string err;
    bool d3d_ok = dec.Initialize(&err);
    json out = {
        {"ok", d3d_ok},
        {"hwHevc", D3D11VideoDecoder::SupportsHardwareHevc()},
        {"hw444", D3D11VideoDecoder::SupportsHardware444()},
        {"error", err},
    };
    std::cout << out.dump() << "\n" << std::flush;
    dec.Shutdown();
    if (timer_ok) timeEndPeriod(1);
    if (gdip_ok) Gdiplus::GdiplusShutdown(gdip_token);
    MFShutdown();
    CoUninitialize();
    if (wsa_ok) WSACleanup();
    return d3d_ok ? 0 : 1;
  }

  const uint32_t parent_pid = ParseParentPidArg(argc, argv);
  IpcChannel ipc;
  NativeViewerSession session(&ipc);
  ParentProcessWatchdog parent_watchdog;

  if (parent_watchdog.Start(parent_pid)) {
    std::string line;
    while (!parent_watchdog.ParentExited() && std::getline(std::cin, line)) {
      if (line.empty()) continue;
      try {
        auto msg = json::parse(line, nullptr, false);
        if (msg.is_discarded() || !msg.is_object()) continue;
        std::string type = JsonString(msg, "type");
        if (type == "start") {
          if (!session.Start(msg)) break;
        } else if (type == "stop") {
          session.Stop();
          break;
        } else {
          session.HandleCommand(msg);
        }
      } catch (...) {
        // Never terminate the viewer process on a malformed IPC command.
      }
    }
  }

  session.Stop();
  parent_watchdog.Stop();
  if (timer_ok) timeEndPeriod(1);
  if (gdip_ok) Gdiplus::GdiplusShutdown(gdip_token);
  MFShutdown();
  CoUninitialize();
  if (wsa_ok) WSACleanup();
  return 0;
}
