#include "input_cursor.hpp"

#include <objidl.h>
#include <gdiplus.h>

#include <algorithm>
#include <cmath>
#include <cstring>
#include <unordered_map>
#include <vector>

#include "dxgi_capturer.hpp"

namespace linkshell {

namespace {

bool EnsureGdiPlus() {
  static bool initialized = []() {
    Gdiplus::GdiplusStartupInput input;
    ULONG_PTR token = 0;
    return Gdiplus::GdiplusStartup(&token, &input, nullptr) == Gdiplus::Ok;
  }();
  return initialized;
}

bool GetPngEncoderClsid(CLSID* out_clsid) {
  static bool found = false;
  static CLSID cached{};
  if (found) {
    *out_clsid = cached;
    return true;
  }
  UINT num = 0, size = 0;
  if (Gdiplus::GetImageEncodersSize(&num, &size) != Gdiplus::Ok || size == 0) return false;
  std::vector<uint8_t> buf(size);
  auto* encoders = reinterpret_cast<Gdiplus::ImageCodecInfo*>(buf.data());
  if (Gdiplus::GetImageEncoders(num, size, encoders) != Gdiplus::Ok) return false;
  for (UINT i = 0; i < num; ++i) {
    if (encoders[i].MimeType && wcscmp(encoders[i].MimeType, L"image/png") == 0) {
      cached = encoders[i].Clsid;
      found = true;
      *out_clsid = cached;
      return true;
    }
  }
  return false;
}

uint64_t Fnv1a64(const uint8_t* data, size_t len) {
  uint64_t h = 14695981039346656037ULL;
  for (size_t i = 0; i < len; ++i) {
    h ^= data[i];
    h *= 1099511628211ULL;
  }
  return h;
}

bool IsProcessElevatedHandle(HANDLE proc) {
  HANDLE tok = nullptr;
  if (!OpenProcessToken(proc, TOKEN_QUERY, &tok)) return false;
  TOKEN_ELEVATION elev{};
  DWORD ret = 0;
  bool elevated = GetTokenInformation(tok, TokenElevation, &elev, sizeof(elev), &ret) && elev.TokenIsElevated != 0;
  CloseHandle(tok);
  return elevated;
}

bool IsWindowElevated(HWND hwnd) {
  if (!hwnd) return false;
  HWND root = GetAncestor(hwnd, GA_ROOT);
  if (root) hwnd = root;
  DWORD pid = 0;
  GetWindowThreadProcessId(hwnd, &pid);
  if (pid == 0 || pid == GetCurrentProcessId()) return false;
  HANDLE proc = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
  if (!proc) return GetLastError() == ERROR_ACCESS_DENIED;
  bool elevated = IsProcessElevatedHandle(proc);
  CloseHandle(proc);
  return elevated;
}

bool IsTargetOrForegroundElevated(std::optional<POINT> target_pt) {
  static bool self_elevated = IsProcessElevatedHandle(GetCurrentProcess());
  if (self_elevated) return false;
  if (IsWindowElevated(GetForegroundWindow())) return true;
  POINT pt{};
  if (target_pt.has_value()) {
    pt = *target_pt;
  } else if (!GetCursorPos(&pt)) {
    return false;
  }
  return IsWindowElevated(WindowFromPoint(pt));
}

}  // namespace

InputCursorController::InputCursorController(LogFn log) : log_(std::move(log)) {
  EnsureGdiPlus();
}

InputCursorController::~InputCursorController() {
  ReleaseAll();
  CloseServicePipe();
}

void InputCursorController::SetElevatedBlockedCallback(ElevatedBlockedFn cb) {
  std::lock_guard<std::mutex> lock(mu_);
  on_elevated_blocked_ = std::move(cb);
}

void InputCursorController::SetDisplay(const DisplayInfo& display) {
  std::lock_guard<std::mutex> lock(mu_);
  display_ = display;
  if (svc_screen_ != display.screen) CloseServicePipe();
  newest_event_ = -1;
  has_last_move_ = false;
  last_cursor_x_ = -1.0;
  last_cursor_y_ = -1.0;
  last_hcursor_ = nullptr;
  last_shape_id_.clear();
}

void InputCursorController::SetGeneration(std::optional<int64_t> generation) {
  std::lock_guard<std::mutex> lock(mu_);
  if (active_generation_ != generation) {
    active_generation_ = generation;
    newest_event_ = -1;
  }
}

void InputCursorController::SetSuspended(bool suspended) {
  if (suspended) ReleaseAll();
  std::lock_guard<std::mutex> lock(mu_);
  suspended_ = suspended;
}

bool InputCursorController::ShouldForwardElevated(bool force_refresh, std::optional<POINT> target_pt) {
  int64_t now = NowMillis();
  // Refresh the per-install service token at most once every 5s instead of opening a file on
  // every 120 Hz mouse move!
  if (now - cached_svc_token_ms_ >= 5000) {
    cached_svc_token_ = GdiAndSecureCapturer::ReadServiceToken();
    cached_svc_token_ms_ = now;
  }
  if (cached_svc_token_.empty()) return false;
  if (force_refresh || (now - cached_elevated_ms_ >= 150)) {
    bool next_elevated = !IsDefaultDesktopActive() || IsTargetOrForegroundElevated(target_pt);
    if (cached_elevated_ && !next_elevated && svc_pipe_ != INVALID_HANDLE_VALUE) {
      ForwardToService(json{{"t", "releaseAll"}});
    }
    cached_elevated_ = next_elevated;
    cached_elevated_ms_ = now;
  }
  return cached_elevated_;
}

void InputCursorController::CloseServicePipe() {
  if (svc_pipe_ != INVALID_HANDLE_VALUE) {
    CloseHandle(svc_pipe_);
    svc_pipe_ = INVALID_HANDLE_VALUE;
  }
  svc_screen_ = -1;
}

void InputCursorController::DrainServicePipe() {
  if (svc_pipe_ == INVALID_HANDLE_VALUE) return;
  // LinkShellScreenService writes cursor updates back onto the duplex control pipe; drain them
  // non-blockingly so the 64 KB pipe buffer never fills and deadlocks the elevated worker.
  DWORD avail = 0;
  char scratch[4096];
  while (PeekNamedPipe(svc_pipe_, nullptr, 0, nullptr, &avail, nullptr) && avail > 0) {
    DWORD to_read = std::min<DWORD>(avail, sizeof(scratch));
    DWORD got = 0;
    if (!ReadFile(svc_pipe_, scratch, to_read, &got, nullptr) || got == 0) break;
  }
}

bool InputCursorController::ForwardToService(const json& event) {
  if (svc_pipe_ == INVALID_HANDLE_VALUE || svc_screen_ != display_.screen) {
    CloseServicePipe();
    if (cached_svc_token_.empty()) {
      cached_svc_token_ = GdiAndSecureCapturer::ReadServiceToken();
      cached_svc_token_ms_ = NowMillis();
    }
    if (cached_svc_token_.empty()) return false;
    HANDLE h = CreateFileW(
        L"\\\\.\\pipe\\LinkShellScreenServiceV1",
        GENERIC_READ | GENERIC_WRITE, 0, nullptr, OPEN_EXISTING, 0, nullptr);
    if (h == INVALID_HANDLE_VALUE && GetLastError() == ERROR_PIPE_BUSY) {
      if (WaitNamedPipeW(L"\\\\.\\pipe\\LinkShellScreenServiceV1", 250)) {
        h = CreateFileW(
            L"\\\\.\\pipe\\LinkShellScreenServiceV1",
            GENERIC_READ | GENERIC_WRITE, 0, nullptr, OPEN_EXISTING, 0, nullptr);
      }
    }
    if (h == INVALID_HANDLE_VALUE) return false;
    json handshake = {{"token", cached_svc_token_}, {"mode", "control"}, {"screen", display_.screen}, {"w", 1920}, {"h", 1080}, {"fps", 30}, {"quality", 80}};
    std::string hs = handshake.dump() + "\n";
    DWORD written = 0;
    if (!WriteFile(h, hs.data(), static_cast<DWORD>(hs.size()), &written, nullptr) || written != hs.size()) {
      CloseHandle(h);
      return false;
    }
    svc_pipe_ = h;
    svc_screen_ = display_.screen;
  }
  DrainServicePipe();
  std::string line = event.dump() + "\n";
  DWORD written = 0;
  if (!WriteFile(svc_pipe_, line.data(), static_cast<DWORD>(line.size()), &written, nullptr) || written != line.size()) {
    CloseServicePipe();
    return false;
  }
  return true;
}

bool InputCursorController::SendMouse(DWORD flags, int dx, int dy, DWORD data) {
  INPUT in{};
  in.type = INPUT_MOUSE;
  in.mi.dx = dx;
  in.mi.dy = dy;
  in.mi.mouseData = data;
  in.mi.dwFlags = flags;
  return SendInput(1, &in, sizeof(INPUT)) == 1;
}

bool InputCursorController::SendVirtualKey(WORD vk, bool up, bool extended) {
  INPUT in{};
  in.type = INPUT_KEYBOARD;
  in.ki.wVk = vk;
  in.ki.wScan = static_cast<WORD>(MapVirtualKeyW(vk, MAPVK_VK_TO_VSC));
  in.ki.dwFlags = (up ? KEYEVENTF_KEYUP : 0) | (extended ? KEYEVENTF_EXTENDEDKEY : 0);
  return SendInput(1, &in, sizeof(INPUT)) == 1;
}

bool InputCursorController::SendScanCode(WORD scan, bool up, bool extended) {
  INPUT in{};
  in.type = INPUT_KEYBOARD;
  in.ki.wVk = 0;
  in.ki.wScan = scan;
  in.ki.dwFlags = KEYEVENTF_SCANCODE | (up ? KEYEVENTF_KEYUP : 0) | (extended ? KEYEVENTF_EXTENDEDKEY : 0);
  return SendInput(1, &in, sizeof(INPUT)) == 1;
}

bool InputCursorController::SendUnicodeText(const std::string& utf8) {
  std::wstring wide = Utf8ToWide(utf8);
  if (wide.empty()) return true;
  std::vector<INPUT> inputs;
  inputs.reserve(wide.size() * 2);
  for (wchar_t ch : wide) {
    if (ch == L'\r') continue;
    if (ch == L'\n') {
      INPUT down{}, up{};
      down.type = up.type = INPUT_KEYBOARD;
      down.ki.wVk = up.ki.wVk = VK_RETURN;
      up.ki.dwFlags = KEYEVENTF_KEYUP;
      inputs.push_back(down);
      inputs.push_back(up);
      continue;
    }
    INPUT down{}, up{};
    down.type = up.type = INPUT_KEYBOARD;
    down.ki.wScan = static_cast<WORD>(ch);
    down.ki.dwFlags = KEYEVENTF_UNICODE;
    up.ki.wScan = static_cast<WORD>(ch);
    up.ki.dwFlags = KEYEVENTF_UNICODE | KEYEVENTF_KEYUP;
    inputs.push_back(down);
    inputs.push_back(up);
  }
  if (inputs.empty()) return true;
  return SendInput(static_cast<UINT>(inputs.size()), inputs.data(), sizeof(INPUT)) == static_cast<UINT>(inputs.size());
}

void InputCursorController::ReleaseAll() {
  std::lock_guard<std::mutex> lock(mu_);
  if (left_down_) { SendMouse(MOUSEEVENTF_LEFTUP); left_down_ = false; }
  if (right_down_) { SendMouse(MOUSEEVENTF_RIGHTUP); right_down_ = false; }
  if (middle_down_) { SendMouse(MOUSEEVENTF_MIDDLEUP); middle_down_ = false; }
  for (uint32_t packed : held_scans_) {
    bool ext = (packed >> 16) != 0;
    WORD scan = static_cast<WORD>(packed & 0xFFFF);
    SendScanCode(scan, true, ext);
  }
  held_scans_.clear();
  if (svc_pipe_ != INVALID_HANDLE_VALUE) {
    ForwardToService(json{{"t", "releaseAll"}});
  }
}

bool InputCursorController::HandleEvent(const json& event, bool lossy) {
  ElevatedBlockedFn blocked_cb;
  std::string blocked_msg;
  bool accepted = false;
  {
    std::lock_guard<std::mutex> lock(mu_);
    if (suspended_ || !event.is_object()) return false;
    if (!event.contains("t") || !event["t"].is_string()) return false;

    // Reject stale input from a prior display configuration generation.
    if (active_generation_) {
      if (event.contains("screenGeneration") && event["screenGeneration"].is_number_integer()) {
        int64_t g = event["screenGeneration"].get<int64_t>();
        if (g != *active_generation_) return false;
      }
    }

    // Drop out-of-order lossy pointer events (exact parity with ScreenInputOrder for shared-seq WebRTC).
    if (event.contains("i") && event["i"].is_number_integer()) {
      int64_t num = event["i"].get<int64_t>();
      if (lossy && num <= newest_event_) return false;
      if (num > newest_event_) newest_event_ = num;
    }

    std::string type = event["t"].get<std::string>();

    const bool has_event_xy =
        event.contains("x") && event.contains("y") && event["x"].is_number() && event["y"].is_number();
    if (has_event_xy && (type == "move" || type == "down" || type == "up" || type == "scroll")) {
      last_move_x_ = std::clamp(event["x"].get<double>(), 0.0, 1.0);
      last_move_y_ = std::clamp(event["y"].get<double>(), 0.0, 1.0);
      has_last_move_ = true;
    }

    // Forward to LinkShellScreenService when targeting UAC / Lock Screen / elevated Admin window
    // (including clicks aimed at background elevated windows and physical keydown/keyup scan codes).
    bool force_elev_check = (type != "move" && type != "scroll");
    std::optional<POINT> target_pt;
    if ((type == "down" || type == "up" || type == "scroll") && display_.width > 0 && display_.height > 0) {
      if (has_event_xy || has_last_move_) {
        double cx = has_event_xy ? std::clamp(event["x"].get<double>(), 0.0, 1.0) : last_move_x_;
        double cy = has_event_xy ? std::clamp(event["y"].get<double>(), 0.0, 1.0) : last_move_y_;
        POINT pt{};
        pt.x = display_.bounds.left + static_cast<int>(std::llround(cx * std::max(1, display_.width - 1)));
        pt.y = display_.bounds.top + static_cast<int>(std::llround(cy * std::max(1, display_.height - 1)));
        target_pt = pt;
      }
    }
    if (ShouldForwardElevated(force_elev_check, target_pt)) {
      // Ensure the elevated worker positions the cursor accurately before button/scroll actions,
      // both for 7-byte native clicks and for WebRTC clicks whose preceding `move` was unelevated.
      if ((type == "down" || type == "up" || type == "scroll") && (has_event_xy || has_last_move_)) {
        double mx = has_event_xy ? std::clamp(event["x"].get<double>(), 0.0, 1.0) : last_move_x_;
        double my = has_event_xy ? std::clamp(event["y"].get<double>(), 0.0, 1.0) : last_move_y_;
        json move_ev = {{"t", "move"}, {"x", mx}, {"y", my}};
        ForwardToService(move_ev);
      }
      if (ForwardToService(event)) return true;
    }

    auto maybe_note_uipi_block = [&](bool sent_ok) {
      if (type != "down" && type != "key" && type != "keydown" && type != "text") return;
      const bool default_desk = IsDefaultDesktopActive();
      const bool target_elev = !default_desk || IsTargetOrForegroundElevated(target_pt);
      if (sent_ok && !target_elev) return;
      int64_t now = NowMillis();
      if (now - last_elev_blocked_ms_ < 6000) return;
      last_elev_blocked_ms_ = now;
      blocked_msg = !default_desk
                        ? "Windows 正处于锁屏或 UAC 安全桌面，无法直接点击。请在电脑端 LinkShell「设置 › 远程屏幕」中启用「系统控制服务」，或解锁后重试。"
                        : "当前窗口以管理员权限运行，Windows 阻止了远程点击。请在电脑端 LinkShell「设置 › 远程屏幕」中启用「系统控制服务」，或先切回普通窗口。";
      if (log_) {
        log_(std::string("remote input blocked by Windows UIPI/secure desktop (") +
             (!default_desk ? "secure_desktop" : (sent_ok ? "elevated_window" : "sendinput_denied")) +
             ", service_token=" + (cached_svc_token_.empty() ? "none" : "present") + ")");
      }
      blocked_cb = on_elevated_blocked_;
    };

    auto move_cursor_normalized = [&](double raw_x, double raw_y) -> bool {
      double x = std::clamp(raw_x, 0.0, 1.0);
      double y = std::clamp(raw_y, 0.0, 1.0);
      int vx = GetSystemMetrics(SM_XVIRTUALSCREEN);
      int vy = GetSystemMetrics(SM_YVIRTUALSCREEN);
      int vw = std::max(1, GetSystemMetrics(SM_CXVIRTUALSCREEN) - 1);
      int vh = std::max(1, GetSystemMetrics(SM_CYVIRTUALSCREEN) - 1);
      int px = display_.bounds.left + static_cast<int>(std::llround(x * std::max(1, display_.width - 1)));
      int py = display_.bounds.top + static_cast<int>(std::llround(y * std::max(1, display_.height - 1)));
      int abs_x = static_cast<int>((static_cast<int64_t>(px - vx) * 65535) / vw);
      int abs_y = static_cast<int>((static_cast<int64_t>(py - vy) * 65535) / vh);
      return SendMouse(MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK | MOUSEEVENTF_MOVE, abs_x, abs_y);
    };

    if (type == "move") {
      if (!has_event_xy) return false;
      move_cursor_normalized(event["x"].get<double>(), event["y"].get<double>());
      return true;
    }

    if (type == "keydown" || type == "keyup") {
      if (!event.contains("c") || !event["c"].is_string()) return false;
      std::string code = event["c"].get<std::string>();
      WORD scan = 0;
      bool ext = false;
      if (!MapW3CCodeToScan(code, &scan, &ext)) return false;
      bool up = (type == "keyup");
      uint32_t packed = (static_cast<uint32_t>(ext ? 1 : 0) << 16) | scan;
      if (up) held_scans_.erase(packed);
      else held_scans_.insert(packed);
      bool sent_ok = SendScanCode(scan, up, ext);
      maybe_note_uipi_block(sent_ok);
      accepted = true;
    } else if (type == "text") {
      if (!event.contains("s") || !event["s"].is_string()) return false;
      bool sent_ok = SendUnicodeText(event["s"].get<std::string>());
      maybe_note_uipi_block(sent_ok);
      accepted = true;
    } else {
      // Validate action BEFORE pressing any modifier keys (especially VK_LWIN) so unknown types
      // or unmapped key names never trigger stray modifier taps (e.g. popping open the Start menu).
      WORD key_vk = 0;
      bool key_ext = false;
      uint8_t key_shift_state = 0;
      bool key_unicode_fallback = false;
      std::string key_str;
      if (type == "key") {
        if (!event.contains("k") || !event["k"].is_string()) return false;
        key_str = event["k"].get<std::string>();
        key_vk = MapNamedKeyToVk(key_str, &key_ext, &key_shift_state);
        if (key_vk == 0) {
          bool has_mods = event.contains("m") && event["m"].is_array() && !event["m"].empty();
          std::wstring wide = Utf8ToWide(key_str);
          if (!has_mods && wide.size() == 1) {
            key_unicode_fallback = true;
          } else {
            return false;
          }
        }
      } else if (type != "down" && type != "up" && type != "scroll") {
        return false;
      }

      // Optional modifier wrapping for down/up/scroll/key.
      std::vector<WORD> pressed_mods;
      auto push_mod = [&](WORD vk) {
        if (vk == 0) return;
        if (std::find(pressed_mods.begin(), pressed_mods.end(), vk) != pressed_mods.end()) return;
        SendVirtualKey(vk, false, vk == VK_LWIN);
        pressed_mods.push_back(vk);
      };
      if (event.contains("m") && event["m"].is_array()) {
        for (const auto& m : event["m"]) {
          if (!m.is_string()) continue;
          std::string ms = m.get<std::string>();
          WORD vk = 0;
          if (ms == "cmd") vk = VK_LWIN;
          else if (ms == "ctrl") vk = VK_CONTROL;
          else if (ms == "alt") vk = VK_MENU;
          else if (ms == "shift") vk = VK_SHIFT;
          push_mod(vk);
        }
      }
      if (type == "key" && key_vk != 0) {
        if ((key_shift_state & 1) != 0) push_mod(VK_SHIFT);
        if ((key_shift_state & 2) != 0) push_mod(VK_CONTROL);
        if ((key_shift_state & 4) != 0) push_mod(VK_MENU);
      }

      bool sent_ok = true;
      if (type == "down" || type == "up") {
        // Apply pinned (x, y) from 7-byte click payloads atomically before button state changes.
        if (has_event_xy) {
          sent_ok = move_cursor_normalized(event["x"].get<double>(), event["y"].get<double>()) && sent_ok;
        }
        bool down = (type == "down");
        std::string b = event.contains("b") && event["b"].is_string() ? event["b"].get<std::string>() : "left";
        if (b == "right") {
          sent_ok = SendMouse(down ? MOUSEEVENTF_RIGHTDOWN : MOUSEEVENTF_RIGHTUP) && sent_ok;
          right_down_ = down;
        } else if (b == "middle") {
          sent_ok = SendMouse(down ? MOUSEEVENTF_MIDDLEDOWN : MOUSEEVENTF_MIDDLEUP) && sent_ok;
          middle_down_ = down;
        } else {
          sent_ok = SendMouse(down ? MOUSEEVENTF_LEFTDOWN : MOUSEEVENTF_LEFTUP) && sent_ok;
          left_down_ = down;
        }
      } else if (type == "scroll") {
        if (has_event_xy) {
          move_cursor_normalized(event["x"].get<double>(), event["y"].get<double>());
        }
        double dx = event.contains("dx") && event["dx"].is_number() ? event["dx"].get<double>() : 0.0;
        double dy = event.contains("dy") && event["dy"].is_number() ? event["dy"].get<double>() : 0.0;
        int idy = std::clamp(static_cast<int>(std::llround(dy)), -12000, 12000);
        int idx = std::clamp(static_cast<int>(std::llround(dx)), -12000, 12000);
        if (idy != 0) SendMouse(MOUSEEVENTF_WHEEL, 0, 0, static_cast<DWORD>(idy));
        if (idx != 0) SendMouse(MOUSEEVENTF_HWHEEL, 0, 0, static_cast<DWORD>(-idx));
      } else if (type == "key") {
        if (key_unicode_fallback) {
          sent_ok = SendUnicodeText(key_str);
        } else {
          sent_ok = SendVirtualKey(key_vk, false, key_ext);
          SendVirtualKey(key_vk, true, key_ext);
        }
      }

      for (auto it = pressed_mods.rbegin(); it != pressed_mods.rend(); ++it) {
        SendVirtualKey(*it, true, *it == VK_LWIN);
      }
      maybe_note_uipi_block(sent_ok);
      accepted = true;
    }
  }

  if (blocked_cb && !blocked_msg.empty()) {
    blocked_cb(blocked_msg);
  }
  return accepted;
}

std::optional<std::pair<double, double>> InputCursorController::PollCursor(bool force) {
  std::lock_guard<std::mutex> lock(mu_);
  if (display_.width <= 0 || display_.height <= 0) return std::nullopt;
  POINT pt{};
  if (!GetCursorPos(&pt)) return std::nullopt;
  if (pt.x < display_.bounds.left || pt.x >= display_.bounds.right ||
      pt.y < display_.bounds.top || pt.y >= display_.bounds.bottom) {
    return std::nullopt;
  }
  double x = static_cast<double>(pt.x - display_.bounds.left) / std::max(1, display_.width - 1);
  double y = static_cast<double>(pt.y - display_.bounds.top) / std::max(1, display_.height - 1);
  x = std::clamp(x, 0.0, 1.0);
  y = std::clamp(y, 0.0, 1.0);
  if (!force && std::abs(x - last_cursor_x_) < 0.0005 && std::abs(y - last_cursor_y_) < 0.0005) {
    return std::nullopt;
  }
  last_cursor_x_ = x;
  last_cursor_y_ = y;
  return std::make_pair(x, y);
}

std::optional<CursorShapePayload> InputCursorController::PollShape(bool force) {
  std::lock_guard<std::mutex> lock(mu_);
  if (display_.width <= 0 || display_.height <= 0) return std::nullopt;
  CURSORINFO ci{};
  ci.cbSize = sizeof(ci);
  if (!GetCursorInfo(&ci) || (ci.flags & CURSOR_SHOWING) == 0 || !ci.hCursor) return std::nullopt;
  if (!force && ci.hCursor == last_hcursor_) return std::nullopt;

  ICONINFO ii{};
  if (!GetIconInfo(ci.hCursor, &ii)) return std::nullopt;

  int w = 32, h = 32;
  BITMAP bm{};
  if (ii.hbmColor && GetObjectW(ii.hbmColor, sizeof(bm), &bm)) {
    w = bm.bmWidth;
    h = std::abs(bm.bmHeight);
  } else if (ii.hbmMask && GetObjectW(ii.hbmMask, sizeof(bm), &bm)) {
    w = bm.bmWidth;
    h = std::abs(bm.bmHeight) / 2;
  }
  if (w <= 0 || h <= 0 || w > 256 || h > 256) {
    if (ii.hbmColor) DeleteObject(ii.hbmColor);
    if (ii.hbmMask) DeleteObject(ii.hbmMask);
    return std::nullopt;
  }

  // Render cursor into 32-bit ARGB DIB so both alpha cursors and monochrome XOR cursors look crisp.
  HDC screen_dc = GetDC(nullptr);
  HDC mem_dc = CreateCompatibleDC(screen_dc);
  BITMAPINFO bmi{};
  bmi.bmiHeader.biSize = sizeof(BITMAPINFOHEADER);
  bmi.bmiHeader.biWidth = w;
  bmi.bmiHeader.biHeight = -h;
  bmi.bmiHeader.biPlanes = 1;
  bmi.bmiHeader.biBitCount = 32;
  bmi.bmiHeader.biCompression = BI_RGB;
  void* bits = nullptr;
  HBITMAP dib = CreateDIBSection(screen_dc, &bmi, DIB_RGB_COLORS, &bits, nullptr, 0);
  std::optional<CursorShapePayload> result;

  if (mem_dc && dib && bits) {
    std::memset(bits, 0, static_cast<size_t>(w) * static_cast<size_t>(h) * 4);
    HGDIOBJ old = SelectObject(mem_dc, dib);
    DrawIconEx(mem_dc, 0, 0, ci.hCursor, w, h, 0, nullptr, DI_NORMAL);
    SelectObject(mem_dc, old);

    // Fix zero-alpha opaque pixels produced by GDI DrawIconEx on legacy monochrome cursors (e.g. I-beam).
    auto* px = static_cast<uint8_t*>(bits);
    bool any_alpha = false;
    for (int i = 0; i < w * h; ++i) {
      if (px[i * 4 + 3] != 0) { any_alpha = true; break; }
    }
    if (!any_alpha && ii.hbmMask) {
      // Fall back to visible dark outline where color bits are non-zero.
      for (int i = 0; i < w * h; ++i) {
        if (px[i * 4] | px[i * 4 + 1] | px[i * 4 + 2]) px[i * 4 + 3] = 255;
      }
    }

    uint64_t hash = Fnv1a64(px, static_cast<size_t>(w) * static_cast<size_t>(h) * 4);
    char id_buf[32];
    std::snprintf(id_buf, sizeof(id_buf), "win-%016llx", static_cast<unsigned long long>(hash));
    std::string id(id_buf);
    last_hcursor_ = ci.hCursor;

    if (!force && id == last_shape_id_) {
      // Unchanged shape.
    } else if (auto it = shape_cache_.find(id); it != shape_cache_.end()) {
      last_shape_id_ = id;
      CursorShapePayload slim = it->second;
      slim.png_base64.clear();  // Receiver already cached full PNG by id unless force.
      if (force) slim.png_base64 = it->second.png_base64;
      result = std::move(slim);
    } else {
      CLSID png_clsid{};
      if (GetPngEncoderClsid(&png_clsid)) {
        Gdiplus::Bitmap bmp(w, h, w * 4, PixelFormat32bppARGB, px);
        IStream* stream = nullptr;
        if (SUCCEEDED(CreateStreamOnHGlobal(nullptr, TRUE, &stream)) && stream) {
          if (bmp.Save(stream, &png_clsid, nullptr) == Gdiplus::Ok) {
            STATSTG st{};
            SIZE_T sz = 0;
            if (SUCCEEDED(stream->Stat(&st, STATFLAG_NONAME))) {
              sz = static_cast<SIZE_T>(st.cbSize.QuadPart);
            }
            HGLOBAL hmem = nullptr;
            if (sz > 0 && SUCCEEDED(GetHGlobalFromStream(stream, &hmem)) && hmem) {
              SIZE_T alloc_sz = GlobalSize(hmem);
              if (sz > alloc_sz) sz = alloc_sz;
              void* mem_ptr = GlobalLock(hmem);
              if (mem_ptr) {
                if (sz > 0) {
                  CursorShapePayload payload;
                  payload.id = id;
                  payload.png_base64 = Base64Encode(static_cast<const uint8_t*>(mem_ptr), sz);
                  payload.w = w;
                  payload.h = h;
                  payload.hot_x = static_cast<int>(ii.xHotspot);
                  payload.hot_y = static_cast<int>(ii.yHotspot);
                  payload.scale = 1;
                  payload.display_w = display_.width;
                  payload.display_h = display_.height;
                  if (shape_cache_.size() >= 64) shape_cache_.clear();
                  shape_cache_[id] = payload;
                  last_shape_id_ = id;
                  result = std::move(payload);
                }
                GlobalUnlock(hmem);
              }
            }
          }
          stream->Release();
        }
      }
    }
  }

  if (dib) DeleteObject(dib);
  if (mem_dc) DeleteDC(mem_dc);
  if (screen_dc) ReleaseDC(nullptr, screen_dc);
  if (ii.hbmColor) DeleteObject(ii.hbmColor);
  if (ii.hbmMask) DeleteObject(ii.hbmMask);
  return result;
}

bool InputCursorController::MapW3CCodeToScan(const std::string& code, WORD* out_scan, bool* out_extended) {
  struct Entry { WORD scan; bool ext; };
  static const std::unordered_map<std::string, Entry> kMap = {
      {"Escape", {0x01, false}}, {"Digit1", {0x02, false}}, {"Digit2", {0x03, false}}, {"Digit3", {0x04, false}},
      {"Digit4", {0x05, false}}, {"Digit5", {0x06, false}}, {"Digit6", {0x07, false}}, {"Digit7", {0x08, false}},
      {"Digit8", {0x09, false}}, {"Digit9", {0x0A, false}}, {"Digit0", {0x0B, false}}, {"Minus", {0x0C, false}},
      {"Equal", {0x0D, false}}, {"Backspace", {0x0E, false}}, {"Tab", {0x0F, false}},
      {"KeyQ", {0x10, false}}, {"KeyW", {0x11, false}}, {"KeyE", {0x12, false}}, {"KeyR", {0x13, false}},
      {"KeyT", {0x14, false}}, {"KeyY", {0x15, false}}, {"KeyU", {0x16, false}}, {"KeyI", {0x17, false}},
      {"KeyO", {0x18, false}}, {"KeyP", {0x19, false}}, {"BracketLeft", {0x1A, false}}, {"BracketRight", {0x1B, false}},
      {"Enter", {0x1C, false}}, {"ControlLeft", {0x1D, false}},
      {"KeyA", {0x1E, false}}, {"KeyS", {0x1F, false}}, {"KeyD", {0x20, false}}, {"KeyF", {0x21, false}},
      {"KeyG", {0x22, false}}, {"KeyH", {0x23, false}}, {"KeyJ", {0x24, false}}, {"KeyK", {0x25, false}},
      {"KeyL", {0x26, false}}, {"Semicolon", {0x27, false}}, {"Quote", {0x28, false}}, {"Backquote", {0x29, false}},
      {"ShiftLeft", {0x2A, false}}, {"Backslash", {0x2B, false}},
      {"KeyZ", {0x2C, false}}, {"KeyX", {0x2D, false}}, {"KeyC", {0x2E, false}}, {"KeyV", {0x2F, false}},
      {"KeyB", {0x30, false}}, {"KeyN", {0x31, false}}, {"KeyM", {0x32, false}}, {"Comma", {0x33, false}},
      {"Period", {0x34, false}}, {"Slash", {0x35, false}}, {"ShiftRight", {0x36, false}},
      {"NumpadMultiply", {0x37, false}}, {"AltLeft", {0x38, false}}, {"Space", {0x39, false}},
      {"CapsLock", {0x3A, false}}, {"F1", {0x3B, false}}, {"F2", {0x3C, false}}, {"F3", {0x3D, false}},
      {"F4", {0x3E, false}}, {"F5", {0x3F, false}}, {"F6", {0x40, false}}, {"F7", {0x41, false}},
      {"F8", {0x42, false}}, {"F9", {0x43, false}}, {"F10", {0x44, false}}, {"F11", {0x57, false}}, {"F12", {0x58, false}},
      {"Pause", {0x45, false}}, {"NumLock", {0x45, true}}, {"ScrollLock", {0x46, false}},
      {"IntlBackslash", {0x56, false}},
      {"Numpad7", {0x47, false}}, {"Numpad8", {0x48, false}}, {"Numpad9", {0x49, false}}, {"NumpadSubtract", {0x4A, false}},
      {"Numpad4", {0x4B, false}}, {"Numpad5", {0x4C, false}}, {"Numpad6", {0x4D, false}}, {"NumpadAdd", {0x4E, false}},
      {"Numpad1", {0x4F, false}}, {"Numpad2", {0x50, false}}, {"Numpad3", {0x51, false}}, {"Numpad0", {0x52, false}},
      {"NumpadDecimal", {0x53, false}}, {"NumpadEnter", {0x1C, true}}, {"NumpadDivide", {0x35, true}},
      {"ControlRight", {0x1D, true}}, {"AltRight", {0x38, true}},
      {"MetaLeft", {0x5B, true}}, {"OSLeft", {0x5B, true}}, {"MetaRight", {0x5C, true}}, {"OSRight", {0x5C, true}},
      {"ContextMenu", {0x5D, true}},
      {"Home", {0x47, true}}, {"ArrowUp", {0x48, true}}, {"PageUp", {0x49, true}},
      {"ArrowLeft", {0x4B, true}}, {"ArrowRight", {0x4D, true}},
      {"End", {0x4F, true}}, {"ArrowDown", {0x50, true}}, {"PageDown", {0x51, true}},
      {"Insert", {0x52, true}}, {"Delete", {0x53, true}}, {"PrintScreen", {0x37, true}},
  };
  auto it = kMap.find(code);
  if (it == kMap.end()) return false;
  *out_scan = it->second.scan;
  *out_extended = it->second.ext;
  return true;
}

WORD InputCursorController::MapNamedKeyToVk(
    const std::string& name, bool* out_extended, uint8_t* out_shift_state) {
  *out_extended = false;
  if (out_shift_state) *out_shift_state = 0;
  std::string lower;
  lower.reserve(name.size());
  for (char ch : name) {
    lower.push_back((ch >= 'A' && ch <= 'Z') ? static_cast<char>(ch - 'A' + 'a') : ch);
  }
  static const std::unordered_map<std::string, std::pair<WORD, bool>> kNamed = {
      {"return", {VK_RETURN, false}}, {"enter", {VK_RETURN, false}},
      {"escape", {VK_ESCAPE, false}}, {"esc", {VK_ESCAPE, false}}, {"backspace", {VK_BACK, false}},
      {"tab", {VK_TAB, false}}, {"space", {VK_SPACE, false}}, {" ", {VK_SPACE, false}},
      {"delete", {VK_DELETE, true}}, {"insert", {VK_INSERT, true}},
      {"home", {VK_HOME, true}}, {"end", {VK_END, true}},
      {"pageup", {VK_PRIOR, true}}, {"pagedown", {VK_NEXT, true}},
      {"arrowup", {VK_UP, true}}, {"arrowdown", {VK_DOWN, true}},
      {"arrowleft", {VK_LEFT, true}}, {"arrowright", {VK_RIGHT, true}},
      {"up", {VK_UP, true}}, {"down", {VK_DOWN, true}}, {"left", {VK_LEFT, true}}, {"right", {VK_RIGHT, true}},
      {"f1", {VK_F1, false}}, {"f2", {VK_F2, false}}, {"f3", {VK_F3, false}}, {"f4", {VK_F4, false}},
      {"f5", {VK_F5, false}}, {"f6", {VK_F6, false}}, {"f7", {VK_F7, false}}, {"f8", {VK_F8, false}},
      {"f9", {VK_F9, false}}, {"f10", {VK_F10, false}}, {"f11", {VK_F11, false}}, {"f12", {VK_F12, false}},
  };
  if (auto it = kNamed.find(lower); it != kNamed.end()) {
    *out_extended = it->second.second;
    return it->second.first;
  }
  std::wstring wide = Utf8ToWide(name);
  if (wide.size() == 1) {
    SHORT vk = VkKeyScanW(wide[0]);
    if (vk != -1) {
      if (out_shift_state) *out_shift_state = static_cast<uint8_t>((vk >> 8) & 0xFF);
      return static_cast<WORD>(vk & 0xFF);
    }
  }
  return 0;
}

}  // namespace linkshell
