#include "viewer/raw_input_handler.hpp"

#include <windowsx.h>

#include <algorithm>
#include <cmath>
#include <cstring>
#include <vector>

#include "common.hpp"

namespace linkshell::viewer {

namespace {

constexpr UINT_PTR kPointerFlushTimerId = 0x51A0;
constexpr UINT kPointerFlushIntervalMs = 4;

uint16_t EncodeNorm(double value) {
  if (!std::isfinite(value)) return 0;
  double clamped = std::clamp(value, 0.0, 1.0);
  return static_cast<uint16_t>(std::lround(clamped * 65535.0));
}

// Canonical lowercase LinkShell `t: "key"` names shared by macOS (`Keys.swift`), Windows
// (`helper_core.hpp` / `input_cursor.cpp`), and Web (`screen-input.ts` / `controls-script.ts`).
const char* VirtualKeyToNamedKey(UINT vk) {
  switch (vk) {
    case VK_RETURN: return "return";
    case VK_BACK: return "backspace";
    case VK_TAB: return "tab";
    case VK_ESCAPE: return "escape";
    case VK_DELETE: return "delete";
    case VK_UP: return "up";
    case VK_DOWN: return "down";
    case VK_LEFT: return "left";
    case VK_RIGHT: return "right";
    case VK_HOME: return "home";
    case VK_END: return "end";
    case VK_PRIOR: return "pageup";
    case VK_NEXT: return "pagedown";
    case VK_F1: return "f1";
    case VK_F2: return "f2";
    case VK_F3: return "f3";
    case VK_F4: return "f4";
    case VK_F5: return "f5";
    case VK_F6: return "f6";
    case VK_F7: return "f7";
    case VK_F8: return "f8";
    case VK_F9: return "f9";
    case VK_F10: return "f10";
    case VK_F11: return "f11";
    case VK_F12: return "f12";
    default: return nullptr;
  }
}

}  // namespace

RawInputHandler::RawInputHandler(ContentRectFn content_rect, SendPointerFn send_pointer, SendInputFn send_input)
    : content_rect_(std::move(content_rect)),
      send_pointer_(std::move(send_pointer)),
      send_input_(std::move(send_input)) {}

RawInputHandler::~RawInputHandler() = default;

void RawInputHandler::AttachWindow(HWND hwnd) {
  if (!hwnd || raw_registered_.exchange(true)) return;
  RAWINPUTDEVICE rid{};
  rid.usUsagePage = 0x01;  // HID_USAGE_PAGE_GENERIC
  rid.usUsage = 0x02;      // HID_USAGE_GENERIC_MOUSE
  rid.dwFlags = 0;
  rid.hwndTarget = hwnd;
  if (RegisterRawInputDevices(&rid, 1, sizeof(rid))) {
    raw_mouse_ok_.store(true);
  }
}

void RawInputHandler::SetControlEnabled(bool enabled) {
  control_enabled_.store(enabled);
  if (!enabled) {
    buttons_mask_.store(0);
  }
}

void RawInputHandler::SetPhysicalKeys(bool enabled) {
  physical_keys_.store(enabled);
}

void RawInputHandler::SetFullscreen(bool fullscreen) {
  fullscreen_.store(fullscreen);
}

bool RawInputHandler::IsRootWindowFullscreen(HWND hwnd) const {
  HWND root = hwnd ? GetAncestor(hwnd, GA_ROOT) : nullptr;
  if (!root) return false;
  LONG style = GetWindowLongW(root, GWL_STYLE);
  if ((style & WS_CAPTION) != 0) return false;
  HMONITOR mon = MonitorFromWindow(root, MONITOR_DEFAULTTONEAREST);
  if (!mon) return false;
  MONITORINFO mi{};
  mi.cbSize = sizeof(mi);
  RECT wr{};
  if (!GetMonitorInfoW(mon, &mi) || !GetWindowRect(root, &wr)) return false;
  return wr.left <= mi.rcMonitor.left && wr.top <= mi.rcMonitor.top &&
         wr.right >= mi.rcMonitor.right && wr.bottom >= mi.rcMonitor.bottom;
}

bool RawInputHandler::ClientPointToNormalized(
    HWND hwnd,
    POINT pt,
    uint16_t* out_x,
    uint16_t* out_y,
    bool clamp_to_content) const {
  ViewerRect content = content_rect_ ? content_rect_() : ViewerRect{};
  if (content.width <= 0 || content.height <= 0) {
    RECT rc{};
    if (!GetClientRect(hwnd, &rc)) return false;
    content = {0, 0, rc.right - rc.left, rc.bottom - rc.top};
  }
  if (content.width <= 1 || content.height <= 1) return false;
  if (!clamp_to_content) {
    if (pt.x < content.x || pt.x >= content.x + content.width ||
        pt.y < content.y || pt.y >= content.y + content.height) {
      return false;
    }
  }
  double nx = static_cast<double>(pt.x - content.x) / static_cast<double>(content.width - 1);
  double ny = static_cast<double>(pt.y - content.y) / static_cast<double>(content.height - 1);
  if (out_x) *out_x = EncodeNorm(nx);
  if (out_y) *out_y = EncodeNorm(ny);
  return true;
}

uint8_t RawInputHandler::CurrentModifiersMask() const {
  uint8_t mask = 0;
  if (GetKeyState(VK_LWIN) & 0x8000 || GetKeyState(VK_RWIN) & 0x8000) mask |= LS_MOD_CMD;
  if (GetKeyState(VK_SHIFT) & 0x8000) mask |= LS_MOD_SHIFT;
  if (GetKeyState(VK_MENU) & 0x8000) mask |= LS_MOD_ALT;
  if (GetKeyState(VK_CONTROL) & 0x8000) mask |= LS_MOD_CTRL;
  return mask;
}

uint8_t RawInputHandler::CurrentButtonsMask() const {
  return buttons_mask_.load();
}

void RawInputHandler::FlushCoalescedPointer(HWND hwnd) {
  if (flush_timer_armed_ && hwnd) {
    KillTimer(hwnd, kPointerFlushTimerId);
    flush_timer_armed_ = false;
  }
  auto pending = pointer_coalescer_.FlushPending(NowMicros());
  if (pending && control_enabled_.load() && send_pointer_) {
    send_pointer_(pending->x, pending->y, pending->buttons, pending->mods, 0, 0, LS_POINTER_FLAG_REPLACEABLE);
  }
}

void RawInputHandler::SendMouseButton(bool down, uint8_t btn_code, uint8_t clicks, uint16_t x_u16, uint16_t y_u16) {
  if (!control_enabled_.load() || !send_input_) return;
  auto payload = linkshell::native_core::PackClickPayload(btn_code, clicks, CurrentModifiersMask(), x_u16, y_u16);
  send_input_(static_cast<uint8_t>(down ? LS_INPUT_MOUSE_DOWN : LS_INPUT_MOUSE_UP), payload.data(), payload.size());
}

void RawInputHandler::SendScroll(HWND hwnd, uint16_t x_u16, uint16_t y_u16, double dx, double dy, bool continuous) {
  if (!control_enabled_.load()) return;
  const int16_t dxi = linkshell::native_core::ScaleScrollToI16(dx);
  const int16_t dyi = linkshell::native_core::ScaleScrollToI16(dy);
  const uint8_t mods = CurrentModifiersMask();
  const uint8_t btns = CurrentButtonsMask();

  if (continuous && send_pointer_) {
    // Route high-rate / precision touchpad continuous scroll via CompactPointerState to avoid
    // head-of-line blocking on the reliable input piggyback queue.
    if (flush_timer_armed_ && hwnd) {
      KillTimer(hwnd, kPointerFlushTimerId);
      flush_timer_armed_ = false;
    }
    pointer_coalescer_.RecordImmediateSent(NowMicros(), x_u16, y_u16, btns, mods);
    send_pointer_(
        x_u16,
        y_u16,
        btns,
        mods,
        dxi,
        dyi,
        static_cast<uint8_t>(LS_POINTER_FLAG_REPLACEABLE | LS_POINTER_FLAG_HAS_SCROLL));
    return;
  }

  if (!send_input_) return;
  uint8_t payload[8] = {
      static_cast<uint8_t>((static_cast<uint16_t>(dxi) >> 8) & 0xFF),
      static_cast<uint8_t>(static_cast<uint16_t>(dxi) & 0xFF),
      static_cast<uint8_t>((static_cast<uint16_t>(dyi) >> 8) & 0xFF),
      static_cast<uint8_t>(static_cast<uint16_t>(dyi) & 0xFF),
      mods,
      0,
      0,
      0,
  };
  send_input_(static_cast<uint8_t>(LS_INPUT_SCROLL), payload, sizeof(payload));
}

void RawInputHandler::SendUtf8Text(const std::string& utf8) {
  if (!control_enabled_.load() || !send_input_ || utf8.empty()) return;
  for (const auto& chunk : linkshell::native_core::ChunkUtf8Text(utf8, 768)) {
    send_input_(
        static_cast<uint8_t>(LS_INPUT_TEXT),
        reinterpret_cast<const uint8_t*>(chunk.data()),
        chunk.size());
  }
}

bool RawInputHandler::HandleMessage(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp, LRESULT* out_result) {
  AttachWindow(hwnd);

  if (msg == WM_TIMER && wp == kPointerFlushTimerId) {
    FlushCoalescedPointer(hwnd);
    if (out_result) *out_result = 0;
    return true;
  }

  // Always let Windows IME manage local composition state cleanly.
  if (msg == WM_IME_STARTCOMPOSITION) {
    ime_composing_ = true;
    return false;
  }
  if (msg == WM_IME_ENDCOMPOSITION) {
    ime_composing_ = false;
    ime_ended_us_ = NowMicros();
    return false;
  }
  if (msg == WM_IME_COMPOSITION) {
    // Allow DefWindowProcW to dispatch committed UTF-16 characters through WM_CHAR.
    return false;
  }

  if (!control_enabled_.load()) return false;

  switch (msg) {
    case WM_INPUT: {
      UINT size = 0;
      GetRawInputData(reinterpret_cast<HRAWINPUT>(lp), RID_INPUT, nullptr, &size, sizeof(RAWINPUTHEADER));
      if (size == 0 || size > 512) return false;
      uint8_t buf[512];
      if (GetRawInputData(reinterpret_cast<HRAWINPUT>(lp), RID_INPUT, buf, &size, sizeof(RAWINPUTHEADER)) != size) {
        return false;
      }
      const auto* raw = reinterpret_cast<const RAWINPUT*>(buf);
      if (raw->header.dwType == RIM_TYPEMOUSE) {
        if (raw->data.mouse.lLastX != 0 || raw->data.mouse.lLastY != 0) {
          POINT screen_pt{};
          if (GetCursorPos(&screen_pt)) {
            // Do not hijack/clamp cursor when hovering outside our DXGI HWND (e.g. over Electron
            // toolbar or popover cutout holes) unless actively dragging a held mouse button!
            const bool dragging = buttons_mask_.load() != 0;
            if (dragging || WindowFromPoint(screen_pt) == hwnd) {
              POINT pt = screen_pt;
              if (ScreenToClient(hwnd, &pt)) {
                uint16_t nx = 0, ny = 0;
                if (ClientPointToNormalized(hwnd, pt, &nx, &ny, dragging) && send_pointer_) {
                  const uint8_t btns = CurrentButtonsMask();
                  const uint8_t mods = CurrentModifiersMask();
                  if (auto sample = pointer_coalescer_.OnMove(NowMicros(), nx, ny, btns, mods)) {
                    if (flush_timer_armed_) {
                      KillTimer(hwnd, kPointerFlushTimerId);
                      flush_timer_armed_ = false;
                    }
                    send_pointer_(sample->x, sample->y, sample->buttons, sample->mods, 0, 0, LS_POINTER_FLAG_REPLACEABLE);
                  } else if (pointer_coalescer_.has_pending() && !flush_timer_armed_) {
                    SetTimer(hwnd, kPointerFlushTimerId, kPointerFlushIntervalMs, nullptr);
                    flush_timer_armed_ = true;
                  }
                }
              }
            }
          }
        }
      }
      if (out_result) *out_result = 0;
      return true;
    }
    case WM_MOUSEMOVE: {
      // Avoid duplicate pointer sends when WM_INPUT is actively delivering foreground mouse motion.
      if (raw_mouse_ok_.load() && GetFocus() == hwnd) {
        if (out_result) *out_result = 0;
        return true;
      }
      POINT pt{GET_X_LPARAM(lp), GET_Y_LPARAM(lp)};
      uint16_t nx = 0, ny = 0;
      const bool dragging = buttons_mask_.load() != 0;
      if (ClientPointToNormalized(hwnd, pt, &nx, &ny, dragging) && send_pointer_) {
        const uint8_t btns = CurrentButtonsMask();
        const uint8_t mods = CurrentModifiersMask();
        if (auto sample = pointer_coalescer_.OnMove(NowMicros(), nx, ny, btns, mods)) {
          if (flush_timer_armed_) {
            KillTimer(hwnd, kPointerFlushTimerId);
            flush_timer_armed_ = false;
          }
          send_pointer_(sample->x, sample->y, sample->buttons, sample->mods, 0, 0, LS_POINTER_FLAG_REPLACEABLE);
        } else if (pointer_coalescer_.has_pending() && !flush_timer_armed_) {
          SetTimer(hwnd, kPointerFlushTimerId, kPointerFlushIntervalMs, nullptr);
          flush_timer_armed_ = true;
        }
      }
      if (out_result) *out_result = 0;
      return true;
    }
    case WM_LBUTTONDOWN:
    case WM_LBUTTONDBLCLK: {
      POINT pt{GET_X_LPARAM(lp), GET_Y_LPARAM(lp)};
      uint16_t nx = 0, ny = 0;
      // Ignore clicks landing in letterbox bars so we never warp the remote cursor to (0, 0).
      if (!ClientPointToNormalized(hwnd, pt, &nx, &ny, false)) {
        if (out_result) *out_result = 0;
        return true;
      }
      SetFocus(hwnd);
      if (GetCapture() != hwnd) SetCapture(hwnd);
      buttons_mask_.fetch_or(LS_BTN_LEFT);
      if (send_pointer_) {
        if (flush_timer_armed_) {
          KillTimer(hwnd, kPointerFlushTimerId);
          flush_timer_armed_ = false;
        }
        const uint8_t btns = CurrentButtonsMask();
        const uint8_t mods = CurrentModifiersMask();
        pointer_coalescer_.RecordImmediateSent(NowMicros(), nx, ny, btns, mods);
        send_pointer_(nx, ny, btns, mods, 0, 0, 0);
      }
      uint8_t clicks = click_tracker_.RecordClick(
          1,
          static_cast<uint32_t>(GetMessageTime()),
          pt.x,
          pt.y,
          GetDoubleClickTime(),
          GetSystemMetrics(SM_CXDOUBLECLK),
          GetSystemMetrics(SM_CYDOUBLECLK));
      if (msg == WM_LBUTTONDBLCLK && clicks < 2) clicks = 2;
      SendMouseButton(true, 1, clicks, nx, ny);
      if (out_result) *out_result = 0;
      return true;
    }
    case WM_LBUTTONUP: {
      const uint8_t prev = buttons_mask_.fetch_and(static_cast<uint8_t>(~LS_BTN_LEFT));
      const bool was_down = (prev & LS_BTN_LEFT) != 0;
      if ((prev & static_cast<uint8_t>(~LS_BTN_LEFT)) == 0 && GetCapture() == hwnd) {
        ReleaseCapture();
      }
      if (!was_down) {
        if (out_result) *out_result = 0;
        return true;
      }
      POINT pt{GET_X_LPARAM(lp), GET_Y_LPARAM(lp)};
      uint16_t nx = 0, ny = 0;
      // Clamp drag releases outside the frame to the nearest edge (matching macOS).
      if (ClientPointToNormalized(hwnd, pt, &nx, &ny, true)) {
        if (send_pointer_) {
          if (flush_timer_armed_) {
            KillTimer(hwnd, kPointerFlushTimerId);
            flush_timer_armed_ = false;
          }
          const uint8_t btns = CurrentButtonsMask();
          const uint8_t mods = CurrentModifiersMask();
          pointer_coalescer_.RecordImmediateSent(NowMicros(), nx, ny, btns, mods);
          send_pointer_(nx, ny, btns, mods, 0, 0, 0);
        }
        SendMouseButton(false, 1, 1, nx, ny);
      }
      if (out_result) *out_result = 0;
      return true;
    }
    case WM_RBUTTONDOWN:
    case WM_RBUTTONDBLCLK: {
      POINT pt{GET_X_LPARAM(lp), GET_Y_LPARAM(lp)};
      uint16_t nx = 0, ny = 0;
      if (!ClientPointToNormalized(hwnd, pt, &nx, &ny, false)) {
        if (out_result) *out_result = 0;
        return true;
      }
      SetFocus(hwnd);
      if (GetCapture() != hwnd) SetCapture(hwnd);
      buttons_mask_.fetch_or(LS_BTN_RIGHT);
      if (send_pointer_) {
        if (flush_timer_armed_) {
          KillTimer(hwnd, kPointerFlushTimerId);
          flush_timer_armed_ = false;
        }
        const uint8_t btns = CurrentButtonsMask();
        const uint8_t mods = CurrentModifiersMask();
        pointer_coalescer_.RecordImmediateSent(NowMicros(), nx, ny, btns, mods);
        send_pointer_(nx, ny, btns, mods, 0, 0, 0);
      }
      uint8_t clicks = click_tracker_.RecordClick(
          2,
          static_cast<uint32_t>(GetMessageTime()),
          pt.x,
          pt.y,
          GetDoubleClickTime(),
          GetSystemMetrics(SM_CXDOUBLECLK),
          GetSystemMetrics(SM_CYDOUBLECLK));
      if (msg == WM_RBUTTONDBLCLK && clicks < 2) clicks = 2;
      SendMouseButton(true, 2, clicks, nx, ny);
      if (out_result) *out_result = 0;
      return true;
    }
    case WM_RBUTTONUP: {
      const uint8_t prev = buttons_mask_.fetch_and(static_cast<uint8_t>(~LS_BTN_RIGHT));
      const bool was_down = (prev & LS_BTN_RIGHT) != 0;
      if ((prev & static_cast<uint8_t>(~LS_BTN_RIGHT)) == 0 && GetCapture() == hwnd) {
        ReleaseCapture();
      }
      if (!was_down) {
        if (out_result) *out_result = 0;
        return true;
      }
      POINT pt{GET_X_LPARAM(lp), GET_Y_LPARAM(lp)};
      uint16_t nx = 0, ny = 0;
      if (ClientPointToNormalized(hwnd, pt, &nx, &ny, true)) {
        if (send_pointer_) {
          if (flush_timer_armed_) {
            KillTimer(hwnd, kPointerFlushTimerId);
            flush_timer_armed_ = false;
          }
          const uint8_t btns = CurrentButtonsMask();
          const uint8_t mods = CurrentModifiersMask();
          pointer_coalescer_.RecordImmediateSent(NowMicros(), nx, ny, btns, mods);
          send_pointer_(nx, ny, btns, mods, 0, 0, 0);
        }
        SendMouseButton(false, 2, 1, nx, ny);
      }
      if (out_result) *out_result = 0;
      return true;
    }
    case WM_MBUTTONDOWN:
    case WM_MBUTTONDBLCLK: {
      POINT pt{GET_X_LPARAM(lp), GET_Y_LPARAM(lp)};
      uint16_t nx = 0, ny = 0;
      if (!ClientPointToNormalized(hwnd, pt, &nx, &ny, false)) {
        if (out_result) *out_result = 0;
        return true;
      }
      SetFocus(hwnd);
      if (GetCapture() != hwnd) SetCapture(hwnd);
      buttons_mask_.fetch_or(LS_BTN_MIDDLE);
      if (send_pointer_) {
        if (flush_timer_armed_) {
          KillTimer(hwnd, kPointerFlushTimerId);
          flush_timer_armed_ = false;
        }
        const uint8_t btns = CurrentButtonsMask();
        const uint8_t mods = CurrentModifiersMask();
        pointer_coalescer_.RecordImmediateSent(NowMicros(), nx, ny, btns, mods);
        send_pointer_(nx, ny, btns, mods, 0, 0, 0);
      }
      uint8_t clicks = click_tracker_.RecordClick(
          3,
          static_cast<uint32_t>(GetMessageTime()),
          pt.x,
          pt.y,
          GetDoubleClickTime(),
          GetSystemMetrics(SM_CXDOUBLECLK),
          GetSystemMetrics(SM_CYDOUBLECLK));
      if (msg == WM_MBUTTONDBLCLK && clicks < 2) clicks = 2;
      SendMouseButton(true, 3, clicks, nx, ny);
      if (out_result) *out_result = 0;
      return true;
    }
    case WM_MBUTTONUP: {
      const uint8_t prev = buttons_mask_.fetch_and(static_cast<uint8_t>(~LS_BTN_MIDDLE));
      const bool was_down = (prev & LS_BTN_MIDDLE) != 0;
      if ((prev & static_cast<uint8_t>(~LS_BTN_MIDDLE)) == 0 && GetCapture() == hwnd) {
        ReleaseCapture();
      }
      if (!was_down) {
        if (out_result) *out_result = 0;
        return true;
      }
      POINT pt{GET_X_LPARAM(lp), GET_Y_LPARAM(lp)};
      uint16_t nx = 0, ny = 0;
      if (ClientPointToNormalized(hwnd, pt, &nx, &ny, true)) {
        if (send_pointer_) {
          if (flush_timer_armed_) {
            KillTimer(hwnd, kPointerFlushTimerId);
            flush_timer_armed_ = false;
          }
          const uint8_t btns = CurrentButtonsMask();
          const uint8_t mods = CurrentModifiersMask();
          pointer_coalescer_.RecordImmediateSent(NowMicros(), nx, ny, btns, mods);
          send_pointer_(nx, ny, btns, mods, 0, 0, 0);
        }
        SendMouseButton(false, 3, 1, nx, ny);
      }
      if (out_result) *out_result = 0;
      return true;
    }
    case WM_MOUSEWHEEL: {
      POINT pt{GET_X_LPARAM(lp), GET_Y_LPARAM(lp)};
      uint16_t nx = 0, ny = 0;
      bool has_xy = ScreenToClient(hwnd, &pt) && ClientPointToNormalized(hwnd, pt, &nx, &ny);
      const short delta = GET_WHEEL_DELTA_WPARAM(wp);
      const int64_t now_us = NowMicros();
      const bool continuous = (std::abs(static_cast<int>(delta)) < WHEEL_DELTA) ||
                              (last_scroll_us_ > 0 && (now_us - last_scroll_us_) < 45'000);
      last_scroll_us_ = now_us;
      if (!continuous && has_xy && send_pointer_) {
        send_pointer_(nx, ny, CurrentButtonsMask(), CurrentModifiersMask(), 0, 0, 0);
      }
      SendScroll(hwnd, nx, ny, 0.0, static_cast<double>(delta) * 0.5, continuous && has_xy);
      if (out_result) *out_result = 0;
      return true;
    }
    case WM_MOUSEHWHEEL: {
      POINT pt{GET_X_LPARAM(lp), GET_Y_LPARAM(lp)};
      uint16_t nx = 0, ny = 0;
      bool has_xy = ScreenToClient(hwnd, &pt) && ClientPointToNormalized(hwnd, pt, &nx, &ny);
      const short delta = GET_WHEEL_DELTA_WPARAM(wp);
      const int64_t now_us = NowMicros();
      const bool continuous = (std::abs(static_cast<int>(delta)) < WHEEL_DELTA) ||
                              (last_scroll_us_ > 0 && (now_us - last_scroll_us_) < 45'000);
      last_scroll_us_ = now_us;
      if (!continuous && has_xy && send_pointer_) {
        send_pointer_(nx, ny, CurrentButtonsMask(), CurrentModifiersMask(), 0, 0, 0);
      }
      // Win32 WM_MOUSEHWHEEL delivers positive delta when scrolling right, whereas LinkShell's
      // scroll protocol (Control.swift & input_cursor.cpp) uses positive dx = scroll left.
      SendScroll(hwnd, nx, ny, -static_cast<double>(delta) * 0.5, 0.0, continuous && has_xy);
      if (out_result) *out_result = 0;
      return true;
    }
    case WM_KEYDOWN:
    case WM_SYSKEYDOWN:
    case WM_KEYUP:
    case WM_SYSKEYUP: {
      const UINT vk = static_cast<UINT>(wp);
      // Preserve local IME composition: VK_PROCESSKEY (0xE5) and active IME composition must pass
      // through to Windows IME rather than sending raw physical scan codes to the remote host.
      if (vk == VK_PROCESSKEY || ime_composing_) {
        return false;
      }

      const bool down = (msg == WM_KEYDOWN || msg == WM_SYSKEYDOWN);
      const uint8_t mods = CurrentModifiersMask();

      // Preserve F11 fullscreen exit so the user is never trapped in fullscreen when the DXGI
      // child HWND holds keyboard focus.
      if (vk == VK_F11 && (mods & (LS_MOD_CTRL | LS_MOD_ALT | LS_MOD_CMD)) == 0 &&
          (fullscreen_.load() || IsRootWindowFullscreen(hwnd))) {
        if (down && send_input_) {
          send_input_(static_cast<uint8_t>(LS_INPUT_RELEASE_ALL), nullptr, 0);
        }
        HWND root = GetAncestor(hwnd, GA_ROOT);
        if (root && root != hwnd) {
          PostMessageW(root, msg, wp, lp);
        }
        return false;
      }

      bool repeated = down && ((lp & (1 << 30)) != 0);
      WORD scan = static_cast<WORD>((lp >> 16) & 0xFF);
      bool extended = ((lp >> 24) & 0x01) != 0;
      std::string code = ScanCodeToW3CCode(scan, extended);
      if (!code.empty() && physical_keys_.load() && send_input_) {
        std::vector<uint8_t> payload;
        payload.reserve(1 + code.size());
        payload.push_back(repeated ? 1 : 0);
        payload.insert(payload.end(), code.begin(), code.end());
        send_input_(
            static_cast<uint8_t>(down ? LS_INPUT_KEY_DOWN : LS_INPUT_KEY_UP),
            payload.data(),
            payload.size());
        if (out_result) *out_result = 0;
        return true;
      }
      if (!physical_keys_.load() && down && send_input_) {
        std::string named_key;
        if (const char* special = VirtualKeyToNamedKey(vk)) {
          named_key = special;
        } else {
          // On legacy `!physical_keys_` hosts, Ctrl/Alt/Win shortcuts (e.g. Ctrl+C, Ctrl+V,
          // Ctrl+Space) produce control codes (< 0x20) or bypass WM_CHAR; forward them as
          // canonical named key presses while leaving AltGr (Ctrl+Alt) to WM_CHAR for layouts.
          const bool is_altgr = (mods & LS_MOD_CTRL) != 0 && (mods & LS_MOD_ALT) != 0;
          const bool has_shortcut_mod = !is_altgr && (mods & (LS_MOD_CTRL | LS_MOD_ALT | LS_MOD_CMD)) != 0;
          if (has_shortcut_mod) {
            if (vk >= 'A' && vk <= 'Z') {
              named_key.push_back(static_cast<char>(vk - 'A' + 'a'));
            } else if (vk >= '0' && vk <= '9') {
              named_key.push_back(static_cast<char>(vk));
            } else if (vk == VK_SPACE) {
              named_key = "space";
            }
          }
        }
        if (!named_key.empty()) {
          std::vector<uint8_t> payload;
          payload.reserve(1 + named_key.size());
          payload.push_back(mods);
          payload.insert(payload.end(), named_key.begin(), named_key.end());
          send_input_(static_cast<uint8_t>(LS_INPUT_KEY_PRESS), payload.data(), payload.size());
          if (out_result) *out_result = 0;
          return true;
        }
      }
      return false;
    }
    case WM_CHAR: {
      if (!send_input_) return false;
      const wchar_t ch = static_cast<wchar_t>(wp);
      if (IS_HIGH_SURROGATE(ch)) {
        pending_high_surrogate_ = ch;
        if (out_result) *out_result = 0;
        return true;
      }

      std::wstring text;
      if (IS_LOW_SURROGATE(ch) && pending_high_surrogate_ != 0) {
        text.push_back(pending_high_surrogate_);
        text.push_back(ch);
        pending_high_surrogate_ = 0;
      } else {
        pending_high_surrogate_ = 0;
        text.push_back(ch);
      }

      const uint8_t mods = CurrentModifiersMask();
      const bool is_altgr = (mods & LS_MOD_CTRL) != 0 && (mods & LS_MOD_ALT) != 0;
      const bool shortcut_active = !is_altgr && (mods & (LS_MOD_CTRL | LS_MOD_CMD)) != 0;
      const bool recent_ime_commit = (ime_ended_us_ > 0 && (NowMicros() - ime_ended_us_) < 50'000);
      const bool is_non_ascii = (text.size() > 1) || (static_cast<uint16_t>(ch) >= 0x80u);
      const bool should_forward =
          !shortcut_active &&
          (text.size() > 1 || (ch >= 0x20 && ch != 0x7F)) &&
          (!physical_keys_.load() || ime_composing_ || is_non_ascii || recent_ime_commit);

      if (should_forward) {
        SendUtf8Text(WideToUtf8(text));
        if (out_result) *out_result = 0;
        return true;
      }
      return false;
    }
    case WM_KILLFOCUS: {
      if (flush_timer_armed_) {
        KillTimer(hwnd, kPointerFlushTimerId);
        flush_timer_armed_ = false;
      }
      pointer_coalescer_.Reset();
      click_tracker_.Reset();
      ime_composing_ = false;
      pending_high_surrogate_ = 0;
      buttons_mask_.store(0);
      if (GetCapture() == hwnd) {
        ReleaseCapture();
      }
      if (send_input_) {
        send_input_(static_cast<uint8_t>(LS_INPUT_RELEASE_ALL), nullptr, 0);
      }
      return false;
    }
    case WM_CAPTURECHANGED: {
      if (reinterpret_cast<HWND>(lp) != hwnd && buttons_mask_.exchange(0) != 0) {
        if (send_input_) {
          send_input_(static_cast<uint8_t>(LS_INPUT_RELEASE_ALL), nullptr, 0);
        }
      }
      return false;
    }
    default:
      return false;
  }
}

std::string RawInputHandler::ScanCodeToW3CCode(WORD scan, bool extended) {
  if (extended) {
    switch (scan) {
      case 0x1C: return "NumpadEnter";
      case 0x1D: return "ControlRight";
      case 0x35: return "NumpadDivide";
      case 0x37: return "PrintScreen";
      case 0x38: return "AltRight";
      case 0x45: return "NumLock";
      case 0x47: return "Home";
      case 0x48: return "ArrowUp";
      case 0x49: return "PageUp";
      case 0x4B: return "ArrowLeft";
      case 0x4D: return "ArrowRight";
      case 0x4F: return "End";
      case 0x50: return "ArrowDown";
      case 0x51: return "PageDown";
      case 0x52: return "Insert";
      case 0x53: return "Delete";
      case 0x5B: return "MetaLeft";
      case 0x5C: return "MetaRight";
      case 0x5D: return "ContextMenu";
      default: return {};
    }
  }
  switch (scan) {
    case 0x01: return "Escape";
    case 0x02: return "Digit1";
    case 0x03: return "Digit2";
    case 0x04: return "Digit3";
    case 0x05: return "Digit4";
    case 0x06: return "Digit5";
    case 0x07: return "Digit6";
    case 0x08: return "Digit7";
    case 0x09: return "Digit8";
    case 0x0A: return "Digit9";
    case 0x0B: return "Digit0";
    case 0x0C: return "Minus";
    case 0x0D: return "Equal";
    case 0x0E: return "Backspace";
    case 0x0F: return "Tab";
    case 0x10: return "KeyQ";
    case 0x11: return "KeyW";
    case 0x12: return "KeyE";
    case 0x13: return "KeyR";
    case 0x14: return "KeyT";
    case 0x15: return "KeyY";
    case 0x16: return "KeyU";
    case 0x17: return "KeyI";
    case 0x18: return "KeyO";
    case 0x19: return "KeyP";
    case 0x1A: return "BracketLeft";
    case 0x1B: return "BracketRight";
    case 0x1C: return "Enter";
    case 0x1D: return "ControlLeft";
    case 0x1E: return "KeyA";
    case 0x1F: return "KeyS";
    case 0x20: return "KeyD";
    case 0x21: return "KeyF";
    case 0x22: return "KeyG";
    case 0x23: return "KeyH";
    case 0x24: return "KeyJ";
    case 0x25: return "KeyK";
    case 0x26: return "KeyL";
    case 0x27: return "Semicolon";
    case 0x28: return "Quote";
    case 0x29: return "Backquote";
    case 0x2A: return "ShiftLeft";
    case 0x2B: return "Backslash";
    case 0x2C: return "KeyZ";
    case 0x2D: return "KeyX";
    case 0x2E: return "KeyC";
    case 0x2F: return "KeyV";
    case 0x30: return "KeyB";
    case 0x31: return "KeyN";
    case 0x32: return "KeyM";
    case 0x33: return "Comma";
    case 0x34: return "Period";
    case 0x35: return "Slash";
    case 0x36: return "ShiftRight";
    case 0x37: return "NumpadMultiply";
    case 0x38: return "AltLeft";
    case 0x39: return "Space";
    case 0x3A: return "CapsLock";
    case 0x3B: return "F1";
    case 0x3C: return "F2";
    case 0x3D: return "F3";
    case 0x3E: return "F4";
    case 0x3F: return "F5";
    case 0x40: return "F6";
    case 0x41: return "F7";
    case 0x42: return "F8";
    case 0x43: return "F9";
    case 0x44: return "F10";
    case 0x45: return "Pause";
    case 0x46: return "ScrollLock";
    case 0x47: return "Numpad7";
    case 0x48: return "Numpad8";
    case 0x49: return "Numpad9";
    case 0x4A: return "NumpadSubtract";
    case 0x4B: return "Numpad4";
    case 0x4C: return "Numpad5";
    case 0x4D: return "Numpad6";
    case 0x4E: return "NumpadAdd";
    case 0x4F: return "Numpad1";
    case 0x50: return "Numpad2";
    case 0x51: return "Numpad3";
    case 0x52: return "Numpad0";
    case 0x53: return "NumpadDecimal";
    case 0x56: return "IntlBackslash";
    case 0x57: return "F11";
    case 0x58: return "F12";
    default: return {};
  }
}

}  // namespace linkshell::viewer
