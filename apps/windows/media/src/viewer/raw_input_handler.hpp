#pragma once

#include <windows.h>

#include <atomic>
#include <cstdint>
#include <functional>
#include <string>

#include "linkshell_transport.h"
#include "viewer/dxgi_presenter.hpp"

namespace linkshell::viewer {

// Native Win32 Raw Input (WM_INPUT) + scan-code keyboard handler wired directly into
// linkshell_transport (compact binary UDP packets, zero Electron/Chromium IPC hops).
class RawInputHandler {
 public:
  using ContentRectFn = std::function<ViewerRect()>;
  using SendPointerFn = std::function<void(uint16_t x_u16, uint16_t y_u16, uint8_t buttons_mask, uint8_t mods_mask, bool replaceable)>;
  using SendInputFn = std::function<void(uint8_t kind, const uint8_t* payload, size_t len)>;

  RawInputHandler(ContentRectFn content_rect, SendPointerFn send_pointer, SendInputFn send_input);
  ~RawInputHandler();

  void AttachWindow(HWND hwnd);
  void SetControlEnabled(bool enabled);
  void SetPhysicalKeys(bool enabled);

  // Handles Win32 messages from DxgiPresenter's child HWND. Returns true if consumed.
  bool HandleMessage(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp, LRESULT* out_result);

  static std::string ScanCodeToW3CCode(WORD scan, bool extended);

 private:
  bool ClientPointToNormalized(HWND hwnd, POINT pt, uint16_t* out_x, uint16_t* out_y) const;
  uint8_t CurrentModifiersMask() const;
  uint8_t CurrentButtonsMask() const;
  void SendMouseButton(bool down, uint8_t btn_code, uint8_t clicks);
  void SendScroll(double dx, double dy);

  ContentRectFn content_rect_;
  SendPointerFn send_pointer_;
  SendInputFn send_input_;
  std::atomic<bool> control_enabled_{false};
  std::atomic<bool> physical_keys_{true};
  std::atomic<bool> raw_registered_{false};
  std::atomic<bool> raw_mouse_ok_{false};
  std::atomic<uint8_t> buttons_mask_{0};
};

}  // namespace linkshell::viewer
