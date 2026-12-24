#include "viewer/dxgi_presenter.hpp"

#include <avrt.h>
#include <objbase.h>

#include <algorithm>
#include <chrono>
#include <cmath>
#include <cstring>

#include "native_core.hpp"

namespace linkshell::viewer {

namespace {

constexpr wchar_t kViewerWindowClass[] = L"LinkShellDxgiViewerWindow";
constexpr UINT kWmApplyLayout = WM_APP + 101;
constexpr UINT kWmApplyVisible = WM_APP + 102;
constexpr UINT kWmApplyCursor = WM_APP + 103;
constexpr UINT kWmRaiseTop = WM_APP + 104;

using DCompCreateDeviceFn = HRESULT(WINAPI*)(IDXGIDevice*, REFIID, void**);

bool CheckTearingSupport() {
  ComPtr<IDXGIFactory5> factory5;
  if (FAILED(CreateDXGIFactory1(IID_PPV_ARGS(&factory5))) || !factory5) return false;
  BOOL allow = FALSE;
  if (FAILED(factory5->CheckFeatureSupport(DXGI_FEATURE_PRESENT_ALLOW_TEARING, &allow, sizeof(allow)))) {
    return false;
  }
  return allow == TRUE;
}

ViewerRect ComputeAspectFit(int src_w, int src_h, int dst_w, int dst_h) {
  if (src_w <= 0 || src_h <= 0 || dst_w <= 0 || dst_h <= 0) {
    return {0, 0, std::max(0, dst_w), std::max(0, dst_h)};
  }
  double scale = std::min(static_cast<double>(dst_w) / src_w, static_cast<double>(dst_h) / src_h);
  int cw = std::max(1, static_cast<int>(std::lround(src_w * scale)));
  int ch = std::max(1, static_cast<int>(std::lround(src_h * scale)));
  int cx = std::max(0, (dst_w - cw) / 2);
  int cy = std::max(0, (dst_h - ch) / 2);
  return {cx, cy, cw, ch};
}

DXGI_COLOR_SPACE_TYPE SelectInputColorSpace(const DecodedGpuFrame& frame) {
  if (frame.bt2020) {
    return frame.full_range ? DXGI_COLOR_SPACE_YCBCR_FULL_G22_LEFT_P2020
                            : DXGI_COLOR_SPACE_YCBCR_STUDIO_G22_LEFT_P2020;
  }
  return frame.full_range ? DXGI_COLOR_SPACE_YCBCR_FULL_G22_LEFT_P709
                          : DXGI_COLOR_SPACE_YCBCR_STUDIO_G22_LEFT_P709;
}

// Synthesizes a clean 14x20 premultiplied-BGRA default arrow cursor so view-only mode always
// displays a visible remote pointer even before the first `shape` control message arrives.
void BuildDefaultArrowCursor(std::vector<uint8_t>* out_bgra, int* out_w, int* out_h, int* out_hx, int* out_hy) {
  static constexpr const char* kMask[20] = {
      "X.............",
      "XX............",
      "XOX...........",
      "XOOX..........",
      "XOOOX.........",
      "XOOOOX........",
      "XOOOOOX.......",
      "XOOOOOOX......",
      "XOOOOOOOX.....",
      "XOOOOOOOOX....",
      "XOOOOOOOOOX...",
      "XOOOOOXXXXXX..",
      "XOOXOOX.......",
      "XOX.XOOX......",
      "XX..XOOX......",
      "X....XOOX.....",
      ".....XOOX.....",
      "......XOOX....",
      "......XOOX....",
      ".......XX.....",
  };
  constexpr int kW = 14;
  constexpr int kH = 20;
  out_bgra->assign(static_cast<size_t>(kW) * static_cast<size_t>(kH) * 4, 0);
  for (int y = 0; y < kH; ++y) {
    for (int x = 0; x < kW; ++x) {
      char c = kMask[y][x];
      uint8_t* p = out_bgra->data() + (static_cast<size_t>(y) * kW + static_cast<size_t>(x)) * 4;
      if (c == 'X') {
        p[0] = 0;
        p[1] = 0;
        p[2] = 0;
        p[3] = 255;
      } else if (c == 'O') {
        p[0] = 255;
        p[1] = 255;
        p[2] = 255;
        p[3] = 255;
      }
    }
  }
  *out_w = kW;
  *out_h = kH;
  *out_hx = 0;
  *out_hy = 0;
}

}  // namespace

DxgiPresenter::DxgiPresenter() = default;

DxgiPresenter::~DxgiPresenter() {
  Stop();
}

bool DxgiPresenter::Start(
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
    DeviceLostCallback on_device_lost,
    std::string* error) {
  if (!parent_hwnd || !IsWindow(parent_hwnd) || !device || !context || !video_device || !video_context) {
    if (error) *error = "invalid parent HWND or D3D11 interfaces";
    return false;
  }

  device_ = device;
  context_ = context;
  video_device_ = video_device;
  video_context_ = video_context;
  video_context_->QueryInterface(IID_PPV_ARGS(&video_context1_));
  device_gen_.store(device_gen);
  msg_handler_ = std::move(msg_handler);
  on_device_lost_ = std::move(on_device_lost);
  smooth_.store(smooth);
  allow_tearing_.store(CheckTearingSupport());
  has_cutout_region_.store(!holes.empty());

  {
    std::lock_guard<std::mutex> lock(layout_mu_);
    rect_ = initial_rect;
    holes_ = holes;
    content_rect_ = {0, 0, std::max(1, initial_rect.width), std::max(1, initial_rect.height)};
  }

  {
    std::lock_guard<std::mutex> lock(init_mu_);
    init_done_ = false;
    init_ok_ = false;
    init_error_.clear();
  }
  frame_ready_event_ = CreateEventW(nullptr, FALSE, FALSE, nullptr);
  running_.store(true);

  window_thread_ = std::thread(&DxgiPresenter::WindowThreadMain, this, parent_hwnd, initial_rect, holes);
  bool ok = false;
  std::string err_copy;
  {
    std::unique_lock<std::mutex> lock(init_mu_);
    bool completed = init_cv_.wait_for(lock, std::chrono::seconds(5), [this]() { return init_done_; });
    ok = completed && init_ok_;
    if (!ok) {
      err_copy = completed && !init_error_.empty()
                     ? init_error_
                     : (completed ? "failed to create DXGI viewer window" : "timed out creating DXGI viewer window");
    }
  }

  if (!ok) {
    if (error) *error = err_copy;
    Stop();
    return false;
  }

  render_thread_ = std::thread(&DxgiPresenter::RenderThreadMain, this);
  return true;
}

void DxgiPresenter::RebindDevice(
    ID3D11Device* device,
    ID3D11DeviceContext* context,
    ID3D11VideoDevice* video_device,
    ID3D11VideoContext* video_context,
    uint64_t device_gen) {
  device_ = device;
  context_ = context;
  video_device_ = video_device;
  video_context_ = video_context;
  video_context1_.Reset();
  if (video_context_) {
    video_context_->QueryInterface(IID_PPV_ARGS(&video_context1_));
  }
  device_gen_.store(device_gen);
}

void DxgiPresenter::ReleaseVideoProcessorAndViews() {
  in_view_cache_.clear();
  out_view_cache_.clear();
  vp_.Reset();
  vp_enum_.Reset();
  vp_src_w_ = 0;
  vp_src_h_ = 0;
  vp_src_fmt_ = DXGI_FORMAT_UNKNOWN;
  vp_dst_w_ = 0;
  vp_dst_h_ = 0;
  vp_stream_cs_ = DXGI_COLOR_SPACE_CUSTOM;
}

void DxgiPresenter::ReleaseSwapChainAndDComp() {
  ReleaseVideoProcessorAndViews();
  if (waitable_object_) {
    CloseHandle(waitable_object_);
    waitable_object_ = nullptr;
  }
  waitable_consumed_ = false;
  dcomp_cursor_attached_ = false;
  dcomp_cursor_surface_.Reset();
  dcomp_cursor_visual_.Reset();
  dcomp_video_visual_.Reset();
  dcomp_root_visual_.Reset();
  dcomp_target_.Reset();
  dcomp_device_.Reset();
  swap_chain_.Reset();
  swap_w_ = 0;
  swap_h_ = 0;
  using_dcomp_ = false;
}

void DxgiPresenter::Stop() {
  if (!running_.exchange(false)) return;
  if (frame_ready_event_) SetEvent(frame_ready_event_);
  if (render_thread_.joinable()) render_thread_.join();
  {
    std::lock_guard<std::mutex> lock(mailbox_mu_);
    pending_frame_ = DecodedGpuFrame{};
    has_pending_frame_ = false;
  }

  HWND h = hwnd_.exchange(nullptr);
  if (h && IsWindow(h)) {
    PostMessageW(h, WM_CLOSE, 0, 0);
  }
  if (window_thread_.joinable()) window_thread_.join();

  if (frame_ready_event_) {
    CloseHandle(frame_ready_event_);
    frame_ready_event_ = nullptr;
  }
  ReleaseSwapChainAndDComp();
  video_context1_.Reset();
  if (dcomp_mod_) {
    FreeLibrary(dcomp_mod_);
    dcomp_mod_ = nullptr;
  }
}

void DxgiPresenter::SubmitFrame(DecodedGpuFrame frame) {
  if (!running_.load() || !frame.texture) return;
  if (frame.device_gen != 0 && frame.device_gen != device_gen_.load()) return;
  {
    std::lock_guard<std::mutex> lock(mailbox_mu_);
    pending_frame_ = std::move(frame);
    has_pending_frame_ = true;
  }
  if (frame_ready_event_) SetEvent(frame_ready_event_);
}

void DxgiPresenter::SetLayout(const ViewerRect& rect, const std::vector<ViewerRect>& holes, bool overlay_open) {
  {
    std::lock_guard<std::mutex> lock(layout_mu_);
    rect_ = rect;
    holes_ = holes;
    overlay_open_ = overlay_open;
    resize_needed_ = true;
  }
  has_cutout_region_.store(!holes.empty());
  HWND h = hwnd_.load();
  if (h && IsWindow(h)) {
    PostMessageW(h, kWmApplyLayout, 0, 0);
  }
  if (frame_ready_event_) SetEvent(frame_ready_event_);
}

void DxgiPresenter::SetVisible(bool visible) {
  visible_.store(visible);
  if (visible) {
    std::lock_guard<std::mutex> lock(layout_mu_);
    resize_needed_ = true;
  }
  HWND h = hwnd_.load();
  if (h && IsWindow(h)) {
    PostMessageW(h, kWmApplyVisible, visible ? 1 : 0, 0);
  }
  if (visible && frame_ready_event_) {
    SetEvent(frame_ready_event_);
  }
}

void DxgiPresenter::RaiseToTop() {
  if (!visible_.load()) return;
  HWND h = hwnd_.load();
  if (h && IsWindow(h)) {
    PostMessageW(h, kWmRaiseTop, 0, 0);
  }
}

void DxgiPresenter::SetSmooth(bool smooth) {
  smooth_.store(smooth);
}

void DxgiPresenter::SetFullscreen(bool fullscreen) {
  fullscreen_.store(fullscreen);
}

void DxgiPresenter::SetCustomCursor(HCURSOR cursor) {
  custom_cursor_.store(cursor);
  HWND h = hwnd_.load();
  if (h && IsWindow(h)) {
    PostMessageW(h, kWmApplyCursor, 0, 0);
  }
}

void DxgiPresenter::SetRemoteCursorPosition(double norm_x, double norm_y, bool visible) {
  {
    std::lock_guard<std::mutex> lock(cursor_overlay_mu_);
    remote_cursor_x_ = std::clamp(norm_x, 0.0, 1.0);
    remote_cursor_y_ = std::clamp(norm_y, 0.0, 1.0);
    remote_cursor_visible_ = visible;
    remote_cursor_pos_dirty_ = true;
  }
  if (frame_ready_event_) SetEvent(frame_ready_event_);
}

void DxgiPresenter::SetRemoteCursorBitmap(
    std::vector<uint8_t> premul_bgra,
    int width,
    int height,
    int hot_x,
    int hot_y) {
  if (premul_bgra.size() != static_cast<size_t>(width) * static_cast<size_t>(height) * 4 ||
      width <= 0 || height <= 0 || width > 256 || height > 256) {
    return;
  }
  {
    std::lock_guard<std::mutex> lock(cursor_overlay_mu_);
    remote_cursor_bgra_ = std::move(premul_bgra);
    remote_cursor_w_ = width;
    remote_cursor_h_ = height;
    remote_cursor_hot_x_ = std::clamp(hot_x, 0, width - 1);
    remote_cursor_hot_y_ = std::clamp(hot_y, 0, height - 1);
    remote_cursor_bmp_dirty_ = true;
  }
  if (frame_ready_event_) SetEvent(frame_ready_event_);
}

ViewerRect DxgiPresenter::content_rect() const {
  std::lock_guard<std::mutex> lock(layout_mu_);
  return content_rect_;
}

int DxgiPresenter::monitor_refresh_hz() const {
  HWND h = hwnd_.load();
  HMONITOR mon = h ? MonitorFromWindow(h, MONITOR_DEFAULTTONEAREST) : nullptr;
  if (!mon) return 60;
  MONITORINFOEXW mi{};
  mi.cbSize = sizeof(mi);
  if (!GetMonitorInfoW(mon, &mi)) return 60;
  DEVMODEW dm{};
  dm.dmSize = sizeof(dm);
  if (EnumDisplaySettingsW(mi.szDevice, ENUM_CURRENT_SETTINGS, &dm) && dm.dmDisplayFrequency >= 24) {
    return static_cast<int>(dm.dmDisplayFrequency);
  }
  return 60;
}

LRESULT CALLBACK DxgiPresenter::WndProc(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp) {
  auto* self = reinterpret_cast<DxgiPresenter*>(GetWindowLongPtrW(hwnd, GWLP_USERDATA));
  if (msg == WM_NCCREATE) {
    auto* cs = reinterpret_cast<CREATESTRUCTW*>(lp);
    self = reinterpret_cast<DxgiPresenter*>(cs->lpCreateParams);
    SetWindowLongPtrW(hwnd, GWLP_USERDATA, reinterpret_cast<LONG_PTR>(self));
    return TRUE;
  }
  if (!self) return DefWindowProcW(hwnd, msg, wp, lp);

  if (msg == kWmApplyLayout) {
    ViewerRect r;
    std::vector<ViewerRect> holes;
    {
      std::lock_guard<std::mutex> lock(self->layout_mu_);
      r = self->rect_;
      holes = self->holes_;
    }
    const bool show = self->visible_.load() && r.width > 0 && r.height > 0;
    SetWindowPos(
        hwnd,
        HWND_TOP,
        r.x,
        r.y,
        std::max(1, r.width),
        std::max(1, r.height),
        SWP_NOACTIVATE | (show ? SWP_SHOWWINDOW : SWP_HIDEWINDOW));
    self->ApplyCutoutRegion(hwnd, r, holes);
    return 0;
  }
  if (msg == kWmApplyVisible) {
    if (wp != 0) {
      ViewerRect r;
      {
        std::lock_guard<std::mutex> lock(self->layout_mu_);
        r = self->rect_;
      }
      const bool show = r.width > 0 && r.height > 0;
      SetWindowPos(
          hwnd,
          HWND_TOP,
          0,
          0,
          0,
          0,
          SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | (show ? SWP_SHOWWINDOW : SWP_HIDEWINDOW));
    } else {
      ShowWindow(hwnd, SW_HIDE);
    }
    return 0;
  }
  if (msg == kWmRaiseTop) {
    if (self->visible_.load() && GetWindow(hwnd, GW_HWNDPREV) != nullptr) {
      SetWindowPos(hwnd, HWND_TOP, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE);
    }
    return 0;
  }
  if (msg == WM_MOUSEACTIVATE) {
    return MA_ACTIVATE;
  }
  if (msg == kWmApplyCursor) {
    POINT pt{};
    if (GetCursorPos(&pt) && WindowFromPoint(pt) == hwnd) {
      HCURSOR custom = self->custom_cursor_.load();
      SetCursor(custom ? custom : LoadCursorW(nullptr, IDC_ARROW));
    }
    return 0;
  }
  if (msg == WM_SETCURSOR && LOWORD(lp) == HTCLIENT) {
    HCURSOR custom = self->custom_cursor_.load();
    if (custom) {
      SetCursor(custom);
      return TRUE;
    }
  }
  if (msg == WM_ERASEBKGND) {
    return 1;
  }
  if (msg == WM_CLOSE) {
    DestroyWindow(hwnd);
    return 0;
  }
  if (msg == WM_DESTROY) {
    PostQuitMessage(0);
    return 0;
  }

  if (self->msg_handler_) {
    LRESULT handled_result = 0;
    if (self->msg_handler_(hwnd, msg, wp, lp, &handled_result)) {
      return handled_result;
    }
  }
  return DefWindowProcW(hwnd, msg, wp, lp);
}

void DxgiPresenter::ApplyCutoutRegion(HWND hwnd, const ViewerRect& rect, const std::vector<ViewerRect>& holes) {
  if (rect.width <= 0 || rect.height <= 0 || holes.empty()) {
    has_cutout_region_.store(false);
    SetWindowRgn(hwnd, nullptr, TRUE);
    return;
  }
  HRGN base = CreateRectRgn(0, 0, rect.width, rect.height);
  if (!base) return;
  for (const auto& hole : holes) {
    int lx = hole.x - rect.x;
    int ly = hole.y - rect.y;
    if (hole.width <= 0 || hole.height <= 0) continue;
    HRGN cut = CreateRectRgn(lx, ly, lx + hole.width, ly + hole.height);
    if (cut) {
      CombineRgn(base, base, cut, RGN_DIFF);
      DeleteObject(cut);
    }
  }
  // Windows takes ownership of `base` on success.
  if (SetWindowRgn(hwnd, base, TRUE)) {
    has_cutout_region_.store(true);
  } else {
    DeleteObject(base);
  }
}

void DxgiPresenter::WindowThreadMain(HWND parent_hwnd, ViewerRect initial_rect, std::vector<ViewerRect> initial_holes) {
  HINSTANCE hinst = GetModuleHandleW(nullptr);
  WNDCLASSEXW wc{};
  wc.cbSize = sizeof(wc);
  wc.style = CS_HREDRAW | CS_VREDRAW | CS_DBLCLKS;
  wc.lpfnWndProc = &DxgiPresenter::WndProc;
  wc.hInstance = hinst;
  wc.hCursor = LoadCursorW(nullptr, IDC_ARROW);
  wc.lpszClassName = kViewerWindowClass;
  RegisterClassExW(&wc);

  const int w = std::max(1, initial_rect.width);
  const int h = std::max(1, initial_rect.height);
  HWND child = CreateWindowExW(
      WS_EX_NOPARENTNOTIFY,
      kViewerWindowClass,
      L"LinkShell DXGI Stage",
      WS_CHILD | WS_VISIBLE | WS_CLIPSIBLINGS | WS_CLIPCHILDREN,
      initial_rect.x,
      initial_rect.y,
      w,
      h,
      parent_hwnd,
      nullptr,
      hinst,
      this);

  if (!child) {
    {
      std::lock_guard<std::mutex> lock(init_mu_);
      init_error_ = "CreateWindowExW failed: " + std::to_string(GetLastError());
      init_ok_ = false;
      init_done_ = true;
    }
    init_cv_.notify_all();
    return;
  }

  is_child_window_ = true;
  hwnd_.store(child);
  // CreateWindowExW places a new WS_CHILD at the bottom of its sibling Z-order (behind Electron's
  // Chrome_RenderWidgetHostHWND). While DirectComposition topMost=TRUE still paints video visually
  // on top, Win32 hit-testing sends every mouse click to Chromium unless we raise to HWND_TOP here.
  const bool show_initially = visible_.load() && initial_rect.width > 0 && initial_rect.height > 0;
  SetWindowPos(
      child,
      HWND_TOP,
      initial_rect.x,
      initial_rect.y,
      w,
      h,
      SWP_NOACTIVATE | (show_initially ? SWP_SHOWWINDOW : SWP_HIDEWINDOW));
  ApplyCutoutRegion(child, initial_rect, initial_holes);

  std::string sc_err;
  if (!CreateSwapChain(child, w, h, &sc_err)) {
    DestroyWindow(child);
    hwnd_.store(nullptr);
    {
      std::lock_guard<std::mutex> lock(init_mu_);
      init_error_ = std::move(sc_err);
      init_ok_ = false;
      init_done_ = true;
    }
    init_cv_.notify_all();
    return;
  }

  {
    std::lock_guard<std::mutex> lock(init_mu_);
    init_ok_ = true;
    init_done_ = true;
  }
  init_cv_.notify_all();

  if (!running_.load()) {
    DestroyWindow(child);
    hwnd_.store(nullptr);
    return;
  }

  MSG msg{};
  while (GetMessageW(&msg, nullptr, 0, 0) > 0) {
    TranslateMessage(&msg);
    DispatchMessageW(&msg);
  }
  hwnd_.store(nullptr);
}

bool DxgiPresenter::CreateSwapChain(HWND hwnd, int width, int height, std::string* out_error) {
  ReleaseSwapChainAndDComp();
  if (!device_) {
    if (out_error) *out_error = "missing D3D11 device";
    return false;
  }

  ComPtr<IDXGIDevice> dxgi_dev;
  ComPtr<IDXGIAdapter> adapter;
  ComPtr<IDXGIFactory4> factory;
  if (FAILED(device_->QueryInterface(IID_PPV_ARGS(&dxgi_dev))) ||
      FAILED(dxgi_dev->GetAdapter(&adapter)) ||
      FAILED(adapter->GetParent(IID_PPV_ARGS(&factory)))) {
    if (out_error) *out_error = "failed to query IDXGIFactory4";
    return false;
  }

  DXGI_SWAP_CHAIN_DESC1 desc{};
  desc.Width = static_cast<UINT>(std::max(1, width));
  desc.Height = static_cast<UINT>(std::max(1, height));
  desc.Format = DXGI_FORMAT_B8G8R8A8_UNORM;
  desc.SampleDesc.Count = 1;
  desc.BufferUsage = DXGI_USAGE_RENDER_TARGET_OUTPUT;
  desc.BufferCount = 3;
  desc.Scaling = DXGI_SCALING_STRETCH;
  desc.SwapEffect = DXGI_SWAP_EFFECT_FLIP_DISCARD;
  desc.AlphaMode = DXGI_ALPHA_MODE_IGNORE;
  // Never set DXGI_SWAP_CHAIN_FLAG_ALLOW_TEARING on DirectComposition or WS_CHILD cutout HWNDs:
  // Present(0, DXGI_PRESENT_ALLOW_TEARING) fails with DXGI_ERROR_INVALID_CALL on child/cutout HWNDs.
  desc.Flags = DXGI_SWAP_CHAIN_FLAG_FRAME_LATENCY_WAITABLE_OBJECT;

  // Prefer DirectComposition (`CreateSwapChainForComposition` + `IDCompositionVisual`):
  // composites cleanly on cross-process WS_CHILD HWNDs with zero tearing errors and supports a
  // zero-copy DWM cursor visual in view-only mode.
  if (!dcomp_mod_) {
    dcomp_mod_ = LoadLibraryW(L"dcomp.dll");
  }
  auto dcomp_create =
      dcomp_mod_ ? reinterpret_cast<DCompCreateDeviceFn>(GetProcAddress(dcomp_mod_, "DCompositionCreateDevice"))
                 : nullptr;

  ComPtr<IDXGISwapChain1> sc1;
  if (dcomp_create) {
    ComPtr<IDCompositionDevice> dev;
    ComPtr<IDCompositionTarget> target;
    ComPtr<IDCompositionVisual> root_vis;
    ComPtr<IDCompositionVisual> video_vis;
    ComPtr<IDXGISwapChain1> comp_sc;
    if (SUCCEEDED(dcomp_create(dxgi_dev.Get(), __uuidof(IDCompositionDevice), reinterpret_cast<void**>(dev.GetAddressOf()))) &&
        dev &&
        SUCCEEDED(factory->CreateSwapChainForComposition(device_, &desc, nullptr, &comp_sc)) &&
        comp_sc &&
        SUCCEEDED(dev->CreateTargetForHwnd(hwnd, TRUE, &target)) &&
        SUCCEEDED(dev->CreateVisual(&root_vis)) &&
        SUCCEEDED(dev->CreateVisual(&video_vis)) &&
        SUCCEEDED(video_vis->SetContent(comp_sc.Get())) &&
        SUCCEEDED(root_vis->AddVisual(video_vis.Get(), FALSE, nullptr)) &&
        SUCCEEDED(target->SetRoot(root_vis.Get())) &&
        SUCCEEDED(dev->Commit())) {
      dcomp_device_ = std::move(dev);
      dcomp_target_ = std::move(target);
      dcomp_root_visual_ = std::move(root_vis);
      dcomp_video_visual_ = std::move(video_vis);
      sc1 = std::move(comp_sc);
      using_dcomp_ = true;
    }
  }

  // Fallback: non-tearing FLIP_DISCARD CreateSwapChainForHwnd on child HWND.
  if (!sc1) {
    using_dcomp_ = false;
    HRESULT hr = factory->CreateSwapChainForHwnd(device_, hwnd, &desc, nullptr, nullptr, &sc1);
    if (FAILED(hr) || !sc1) {
      desc.BufferCount = 2;
      hr = factory->CreateSwapChainForHwnd(device_, hwnd, &desc, nullptr, nullptr, &sc1);
    }
    if (FAILED(hr) || !sc1) {
      if (out_error) *out_error = "CreateSwapChainForHwnd failed: " + std::to_string(hr);
      return false;
    }
    factory->MakeWindowAssociation(hwnd, DXGI_MWA_NO_ALT_ENTER);
  }

  if (FAILED(sc1.As(&swap_chain_)) || !swap_chain_) {
    if (out_error) *out_error = "QueryInterface(IDXGISwapChain3) failed";
    ReleaseSwapChainAndDComp();
    return false;
  }

  swap_chain_->SetMaximumFrameLatency(1);
  waitable_object_ = swap_chain_->GetFrameLatencyWaitableObject();
  waitable_consumed_ = false;
  swap_w_ = static_cast<int>(desc.Width);
  swap_h_ = static_cast<int>(desc.Height);
  {
    std::lock_guard<std::mutex> lock(cursor_overlay_mu_);
    remote_cursor_bmp_dirty_ = true;
    remote_cursor_pos_dirty_ = true;
  }
  return true;
}

bool DxgiPresenter::ResizeSwapChainIfNeeded(int width, int height) {
  width = std::max(1, width);
  height = std::max(1, height);
  if (swap_w_ == width && swap_h_ == height) return true;
  if (!swap_chain_) return false;

  // Must release all cached VideoProcessorOutputView refs before ResizeBuffers so DXGI has 0
  // outstanding references to any backbuffer surface.
  out_view_cache_.clear();
  if (context_) {
    context_->ClearState();
    context_->Flush();
  }

  const bool tearing_flag = linkshell::native_core::ShouldUseAllowTearing(
      false, allow_tearing_.load(), using_dcomp_, is_child_window_, has_cutout_region_.load());
  UINT flags = DXGI_SWAP_CHAIN_FLAG_FRAME_LATENCY_WAITABLE_OBJECT;
  if (tearing_flag) flags |= DXGI_SWAP_CHAIN_FLAG_ALLOW_TEARING;

  HRESULT hr = swap_chain_->ResizeBuffers(0, static_cast<UINT>(width), static_cast<UINT>(height), DXGI_FORMAT_UNKNOWN, flags);
  if (hr == DXGI_ERROR_DEVICE_REMOVED || hr == DXGI_ERROR_DEVICE_RESET) {
    HandleDeviceLost();
    return false;
  }
  if (FAILED(hr)) return false;
  swap_w_ = width;
  swap_h_ = height;
  if (using_dcomp_ && dcomp_device_) {
    dcomp_device_->Commit();
  }
  return true;
}

bool DxgiPresenter::EnsureVideoProcessor(int src_w, int src_h, DXGI_FORMAT src_fmt, int dst_w, int dst_h) {
  if (vp_ && vp_enum_ && vp_src_w_ == src_w && vp_src_h_ == src_h && vp_src_fmt_ == src_fmt &&
      vp_dst_w_ == dst_w && vp_dst_h_ == dst_h) {
    return true;
  }
  ReleaseVideoProcessorAndViews();
  if (!video_device_ || !video_context_) return false;

  D3D11_VIDEO_PROCESSOR_CONTENT_DESC cdesc{};
  cdesc.InputFrameFormat = D3D11_VIDEO_FRAME_FORMAT_PROGRESSIVE;
  cdesc.InputWidth = static_cast<UINT>(std::max(1, src_w));
  cdesc.InputHeight = static_cast<UINT>(std::max(1, src_h));
  cdesc.OutputWidth = static_cast<UINT>(std::max(1, dst_w));
  cdesc.OutputHeight = static_cast<UINT>(std::max(1, dst_h));
  cdesc.Usage = D3D11_VIDEO_USAGE_PLAYBACK_NORMAL;

  if (FAILED(video_device_->CreateVideoProcessorEnumerator(&cdesc, &vp_enum_)) || !vp_enum_) return false;
  if (FAILED(video_device_->CreateVideoProcessor(vp_enum_.Get(), 0, &vp_)) || !vp_) return false;

  if (video_context1_) {
    video_context1_->VideoProcessorSetOutputColorSpace1(vp_.Get(), DXGI_COLOR_SPACE_RGB_FULL_G22_NONE_P709);
  }
  D3D11_VIDEO_COLOR black{};
  black.RGBA = {0.0f, 0.0f, 0.0f, 1.0f};
  video_context_->VideoProcessorSetOutputBackgroundColor(vp_.Get(), FALSE, &black);
  video_context_->VideoProcessorSetStreamAutoProcessingMode(vp_.Get(), 0, FALSE);

  vp_src_w_ = src_w;
  vp_src_h_ = src_h;
  vp_src_fmt_ = src_fmt;
  vp_dst_w_ = dst_w;
  vp_dst_h_ = dst_h;
  vp_stream_cs_ = DXGI_COLOR_SPACE_CUSTOM;
  return true;
}

ID3D11VideoProcessorInputView* DxgiPresenter::GetOrCreateInputView(ID3D11Texture2D* tex, UINT subresource) {
  if (!tex || !video_device_ || !vp_enum_) return nullptr;
  for (auto& entry : in_view_cache_) {
    if (entry.texture.Get() == tex && entry.subresource == subresource) {
      return entry.view.Get();
    }
  }
  D3D11_VIDEO_PROCESSOR_INPUT_VIEW_DESC ivd{};
  ivd.ViewDimension = D3D11_VPIV_DIMENSION_TEXTURE2D;
  ivd.Texture2D.MipSlice = 0;
  ivd.Texture2D.ArraySlice = subresource;
  ComPtr<ID3D11VideoProcessorInputView> view;
  if (FAILED(video_device_->CreateVideoProcessorInputView(tex, vp_enum_.Get(), &ivd, &view)) || !view) {
    return nullptr;
  }
  if (in_view_cache_.size() >= 8) {
    in_view_cache_.erase(in_view_cache_.begin());
  }
  ID3D11VideoProcessorInputView* raw = view.Get();
  in_view_cache_.push_back({tex, subresource, std::move(view)});
  return raw;
}

ID3D11VideoProcessorOutputView* DxgiPresenter::GetOrCreateOutputView(ID3D11Texture2D* backbuffer) {
  if (!backbuffer || !video_device_ || !vp_enum_) return nullptr;
  for (auto& entry : out_view_cache_) {
    if (entry.raw_backbuffer == backbuffer) {
      return entry.view.Get();
    }
  }
  D3D11_VIDEO_PROCESSOR_OUTPUT_VIEW_DESC ovd{};
  ovd.ViewDimension = D3D11_VPOV_DIMENSION_TEXTURE2D;
  ComPtr<ID3D11VideoProcessorOutputView> view;
  if (FAILED(video_device_->CreateVideoProcessorOutputView(backbuffer, vp_enum_.Get(), &ovd, &view)) || !view) {
    return nullptr;
  }
  if (out_view_cache_.size() >= 4) {
    out_view_cache_.clear();
  }
  ID3D11VideoProcessorOutputView* raw = view.Get();
  out_view_cache_.push_back({backbuffer, std::move(view)});
  return raw;
}

void DxgiPresenter::UpdateRemoteCursorVisual() {
  if (!using_dcomp_ || !dcomp_device_ || !dcomp_root_visual_ || !context_) return;

  bool visible = false;
  double nx = 0.5;
  double ny = 0.5;
  bool bmp_dirty = false;
  bool pos_dirty = false;
  std::vector<uint8_t> bgra;
  int cw = 0;
  int ch = 0;
  int hot_x = 0;
  int hot_y = 0;
  {
    std::lock_guard<std::mutex> lock(cursor_overlay_mu_);
    visible = remote_cursor_visible_;
    nx = remote_cursor_x_;
    ny = remote_cursor_y_;
    bmp_dirty = remote_cursor_bmp_dirty_;
    pos_dirty = remote_cursor_pos_dirty_;
    if (bmp_dirty) {
      bgra = remote_cursor_bgra_;
      cw = remote_cursor_w_;
      ch = remote_cursor_h_;
      hot_x = remote_cursor_hot_x_;
      hot_y = remote_cursor_hot_y_;
      remote_cursor_bmp_dirty_ = false;
    } else {
      hot_x = remote_cursor_hot_x_;
      hot_y = remote_cursor_hot_y_;
    }
    remote_cursor_pos_dirty_ = false;
  }
  if (!bmp_dirty && !pos_dirty) return;

  bool need_commit = false;
  if (!visible) {
    if (dcomp_cursor_attached_ && dcomp_cursor_visual_) {
      dcomp_root_visual_->RemoveVisual(dcomp_cursor_visual_.Get());
      dcomp_cursor_attached_ = false;
      need_commit = true;
    }
    if (need_commit) dcomp_device_->Commit();
    return;
  }

  if (!dcomp_cursor_visual_) {
    if (FAILED(dcomp_device_->CreateVisual(&dcomp_cursor_visual_)) || !dcomp_cursor_visual_) return;
  }

  if (bmp_dirty || !dcomp_cursor_surface_) {
    if (bgra.empty() || cw <= 0 || ch <= 0) {
      BuildDefaultArrowCursor(&bgra, &cw, &ch, &hot_x, &hot_y);
      std::lock_guard<std::mutex> lock(cursor_overlay_mu_);
      remote_cursor_hot_x_ = hot_x;
      remote_cursor_hot_y_ = hot_y;
    }
    ComPtr<IDCompositionSurface> surf;
    if (SUCCEEDED(dcomp_device_->CreateSurface(
            static_cast<UINT>(cw),
            static_cast<UINT>(ch),
            DXGI_FORMAT_B8G8R8A8_UNORM,
            DXGI_ALPHA_MODE_PREMULTIPLIED,
            &surf)) &&
        surf) {
      ComPtr<ID3D11Texture2D> dst_tex;
      POINT offset{};
      if (SUCCEEDED(surf->BeginDraw(nullptr, __uuidof(ID3D11Texture2D), reinterpret_cast<void**>(dst_tex.GetAddressOf()), &offset)) &&
          dst_tex) {
        D3D11_BOX box{};
        box.left = static_cast<UINT>(std::max<LONG>(0, offset.x));
        box.top = static_cast<UINT>(std::max<LONG>(0, offset.y));
        box.front = 0;
        box.right = box.left + static_cast<UINT>(cw);
        box.bottom = box.top + static_cast<UINT>(ch);
        box.back = 1;
        context_->UpdateSubresource(dst_tex.Get(), 0, &box, bgra.data(), static_cast<UINT>(cw * 4), 0);
        surf->EndDraw();
        dcomp_cursor_surface_ = std::move(surf);
        dcomp_cursor_visual_->SetContent(dcomp_cursor_surface_.Get());
        need_commit = true;
      }
    }
  }

  ViewerRect fit = content_rect();
  if (fit.width > 0 && fit.height > 0 && dcomp_cursor_surface_) {
    float px = static_cast<float>(fit.x) + static_cast<float>(nx * std::max(1, fit.width - 1)) - static_cast<float>(hot_x);
    float py = static_cast<float>(fit.y) + static_cast<float>(ny * std::max(1, fit.height - 1)) - static_cast<float>(hot_y);
    dcomp_cursor_visual_->SetOffsetX(px);
    dcomp_cursor_visual_->SetOffsetY(py);
    if (!dcomp_cursor_attached_) {
      dcomp_root_visual_->AddVisual(dcomp_cursor_visual_.Get(), TRUE, dcomp_video_visual_.Get());
      dcomp_cursor_attached_ = true;
    }
    need_commit = true;
  }

  if (need_commit) {
    dcomp_device_->Commit();
  }
}

bool DxgiPresenter::HandleDeviceLost() {
  ReleaseSwapChainAndDComp();
  {
    std::lock_guard<std::mutex> lock(mailbox_mu_);
    pending_frame_ = DecodedGpuFrame{};
    has_pending_frame_ = false;
  }
  if (!on_device_lost_ || !on_device_lost_()) {
    return false;
  }
  HWND h = hwnd_.load();
  if (!h || !IsWindow(h)) return false;
  ViewerRect cur_rect;
  {
    std::lock_guard<std::mutex> lock(layout_mu_);
    cur_rect = rect_;
  }
  return CreateSwapChain(h, std::max(1, cur_rect.width), std::max(1, cur_rect.height));
}

bool DxgiPresenter::PresentFrame(const DecodedGpuFrame& frame) {
  if (!swap_chain_ || !frame.texture) return false;
  if (frame.device_gen != 0 && frame.device_gen != device_gen_.load()) return false;

  ViewerRect cur_rect;
  bool need_resize = false;
  {
    std::lock_guard<std::mutex> lock(layout_mu_);
    cur_rect = rect_;
    need_resize = resize_needed_;
    resize_needed_ = false;
  }
  if (!visible_.load() || cur_rect.width <= 0 || cur_rect.height <= 0) return true;
  // Self-heal sibling Z-order if Chromium re-raised Chrome_RenderWidgetHostHWND during focus/DPI/navigation.
  if (HWND h = hwnd_.load(); h && IsWindow(h) && GetWindow(h, GW_HWNDPREV) != nullptr) {
    PostMessageW(h, kWmRaiseTop, 0, 0);
  }
  if (need_resize) {
    if (!ResizeSwapChainIfNeeded(cur_rect.width, cur_rect.height)) {
      return false;
    }
  }

  if (waitable_object_ && !waitable_consumed_) {
    DWORD wait_rc = WaitForSingleObjectEx(waitable_object_, 16, FALSE);
    if (wait_rc == WAIT_OBJECT_0) {
      waitable_consumed_ = true;
    }
  }

  ComPtr<ID3D11Texture2D> backbuffer;
  HRESULT bhr = swap_chain_->GetBuffer(0, IID_PPV_ARGS(&backbuffer));
  if (bhr == DXGI_ERROR_DEVICE_REMOVED || bhr == DXGI_ERROR_DEVICE_RESET) {
    HandleDeviceLost();
    return false;
  }
  if (FAILED(bhr) || !backbuffer) return false;

  if (!EnsureVideoProcessor(frame.width, frame.height, frame.format, swap_w_, swap_h_)) return false;

  // Dynamically match decoded stream's color space (BT.709 / BT.2020, full vs studio range).
  if (video_context1_) {
    DXGI_COLOR_SPACE_TYPE stream_cs = SelectInputColorSpace(frame);
    if (stream_cs != vp_stream_cs_) {
      video_context1_->VideoProcessorSetStreamColorSpace1(vp_.Get(), 0, stream_cs);
      vp_stream_cs_ = stream_cs;
    }
  }

  ViewerRect fit = ComputeAspectFit(frame.width, frame.height, swap_w_, swap_h_);
  bool fit_changed = false;
  {
    std::lock_guard<std::mutex> lock(layout_mu_);
    fit_changed = (content_rect_.x != fit.x || content_rect_.y != fit.y ||
                   content_rect_.width != fit.width || content_rect_.height != fit.height);
    content_rect_ = fit;
  }
  if (fit_changed) {
    std::lock_guard<std::mutex> lock(cursor_overlay_mu_);
    remote_cursor_pos_dirty_ = true;
  }

  ID3D11VideoProcessorInputView* in_view = GetOrCreateInputView(frame.texture.Get(), frame.subresource_index);
  if (!in_view) return false;
  ID3D11VideoProcessorOutputView* out_view = GetOrCreateOutputView(backbuffer.Get());
  if (!out_view) return false;

  RECT src_rc{0, 0, frame.width, frame.height};
  RECT dst_rc{fit.x, fit.y, fit.x + fit.width, fit.y + fit.height};
  RECT target_rc{0, 0, swap_w_, swap_h_};
  video_context_->VideoProcessorSetStreamSourceRect(vp_.Get(), 0, TRUE, &src_rc);
  video_context_->VideoProcessorSetStreamDestRect(vp_.Get(), 0, TRUE, &dst_rc);
  video_context_->VideoProcessorSetOutputTargetRect(vp_.Get(), TRUE, &target_rc);

  D3D11_VIDEO_PROCESSOR_STREAM stream{};
  stream.Enable = TRUE;
  stream.pInputSurface = in_view;
  HRESULT vp_hr = video_context_->VideoProcessorBlt(vp_.Get(), out_view, 0, 1, &stream);
  if (vp_hr == DXGI_ERROR_DEVICE_REMOVED || vp_hr == DXGI_ERROR_DEVICE_RESET) {
    HandleDeviceLost();
    return false;
  }
  if (FAILED(vp_hr)) return false;

  const bool smooth = smooth_.load();
  const UINT sync_interval = smooth ? 1 : 0;
  const bool use_tearing = linkshell::native_core::ShouldUseAllowTearing(
      smooth, allow_tearing_.load(), using_dcomp_, is_child_window_, has_cutout_region_.load());
  UINT flags = use_tearing ? DXGI_PRESENT_ALLOW_TEARING : 0;

  HRESULT phr = swap_chain_->Present(sync_interval, flags);
  if (phr == DXGI_ERROR_INVALID_CALL && (flags & DXGI_PRESENT_ALLOW_TEARING) != 0) {
    // Driver rejected tearing on this HWND; disable tearing permanently and retry cleanly.
    allow_tearing_.store(false);
    phr = swap_chain_->Present(sync_interval, 0);
  }
  if (SUCCEEDED(phr)) {
    waitable_consumed_ = false;
  }
  if (phr == DXGI_ERROR_DEVICE_REMOVED || phr == DXGI_ERROR_DEVICE_RESET) {
    HandleDeviceLost();
    return false;
  }
  return SUCCEEDED(phr);
}

void DxgiPresenter::RenderThreadMain() {
  HRESULT hr_co = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
  bool uninit = SUCCEEDED(hr_co);
  DWORD task_idx = 0;
  HANDLE mmcss = AvSetMmThreadCharacteristicsW(L"Games", &task_idx);

  DecodedGpuFrame last_frame{};
  while (running_.load()) {
    DWORD wait = WaitForSingleObject(frame_ready_event_, 20);
    if (!running_.load()) break;

    bool got_new = false;
    {
      std::lock_guard<std::mutex> lock(mailbox_mu_);
      if (has_pending_frame_) {
        DecodedGpuFrame candidate = std::move(pending_frame_);
        has_pending_frame_ = false;
        const uint64_t cur_gen = device_gen_.load();
        if (candidate.device_gen == 0 || candidate.device_gen == cur_gen) {
          last_frame = std::move(candidate);
          got_new = true;
        }
      }
    }

    if (last_frame.texture && last_frame.device_gen != 0 && last_frame.device_gen != device_gen_.load()) {
      last_frame = DecodedGpuFrame{};
    }

    if (got_new && last_frame.texture) {
      if (!PresentFrame(last_frame) &&
          (!swap_chain_ || (last_frame.device_gen != 0 && last_frame.device_gen != device_gen_.load()))) {
        last_frame = DecodedGpuFrame{};
      }
    } else if (wait == WAIT_OBJECT_0 && last_frame.texture) {
      bool need_redraw = false;
      {
        std::lock_guard<std::mutex> lock(layout_mu_);
        need_redraw = resize_needed_;
      }
      if (need_redraw) {
        if (!PresentFrame(last_frame) &&
            (!swap_chain_ || (last_frame.device_gen != 0 && last_frame.device_gen != device_gen_.load()))) {
          last_frame = DecodedGpuFrame{};
        }
      }
    }

    UpdateRemoteCursorVisual();
  }

  last_frame = DecodedGpuFrame{};
  if (mmcss) AvRevertMmThreadCharacteristics(mmcss);
  if (uninit) CoUninitialize();
}

}  // namespace linkshell::viewer
