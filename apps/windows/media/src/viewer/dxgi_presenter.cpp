#include "viewer/dxgi_presenter.hpp"

#include <avrt.h>

#include <algorithm>
#include <cmath>

namespace linkshell::viewer {

namespace {

constexpr wchar_t kViewerWindowClass[] = L"LinkShellDxgiViewerWindow";
constexpr UINT kWmApplyLayout = WM_APP + 101;
constexpr UINT kWmApplyVisible = WM_APP + 102;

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
    const ViewerRect& initial_rect,
    const std::vector<ViewerRect>& holes,
    bool smooth,
    WindowMessageHandler msg_handler,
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
  msg_handler_ = std::move(msg_handler);
  smooth_.store(smooth);
  allow_tearing_.store(CheckTearingSupport());

  {
    std::lock_guard<std::mutex> lock(layout_mu_);
    rect_ = initial_rect;
    holes_ = holes;
    content_rect_ = {0, 0, std::max(1, initial_rect.width), std::max(1, initial_rect.height)};
  }

  init_done_event_ = CreateEventW(nullptr, TRUE, FALSE, nullptr);
  frame_ready_event_ = CreateEventW(nullptr, FALSE, FALSE, nullptr);
  running_.store(true);

  window_thread_ = std::thread(&DxgiPresenter::WindowThreadMain, this, parent_hwnd, initial_rect, holes);
  WaitForSingleObject(init_done_event_, 5000);
  CloseHandle(init_done_event_);
  init_done_event_ = nullptr;

  if (!init_ok_) {
    if (error) *error = init_error_.empty() ? "failed to create DXGI viewer window" : init_error_;
    Stop();
    return false;
  }

