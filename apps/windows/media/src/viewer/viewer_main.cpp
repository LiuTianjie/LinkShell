#include <winsock2.h>
#include <ws2tcpip.h>
#include <iphlpapi.h>
#include <mfapi.h>
#include <objbase.h>
#include <objidl.h>
#include <shellscalingapi.h>
#include <wincrypt.h>
#include <windows.h>
#include <avrt.h>
#include <mmsystem.h>

#include <algorithm>
using std::max;
using std::min;
#include <gdiplus.h>

#include <atomic>
#include <chrono>
#include <cmath>
#include <condition_variable>
#include <cstddef>
#include <cstdint>
#include <cstring>
#include <deque>
#include <iostream>
#include <memory>
#include <mutex>
#include <string>
#include <thread>
#include <unordered_map>
#include <vector>

#include "common.hpp"
#include "linkshell_transport.h"
#include "native_core.hpp"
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

std::string LocalViewerCandidateIPsCsv() {
  ULONG buf_len = 64 * 1024;
  std::vector<uint8_t> buf(buf_len);
  auto* addrs = reinterpret_cast<IP_ADAPTER_ADDRESSES*>(buf.data());
  const ULONG flags =
      GAA_FLAG_SKIP_ANYCAST | GAA_FLAG_SKIP_MULTICAST | GAA_FLAG_SKIP_DNS_SERVER | GAA_FLAG_INCLUDE_GATEWAYS;
  ULONG rc = GetAdaptersAddresses(AF_UNSPEC, flags, nullptr, addrs, &buf_len);
  if (rc == ERROR_BUFFER_OVERFLOW && buf_len > 0 && buf_len <= 4 * 1024 * 1024) {
    buf.resize(buf_len);
    addrs = reinterpret_cast<IP_ADAPTER_ADDRESSES*>(buf.data());
    rc = GetAdaptersAddresses(AF_UNSPEC, flags, nullptr, addrs, &buf_len);
  }
  if (rc != NO_ERROR) return {};

  std::vector<linkshell::native_core::CandidateIpEntry> entries;
  for (auto* a = addrs; a != nullptr; a = a->Next) {
    if (a->OperStatus != IfOperStatusUp) continue;
    if (a->IfType == IF_TYPE_SOFTWARE_LOOPBACK) continue;
    // Allow IF_TYPE_TUNNEL (Tailscale / WireGuard / WinTUN) and Global Unicast IPv6 (2000::/3),
    // while SelectCandidateIPs excludes loopback/link-local/ULA/Fake-IP/WSL/Hyper-V/Docker
    // virtual adapters and ranks physical LAN IPv4 first.
    const bool is_tunnel = (a->IfType == IF_TYPE_TUNNEL);
    const bool has_gw = (a->FirstGatewayAddress != nullptr);
    const std::string friendly = a->FriendlyName ? WideToUtf8(a->FriendlyName) : std::string{};
    const std::string desc = a->Description ? WideToUtf8(a->Description) : std::string{};
    for (auto* ua = a->FirstUnicastAddress; ua != nullptr; ua = ua->Next) {
      if (!ua->Address.lpSockaddr) continue;
      const ADDRESS_FAMILY family = ua->Address.lpSockaddr->sa_family;
      if (family == AF_INET) {
        char ip_str[INET_ADDRSTRLEN] = {};
        auto* sin = reinterpret_cast<sockaddr_in*>(ua->Address.lpSockaddr);
        if (inet_ntop(AF_INET, &sin->sin_addr, ip_str, sizeof(ip_str))) {
          entries.push_back({std::string(ip_str), friendly, desc, is_tunnel, has_gw});
        }
      } else if (family == AF_INET6) {
        if (ua->DadState != IpDadStatePreferred) continue;
        char ip_str[INET6_ADDRSTRLEN] = {};
        auto* sin6 = reinterpret_cast<sockaddr_in6*>(ua->Address.lpSockaddr);
        if (inet_ntop(AF_INET6, &sin6->sin6_addr, ip_str, sizeof(ip_str))) {
          entries.push_back({std::string(ip_str), friendly, desc, is_tunnel, has_gw});
        }
      }
    }
  }
  return linkshell::native_core::JoinCandidateIPsCsv(linkshell::native_core::SelectCandidateIPs(entries, 10));
}

struct CachedCursorShape {
  HCURSOR hcursor = nullptr;
  std::vector<uint8_t> premul_bgra;
  int width = 0;
  int height = 0;
  int hot_x = 0;
  int hot_y = 0;
};

