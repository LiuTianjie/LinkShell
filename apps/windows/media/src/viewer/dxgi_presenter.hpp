#pragma once

#include <d3d11.h>
#include <d3d11_1.h>
#include <dcomp.h>
#include <dxgi1_5.h>
#include <windows.h>
#include <wrl/client.h>

#include <atomic>
#include <condition_variable>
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

// Native DXGI FlipDiscard + DirectComposition / WaitableObject zero-copy presenter hosted as a
// child HWND inside Electron's BrowserWindow. Uses a single-slot mailbox, pooled D3D11
// VideoProcessor views, dynamic BT.709/BT.2020 full/studio color space, DirectComposition cursor
// overlay for view-only mode, checked Present HRESULT + DEVICE_REMOVED recovery, and an MMCSS
// "Games" render thread.
class DxgiPresenter {
 public:
  using WindowMessageHandler = std::function<bool(HWND, UINT, WPARAM, LPARAM, LRESULT*)>;
  using DeviceLostCallback = std::function<bool()>;

  DxgiPresenter();
  ~DxgiPresenter();

  bool Start(
      HWND parent_hwnd,
      ID3D11Device* device,
      ID3D11DeviceContext* context,
      ID3D11VideoDevice* video_device,
      ID3D11VideoContext* video_context,
      uint64_t device_gen,
      const ViewerRect& initial_rect,
      const std::vector<ViewerRect>& holes,
      bool smooth,
      WindowMessageHandler msg_handler,
      DeviceLostCallback on_device_lost = {},
      std::string* error = nullptr);

  void Stop();

  // Rebinds D3D11 interfaces during DXGI_ERROR_DEVICE_REMOVED / DEVICE_RESET recovery.
  void RebindDevice(
      ID3D11Device* device,
      ID3D11DeviceContext* context,
      ID3D11VideoDevice* video_device,
      ID3D11VideoContext* video_context,
      uint64_t device_gen);

  // Thread-safe single-slot mailbox: newer decoded VRAM frame overwrites any unpresented frame.
  void SubmitFrame(DecodedGpuFrame frame);

  void SetLayout(const ViewerRect& rect, const std::vector<ViewerRect>& holes, bool overlay_open);
  void SetVisible(bool visible);
  void RaiseToTop();
  void SetSmooth(bool smooth);
  void SetFullscreen(bool fullscreen);
  void SetCustomCursor(HCURSOR cursor);

  // Updates the remote cursor overlay displayed in view-only mode (DirectComposition visual).
  void SetRemoteCursorPosition(double norm_x, double norm_y, bool visible);
  void SetRemoteCursorBitmap(
      std::vector<uint8_t> premul_bgra,
      int width,
      int height,
      int hot_x,
      int hot_y);

  HWND hwnd() const { return hwnd_.load(); }
  ViewerRect content_rect() const;
  int monitor_refresh_hz() const;

 private:
  struct CachedInputView {
    ComPtr<ID3D11Texture2D> texture;
    UINT subresource = 0;
    ComPtr<ID3D11VideoProcessorInputView> view;
  };

  struct CachedOutputView {
    ID3D11Texture2D* raw_backbuffer = nullptr;
    ComPtr<ID3D11VideoProcessorOutputView> view;
  };

  static LRESULT CALLBACK WndProc(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp);
  void WindowThreadMain(HWND parent_hwnd, ViewerRect initial_rect, std::vector<ViewerRect> initial_holes);
  void RenderThreadMain();
  bool CreateSwapChain(HWND hwnd, int width, int height, std::string* out_error = nullptr);
  void ReleaseSwapChainAndDComp();
  void ReleaseVideoProcessorAndViews();
  bool ResizeSwapChainIfNeeded(int width, int height);
  bool EnsureVideoProcessor(int src_w, int src_h, DXGI_FORMAT src_fmt, int dst_w, int dst_h);
  ID3D11VideoProcessorInputView* GetOrCreateInputView(ID3D11Texture2D* tex, UINT subresource);
  ID3D11VideoProcessorOutputView* GetOrCreateOutputView(ID3D11Texture2D* backbuffer);
  void UpdateRemoteCursorVisual();
  bool PresentFrame(const DecodedGpuFrame& frame);
  bool HandleDeviceLost();
  void ApplyCutoutRegion(HWND hwnd, const ViewerRect& rect, const std::vector<ViewerRect>& holes);

  ID3D11Device* device_ = nullptr;
  ID3D11DeviceContext* context_ = nullptr;
  ID3D11VideoDevice* video_device_ = nullptr;
  ID3D11VideoContext* video_context_ = nullptr;
  ComPtr<ID3D11VideoContext1> video_context1_;

  WindowMessageHandler msg_handler_;
  DeviceLostCallback on_device_lost_;
  std::atomic<HWND> hwnd_{nullptr};
  std::atomic<bool> running_{false};
  std::atomic<bool> visible_{true};
  std::atomic<bool> smooth_{true};
  std::atomic<bool> fullscreen_{false};
  std::atomic<bool> allow_tearing_{false};
  std::atomic<bool> has_cutout_region_{false};
  std::atomic<uint64_t> device_gen_{1};
  bool using_dcomp_ = false;
  bool is_child_window_ = true;

  std::mutex init_mu_;
  std::condition_variable init_cv_;
  bool init_done_ = false;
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

  // Remote view-only cursor state shared between transport/IPC thread and render thread
  std::mutex cursor_overlay_mu_;
  double remote_cursor_x_ = 0.5;
  double remote_cursor_y_ = 0.5;
  bool remote_cursor_visible_ = false;
  bool remote_cursor_pos_dirty_ = false;
  bool remote_cursor_bmp_dirty_ = true;
  std::vector<uint8_t> remote_cursor_bgra_;
  int remote_cursor_w_ = 0;
  int remote_cursor_h_ = 0;
  int remote_cursor_hot_x_ = 0;
  int remote_cursor_hot_y_ = 0;

  // DXGI SwapChain + DirectComposition + VideoProcessor (owned exclusively by render thread after start)
  HMODULE dcomp_mod_ = nullptr;
  ComPtr<IDCompositionDevice> dcomp_device_;
  ComPtr<IDCompositionTarget> dcomp_target_;
  ComPtr<IDCompositionVisual> dcomp_root_visual_;
  ComPtr<IDCompositionVisual> dcomp_video_visual_;
  ComPtr<IDCompositionVisual> dcomp_cursor_visual_;
  ComPtr<IDCompositionSurface> dcomp_cursor_surface_;
  bool dcomp_cursor_attached_ = false;

  ComPtr<IDXGISwapChain3> swap_chain_;
  HANDLE waitable_object_ = nullptr;
  bool waitable_consumed_ = false;
  int swap_w_ = 0;
  int swap_h_ = 0;

  ComPtr<ID3D11VideoProcessorEnumerator> vp_enum_;
  ComPtr<ID3D11VideoProcessor> vp_;
  int vp_src_w_ = 0;
  int vp_src_h_ = 0;
  DXGI_FORMAT vp_src_fmt_ = DXGI_FORMAT_UNKNOWN;
  int vp_dst_w_ = 0;
  int vp_dst_h_ = 0;
  DXGI_COLOR_SPACE_TYPE vp_stream_cs_ = DXGI_COLOR_SPACE_CUSTOM;
  std::vector<CachedInputView> in_view_cache_;
  std::vector<CachedOutputView> out_view_cache_;

  std::atomic<HCURSOR> custom_cursor_{nullptr};
  std::thread window_thread_;
  std::thread render_thread_;
};

}  // namespace linkshell::viewer
