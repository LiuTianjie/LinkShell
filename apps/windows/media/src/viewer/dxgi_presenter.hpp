#pragma once

#include <d3d11.h>
#include <d3d11_1.h>
#include <dxgi1_5.h>
#include <windows.h>
#include <wrl/client.h>

#include <atomic>
#include <functional>
#include <mutex>
#include <string>
#include <thread>
#include <vector>

#include "viewer/d3d11_decoder.hpp"

namespace linkshell::viewer {

using Microsoft::WRL::ComPtr;

struct ViewerRect {
  int x = 0;
  int y = 0;
  int width = 0;
  int height = 0;
};

// Native DXGI FlipDiscard + WaitableObject zero-copy presenter hosted as a child HWND inside
// Electron's BrowserWindow. Uses a single-slot mailbox and an MMCSS "Games" render thread to
// achieve sub-frame presentation latency without Chromium <video> compositor hops.
class DxgiPresenter {
 public:
  using WindowMessageHandler = std::function<bool(HWND, UINT, WPARAM, LPARAM, LRESULT*)>;

  DxgiPresenter();
  ~DxgiPresenter();

  bool Start(
      HWND parent_hwnd,
      ID3D11Device* device,
      ID3D11DeviceContext* context,
      ID3D11VideoDevice* video_device,
      ID3D11VideoContext* video_context,
      const ViewerRect& initial_rect,
      const std::vector<ViewerRect>& holes,
      bool smooth,
      WindowMessageHandler msg_handler,
      std::string* error = nullptr);

  void Stop();

  // Thread-safe single-slot mailbox: newer decoded VRAM frame overwrites any unpresented frame.
  void SubmitFrame(DecodedGpuFrame frame);

  void SetLayout(const ViewerRect& rect, const std::vector<ViewerRect>& holes, bool overlay_open);
  void SetVisible(bool visible);
  void SetSmooth(bool smooth);
  void SetCustomCursor(HCURSOR cursor);

  HWND hwnd() const { return hwnd_.load(); }
  ViewerRect content_rect() const;
  int monitor_refresh_hz() const;

 private:
  static LRESULT CALLBACK WndProc(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp);
  void WindowThreadMain(HWND parent_hwnd, ViewerRect initial_rect, std::vector<ViewerRect> initial_holes);
  void RenderThreadMain();
  bool CreateSwapChain(HWND hwnd, int width, int height);
  bool ResizeSwapChainIfNeeded(int width, int height);
  bool EnsureVideoProcessor(int src_w, int src_h, int dst_w, int dst_h);
  void PresentFrame(const DecodedGpuFrame& frame);
  void ApplyCutoutRegion(HWND hwnd, const ViewerRect& rect, const std::vector<ViewerRect>& holes);

  ID3D11Device* device_ = nullptr;
  ID3D11DeviceContext* context_ = nullptr;
  ID3D11VideoDevice* video_device_ = nullptr;
  ID3D11VideoContext* video_context_ = nullptr;
  ComPtr<ID3D11VideoContext1> video_context1_;

  WindowMessageHandler msg_handler_;
  std::atomic<HWND> hwnd_{nullptr};
  std::atomic<bool> running_{false};
  std::atomic<bool> visible_{true};
  std::atomic<bool> smooth_{false};
  std::atomic<bool> allow_tearing_{false};

  std::mutex init_mu_;
  HANDLE init_done_event_ = nullptr;
  bool init_ok_ = false;
  std::string init_error_;

  // Single-slot latest-frame mailbox
  std::mutex mailbox_mu_;
  DecodedGpuFrame pending_frame_{};
  bool has_pending_frame_ = false;
  HANDLE frame_ready_event_ = nullptr;

  // Layout state shared between IPC thread, window thread, and render thread
  mutable std::mutex layout_mu_;
  ViewerRect rect_{};
  std::vector<ViewerRect> holes_;
  bool overlay_open_ = false;
  ViewerRect content_rect_{};
  bool resize_needed_ = false;

  // DXGI SwapChain + VideoProcessor (owned exclusively by render thread)
  ComPtr<IDXGISwapChain3> swap_chain_;
  HANDLE waitable_object_ = nullptr;
  int swap_w_ = 0;
  int swap_h_ = 0;
  ComPtr<ID3D11VideoProcessorEnumerator> vp_enum_;
  ComPtr<ID3D11VideoProcessor> vp_;
  int vp_src_w_ = 0;
  int vp_src_h_ = 0;
  int vp_dst_w_ = 0;
  int vp_dst_h_ = 0;

  std::atomic<HCURSOR> custom_cursor_{nullptr};
  std::thread window_thread_;
  std::thread render_thread_;
};

}  // namespace linkshell::viewer
