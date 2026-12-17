#pragma once

#include <windows.h>

#include <atomic>
#include <cstdint>
#include <functional>
#include <string>

#include "linkshell_transport.h"
#include "native_core.hpp"
#include "viewer/dxgi_presenter.hpp"

namespace linkshell::viewer {

// Native Win32 Raw Input (WM_INPUT) + scan-code keyboard handler wired directly into
// linkshell_transport (compact binary UDP packets, zero Electron/Chromium IPC hops).
// Features 1000Hz mouse-move coalescing with trailing-pixel flush, 7-byte coordinate-pinned
// click payloads, triple-click detection, CompactPointerState continuous scroll, F11 fullscreen
// exit preservation, and local IME (WM_IME_* / WM_CHAR) support even in physical-key mode.
class RawInputHandler {
 public:
  using ContentRectFn = std::function<ViewerRect()>;
  using SendPointerFn = std::function<void(
      uint16_t x_u16,
      uint16_t y_u16,
      uint8_t buttons_mask,
      uint8_t mods_mask,
      int16_t scroll_dx,
      int16_t scroll_dy,
      uint8_t flags)>;
  using SendInputFn = std::function<void(uint8_t kind, const uint8_t* payload, size_t len)>;

  RawInputHandler(ContentRectFn content_rect, SendPointerFn send_pointer, SendInputFn send_input);
  ~RawInputHandler();

  void AttachWindow(HWND hwnd);
  void SetControlEnabled(bool enabled);
  void SetPhysicalKeys(bool enabled);
  void SetFullscreen(bool fullscreen);

  // Handles Win32 messages from DxgiPresenter's child HWND. Returns true if consumed.
  bool HandleMessage(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp, LRESULT* out_result);

  static std::string ScanCodeToW3CCode(WORD scan, bool extended);

 private:
  bool ClientPointToNormalized(
      HWND hwnd,
      POINT pt,
      uint16_t* out_x,
      uint16_t* out_y,
      bool clamp_to_content = false) const;
  uint8_t CurrentModifiersMask() const;
  uint8_t CurrentButtonsMask() const;
  void FlushCoalescedPointer(HWND hwnd);
  void SendMouseButton(bool down, uint8_t btn_code, uint8_t clicks, uint16_t x_u16, uint16_t y_u16);
  void SendScroll(HWND hwnd, uint16_t x_u16, uint16_t y_u16, double dx, double dy, bool continuous);
  void SendUtf8Text(const std::string& utf8);
  bool IsRootWindowFullscreen(HWND hwnd) const;

  ContentRectFn content_rect_;
  SendPointerFn send_pointer_;
  SendInputFn send_input_;
  std::atomic<bool> control_enabled_{false};
  std::atomic<bool> physical_keys_{true};
  std::atomic<bool> fullscreen_{false};
  std::atomic<bool> raw_registered_{false};
  std::atomic<bool> raw_mouse_ok_{false};
  std::atomic<uint8_t> buttons_mask_{0};

  // Accessed exclusively on DxgiPresenter's window thread (WndProc).
  linkshell::native_core::PointerCoalescer pointer_coalescer_{4000};
  linkshell::native_core::MultiClickTracker click_tracker_{};
  bool flush_timer_armed_ = false;
  bool ime_composing_ = false;
  int64_t ime_ended_us_ = 0;
  int64_t last_scroll_us_ = 0;
  wchar_t pending_high_surrogate_ = 0;
};

}  // namespace linkshell::viewer