  render_thread_ = std::thread(&DxgiPresenter::RenderThreadMain, this);
  return true;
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
  if (waitable_object_) {
    CloseHandle(waitable_object_);
    waitable_object_ = nullptr;
  }
  vp_.Reset();
  vp_enum_.Reset();
  swap_chain_.Reset();
  video_context1_.Reset();
}

void DxgiPresenter::SubmitFrame(DecodedGpuFrame frame) {
  if (!running_.load() || !frame.texture) return;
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
  HWND h = hwnd_.load();
  if (h && IsWindow(h)) {
    PostMessageW(h, kWmApplyLayout, 0, 0);
  }
  if (frame_ready_event_) SetEvent(frame_ready_event_);
}

void DxgiPresenter::SetVisible(bool visible) {
  visible_.store(visible);
  HWND h = hwnd_.load();
  if (h && IsWindow(h)) {
    PostMessageW(h, kWmApplyVisible, visible ? 1 : 0, 0);
  }
}

void DxgiPresenter::SetSmooth(bool smooth) {
  smooth_.store(smooth);
}

void DxgiPresenter::SetCustomCursor(HCURSOR cursor) {
  custom_cursor_.store(cursor);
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
    ShowWindow(hwnd, wp != 0 ? SW_SHOWNA : SW_HIDE);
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
  if (!SetWindowRgn(hwnd, base, TRUE)) {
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
    init_error_ = "CreateWindowExW failed: " + std::to_string(GetLastError());
    init_ok_ = false;
    if (init_done_event_) SetEvent(init_done_event_);
    return;
  }

  hwnd_.store(child);
  ApplyCutoutRegion(child, initial_rect, initial_holes);

  if (!CreateSwapChain(child, w, h)) {
    DestroyWindow(child);
    hwnd_.store(nullptr);
    init_ok_ = false;
    if (init_done_event_) SetEvent(init_done_event_);
    return;
  }

  init_ok_ = true;
  if (init_done_event_) SetEvent(init_done_event_);

  MSG msg{};
  while (GetMessageW(&msg, nullptr, 0, 0) > 0) {
    TranslateMessage(&msg);
    DispatchMessageW(&msg);
  }
  hwnd_.store(nullptr);
}

bool DxgiPresenter::CreateSwapChain(HWND hwnd, int width, int height) {
  ComPtr<IDXGIDevice> dxgi_dev;
  ComPtr<IDXGIAdapter> adapter;
  ComPtr<IDXGIFactory4> factory;
  if (FAILED(device_->QueryInterface(IID_PPV_ARGS(&dxgi_dev))) ||
      FAILED(dxgi_dev->GetAdapter(&adapter)) ||
      FAILED(adapter->GetParent(IID_PPV_ARGS(&factory)))) {
    init_error_ = "failed to query IDXGIFactory4";
    return false;
  }

  DXGI_SWAP_CHAIN_DESC1 desc{};
  desc.Width = static_cast<UINT>(std::max(1, width));
  desc.Height = static_cast<UINT>(std::max(1, height));
  desc.Format = DXGI_FORMAT_B8G8R8A8_UNORM;
  desc.SampleDesc.Count = 1;
  desc.BufferUsage = DXGI_USAGE_RENDER_TARGET_OUTPUT;
  desc.BufferCount = 2;
  desc.Scaling = DXGI_SCALING_STRETCH;
  desc.SwapEffect = DXGI_SWAP_EFFECT_FLIP_DISCARD;
  desc.AlphaMode = DXGI_ALPHA_MODE_IGNORE;
  desc.Flags = DXGI_SWAP_CHAIN_FLAG_FRAME_LATENCY_WAITABLE_OBJECT;
  if (allow_tearing_.load()) {
    desc.Flags |= DXGI_SWAP_CHAIN_FLAG_ALLOW_TEARING;
  }

  ComPtr<IDXGISwapChain1> sc1;
  HRESULT hr = factory->CreateSwapChainForHwnd(device_, hwnd, &desc, nullptr, nullptr, &sc1);
  if (FAILED(hr) || !sc1) {
    // Retry without ALLOW_TEARING if adapter/driver rejected it on a child HWND.
    allow_tearing_.store(false);
    desc.Flags = DXGI_SWAP_CHAIN_FLAG_FRAME_LATENCY_WAITABLE_OBJECT;
    hr = factory->CreateSwapChainForHwnd(device_, hwnd, &desc, nullptr, nullptr, &sc1);
  }
  if (FAILED(hr) || !sc1 || FAILED(sc1.As(&swap_chain_))) {
    init_error_ = "CreateSwapChainForHwnd failed: " + std::to_string(hr);
    return false;
  }

  factory->MakeWindowAssociation(hwnd, DXGI_MWA_NO_ALT_ENTER);
  swap_chain_->SetMaximumFrameLatency(1);
  waitable_object_ = swap_chain_->GetFrameLatencyWaitableObject();
  swap_w_ = static_cast<int>(desc.Width);
  swap_h_ = static_cast<int>(desc.Height);
  return true;
}

bool DxgiPresenter::ResizeSwapChainIfNeeded(int width, int height) {
  width = std::max(1, width);
  height = std::max(1, height);
  if (swap_w_ == width && swap_h_ == height) return true;
  if (!swap_chain_) return false;

  UINT flags = DXGI_SWAP_CHAIN_FLAG_FRAME_LATENCY_WAITABLE_OBJECT;
  if (allow_tearing_.load()) flags |= DXGI_SWAP_CHAIN_FLAG_ALLOW_TEARING;
  HRESULT hr = swap_chain_->ResizeBuffers(0, static_cast<UINT>(width), static_cast<UINT>(height), DXGI_FORMAT_UNKNOWN, flags);
  if (FAILED(hr)) return false;
  swap_w_ = width;
  swap_h_ = height;
  return true;
}

bool DxgiPresenter::EnsureVideoProcessor(int src_w, int src_h, int dst_w, int dst_h) {
  if (vp_ && vp_enum_ && vp_src_w_ == src_w && vp_src_h_ == src_h && vp_dst_w_ == dst_w && vp_dst_h_ == dst_h) {
    return true;
  }
  vp_.Reset();
  vp_enum_.Reset();
  if (!video_device_) return false;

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
    video_context1_->VideoProcessorSetStreamColorSpace1(vp_.Get(), 0, DXGI_COLOR_SPACE_YCBCR_STUDIO_G22_LEFT_P709);
    video_context1_->VideoProcessorSetOutputColorSpace1(vp_.Get(), DXGI_COLOR_SPACE_RGB_FULL_G22_NONE_P709);
  }
  D3D11_VIDEO_COLOR black{};
  black.RGBA = {0.0f, 0.0f, 0.0f, 1.0f};
  video_context_->VideoProcessorSetOutputBackgroundColor(vp_.Get(), FALSE, &black);
  video_context_->VideoProcessorSetStreamAutoProcessingMode(vp_.Get(), 0, FALSE);