bool DecodeCursorFromBase64Png(
    const std::string& png_b64,
    double hot_x,
    double hot_y,
    double logical_w,
    double logical_h,
    double scale,
    CachedCursorShape* out) {
  if (!out || png_b64.empty() || png_b64.size() > 256 * 1024) return false;
  DWORD bin_len = 0;
  if (!CryptStringToBinaryA(png_b64.c_str(), static_cast<DWORD>(png_b64.size()), CRYPT_STRING_BASE64, nullptr, &bin_len, nullptr, nullptr) || bin_len == 0) {
    return false;
  }
  HGLOBAL hmem = GlobalAlloc(GMEM_MOVEABLE, bin_len);
  if (!hmem) return false;
  void* ptr = GlobalLock(hmem);
  if (!ptr) {
    GlobalFree(hmem);
    return false;
  }
  bool ok = CryptStringToBinaryA(png_b64.c_str(), static_cast<DWORD>(png_b64.size()), CRYPT_STRING_BASE64, static_cast<BYTE*>(ptr), &bin_len, nullptr, nullptr) != FALSE;
  GlobalUnlock(hmem);
  if (!ok) {
    GlobalFree(hmem);
    return false;
  }
  Microsoft::WRL::ComPtr<IStream> stream;
  if (FAILED(CreateStreamOnHGlobal(hmem, TRUE, &stream)) || !stream) {
    GlobalFree(hmem);
    return false;
  }
  std::unique_ptr<Gdiplus::Bitmap> bmp(Gdiplus::Bitmap::FromStream(stream.Get()));
  if (!bmp || bmp->GetLastStatus() != Gdiplus::Ok) return false;

  const int bmp_w = static_cast<int>(bmp->GetWidth());
  const int bmp_h = static_cast<int>(bmp->GetHeight());
  if (bmp_w <= 0 || bmp_h <= 0 || bmp_w > 512 || bmp_h > 512) return false;

  // PointerShape (macOS) sends hotX/hotY in logical points with a 2x PNG bitmap (scale=2),
  // whereas Windows InputCursorController sends bitmap pixels (scale=1). Scale hotspot into
  // decoded bitmap pixels so CreateIconIndirect and DComp cursor overlay land on the exact tip.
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

  // Extract premultiplied BGRA bitmap for DirectComposition view-only remote cursor overlay.
  if (bmp_w <= 256 && bmp_h <= 256) {
    Gdiplus::Rect lock_rc(0, 0, bmp_w, bmp_h);
    Gdiplus::BitmapData bd{};
    if (bmp->LockBits(&lock_rc, Gdiplus::ImageLockModeRead, PixelFormat32bppPARGB, &bd) == Gdiplus::Ok) {
      out->premul_bgra.resize(static_cast<size_t>(bmp_w) * static_cast<size_t>(bmp_h) * 4);
      const auto* src_base = static_cast<const uint8_t*>(bd.Scan0);
      for (int row = 0; row < bmp_h; ++row) {
        const uint8_t* src_row = src_base + static_cast<std::ptrdiff_t>(row) * bd.Stride;
        std::memcpy(
            out->premul_bgra.data() + static_cast<size_t>(row) * static_cast<size_t>(bmp_w) * 4,
            src_row,
            static_cast<size_t>(bmp_w) * 4);
      }
      bmp->UnlockBits(&bd);
      out->width = bmp_w;
      out->height = bmp_h;
      out->hot_x = px_hot_x;
      out->hot_y = px_hot_y;
    }
  }

  HICON temp_icon = nullptr;
  if (bmp->GetHICON(&temp_icon) != Gdiplus::Ok || !temp_icon) return false;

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
  out->hcursor = result;
  return result != nullptr;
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
    smooth_ = JsonBool(cmd, "smooth", true);
    const bool fullscreen = JsonBool(cmd, "fullscreen", false);
    fullscreen_.store(fullscreen);
    const bool audio_muted = JsonBool(cmd, "audioMuted", false);
    ViewerRect rect = cmd.contains("rect") ? ParseRect(cmd["rect"]) : ViewerRect{};
    std::vector<ViewerRect> holes = cmd.contains("holes") ? ParseHoles(cmd["holes"]) : std::vector<ViewerRect>{};
    {
      std::lock_guard<std::mutex> lock(state_mu_);
      overlay_open_ = JsonBool(cmd, "overlayOpen", false);
      has_cutout_holes_ = !holes.empty();
    }

    std::string err;
    if (!decoder_.Initialize(&err)) {
      EmitError("native_unavailable", true, true, "无法初始化 D3D11VA 硬件解码器：" + err);
      return false;
    }

    raw_input_ = std::make_unique<RawInputHandler>(
        [this]() { return presenter_.content_rect(); },
        [this](uint16_t x, uint16_t y, uint8_t btn, uint8_t mods, int16_t scroll_dx, int16_t scroll_dy, uint8_t flags) {
          bool allow = false;
          uint32_t gen = 0;
          {
            std::lock_guard<std::mutex> slock(state_mu_);
            allow = CanSendInputLocked();
            gen = active_generation_;
          }
          if (!allow) return;
          last_local_move_us_.store(NowMicros());
          std::lock_guard<std::mutex> lock(transport_mu_);
          if (transport_) {
            ls_transport_send_pointer(transport_, gen, x, y, btn, mods, scroll_dx, scroll_dy, flags);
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
    raw_input_->SetFullscreen(fullscreen);

    if (!presenter_.Start(
            parent,
            decoder_.device(),
            decoder_.context(),
            decoder_.video_device(),
            decoder_.video_context(),
            decoder_.device_gen(),
            rect,
            holes,
            smooth_,
            [this](HWND hwnd, UINT msg, WPARAM wp, LPARAM lp, LRESULT* res) {
              return raw_input_ ? raw_input_->HandleMessage(hwnd, msg, wp, lp, res) : false;
            },
            [this]() { return RecoverFromDeviceLost(); },
            &err)) {
      EmitError("native_unavailable", true, true, "无法创建 DXGI 原生渲染表面：" + err);
      return false;
    }
    presenter_.SetFullscreen(fullscreen);

    // Start dedicated high-priority single-slot video decode thread BEFORE accepting any offer
    // so OnTransportVideoFrame NEVER stalls the Rust UDP I/O thread.
    decode_running_.store(true);
    decode_thread_ = std::thread(&NativeViewerSession::DecodeThreadMain, this);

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
      bool became_occluded = false;
      {
        std::lock_guard<std::mutex> lock(state_mu_);
        const bool was_occluded = linkshell::native_core::ShouldSuppressNativeOverlayInput(overlay_open_, has_cutout_holes_);
        overlay_open_ = overlay_open;
        has_cutout_holes_ = !holes.empty();
        const bool now_occluded = linkshell::native_core::ShouldSuppressNativeOverlayInput(overlay_open_, has_cutout_holes_);
        became_occluded = now_occluded && !was_occluded;
      }
      if (became_occluded) {
        SendReleaseAll();
      }
      presenter_.SetLayout(rect, holes, overlay_open);
      UpdateControlGate();
    } else if (type == "raise") {
      presenter_.RaiseToTop();
    } else if (type == "visible") {
      bool vis = JsonBool(cmd, "enabled", true);
      bool was_visible = visible_.exchange(vis);
      if (was_visible && !vis) {
        SendReleaseAll();
      }
      presenter_.SetVisible(vis);
      UpdateControlGate();
    } else if (type == "fullscreen") {
      bool fs = JsonBool(cmd, "enabled", false);
      fullscreen_.store(fs);
      presenter_.SetFullscreen(fs);
      if (raw_input_) raw_input_->SetFullscreen(fs);
      ipc_->Emit({{"type", "status"}, {"status", {{"fullscreen", fs}}}});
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
      smooth_ = JsonBool(cmd, "smooth", true);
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
    // Destroy transport FIRST so no callbacks can enqueue new video frames or launch stats_thread_.
    LsTransport* tr = nullptr;
    {
      std::lock_guard<std::mutex> lock(transport_mu_);
      tr = transport_;
      transport_ = nullptr;
      pending_remote_candidates_.Clear();
    }
    if (tr) {
      ls_transport_destroy(tr);
    }
    {
      std::lock_guard<std::mutex> lock(local_cand_mu_);
      answer_emitted_ = false;
      pending_local_candidates_.Clear();
    }
    {
      std::lock_guard<std::mutex> lock(path_mu_);
      relayed_tracker_.Reset();
      last_published_path_label_.clear();
    }
    has_published_path_.store(false);
    last_is_relayed_.store(false);
    path_check_needed_.store(false);

    // Wake and join dedicated decode thread before stopping presenter, and stop presenter BEFORE
    // destroying the shared ID3D11Device inside decoder_.Shutdown().
    {
      std::lock_guard<std::mutex> lock(decode_mu_);
      decode_running_.store(false);
      decode_queue_.Clear();
      last_decoded_frame_id_.store(0);
    }
    decoder_.RequestAbort();
    decode_cv_.notify_all();
    if (decode_thread_.joinable()) decode_thread_.join();

    {
      std::lock_guard<std::mutex> lock(stats_mu_);
      stats_running_.store(false);
    }
    stats_cv_.notify_all();
    if (stats_thread_.joinable()) stats_thread_.join();

    audio_player_.Stop();
    presenter_.SetCustomCursor(nullptr);
    presenter_.Stop();
    decoder_.Shutdown();
    {
      std::lock_guard<std::mutex> lock(cursor_mu_);
      for (auto& kv : cursor_cache_) {
        if (kv.second.hcursor) DestroyIcon(reinterpret_cast<HICON>(kv.second.hcursor));
      }
      cursor_cache_.clear();
      cursor_cache_order_.clear();
      active_cursor_id_.clear();
    }
  }

 private:
  struct PendingEncodedFrame {
    LsVideoFrameMeta meta{};
    std::vector<uint8_t> data;
  };

  bool RecoverFromDeviceLost() {
    if (stopped_.load()) return false;
    {
      std::lock_guard<std::mutex> lock(decode_mu_);
      decode_queue_.Clear();
      last_decoded_frame_id_.store(0);
    }
    std::string err;
    if (!decoder_.Reinitialize(&err)) {
      presenter_.RebindDevice(nullptr, nullptr, nullptr, nullptr, decoder_.device_gen());
      EmitError("decoder_unsupported", true, true, "显卡设备重置后无法恢复硬件解码，切换到兼容模式：" + err);
      return false;
    }
    presenter_.RebindDevice(
        decoder_.device(),
        decoder_.context(),
        decoder_.video_device(),
        decoder_.video_context(),
        decoder_.device_gen());
    {
      std::lock_guard<std::mutex> lock(transport_mu_);
      if (transport_) ls_transport_reset_recovery(transport_);
    }
    return true;
  }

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
      bool should_reprobe = false;
      {
        std::lock_guard<std::mutex> lock(state_mu_);
        const bool was_paused = paused_;
        if (msg.contains("requestId") && msg["requestId"].is_number_integer()) {
          pending_config_req_ = msg["requestId"].get<int>();
        }
        if (msg.contains("paused") && msg["paused"].is_boolean()) {
          paused_ = msg["paused"].get<bool>();
        }
        should_reprobe = was_paused && !paused_ && last_is_relayed_.load();
        control_asked_ = false;
        control_trusted_ = false;
      }
      SendReleaseAll();
      {
        std::lock_guard<std::mutex> lock(decode_mu_);
        decode_queue_.Clear();
        last_decoded_frame_id_.store(0);
      }
      {
        std::lock_guard<std::mutex> lock(transport_mu_);
        if (transport_) {
          ls_transport_reset_recovery(transport_);
          if (should_reprobe) ls_transport_reprobe_direct(transport_);
        }
      }
      if (should_reprobe) {
        ipc_->Emit({{"type", "signal"}, {"message", {{"t", "native.reprobe"}}}});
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
      if (kind == "config") {
        ApplyNativeTurnConfig(native);
      } else if (kind == "offer") {
        ApplyNativeTurnConfig(native);
        AcceptNativeOffer(JsonString(native, "offer"));
      } else if (kind == "candidate") {
        HandleRemoteCandidate(JsonString(native, "candidate"));
      } else if (kind == "off") {
        EmitError("rtc_unsupported_fallback", true, true, "原生直连不可用，正在切换到 WebRTC 兼容模式");
      }
    }
  }

  void ApplyNativeTurnConfig(const json& native) {
    if (!native.is_object()) return;
    std::lock_guard<std::mutex> lock(turn_cfg_mu_);
    if (native.contains("turnServers") && native["turnServers"].is_array()) {
      const auto& arr = native["turnServers"];
      std::vector<linkshell::native_core::IceServerSpec> specs;
      for (const auto& item : arr) {
        if (!item.is_object()) continue;
        linkshell::native_core::IceServerSpec spec;
        if (item.contains("urls")) {
          if (item["urls"].is_string()) {
            spec.urls.push_back(item["urls"].get<std::string>());
          } else if (item["urls"].is_array()) {
            for (const auto& u : item["urls"]) {
              if (u.is_string()) spec.urls.push_back(u.get<std::string>());
            }
          }
        }
        if (item.contains("username") && item["username"].is_string()) {
          spec.username = item["username"].get<std::string>();
        }
        if (item.contains("credential") && item["credential"].is_string()) {
          spec.credential = item["credential"].get<std::string>();
        }
        if (!spec.urls.empty()) specs.push_back(std::move(spec));
      }
      auto parsed = linkshell::native_core::InspectIceServers(specs);
      stun_servers_csv_ = std::move(parsed.stun_servers_csv);
      has_turn_relay_ = parsed.has_turn_relay;
      turn_servers_json_ = parsed.has_turn_relay ? arr.dump() : std::string{};
    }
    if (native.contains("relayKbps") && native["relayKbps"].is_number()) {
      turn_max_kbps_ = linkshell::native_core::SanitizeTurnMaxKbps(
          static_cast<int64_t>(std::llround(native["relayKbps"].get<double>())));
    }
    if (native.contains("fastRelay") && native["fastRelay"].is_boolean()) {
      fast_relay_ = native["fastRelay"].get<bool>();
    }
  }

  void HandleRemoteCandidate(const std::string& candidate_json) {
    if (stopped_.load() || candidate_json.empty()) return;
    std::lock_guard<std::mutex> lock(transport_mu_);
    if (transport_) {
      ls_transport_add_remote_candidate_json(transport_, candidate_json.data(), candidate_json.size());
    } else {
      pending_remote_candidates_.Push(candidate_json);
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

    std::string stun_servers_csv;
    std::string turn_servers_json;
    uint32_t turn_max_kbps = 0;
    bool has_turn_relay = false;
    {
      std::lock_guard<std::mutex> lock(turn_cfg_mu_);
      stun_servers_csv = stun_servers_csv_;
      turn_servers_json = turn_servers_json_;
      turn_max_kbps = turn_max_kbps_;
      has_turn_relay = has_turn_relay_;
    }

    std::string local_ips = LocalViewerCandidateIPsCsv();
    LsTransportConfig cfg{};
    cfg.bind_addr = "0.0.0.0:0";
    cfg.advertised_ips = local_ips.empty() ? nullptr : local_ips.c_str();
    cfg.handshake_timeout_ms = has_turn_relay ? 6000 : 1800;
    cfg.frame_deadline_ms = 400;
    cfg.supports_hevc = (!prefer_h264_ && D3D11VideoDecoder::SupportsHardwareHevc()) ? 1 : 0;
    cfg.supports_yuv444 = (!prefer_h264_ && D3D11VideoDecoder::SupportsHardware444()) ? 1 : 0;
    cfg.supports_ltr = 1;
    cfg.stun_servers = stun_servers_csv.empty() ? nullptr : stun_servers_csv.c_str();
    cfg.turn_servers_json = turn_servers_json.empty() ? nullptr : turn_servers_json.c_str();
    cfg.turn_max_kbps = turn_max_kbps;

    LsTransportCallbacks cbs{};
    cbs.on_state_changed = &NativeViewerSession::OnTransportState;
    cbs.on_video_frame = &NativeViewerSession::OnTransportVideoFrame;
    cbs.on_cursor_event = &NativeViewerSession::OnTransportCursorEvent;
    cbs.on_audio_packet = &NativeViewerSession::OnTransportAudioPacket;
    cbs.on_control_message = &NativeViewerSession::OnTransportControlMessage;
    cbs.on_local_candidate = &NativeViewerSession::OnTransportLocalCandidate;

    {
      std::lock_guard<std::mutex> lock(local_cand_mu_);
      answer_emitted_ = false;
      pending_local_candidates_.Clear();
    }
    {
      std::lock_guard<std::mutex> lock(path_mu_);
      relayed_tracker_.Reset();
      last_published_path_label_.clear();
    }
    has_published_path_.store(false);
    last_is_relayed_.store(false);
    path_check_needed_.store(false);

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

    bool use_fast_relay = false;
    {
      std::lock_guard<std::mutex> lock(turn_cfg_mu_);
      use_fast_relay = fast_relay_;
    }
    if (use_fast_relay) {
      ls_transport_enable_relay_fast_start(tr);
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

    // Flush any async local STUN/TURN/UPnP candidates strictly AFTER native.answer.
    std::vector<std::string> early_locals;
    {
      std::lock_guard<std::mutex> lock(local_cand_mu_);
      answer_emitted_ = true;
      early_locals = pending_local_candidates_.Drain();
    }
    for (auto& cand : early_locals) {
      ipc_->Emit({
          {"type", "signal"},
          {"message", {{"t", "native.candidate"}, {"candidate", std::move(cand)}}},
      });
    }

    // Drain any remote candidates that arrived ahead of native.offer.
    {
      std::lock_guard<std::mutex> lock(transport_mu_);
      if (transport_ == tr) {
        for (const auto& cand : pending_remote_candidates_.Drain()) {
          ls_transport_add_remote_candidate_json(transport_, cand.data(), cand.size());
        }
      }
    }
  }

  static void OnTransportLocalCandidate(const char* json_utf8, size_t len, void* user_data) {
    auto* self = static_cast<NativeViewerSession*>(user_data);
    if (!self || self->stopped_.load() || !json_utf8 || len == 0) return;
    std::string cand(json_utf8, len);
    {
      std::lock_guard<std::mutex> lock(self->local_cand_mu_);
      if (!self->answer_emitted_) {
        self->pending_local_candidates_.Push(std::move(cand));
        return;
      }
    }
    self->ipc_->Emit({
        {"type", "signal"},
        {"message", {{"t", "native.candidate"}, {"candidate", std::move(cand)}}},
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
      {
        std::lock_guard<std::mutex> lock(self->stats_mu_);
        self->path_check_needed_.store(true);
      }
      self->stats_cv_.notify_one();
      self->RequestControlIfReady();
      self->UpdateControlGate();
      // Let QueryAndPublishPath() on stats_thread_ (woken immediately above) emit the
      // authoritative path/relayed/peer/native.path values without a stale pre-roam guess.
      self->ipc_->Emit({
          {"type", "status"},
          {"status",
           {
               {"transport", "native-udp"},
               {"renderer", "DXGI"},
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

  // Runs on the Rust UDP I/O thread: MUST remain non-blocking (O(1) memcpy into bounded
  // 24-slot / 150 ms consumer queue) so Wi-Fi take_ready() bursts drain smoothly through D3D11VA
  // without stalling UDP recv/NACK/ACK/input or triggering shed-induced IDR loops!
  static void OnTransportVideoFrame(const LsVideoFrameMeta* meta, const uint8_t* data, size_t len, void* user_data) {
    auto* self = static_cast<NativeViewerSession*>(user_data);
    if (!self || self->stopped_.load() || !meta || !data || len == 0) return;

    const bool incoming_independent = (meta->flags & (LS_FRAME_FLAG_KEY | LS_FRAME_FLAG_LTR_REFRESH)) != 0;
    PendingEncodedFrame entry{};
    entry.meta = *meta;
    entry.data.assign(data, data + len);
    {
      std::lock_guard<std::mutex> lock(self->decode_mu_);
      if (!self->decode_running_.load()) return;
      self->decode_queue_.Enqueue(std::move(entry), incoming_independent, NowMicros());
    }
    self->decode_cv_.notify_one();
  }

  void DecodeThreadMain() {
    HRESULT hr_co = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
    bool uninit = SUCCEEDED(hr_co);
    DWORD task_idx = 0;
    HANDLE mmcss = AvSetMmThreadCharacteristicsW(L"Playback", &task_idx);
    if (!mmcss) {
      SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_ABOVE_NORMAL);
    }

    while (decode_running_.load() && !stopped_.load()) {
      linkshell::native_core::VideoDecodeQueue<PendingEncodedFrame>::Entry qentry{};
      {
        std::unique_lock<std::mutex> lock(decode_mu_);
        decode_cv_.wait(lock, [this]() {
          return !decode_running_.load() || stopped_.load() || !decode_queue_.Empty();
        });
        if (!decode_running_.load() || stopped_.load()) break;
        if (!decode_queue_.Pop(NowMicros(), &qentry)) continue;
      }

      PendingEncodedFrame& item = qentry.value;
      const bool incoming_independent = qentry.independent;
      const uint32_t prev_id = last_decoded_frame_id_.load();
      bool has_gap = qentry.dropped_prior_delta;
      if (!has_gap && !incoming_independent && prev_id != 0 && item.meta.frame_id != 0) {
        if (item.meta.ref_frame_id != 0) {
          has_gap = (item.meta.ref_frame_id != prev_id);
        } else {
          has_gap = (static_cast<uint32_t>(item.meta.frame_id - prev_id) != 1u);
        }
      }
      if (has_gap) {
        decoder_.MarkRecoverableDiscontinuity();
      }

      DecodedGpuFrame frame{};
      uint8_t decode_status = linkshell::native_core::kDecodeError;
      bool got = decoder_.Decode(
          item.data.data(),
          item.data.size(),
          static_cast<LsVideoCodec>(item.meta.codec),
          static_cast<LsChromaMode>(item.meta.chroma),
          item.meta.flags,
          item.meta.width,
          item.meta.height,
          item.meta.frame_id,
          item.meta.captured_us,
          &frame,
          &decode_status);

      if (decode_status == linkshell::native_core::kDecodeOk && item.meta.frame_id != 0) {
        last_decoded_frame_id_.store(item.meta.frame_id);
      }

      {
        std::lock_guard<std::mutex> lock(transport_mu_);
        if (transport_) {
          // Only acknowledge an LTR token when hardware decode actually produced a decoded frame.
          // Route soft discontinuity / gated deltas as 2 (RECOVERY_EXPIRED, preserving LTR) and
          // reserve 0 strictly for actual D3D11VA/MF decode errors (RECOVERY_DECODE_ERR).
          uint32_t ack_ltr =
              (got && frame.texture && decode_status == linkshell::native_core::kDecodeOk) ? item.meta.ltr_token : 0u;
          ls_transport_notify_frame_decoded(transport_, item.meta.frame_id, ack_ltr, decode_status);
        }
      }

      if (got && frame.texture) {
        decoded_frames_.fetch_add(1);
        uint8_t chroma_val = frame.is_444 ? LS_CHROMA_444 : LS_CHROMA_420;
        int prev_w = last_width_.exchange(frame.width);
        int prev_h = last_height_.exchange(frame.height);
        uint8_t prev_codec = last_codec_.exchange(item.meta.codec);
        uint8_t prev_chroma = last_chroma_.exchange(chroma_val);
        bool format_changed =
            (prev_w != frame.width || prev_h != frame.height || prev_codec != item.meta.codec || prev_chroma != chroma_val);
        presenter_.SubmitFrame(std::move(frame));

        bool was_first = !received_first_frame_.exchange(true);
        if (was_first || format_changed) {
          std::string codec_label = (item.meta.codec == LS_CODEC_HEVC) ? "H265" : "H264";
          bool is_444 = (chroma_val == LS_CHROMA_444);
          if (is_444) codec_label += " 4:4:4";
          json first_status = {
              {"live", true},
              {"hardware", decoder_.is_hardware()},
              {"transport", "native-udp"},
              {"renderer", "DXGI"},
              {"codec", codec_label},
              {"chroma", is_444 ? "4:4:4" : "4:2:0"},
              {"width", last_width_.load()},
              {"height", last_height_.load()},
              {"rttMs", static_cast<int>(std::lround(last_rtt_us_.load() / 1000.0))},
          };
          if (has_published_path_.load()) {
            const bool relayed = last_is_relayed_.load();
            first_status["path"] = linkshell::native_core::PathLabel(last_is_lan_.load(), relayed);
            first_status["relayed"] = relayed;
          }
          ipc_->Emit({{"type", "status"}, {"status", std::move(first_status)}});
          if (was_first) {
            UpdateControlGate();
          }
        }
      } else if (decoder_.has_terminal_failure()) {
        EmitError("decoder_unsupported", true, true, "D3D11VA 硬件解码不支持当前流格式，切换到兼容模式");
      }
    }

    if (mmcss) AvRevertMmThreadCharacteristics(mmcss);
    if (uninit) CoUninitialize();
  }

  static void OnTransportCursorEvent(uint32_t seq, uint16_t x_u16, uint16_t y_u16, uint8_t, void* user_data) {
    auto* self = static_cast<NativeViewerSession*>(user_data);
    if (!self || self->stopped_.load()) return;

    uint32_t prev_seq = self->last_cursor_seq_.load();
    for (;;) {
      if (prev_seq != 0 && seq <= prev_seq) return;
      if (self->last_cursor_seq_.compare_exchange_weak(prev_seq, seq)) break;
    }

    const bool controlling = self->controlling_.load();
    const int64_t now_us = NowMicros();
    if (controlling && (now_us - self->last_local_move_us_.load()) < 250'000) {
      return;
    }

    const double norm_x = static_cast<double>(x_u16) / 65535.0;
    const double norm_y = static_cast<double>(y_u16) / 65535.0;
    {
      std::lock_guard<std::mutex> lock(self->cursor_pos_mu_);
      self->last_remote_cursor_x_ = norm_x;
      self->last_remote_cursor_y_ = norm_y;
      self->has_remote_cursor_ = true;
    }
    // Always update the in-process DirectComposition remote cursor overlay at full rate in view-only mode.
    self->presenter_.SetRemoteCursorPosition(norm_x, norm_y, !controlling);

    // Forward throttled cursor position updates (~60 Hz) to Electron/overlay.
    int64_t prev_emit = self->last_cursor_ipc_us_.load();
    if (now_us - prev_emit >= 16'000 &&
        self->last_cursor_ipc_us_.compare_exchange_strong(prev_emit, now_us)) {
      self->ipc_->Emit({
          {"type", "status"},
          {"status",
           {
               {"cursor",
                {
                    {"x", norm_x},
                    {"y", norm_y},
                    {"seq", seq},
                    {"visible", !controlling},
                }},
           }},
      });
    }
  }

  static void OnTransportAudioPacket(uint8_t is_mic, const uint8_t* data, size_t len, void* user_data) {
    auto* self = static_cast<NativeViewerSession*>(user_data);
    if (!self || self->stopped_.load() || is_mic != 0 || !data || len == 0) return;
    if (!self->audio_available_.exchange(true)) {
      self->ipc_->Emit({{"type", "status"}, {"status", {{"audioAvailable", true}, {"audioMuted", self->audio_player_.is_muted()}}}});
    }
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
    std::vector<uint8_t> overlay_bgra;
    int overlay_w = 0;
    int overlay_h = 0;
    int overlay_hx = 0;
    int overlay_hy = 0;
    std::vector<HCURSOR> evicted_hcursors;
    {
      std::lock_guard<std::mutex> lock(self->cursor_mu_);
      auto it = self->cursor_cache_.find(id);
      if (it != self->cursor_cache_.end()) {
        cur = it->second.hcursor;
        overlay_bgra = it->second.premul_bgra;
        overlay_w = it->second.width;
        overlay_h = it->second.height;
        overlay_hx = it->second.hot_x;
        overlay_hy = it->second.hot_y;
        auto ord_it = std::find(self->cursor_cache_order_.begin(), self->cursor_cache_order_.end(), id);
        if (ord_it != self->cursor_cache_order_.end()) {
          self->cursor_cache_order_.erase(ord_it);
        }
        self->cursor_cache_order_.push_back(id);
        self->active_cursor_id_ = id;
      } else if (msg.contains("png") && msg["png"].is_string()) {
        double hot_x = msg.contains("hotX") && msg["hotX"].is_number()
                           ? msg["hotX"].get<double>()
                           : JsonDouble(msg, "hx", 0.0);
        double hot_y = msg.contains("hotY") && msg["hotY"].is_number()
                           ? msg["hotY"].get<double>()
                           : JsonDouble(msg, "hy", 0.0);
        double logical_w = JsonDouble(msg, "w", 0.0);
        double logical_h = JsonDouble(msg, "h", 0.0);
        double scale = JsonDouble(msg, "scale", 1.0);
        CachedCursorShape decoded{};
        if (DecodeCursorFromBase64Png(
                msg["png"].get<std::string>(), hot_x, hot_y, logical_w, logical_h, scale, &decoded)) {
          cur = decoded.hcursor;
          overlay_bgra = decoded.premul_bgra;
          overlay_w = decoded.width;
          overlay_h = decoded.height;
          overlay_hx = decoded.hot_x;
          overlay_hy = decoded.hot_y;
          self->cursor_cache_[id] = std::move(decoded);
          self->cursor_cache_order_.push_back(id);
          self->active_cursor_id_ = id;
          while (self->cursor_cache_.size() > 64) {
            auto victim_ord = self->cursor_cache_order_.begin();
            while (victim_ord != self->cursor_cache_order_.end() && *victim_ord == self->active_cursor_id_) {
              ++victim_ord;
            }
            if (victim_ord == self->cursor_cache_order_.end()) break;
            std::string victim_id = std::move(*victim_ord);
            self->cursor_cache_order_.erase(victim_ord);
            auto vit = self->cursor_cache_.find(victim_id);
            if (vit != self->cursor_cache_.end()) {
              if (vit->second.hcursor) evicted_hcursors.push_back(vit->second.hcursor);
              self->cursor_cache_.erase(vit);
            }
          }
        }
      }
    }
    if (cur) {
      self->presenter_.SetCustomCursor(cur);
    }
    if (!overlay_bgra.empty() && overlay_w > 0 && overlay_h > 0) {
      self->presenter_.SetRemoteCursorBitmap(std::move(overlay_bgra), overlay_w, overlay_h, overlay_hx, overlay_hy);
    }
    for (HCURSOR old_cur : evicted_hcursors) {
      if (old_cur) DestroyIcon(reinterpret_cast<HICON>(old_cur));
    }
  }

  bool QueryAndPublishPath(LsTransportStats* out_stats, std::string* out_peer) {
    LsTransportStats st{};
    char peer_buf[128] = {};
    int32_t peer_len = 0;
    {
      std::lock_guard<std::mutex> lock(transport_mu_);
      if (!transport_ || ls_transport_get_stats(transport_, &st) != 0) return false;
      peer_len = ls_transport_active_peer_addr(transport_, peer_buf, sizeof(peer_buf));
    }
    const bool is_lan = (st.is_lan != 0);
    const bool relayed = (st.is_relayed != 0);
    std::string peer = (peer_len > 0) ? std::string(peer_buf, static_cast<size_t>(peer_len)) : std::string{};
    last_is_lan_.store(is_lan);
    last_is_relayed_.store(relayed);

    std::optional<bool> path_change;
    bool label_changed = false;
    {
      std::lock_guard<std::mutex> lock(path_mu_);
      path_change = relayed_tracker_.Observe(relayed);
      const char* next_label = linkshell::native_core::PathLabel(is_lan, relayed);
      if (last_published_path_label_ != next_label) {
        last_published_path_label_ = next_label;
        label_changed = true;
      }
    }
    if (path_change.has_value()) {
      has_published_path_.store(true);
      ipc_->Emit({
          {"type", "signal"},
          {"message", {{"t", "native.path"}, {"relayed", *path_change}}},
      });
    }
    if (path_change.has_value() || label_changed) {
      has_published_path_.store(true);
      json path_status = {
          {"transport", "native-udp"},
          {"renderer", "DXGI"},
          {"path", linkshell::native_core::PathLabel(is_lan, relayed)},
          {"relayed", relayed},
          {"rttMs", static_cast<int>(std::lround(st.rtt_us / 1000.0))},
      };
      if (!peer.empty()) path_status["peer"] = peer;
      ipc_->Emit({{"type", "status"}, {"status", std::move(path_status)}});
    }
    if (out_stats) *out_stats = st;
    if (out_peer) *out_peer = std::move(peer);
    return true;
  }

  void StartStatsThread() {
    std::lock_guard<std::mutex> lock(stats_mu_);
    if (stopped_.load() || stats_running_.exchange(true)) return;
    stats_thread_ = std::thread([this]() {
      uint64_t last_bytes = 0;
      double last_at = NowSeconds();
      while (stats_running_.load() && !stopped_.load()) {
        const double elapsed_ms = (NowSeconds() - last_at) * 1000.0;
        const int wait_ms = std::clamp(static_cast<int>(std::lround(1000.0 - elapsed_ms)), 10, 1000);
        {
          std::unique_lock<std::mutex> wait_lock(stats_mu_);
          stats_cv_.wait_for(wait_lock, std::chrono::milliseconds(wait_ms), [this]() {
            return !stats_running_.load() || stopped_.load() || path_check_needed_.load();
          });
        }
        if (!stats_running_.load() || stopped_.load()) break;
        const bool woke_for_path = path_check_needed_.exchange(false);

        LsTransportStats st{};
        std::string peer;
        if (!QueryAndPublishPath(&st, &peer)) continue;

        double now = NowSeconds();
        if (woke_for_path && (now - last_at) < 0.95) {
          continue;
        }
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
        const bool relayed = (st.is_relayed != 0);
        json stats_status = {
            {"live", received_first_frame_.load()},
            {"hardware", decoder_.is_hardware()},
            {"transport", "native-udp"},
            {"renderer", "DXGI"},
            {"path", linkshell::native_core::PathLabel(st.is_lan != 0, relayed)},
            {"relayed", relayed},
            {"rttMs", static_cast<int>(std::lround(st.rtt_us / 1000.0))},
            {"fps", fps},
            {"bitrateMbps", mbps},
            {"width", last_width_.load()},
            {"height", last_height_.load()},
            {"codec", codec_label},
            {"chroma", is_444 ? "4:4:4" : "4:2:0"},
            {"audioAvailable", audio_available_.load()},
            {"audioMuted", audio_player_.is_muted()},
            {"fecRecovered", st.fec_recovered_shards},
            {"ltrRecoveries", st.ltr_recoveries},
        };
        if (!peer.empty()) stats_status["peer"] = peer;
        ipc_->Emit({{"type", "status"}, {"status", std::move(stats_status)}});
      }
    });
  }

  bool CanSendInputLocked() const {
    return !stopped_.load() && visible_.load() && connected_.load() && received_first_frame_.load() &&
           control_requested_ && control_trusted_ && !paused_ &&
           !linkshell::native_core::ShouldSuppressNativeOverlayInput(overlay_open_, has_cutout_holes_) &&
           pending_config_req_ < 0 && (!configurable_ || active_generation_ > 0);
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
    controlling_.store(enabled);
    if (raw_input_) raw_input_->SetControlEnabled(enabled);
    {
      double cx = 0.5, cy = 0.5;
      bool has_cursor = false;
      {
        std::lock_guard<std::mutex> lock(cursor_pos_mu_);
        cx = last_remote_cursor_x_;
        cy = last_remote_cursor_y_;
        has_cursor = has_remote_cursor_;
      }
      if (has_cursor) {
        presenter_.SetRemoteCursorPosition(cx, cy, !enabled);
      }
    }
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
  linkshell::native_core::EarlyCandidateQueue pending_remote_candidates_;

  std::mutex turn_cfg_mu_;
  std::string stun_servers_csv_;
  std::string turn_servers_json_;
  uint32_t turn_max_kbps_ = 0;
  bool has_turn_relay_ = false;
  bool fast_relay_ = false;

  std::mutex local_cand_mu_;
  bool answer_emitted_ = false;
  linkshell::native_core::EarlyCandidateQueue pending_local_candidates_;

  std::mutex path_mu_;
  linkshell::native_core::RelayedPathTracker relayed_tracker_;
  std::string last_published_path_label_;
  std::atomic<bool> has_published_path_{false};
  std::atomic<bool> last_is_relayed_{false};
  std::atomic<bool> path_check_needed_{false};

  std::mutex state_mu_;
  bool prefer_h264_ = false;
  bool smooth_ = true;
  bool capabilities_known_ = false;
  bool configurable_ = false;
  bool paused_ = false;
  bool overlay_open_ = false;
  bool has_cutout_holes_ = false;
  int pending_config_req_ = -1;
  uint32_t active_generation_ = 0;
  bool control_requested_ = false;
  bool control_asked_ = false;
  bool control_trusted_ = false;
  bool published_control_ = false;

  std::mutex cursor_mu_;
  std::unordered_map<std::string, CachedCursorShape> cursor_cache_;
  std::deque<std::string> cursor_cache_order_;
  std::string active_cursor_id_;

  std::mutex cursor_pos_mu_;
  double last_remote_cursor_x_ = 0.5;
  double last_remote_cursor_y_ = 0.5;
  bool has_remote_cursor_ = false;

  std::mutex decode_mu_;
  std::condition_variable decode_cv_;
  linkshell::native_core::VideoDecodeQueue<PendingEncodedFrame> decode_queue_;
  std::atomic<uint32_t> last_decoded_frame_id_{0};
  std::atomic<bool> decode_running_{false};
  std::thread decode_thread_;

  std::atomic<bool> started_{false};
  std::atomic<bool> stopped_{false};
  std::atomic<bool> visible_{true};
  std::atomic<bool> fullscreen_{false};
  std::atomic<bool> controlling_{false};
  std::atomic<bool> connected_{false};
  std::atomic<bool> received_first_frame_{false};
  std::atomic<bool> audio_available_{false};
  std::atomic<bool> emitted_terminal_{false};
  std::atomic<bool> stats_running_{false};
  std::atomic<uint64_t> decoded_frames_{0};
  std::atomic<uint32_t> last_rtt_us_{0};
  std::atomic<bool> last_is_lan_{false};
  std::atomic<int> last_width_{0};
  std::atomic<int> last_height_{0};
  std::atomic<uint8_t> last_codec_{LS_CODEC_HEVC};
  std::atomic<uint8_t> last_chroma_{LS_CHROMA_420};
  std::atomic<uint32_t> last_cursor_seq_{0};
  std::atomic<int64_t> last_local_move_us_{0};
  std::atomic<int64_t> last_cursor_ipc_us_{0};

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
