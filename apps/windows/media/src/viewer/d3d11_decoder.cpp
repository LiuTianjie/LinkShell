#include "viewer/d3d11_decoder.hpp"

#include <d3d10.h>
#include <propvarutil.h>

#include <algorithm>
#include <chrono>
#include <cstring>
#include <thread>
#include <vector>

#include "common.hpp"

namespace linkshell::viewer {

class DecoderAsyncWaiter final : public IMFAsyncCallback {
 public:
  DecoderAsyncWaiter() : event_(CreateEventW(nullptr, FALSE, FALSE, nullptr)) {}
  ~DecoderAsyncWaiter() {
    if (event_) CloseHandle(event_);
  }
  HANDLE event() const { return event_; }
  ComPtr<IMFAsyncResult> TakeResult() {
    std::lock_guard<std::mutex> lock(mu_);
    return std::move(result_);
  }
  STDMETHODIMP QueryInterface(REFIID riid, void** ppv) override {
    if (!ppv) return E_POINTER;
    if (riid == __uuidof(IUnknown) || riid == __uuidof(IMFAsyncCallback)) {
      *ppv = static_cast<IMFAsyncCallback*>(this);
      AddRef();
      return S_OK;
    }
    *ppv = nullptr;
    return E_NOINTERFACE;
  }
  STDMETHODIMP_(ULONG) AddRef() override { return InterlockedIncrement(&ref_); }
  STDMETHODIMP_(ULONG) Release() override {
    ULONG count = InterlockedDecrement(&ref_);
    if (count == 0) delete this;
    return count;
  }
  STDMETHODIMP GetParameters(DWORD*, DWORD*) override { return E_NOTIMPL; }
  STDMETHODIMP Invoke(IMFAsyncResult* async_result) override {
    {
      std::lock_guard<std::mutex> lock(mu_);
      result_ = async_result;
    }
    if (event_) SetEvent(event_);
    return S_OK;
  }