  vp_src_w_ = src_w;
  vp_src_h_ = src_h;
  vp_dst_w_ = dst_w;
  vp_dst_h_ = dst_h;
  return true;
}

void DxgiPresenter::PresentFrame(const DecodedGpuFrame& frame) {
  if (!swap_chain_ || !frame.texture) return;

  ViewerRect cur_rect;
  bool need_resize = false;
  {
    std::lock_guard<std::mutex> lock(layout_mu_);
    cur_rect = rect_;
    need_resize = resize_needed_;
    resize_needed_ = false;
  }
  if (!visible_.load() || cur_rect.width <= 0 || cur_rect.height <= 0) return;
  if (need_resize) ResizeSwapChainIfNeeded(cur_rect.width, cur_rect.height);

  if (waitable_object_) {
    WaitForSingleObjectEx(waitable_object_, 16, FALSE);
  }

  ComPtr<ID3D11Texture2D> backbuffer;
  if (FAILED(swap_chain_->GetBuffer(0, IID_PPV_ARGS(&backbuffer))) || !backbuffer) return;

  if (!EnsureVideoProcessor(frame.width, frame.height, swap_w_, swap_h_)) return;

  ViewerRect fit = ComputeAspectFit(frame.width, frame.height, swap_w_, swap_h_);
  {
    std::lock_guard<std::mutex> lock(layout_mu_);
    content_rect_ = fit;
  }

  D3D11_VIDEO_PROCESSOR_INPUT_VIEW_DESC ivd{};
  ivd.ViewDimension = D3D11_VPIV_DIMENSION_TEXTURE2D;
  ivd.Texture2D.MipSlice = 0;
  ivd.Texture2D.ArraySlice = frame.subresource_index;
  ComPtr<ID3D11VideoProcessorInputView> in_view;
  if (FAILED(video_device_->CreateVideoProcessorInputView(frame.texture.Get(), vp_enum_.Get(), &ivd, &in_view))) {
    return;
  }

  D3D11_VIDEO_PROCESSOR_OUTPUT_VIEW_DESC ovd{};
  ovd.ViewDimension = D3D11_VPOV_DIMENSION_TEXTURE2D;
  ComPtr<ID3D11VideoProcessorOutputView> out_view;
  if (FAILED(video_device_->CreateVideoProcessorOutputView(backbuffer.Get(), vp_enum_.Get(), &ovd, &out_view))) {
    return;
  }

  RECT src_rc{0, 0, frame.width, frame.height};
  RECT dst_rc{fit.x, fit.y, fit.x + fit.width, fit.y + fit.height};
  RECT target_rc{0, 0, swap_w_, swap_h_};
  video_context_->VideoProcessorSetStreamSourceRect(vp_.Get(), 0, TRUE, &src_rc);
  video_context_->VideoProcessorSetStreamDestRect(vp_.Get(), 0, TRUE, &dst_rc);
  video_context_->VideoProcessorSetOutputTargetRect(vp_.Get(), TRUE, &target_rc);

  D3D11_VIDEO_PROCESSOR_STREAM stream{};
  stream.Enable = TRUE;
  stream.pInputSurface = in_view.Get();
  if (FAILED(video_context_->VideoProcessorBlt(vp_.Get(), out_view.Get(), 0, 1, &stream))) {
    return;
  }

  const bool smooth = smooth_.load();
  UINT sync_interval = smooth ? 1 : 0;
  UINT flags = (!smooth && allow_tearing_.load()) ? DXGI_PRESENT_ALLOW_TEARING : 0;
  swap_chain_->Present(sync_interval, flags);
}

void DxgiPresenter::RenderThreadMain() {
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
        last_frame = std::move(pending_frame_);
        has_pending_frame_ = false;
        got_new = true;
      }
    }
    if (got_new && last_frame.texture) {
      PresentFrame(last_frame);
    } else if (wait == WAIT_OBJECT_0 && last_frame.texture) {
      // Layout resized — re-present the latest frame immediately without waiting for next packet.
      PresentFrame(last_frame);
    }
  }

  if (mmcss) AvRevertMmThreadCharacteristics(mmcss);
}

}  // namespace linkshell::viewer