 private:
  ULONG ref_ = 1;
  HANDLE event_ = nullptr;
  std::mutex mu_;
  ComPtr<IMFAsyncResult> result_;
};

namespace {

bool ContainsKeyNal(const uint8_t* data, size_t len, LsVideoCodec codec) {
  if (!data || len < 5) return false;
  const bool hevc = (codec == LS_CODEC_HEVC);
  for (size_t i = 0; i + 4 <= len; ++i) {
    size_t sc = 0;
    if (data[i] == 0 && data[i + 1] == 0 && data[i + 2] == 1) {
      sc = 3;
    } else if (i + 4 < len && data[i] == 0 && data[i + 1] == 0 && data[i + 2] == 0 && data[i + 3] == 1) {
      sc = 4;
    }
    if (sc == 0 || i + sc >= len) continue;
    uint8_t hdr = data[i + sc];
    if (hevc) {
      uint8_t nal = (hdr >> 1) & 0x3F;
      if (nal == 19 || nal == 20 || nal == 21) return true;  // IDR_W_RADL / IDR_N_LP / CRA
    } else {
      uint8_t nal = hdr & 0x1F;
      if (nal == 5) return true;  // H.264 IDR
    }
    i += sc;
  }
  return false;
}

bool ProbeD3D11AwareDecoderMft(const GUID& in_subtype, const GUID* out_subtype) {
  MFT_REGISTER_TYPE_INFO input_info{MFMediaType_Video, in_subtype};
  MFT_REGISTER_TYPE_INFO output_info{};
  const MFT_REGISTER_TYPE_INFO* out_ptr = nullptr;
  if (out_subtype) {
    output_info = {MFMediaType_Video, *out_subtype};
    out_ptr = &output_info;
  }
  // Check both explicit MFT_ENUM_FLAG_HARDWARE MFTs and Store/system SYNCMFT/ASYNCMFT decoders
  // (such as Microsoft HEVC Video Extensions) that advertise MF_SA_D3D11_AWARE = 1.
  const UINT32 passes[] = {
      MFT_ENUM_FLAG_HARDWARE | MFT_ENUM_FLAG_SORTANDFILTER,
      MFT_ENUM_FLAG_SYNCMFT | MFT_ENUM_FLAG_ASYNCMFT | MFT_ENUM_FLAG_SORTANDFILTER,
  };
  for (int pass = 0; pass < 2; ++pass) {
    IMFActivate** activates = nullptr;
    UINT32 count = 0;
    HRESULT hr = MFTEnumEx(
        MFT_CATEGORY_VIDEO_DECODER,
        passes[pass],
        &input_info,
        out_ptr,
        &activates,
        &count);
    bool found = false;
    if (SUCCEEDED(hr) && activates) {
      if (pass == 0 && count > 0) {
        found = true;
      } else {
        for (UINT32 i = 0; i < count && !found; ++i) {
          if (!activates[i]) continue;
          ComPtr<IMFTransform> mft;
          if (SUCCEEDED(activates[i]->ActivateObject(IID_PPV_ARGS(&mft))) && mft) {
            ComPtr<IMFAttributes> attrs;
            UINT32 d3d11_aware = 0;
            if (SUCCEEDED(mft->GetAttributes(&attrs)) && attrs &&
                SUCCEEDED(attrs->GetUINT32(MF_SA_D3D11_AWARE, &d3d11_aware)) && d3d11_aware != 0) {
              found = true;
            }
            ComPtr<IMFShutdown> shut;
            if (SUCCEEDED(mft.As(&shut)) && shut) shut->Shutdown();
            activates[i]->ShutdownObject();
          }
        }
      }
      for (UINT32 i = 0; i < count; ++i) {
        if (activates[i]) activates[i]->Release();
      }
      CoTaskMemFree(activates);
    }
    if (found) return true;
  }
  return false;
}

bool HasHardwareDecoderMft(const GUID& subtype) {
  return ProbeD3D11AwareDecoderMft(subtype, nullptr);
}

bool HasHardware444DecoderMft() {
  // Probe BOTH 10-bit 4:4:4 (MFVideoFormat_Y410, matching macOS HEVC_Main44410) and 8-bit 4:4:4 (AYUV).
  return ProbeD3D11AwareDecoderMft(MFVideoFormat_HEVC, &MFVideoFormat_Y410) ||
         ProbeD3D11AwareDecoderMft(MFVideoFormat_HEVC, &MFVideoFormat_AYUV);
}

}  // namespace

D3D11VideoDecoder::D3D11VideoDecoder() = default;

D3D11VideoDecoder::~D3D11VideoDecoder() {
  Shutdown();
}

bool D3D11VideoDecoder::SupportsHardwareHevc() {
  static const bool supported = HasHardwareDecoderMft(MFVideoFormat_HEVC);
  return supported;
}

bool D3D11VideoDecoder::SupportsHardware444() {
  static const bool supported = HasHardware444DecoderMft();
  return supported;
}

bool D3D11VideoDecoder::CreateD3DDeviceLocked(std::string* error) {
  UINT flags = D3D11_CREATE_DEVICE_BGRA_SUPPORT | D3D11_CREATE_DEVICE_VIDEO_SUPPORT;
  D3D_FEATURE_LEVEL levels[] = {
      D3D_FEATURE_LEVEL_11_1,
      D3D_FEATURE_LEVEL_11_0,
      D3D_FEATURE_LEVEL_10_1,
  };
  D3D_FEATURE_LEVEL chosen{};
  HRESULT hr = D3D11CreateDevice(
      nullptr,
      D3D_DRIVER_TYPE_HARDWARE,
      nullptr,
      flags,
      levels,
      ARRAYSIZE(levels),
      D3D11_SDK_VERSION,
      &device_,
      &chosen,
      &context_);
  if (FAILED(hr) || !device_ || !context_) {
    if (error) *error = "D3D11CreateDevice failed: " + std::to_string(hr);
    return false;
  }

  // Required for concurrent decode + DXGI VideoProcessor presentation on separate threads.
  ComPtr<ID3D10Multithread> mt;
  if (SUCCEEDED(device_.As(&mt)) && mt) {
    mt->SetMultithreadProtected(TRUE);
  }

  device_.As(&video_device_);
  context_.As(&video_context_);

  hr = MFCreateDXGIDeviceManager(&reset_token_, &dxgi_manager_);
  if (FAILED(hr) || !dxgi_manager_) {
    if (error) *error = "MFCreateDXGIDeviceManager failed: " + std::to_string(hr);
    return false;
  }
  hr = dxgi_manager_->ResetDevice(device_.Get(), reset_token_);
  if (FAILED(hr)) {
    if (error) *error = "IMFDXGIDeviceManager::ResetDevice failed: " + std::to_string(hr);
    return false;
  }
  return true;
}

bool D3D11VideoDecoder::Initialize(std::string* error) {
  std::lock_guard<std::mutex> lock(mu_);
  shutting_down_.store(false);
  if (device_) return true;
  return CreateD3DDeviceLocked(error);
}

bool D3D11VideoDecoder::Reinitialize(std::string* error) {
  std::lock_guard<std::mutex> lock(mu_);
  DestroyMft();
  dxgi_manager_.Reset();
  video_context_.Reset();
  video_device_.Reset();
  context_.Reset();
  device_.Reset();
  terminal_failure_.store(false);
  consecutive_errors_ = 0;
  gate_.OnMftCreated();
  device_gen_.fetch_add(1);
  shutting_down_.store(false);
  return CreateD3DDeviceLocked(error);
}

void D3D11VideoDecoder::Reset() {
  std::lock_guard<std::mutex> lock(mu_);
  if (mft_) {
    mft_->ProcessMessage(MFT_MESSAGE_COMMAND_FLUSH, 0);
  }
  pending_need_input_ = 0;
  consecutive_errors_ = 0;
  // Gate stale delta frames after Reset() while preserving LTR-refresh recovery frames!
  gate_.OnReset();
}

void D3D11VideoDecoder::MarkRecoverableDiscontinuity() {
  std::lock_guard<std::mutex> lock(mu_);
  // Keep MFT DPB + LTR reference frames intact; accept either IDR or LTR-refresh next.
  gate_.OnRecoverableError();
}

void D3D11VideoDecoder::Shutdown() {
  shutting_down_.store(true);
  std::lock_guard<std::mutex> lock(mu_);
  DestroyMft();
  dxgi_manager_.Reset();
  video_context_.Reset();
  video_device_.Reset();
  context_.Reset();
  device_.Reset();
}

void D3D11VideoDecoder::DestroyMft() {
  pending_waiter_.Reset();
  if (mft_) {
    mft_->ProcessMessage(MFT_MESSAGE_NOTIFY_END_OF_STREAM, 0);
    mft_->ProcessMessage(MFT_MESSAGE_COMMAND_FLUSH, 0);
    ComPtr<IMFShutdown> shut;
    if (SUCCEEDED(mft_.As(&shut)) && shut) {
      shut->Shutdown();
    }
  }
  event_gen_.Reset();
  mft_.Reset();
  mft_attrs_.Reset();
  for (int slot = 0; slot < kOutputRingSize; ++slot) {
    output_ring_[slot].Reset();
    output_ring_leases_[slot].reset();
  }
  output_ring_w_ = 0;
  output_ring_h_ = 0;
  output_ring_fmt_ = DXGI_FORMAT_UNKNOWN;
  output_ring_idx_ = 0;
  is_async_ = false;
  pending_need_input_ = 0;
  is_hardware_.store(false);
  mft_provides_samples_ = false;
  active_output_444_ = false;
  active_output_10bit_ = false;
  active_full_range_ = false;
  active_bt2020_ = false;
  active_srgb_transfer_ = false;
  gate_.OnMftCreated();
}

HRESULT D3D11VideoDecoder::GetAsyncEventWithTimeout(int timeout_ms, ComPtr<IMFMediaEvent>* out_ev) {
  if (!event_gen_ || !out_ev) return E_POINTER;
  if (shutting_down_.load()) return E_ABORT;
  out_ev->Reset();

  // If a prior BeginGetEvent is still in flight after a timeout, continue awaiting it so we
  // NEVER call BeginGetEvent twice and trigger MF_E_MULTIPLE_BEGIN!
  if (pending_waiter_) {
    DWORD w = WaitForSingleObject(pending_waiter_->event(), static_cast<DWORD>(std::max(1, timeout_ms)));
    if (w != WAIT_OBJECT_0) return HRESULT_FROM_WIN32(ERROR_TIMEOUT);
    auto res = pending_waiter_->TakeResult();
    pending_waiter_.Reset();
    if (!res) return E_FAIL;
    return event_gen_->EndGetEvent(res.Get(), out_ev->GetAddressOf());
  }

  HRESULT hr = event_gen_->GetEvent(MF_EVENT_FLAG_NO_WAIT, out_ev->GetAddressOf());
  if (hr != MF_E_NO_EVENTS_AVAILABLE) return hr;

  ComPtr<DecoderAsyncWaiter> waiter;
  waiter.Attach(new DecoderAsyncWaiter());
  if (waiter->event() && SUCCEEDED(event_gen_->BeginGetEvent(waiter.Get(), nullptr))) {
    DWORD w = WaitForSingleObject(waiter->event(), static_cast<DWORD>(std::max(1, timeout_ms)));
    if (w == WAIT_OBJECT_0) {
      auto res = waiter->TakeResult();
      if (res) return event_gen_->EndGetEvent(res.Get(), out_ev->GetAddressOf());
      return E_FAIL;
    }
    pending_waiter_ = waiter;
    return HRESULT_FROM_WIN32(ERROR_TIMEOUT);
  }

  const int64_t deadline_us = NowMicros() + static_cast<int64_t>(timeout_ms) * 1000;
  for (;;) {
    if (shutting_down_.load()) return E_ABORT;
    out_ev->Reset();
    hr = event_gen_->GetEvent(MF_EVENT_FLAG_NO_WAIT, out_ev->GetAddressOf());
    if (hr != MF_E_NO_EVENTS_AVAILABLE) return hr;
    if (NowMicros() >= deadline_us) return HRESULT_FROM_WIN32(ERROR_TIMEOUT);
    std::this_thread::sleep_for(std::chrono::milliseconds(1));
  }
}

void D3D11VideoDecoder::RefreshOutputColorMetadata() {
  active_full_range_ = false;
  active_bt2020_ = false;
  active_srgb_transfer_ = false;
  if (!mft_) return;

  ComPtr<IMFMediaType> cur;
  if (FAILED(mft_->GetOutputCurrentType(0, &cur)) || !cur) return;

  UINT32 range = 0;
  if (SUCCEEDED(cur->GetUINT32(MF_MT_VIDEO_NOMINAL_RANGE, &range))) {
    active_full_range_ = (range == MFNominalRange_0_255);
  }
  UINT32 matrix = 0;
  if (SUCCEEDED(cur->GetUINT32(MF_MT_YUV_MATRIX, &matrix))) {
    active_bt2020_ = (matrix == MFVideoTransferMatrix_BT2020_10 || matrix == MFVideoTransferMatrix_BT2020_12);
  }
  UINT32 transfer = 0;
  if (SUCCEEDED(cur->GetUINT32(MF_MT_TRANSFER_FUNCTION, &transfer))) {
    active_srgb_transfer_ = (transfer == MFVideoTransFunc_sRGB);
  }
}

bool D3D11VideoDecoder::CreateDecoderMft(LsVideoCodec codec, LsChromaMode chroma, int width, int height) {
  DestroyMft();
  if (!device_ || !dxgi_manager_) return false;

  const GUID subtype = (codec == LS_CODEC_HEVC) ? MFVideoFormat_HEVC : MFVideoFormat_H264;
  MFT_REGISTER_TYPE_INFO input_info{MFMediaType_Video, subtype};

  // Prefer D3D11VA hardware MFTs (sync or async); require MF_SA_D3D11_AWARE so decoded frames stay in VRAM.
  const UINT32 flag_sets[] = {
      MFT_ENUM_FLAG_HARDWARE | MFT_ENUM_FLAG_SORTANDFILTER,
      MFT_ENUM_FLAG_SYNCMFT | MFT_ENUM_FLAG_ASYNCMFT | MFT_ENUM_FLAG_SORTANDFILTER,
  };

  for (int pass = 0; pass < 2 && !mft_; ++pass) {
    IMFActivate** activates = nullptr;
    UINT32 count = 0;
    HRESULT hr = MFTEnumEx(
        MFT_CATEGORY_VIDEO_DECODER,
        flag_sets[pass],
        &input_info,
        nullptr,
        &activates,
        &count);
    if (FAILED(hr) || count == 0 || !activates) continue;

    for (UINT32 i = 0; i < count && !mft_; ++i) {
      ComPtr<IMFTransform> candidate;
      if (FAILED(activates[i]->ActivateObject(IID_PPV_ARGS(&candidate))) || !candidate) continue;

      ComPtr<IMFAttributes> attrs;
      ComPtr<IMFMediaEventGenerator> ev_gen;
      bool async = false;
      UINT32 d3d11_aware = 0;
      if (SUCCEEDED(candidate->GetAttributes(&attrs)) && attrs) {
        UINT32 is_async_val = 0;
        if (SUCCEEDED(attrs->GetUINT32(MF_TRANSFORM_ASYNC, &is_async_val)) && is_async_val) {
          if (FAILED(attrs->SetUINT32(MF_TRANSFORM_ASYNC_UNLOCK, TRUE))) {
            activates[i]->ShutdownObject();
            continue;
          }
          if (FAILED(candidate.As(&ev_gen)) || !ev_gen) {
            activates[i]->ShutdownObject();
            continue;
          }
          async = true;
        }
        attrs->GetUINT32(MF_SA_D3D11_AWARE, &d3d11_aware);
        attrs->SetUINT32(CODECAPI_AVLowLatencyMode, TRUE);
        attrs->SetUINT32(MF_LOW_LATENCY, TRUE);
        if (codec == LS_CODEC_H264) {
          attrs->SetUINT32(CODECAPI_AVDecVideoAcceleration_H264, TRUE);
        }
      }
      if (d3d11_aware == 0) {
        activates[i]->ShutdownObject();
        continue;
      }

      // Bind our D3D11 DXGI device manager so decoded frames remain in GPU VRAM.
      HRESULT d3d_hr = candidate->ProcessMessage(
          MFT_MESSAGE_SET_D3D_MANAGER,
          reinterpret_cast<ULONG_PTR>(dxgi_manager_.Get()));
      if (FAILED(d3d_hr)) {
        activates[i]->ShutdownObject();
        continue;
      }

      ComPtr<IMFMediaType> in_type;
      if (FAILED(MFCreateMediaType(&in_type))) {
        activates[i]->ShutdownObject();
        continue;
      }
      in_type->SetGUID(MF_MT_MAJOR_TYPE, MFMediaType_Video);
      in_type->SetGUID(MF_MT_SUBTYPE, subtype);
      if (width > 0 && height > 0) {
        MFSetAttributeSize(in_type.Get(), MF_MT_FRAME_SIZE, static_cast<UINT32>(width), static_cast<UINT32>(height));
      }
      MFSetAttributeRatio(in_type.Get(), MF_MT_FRAME_RATE, 120, 1);
      in_type->SetUINT32(MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive);

      if (FAILED(candidate->SetInputType(0, in_type.Get(), 0))) {
        activates[i]->ShutdownObject();
        continue;
      }

      mft_ = candidate;
      mft_attrs_ = attrs;
      event_gen_ = ev_gen;
      is_async_ = async;
      pending_need_input_ = 0;
      is_hardware_.store(true);
      if (!ConfigureOutputType(chroma)) {
        DestroyMft();
        activates[i]->ShutdownObject();
        continue;
      }

      MFT_OUTPUT_STREAM_INFO osi{};
      if (SUCCEEDED(mft_->GetOutputStreamInfo(0, &osi))) {
        mft_provides_samples_ = (osi.dwFlags & (MFT_OUTPUT_STREAM_PROVIDES_SAMPLES | MFT_OUTPUT_STREAM_CAN_PROVIDE_SAMPLES)) != 0;
      }

      mft_->ProcessMessage(MFT_MESSAGE_NOTIFY_BEGIN_STREAMING, 0);
      mft_->ProcessMessage(MFT_MESSAGE_NOTIFY_START_OF_STREAM, 0);
      active_codec_ = codec;
      active_chroma_ = chroma;
      active_width_ = width;
      active_height_ = height;
      gate_.OnMftCreated();
    }

    for (UINT32 i = 0; i < count; ++i) {
      if (activates[i]) activates[i]->Release();
    }
    CoTaskMemFree(activates);
  }

  return mft_ != nullptr;
}

bool D3D11VideoDecoder::ConfigureOutputType(LsChromaMode preferred_chroma) {
  if (!mft_) return false;
  // Ordered output preference:
  // - For 4:4:4 streams (e.g. macOS HEVC Main 4:4:4 10-bit): prefer native 10-bit Y410 first,
  //   then 8-bit AYUV, then 10-bit P010, then 8-bit NV12.
  // - For 4:2:0 streams: prefer NV12 -> P010 -> Y410 -> AYUV.
  std::vector<GUID> wanted;
  if (preferred_chroma == LS_CHROMA_444) {
    wanted.push_back(MFVideoFormat_Y410);
    wanted.push_back(MFVideoFormat_AYUV);
    wanted.push_back(MFVideoFormat_P010);
    wanted.push_back(MFVideoFormat_NV12);
  } else {
    wanted.push_back(MFVideoFormat_NV12);
    wanted.push_back(MFVideoFormat_P010);
    wanted.push_back(MFVideoFormat_Y410);
    wanted.push_back(MFVideoFormat_AYUV);
  }

  for (const GUID& target : wanted) {
    for (DWORD idx = 0;; ++idx) {
      ComPtr<IMFMediaType> out_type;
      HRESULT hr = mft_->GetOutputAvailableType(0, idx, &out_type);
      if (hr == MF_E_NO_MORE_TYPES || FAILED(hr) || !out_type) break;
      GUID sub{};
      if (SUCCEEDED(out_type->GetGUID(MF_MT_SUBTYPE, &sub)) && sub == target) {
        if (SUCCEEDED(mft_->SetOutputType(0, out_type.Get(), 0))) {
          active_output_444_ = (target == MFVideoFormat_Y410 || target == MFVideoFormat_AYUV);
          active_output_10bit_ = (target == MFVideoFormat_Y410 || target == MFVideoFormat_P010);
          RefreshOutputColorMetadata();
          return true;
        }
      }
    }
  }
  return false;
}

bool D3D11VideoDecoder::ExtractFrameFromSample(IMFSample* sample, int fallback_w, int fallback_h, DecodedGpuFrame* out) {
  if (!sample || !out) return false;
  ComPtr<IMFMediaBuffer> buf;
  if (FAILED(sample->GetBufferByIndex(0, &buf)) || !buf) return false;

  ComPtr<IMFDXGIBuffer> dxgi_buf;
  if (SUCCEEDED(buf.As(&dxgi_buf)) && dxgi_buf) {
    ComPtr<ID3D11Texture2D> tex;
    UINT subresource = 0;
    if (SUCCEEDED(dxgi_buf->GetResource(IID_PPV_ARGS(&tex))) && tex) {
      dxgi_buf->GetSubresourceIndex(&subresource);
      D3D11_TEXTURE2D_DESC desc{};
      tex->GetDesc(&desc);

      // Copy GPU->GPU (zero CPU readback) into our 3-slot standalone VRAM texture ring BEFORE
      // IMFSample is released so the decoder can immediately reuse its DPB array slice without
      // ever colliding with DxgiPresenter's active `last_frame` or queued `pending_frame_` mailbox.
      bool ring_ready =
          (output_ring_w_ == desc.Width && output_ring_h_ == desc.Height && output_ring_fmt_ == desc.Format);
      for (int slot = 0; slot < kOutputRingSize && ring_ready; ++slot) {
        if (!output_ring_[slot]) ring_ready = false;
      }
      if (!ring_ready) {
        for (int slot = 0; slot < kOutputRingSize; ++slot) {
          output_ring_[slot].Reset();
          output_ring_leases_[slot].reset();
        }
        D3D11_TEXTURE2D_DESC ring_desc{};
        ring_desc.Width = desc.Width;
        ring_desc.Height = desc.Height;
        ring_desc.MipLevels = 1;
        ring_desc.ArraySize = 1;
        ring_desc.Format = desc.Format;
        ring_desc.SampleDesc.Count = 1;
        ring_desc.Usage = D3D11_USAGE_DEFAULT;
        ring_desc.BindFlags = D3D11_BIND_DECODER;
        ring_desc.CPUAccessFlags = 0;
        ring_desc.MiscFlags = 0;
        for (int slot = 0; slot < kOutputRingSize; ++slot) {
          HRESULT chr = device_->CreateTexture2D(&ring_desc, nullptr, &output_ring_[slot]);
          if (FAILED(chr)) {
            ring_desc.BindFlags = 0;
            chr = device_->CreateTexture2D(&ring_desc, nullptr, &output_ring_[slot]);
          }
          if (FAILED(chr)) {
            for (int j = 0; j < kOutputRingSize; ++j) {
              output_ring_[j].Reset();
              output_ring_leases_[j].reset();
            }
            break;
          }
        }
        output_ring_w_ = desc.Width;
        output_ring_h_ = desc.Height;
        output_ring_fmt_ = desc.Format;
        output_ring_idx_ = 0;
      }

      int chosen_slot = output_ring_idx_;
      for (int offset = 0; offset < kOutputRingSize; ++offset) {
        int cand = (output_ring_idx_ + offset) % kOutputRingSize;
        if (output_ring_leases_[cand].expired()) {
          chosen_slot = cand;
          break;
        }
      }
      ComPtr<ID3D11Texture2D> dst = output_ring_[chosen_slot];
      if (dst && context_) {
        output_ring_idx_ = (chosen_slot + 1) % kOutputRingSize;
        auto lease = std::make_shared<int>(chosen_slot);
        output_ring_leases_[chosen_slot] = lease;
        context_->CopySubresourceRegion(dst.Get(), 0, 0, 0, 0, tex.Get(), subresource, nullptr);
        out->texture = std::move(dst);
        out->subresource_index = 0;
        out->ring_lease = std::move(lease);
      } else {
        out->texture = tex;
        out->subresource_index = subresource;
        out->ring_lease.reset();
      }
      out->format = desc.Format;
      out->width = (fallback_w > 0 && static_cast<UINT>(fallback_w) <= desc.Width)
                       ? fallback_w
                       : static_cast<int>(desc.Width);
      out->height = (fallback_h > 0 && static_cast<UINT>(fallback_h) <= desc.Height)
                        ? fallback_h
                        : static_cast<int>(desc.Height);
      out->is_444 = active_output_444_ || (desc.Format == DXGI_FORMAT_AYUV) || (desc.Format == DXGI_FORMAT_Y410);
      out->is_10bit = active_output_10bit_ || (desc.Format == DXGI_FORMAT_Y410) || (desc.Format == DXGI_FORMAT_P010);
      out->full_range = active_full_range_;
      out->bt2020 = active_bt2020_;
      out->srgb_transfer = active_srgb_transfer_;
      out->is_hardware = is_hardware_.load();
      out->device_gen = device_gen_.load();
      return true;
    }
  }
  return false;
}

bool D3D11VideoDecoder::DrainOutputOnce(
    LsChromaMode chroma,
    int width,
    int height,
    uint32_t frame_id,
    uint64_t captured_us,
    DecodedGpuFrame* out_frame,
    bool* got_frame,
    bool* need_more_input) {
  if (got_frame) *got_frame = false;
  if (need_more_input) *need_more_input = false;
  for (int attempt = 0; attempt < 4; ++attempt) {
    MFT_OUTPUT_DATA_BUFFER out_data{};
    ComPtr<IMFSample> alloc_sample;
    if (!mft_provides_samples_) {
      MFT_OUTPUT_STREAM_INFO osi{};
      mft_->GetOutputStreamInfo(0, &osi);
      if (SUCCEEDED(MFCreateSample(&alloc_sample))) {
        ComPtr<IMFMediaBuffer> ob;
        if (SUCCEEDED(MFCreateMemoryBuffer(std::max<DWORD>(osi.cbSize, 4096), &ob))) {
          alloc_sample->AddBuffer(ob.Get());
          out_data.pSample = alloc_sample.Get();
        }
      }
    }

    DWORD status = 0;
    HRESULT ohr = mft_->ProcessOutput(0, 1, &out_data, &status);
    if (ohr == MF_E_TRANSFORM_STREAM_CHANGE) {
      if (out_data.pEvents) out_data.pEvents->Release();
      if (!ConfigureOutputType(chroma)) {
        terminal_failure_.store(true);
        return false;
      }
      MFT_OUTPUT_STREAM_INFO osi{};
      if (SUCCEEDED(mft_->GetOutputStreamInfo(0, &osi))) {
        mft_provides_samples_ = (osi.dwFlags & (MFT_OUTPUT_STREAM_PROVIDES_SAMPLES | MFT_OUTPUT_STREAM_CAN_PROVIDE_SAMPLES)) != 0;
      }
      continue;
    }
    if (ohr == MF_E_TRANSFORM_NEED_MORE_INPUT) {
      if (out_data.pEvents) out_data.pEvents->Release();
      if (need_more_input) *need_more_input = true;
      return true;
    }
    if (SUCCEEDED(ohr) && out_data.pSample) {
      DecodedGpuFrame decoded{};
      if (ExtractFrameFromSample(out_data.pSample, width, height, &decoded)) {
        decoded.frame_id = frame_id;
        decoded.captured_us = captured_us;
        *out_frame = std::move(decoded);
        if (got_frame) *got_frame = true;
      }
      if (mft_provides_samples_) out_data.pSample->Release();
      if (out_data.pEvents) out_data.pEvents->Release();
      return true;
    }
    if (out_data.pEvents) out_data.pEvents->Release();
    if (mft_provides_samples_ && out_data.pSample) out_data.pSample->Release();
    return false;
  }
  return true;
}

bool D3D11VideoDecoder::Decode(
    const uint8_t* annex_b,
    size_t len,
    LsVideoCodec codec,
    LsChromaMode chroma,
    uint8_t flags,
    int width,
    int height,
    uint32_t frame_id,
    uint64_t captured_us,
    DecodedGpuFrame* out_frame,
    uint8_t* decode_status) {
  std::lock_guard<std::mutex> lock(mu_);
  if (decode_status) *decode_status = linkshell::native_core::kDecodeError;
  if (shutting_down_.load() || !annex_b || len == 0 || !out_frame || !device_) return false;

  if (!mft_ || active_codec_ != codec || active_chroma_ != chroma ||
      (width > 0 && height > 0 && (active_width_ != width || active_height_ != height))) {
    if (!CreateDecoderMft(codec, chroma, width, height)) {
      terminal_failure_.store(true);
      return false;
    }
  }

  const bool has_key_nal = ContainsKeyNal(annex_b, len, codec);
  // Gate dependent delta frames after Reset() or discontinuities while preserving LTR-refresh
  // frames and reporting kDecodeSoftDiscontinuity (2) so LTR references are NOT wiped!
  if (!gate_.ShouldAccept(flags, has_key_nal)) {
    if (decode_status) *decode_status = linkshell::native_core::kDecodeSoftDiscontinuity;
    return false;
  }

  ComPtr<IMFSample> in_sample;
  ComPtr<IMFMediaBuffer> in_buf;
  if (FAILED(MFCreateSample(&in_sample)) || FAILED(MFCreateMemoryBuffer(static_cast<DWORD>(len), &in_buf))) {
    return false;
  }
  BYTE* dst = nullptr;
  if (FAILED(in_buf->Lock(&dst, nullptr, nullptr)) || !dst) return false;
  std::memcpy(dst, annex_b, len);
  in_buf->Unlock();
  in_buf->SetCurrentLength(static_cast<DWORD>(len));
  in_sample->AddBuffer(in_buf.Get());
  in_sample->SetSampleTime(sample_time_100ns_);
  in_sample->SetSampleDuration(83333);  // 120 Hz nominal
  sample_time_100ns_ += 83333;

  auto on_decode_failure = [&]() {
    const bool is_ltr_refresh = (flags & LS_FRAME_FLAG_LTR_REFRESH) != 0;
    if (has_key_nal || is_ltr_refresh) {
      // If an IDR keyframe or LTR-refresh recovery frame itself fails to decode, reset a
      // potentially wedged MFT cleanly so the next IDR recovers instead of remaining wedged.
      DestroyMft();
    } else {
      gate_.OnRecoverableError();
    }
    if (++consecutive_errors_ >= 6) terminal_failure_.store(true);
  };

  bool got_frame = false;
  if (is_async_) {
    // Asynchronous hardware decoder MFT: follow METransformNeedInput / METransformHaveOutput contract.
    for (int tries = 0; tries < 16 && pending_need_input_ <= 0 && !shutting_down_.load(); ++tries) {
      ComPtr<IMFMediaEvent> ev;
      if (FAILED(GetAsyncEventWithTimeout(25, &ev)) || !ev) break;
      MediaEventType et = MEUnknown;
      ev->GetType(&et);
      if (et == METransformNeedInput) {
        pending_need_input_ += 1;
      } else if (et == METransformHaveOutput) {
        // Release any earlier drained frame's ring lease before leasing a fresh slot so we never
        // hold 3 leases concurrently with DxgiPresenter's last_frame and pending_frame_ mailbox.
        *out_frame = DecodedGpuFrame{};
        bool dummy_more = false;
        if (!DrainOutputOnce(chroma, width, height, frame_id, captured_us, out_frame, &got_frame, &dummy_more)) {
          on_decode_failure();
          return false;
        }
      } else if (et == MEError) {
        on_decode_failure();
        return false;
      }
    }
    if (pending_need_input_ <= 0) {
      on_decode_failure();
      return false;
    }
    pending_need_input_ -= 1;
    if (FAILED(mft_->ProcessInput(0, in_sample.Get(), 0))) {
      on_decode_failure();
      return false;
    }
    for (int tries = 0; tries < 12 && !got_frame && !shutting_down_.load(); ++tries) {
      ComPtr<IMFMediaEvent> ev;
      if (FAILED(GetAsyncEventWithTimeout(25, &ev)) || !ev) break;
      MediaEventType et = MEUnknown;
      ev->GetType(&et);
      if (et == METransformHaveOutput) {
        bool dummy_more = false;
        if (!DrainOutputOnce(chroma, width, height, frame_id, captured_us, out_frame, &got_frame, &dummy_more)) {
          on_decode_failure();
          return false;
        }
        break;
      } else if (et == METransformNeedInput) {
        pending_need_input_ += 1;
        break;
      } else if (et == MEError) {
        on_decode_failure();
        return false;
      }
    }
    consecutive_errors_ = 0;
    gate_.OnFrameDecoded(flags, has_key_nal);
    if (decode_status) *decode_status = linkshell::native_core::kDecodeOk;
    return got_frame;
  }

  // Synchronous D3D11VA MFT path.
  HRESULT hr = mft_->ProcessInput(0, in_sample.Get(), 0);
  if (hr == MF_E_NOTACCEPTING) {
    bool dummy_more = false;
    DrainOutputOnce(chroma, width, height, frame_id, captured_us, out_frame, &got_frame, &dummy_more);
    hr = mft_->ProcessInput(0, in_sample.Get(), 0);
  }
  if (FAILED(hr)) {
    on_decode_failure();
    return false;
  }

  if (!got_frame) {
    bool need_more = false;
    if (!DrainOutputOnce(chroma, width, height, frame_id, captured_us, out_frame, &got_frame, &need_more)) {
      on_decode_failure();
      return false;
    }
  }

  consecutive_errors_ = 0;
  gate_.OnFrameDecoded(flags, has_key_nal);
  if (decode_status) *decode_status = linkshell::native_core::kDecodeOk;
  return got_frame;
}

}  // namespace linkshell::viewer
